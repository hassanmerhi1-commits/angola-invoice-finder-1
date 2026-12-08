// Unified Transaction API routes
// Exposes stock movements, open items, document links, and the generic transaction processor
const express = require('express');
const db = require('../db');
const { randomUUID } = require('crypto');
const {
  recordStockMovement,
  resolveStockEntryDirection,
  normalizeStandaloneMovementType,
  createOpenItem,
  reduceSupplierInvoiceOpenItem,
  adoptPurchaseOrderOpenItemForInvoice,
  syncSupplierBalanceFromOpenItems,
  isOpenItemDebitFlag,
  linkDocuments,
  validatePeriod,
  auditLog,
  processStockAdjustment,
  voidStockAdjustment,
  replaceStockAdjustment,
  lookupStockAdjustmentRequest,
  applyPurchaseSupplierToProducts,
} = require('../transactionEngine');
const { attachUserBranchScope, resolveWarehouseId, applyWriteBranchOverride, applyTransactionBodyScope, isForeignBranch } = require('../middleware/branchScope');
const { requirePermission } = require('../middleware/requirePermission');
const { isUniqueSkuBranchError } = require('../lib/productSkuResolve');
const { processTransactionBody } = require('../transactionProcessor');
const { userHasPermission } = require('../lib/rolePermissions');
const { assertCanUsePostingDate, toISODateOnly } = require('../lib/workingDayAccess');
const {
  createJournalEntry,
  generateSequenceNumber,
  peekSequenceNumber,
  normalizeBranchCode,
  DOCUMENT_SEQUENCE_CONFIG,
  resolveSequenceConfig,
} = require('../accounting');

const SEQUENCE_DOCUMENT_TYPES = new Set(Object.keys(DOCUMENT_SEQUENCE_CONFIG));

function stockAdjustmentErrorStatus(error, message, { edit = false } = {}) {
  if (error?.status === 400 || error?.status === 409) return error.status;
  const msg = String(message || '');
  if (
    msg.includes('insuficiente')
    || msg.includes('obrigatório')
    || msg.includes('inválido')
    || msg.includes('Período')
    || msg.includes('Factura de Compra')
    || (edit && (msg.includes('não encontrado') || msg.includes('anulado')))
  ) {
    return 400;
  }
  return 500;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function forbidden(message) {
  const err = new Error(message);
  err.status = 403;
  err.code = 'TX_TYPE_DENIED';
  return err;
}

/**
 * Users without accounting rights may only post the documents their job covers.
 * Free journal lines are an accounting action.
 */
async function assertCanProcessTransaction(req, body) {
  const can = (perm) => userHasPermission(req.user?.role, req.user?.permissionOverrides, perm);
  if (can('accounting_create') || can('accounting_journal')) return;

  const txType = String(body?.transactionType || '').toLowerCase();
  const hasLines = Array.isArray(body?.journalLines) && body.journalLines.length > 0;
  const purchase = can('purchase_create') || can('purchase_receive');

  if ((txType === 'purchase_invoice' || txType === 'purchase' || txType === 'purchase_receive') && purchase) return;

  if (txType === 'credit_note' && body?.openItem?.entityType === 'supplier' && purchase) {
    const link = (body.documentLinks || []).find((dl) =>
      ['fatura_compra', 'purchase_invoice'].includes(String(dl?.targetType || '')));
    if (!link?.targetId) throw forbidden('Devolução sem fatura de compra');
    const inv = await db.query('SELECT total FROM purchase_invoices WHERE id = $1 LIMIT 1', [link.targetId]);
    if (!inv.rows[0]) throw forbidden('Fatura de compra não encontrada');
    const debit = hasLines
      ? body.journalLines.reduce((s, l) => s + (Number(l?.debit) || 0), 0)
      : 0;
    if (debit > Number(inv.rows[0].total || 0) + 0.5) {
      throw forbidden('Devolução maior do que a fatura');
    }
    return;
  }

  if ((txType === 'adjustment' || txType === 'stock_transfer' || txType === 'transfer')
    && can('inventory_adjust') && !hasLines) return;

  throw forbidden(`Sem permissão para lançar ${txType || 'este documento'}`);
}

/**
 * Latest movements for a few product ids.
 * A single WHERE product_id IN (...) AND warehouse_id = ? ORDER BY created_at DESC
 * often walks idx_stock_movements_warehouse_created (newest warehouse rows first)
 * until it happens to hit this SKU. On a busy branch that is the whole ledger.
 * One index lookup per product id stays on (product_id, warehouse_id, created_at).
 */
async function selectLatestStockMovements(db, {
  ids,
  warehouseId,
  referenceType,
  dateFrom,
  dateTo,
  adjustmentsOnly,
  limit,
  offset,
}) {
  const lim = Math.min(Math.max(parseInt(String(limit || ''), 10) || 200, 1), 5000);
  const uuidIds = (ids || []).map((id) => String(id || '').trim()).filter((id) => UUID_RE.test(id));
  const warehouseUuid = UUID_RE.test(String(warehouseId || '').trim())
    ? String(warehouseId).trim()
    : '';

  if (db.engine === 'postgres' && uuidIds.length > 0) {
    const params = [uuidIds];
    let inner = 'product_id = pid.id';
    let p = 2;
    if (warehouseUuid) {
      params.push(warehouseUuid);
      inner += ` AND warehouse_id = $${p++}::uuid`;
    }
    if (referenceType) {
      params.push(referenceType);
      inner += ` AND reference_type = $${p++}`;
    }
    const from = String(dateFrom || '').trim();
    const to = String(dateTo || '').trim();
    if (from) {
      params.push(`${from}T00:00:00`);
      inner += ` AND created_at >= $${p++}::timestamptz`;
    }
    if (to) {
      params.push(to);
      inner += ` AND created_at < ($${p++}::date + INTERVAL '1 day')`;
    }
    if (adjustmentsOnly) {
      inner += ` AND COALESCE(reference_type, '') <> 'adjustment_void'
        AND COALESCE(notes, '') NOT LIKE '%[ANULADO]%'
        AND (
          reference_number ~* '^AJ-'
          OR LOWER(COALESCE(reference_type, '')) IN (
            'adjustment', 'correction', 'damage', 'initial', 'loss', 'expired',
            'internal_use', 'sample', 'donation'
          )
        )`;
    }
    params.push(lim);
    const limitRef = `$${p}`;
    const result = await db.query(
      `SELECT sm.id, sm.product_id, sm.warehouse_id, sm.movement_type,
              sm.quantity, sm.unit_cost, sm.reference_type, sm.reference_id,
              sm.reference_number, sm.notes, sm.created_by, sm.created_at
       FROM unnest($1::uuid[]) AS pid(id)
       JOIN LATERAL (
         SELECT id, product_id, warehouse_id, movement_type,
                quantity, unit_cost, reference_type, reference_id,
                reference_number, notes, created_by, created_at
         FROM stock_movements
         WHERE ${inner}
         ORDER BY created_at DESC
         LIMIT ${limitRef}
       ) sm ON true
       ORDER BY sm.created_at DESC
       LIMIT ${limitRef}`,
      params,
    );
    return result.rows || [];
  }

  let query = `SELECT sm.id, sm.product_id, sm.warehouse_id, sm.movement_type,
      sm.quantity, sm.unit_cost, sm.reference_type, sm.reference_id,
      sm.reference_number, sm.notes, sm.created_by, sm.created_at
      FROM stock_movements sm
      WHERE 1=1`;
  const params = [];
  let idx = 1;
  const filterIds = uuidIds.length > 0 ? uuidIds : (ids || []).map((id) => String(id || '').trim()).filter(Boolean);
  if (filterIds.length > 0) {
    query += ` AND sm.product_id IN (${filterIds.map(() => `$${idx++}`).join(', ')})`;
    params.push(...filterIds);
  }
  if (warehouseId) {
    query += ` AND sm.warehouse_id = $${idx++}`;
    params.push(warehouseId);
  }
  if (referenceType) {
    query += ` AND sm.reference_type = $${idx++}`;
    params.push(referenceType);
  }
  const from = String(dateFrom || '').trim();
  const to = String(dateTo || '').trim();
  if (from) {
    query += ` AND sm.created_at >= $${idx++}::timestamptz`;
    params.push(`${from}T00:00:00`);
  }
  if (to) {
    query += ` AND sm.created_at < ($${idx++}::date + INTERVAL '1 day')`;
    params.push(to);
  }
  if (adjustmentsOnly) {
    query += ` AND COALESCE(sm.reference_type, '') <> 'adjustment_void'
      AND COALESCE(sm.notes, '') NOT LIKE '%[ANULADO]%'
      AND (
        sm.reference_number ~* '^AJ-'
        OR LOWER(COALESCE(sm.reference_type, '')) IN (
          'adjustment', 'correction', 'damage', 'initial', 'loss', 'expired',
          'internal_use', 'sample', 'donation'
        )
      )`;
  }
  const off = Math.max(parseInt(String(offset || ''), 10) || 0, 0);
  query += ` ORDER BY sm.created_at DESC LIMIT $${idx++} OFFSET $${idx++}`;
  params.push(lim, off);
  const result = await db.query(query, params);
  return result.rows || [];
}

function mapStockMovementRow(row) {
  const createdBy = String(row.created_by || '').trim();
  const createdByName = String(row.created_by_name || '').trim();
  const createdByEmail = String(row.created_by_email || '').trim();
  let userLabel = createdByName;
  if (!userLabel && createdByEmail) userLabel = createdByEmail;
  if (!userLabel && createdBy && !/^[0-9a-f-]{36}$/i.test(createdBy)) {
    userLabel = createdBy;
  }
  return {
    ...row,
    branch_id: row.warehouse_id,
    branch_name: row.branch_name || null,
    branch_code: row.branch_code || null,
    created_by_name: userLabel || null,
  };
}

async function resolveSequenceScopeForRequest(client, documentType, branchId) {
  const cfg = resolveSequenceConfig(documentType);
  if (!cfg.perBranch) return {};
  const bid = String(branchId || '').trim();
  if (!bid) {
    throw new Error('branchId é obrigatório para numeração por filial');
  }
  const { resolveBranchRow } = require('../lib/branchIdMatch');
  const row = await resolveBranchRow(client, bid);
  if (!row?.id) {
    throw new Error(`Filial não encontrada: ${bid}`);
  }
  return {
    branchId: String(row.id),
    branchCode: normalizeBranchCode(row.code),
  };
}

async function ensureFreightExpenseAccount(client) {
  const existing = await client.query(
    `SELECT id FROM chart_of_accounts WHERE code = '752' AND is_active = true LIMIT 1`
  );

  if (existing.rows.length > 0) return;

  const parentResult = await client.query(
    `SELECT id FROM chart_of_accounts WHERE code = '75' AND is_active = true LIMIT 1`
  );

  if (parentResult.rows.length === 0) {
    throw new Error('Conta 75 não encontrada para lançar frete');
  }

  await client.query(
    `INSERT INTO chart_of_accounts
     (id, code, name, account_type, account_nature, parent_id, level, is_header, is_active, opening_balance, current_balance)
     VALUES ($1, '752', 'Fornecimentos e serviços de terceiros', 'expense', 'debit', $2, 2, false, true, 0, 0)
     ON CONFLICT (code) DO NOTHING`,
    [randomUUID(), parentResult.rows[0].id]
  );
}

const PARENT_STOCK_MOVEMENT_REFS = new Set([
  'purchase',
  'transfer',
  'transfer_in',
  'transfer_out',
  'sale',
  'opening',
  'opening_balance',
]);

async function stockAdjustmentWarehouseId(documentId) {
  const doc = await db.query(
    `SELECT warehouse_id FROM stock_movements
     WHERE reference_id = $1 AND COALESCE(reference_type, '') != 'adjustment_void'
     ORDER BY created_at
     LIMIT 1`,
    [documentId],
  );
  return doc.rows[0]?.warehouse_id || null;
}

module.exports = function(broadcastTable) {
  const router = express.Router();
  router.use(attachUserBranchScope);

  // ==================== STOCK MOVEMENTS ====================
  router.get('/stock-movements', async (req, res) => {
    try {
      const { productId, sku, referenceType, limit, dateFrom, dateTo, adjustmentsOnly } = req.query;
      const warehouseId = resolveWarehouseId(req, req.query.warehouseId);
      if (warehouseId === undefined) {
        return res.json([]);
      }
      const { resolveProductIdsForMovementSku, expandProductIdVariants } = require('../lib/productSkuResolve');
      const skuTrim = String(sku || '').trim();
      const ids = skuTrim
        ? await resolveProductIdsForMovementSku(db, skuTrim, productId)
        : expandProductIdVariants([productId]);
      if ((skuTrim || productId) && ids.length === 0) {
        return res.json([]);
      }

      const onlyAdj = String(adjustmentsOnly || '').toLowerCase();
      const rows = await selectLatestStockMovements(db, {
        ids,
        warehouseId,
        referenceType,
        dateFrom,
        dateTo,
        adjustmentsOnly: onlyAdj === '1' || onlyAdj === 'true' || onlyAdj === 'yes',
        limit,
        offset: req.query.offset,
      });
      if (rows.length === 0) {
        return res.json([]);
      }
      const productIds = [...new Set(rows.map((r) => String(r.product_id || '')).filter(Boolean))];
      const warehouseIds = [...new Set(rows.map((r) => String(r.warehouse_id || '')).filter(Boolean))];
      const userIds = [...new Set(
        rows
          .map((r) => String(r.created_by || '').trim())
          .filter((id) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)),
      )];
      const [productsRes, branchesRes, usersRes] = await Promise.all([
        productIds.length
          ? db.query(
              `SELECT id, name, sku FROM products WHERE id IN (${productIds.map((_, i) => `$${i + 1}`).join(', ')})`,
              productIds,
            )
          : Promise.resolve({ rows: [] }),
        warehouseIds.length
          ? db.query(
              `SELECT id, name, code FROM branches WHERE id IN (${warehouseIds.map((_, i) => `$${i + 1}`).join(', ')})`,
              warehouseIds,
            )
          : Promise.resolve({ rows: [] }),
        userIds.length
          ? db.query(
              `SELECT id, name, email FROM users WHERE id IN (${userIds.map((_, i) => `$${i + 1}`).join(', ')})`,
              userIds,
            ).catch((err) => {
              console.warn('[STOCK MOVEMENTS] user name lookup failed:', err.message);
              return { rows: [] };
            })
          : Promise.resolve({ rows: [] }),
      ]);
      const productById = new Map((productsRes.rows || []).map((p) => [String(p.id), p]));
      const branchById = new Map((branchesRes.rows || []).map((b) => [String(b.id), b]));
      const userById = new Map((usersRes.rows || []).map((u) => [String(u.id), u]));
      res.json(rows.map((row) => {
        const product = productById.get(String(row.product_id)) || {};
        const branch = branchById.get(String(row.warehouse_id)) || {};
        const user = userById.get(String(row.created_by || '').trim()) || {};
        return mapStockMovementRow({
          ...row,
          product_name: product.name || '',
          sku: product.sku || skuTrim,
          branch_name: branch.name || '',
          branch_code: branch.code || '',
          created_by_name: user.name || '',
          created_by_email: user.email || '',
        });
      }));
    } catch (error) {
      console.error('[STOCK MOVEMENTS]', error);
      res.status(500).json({ error: 'Failed to fetch stock movements' });
    }
  });

  router.post('/stock-movements', requirePermission('inventory_adjust'), async (req, res) => {
    const referenceType = String(
      req.body?.referenceType ?? req.body?.reference_type ?? 'adjustment',
    ).trim().toLowerCase();
    if (PARENT_STOCK_MOVEMENT_REFS.has(referenceType)) {
      return res.status(400).json({
        error: 'referenceType não permitido neste endpoint. Use um tipo de ajuste.',
      });
    }
    applyWriteBranchOverride(req, req.body, ['warehouseId', 'warehouse_id'], 'STOCK MOVEMENT');
    const client = await db.pool.connect();
    try {
      await client.query('BEGIN');
      const movementType = normalizeStandaloneMovementType(req.body);
      const actorId = req.user?.id || null;
      const movement = await recordStockMovement(client, {
        ...req.body,
        movementType,
        referenceType,
        createdBy: actorId,
      });
      await require('../lib/standaloneStockJournal').postStandaloneStockJournal(client, movement, {
        ...req.body,
        referenceType,
        createdBy: actorId,
      });
      await client.query('COMMIT');
      await broadcastTable('products');
      res.status(201).json(movement);
    } catch (error) {
      await client.query('ROLLBACK');
      res.status(500).json({ error: error.message || 'Failed to record stock movement' });
    } finally {
      client.release();
    }
  });

  /** Stock adjust entry/exit: movements + weighted cost (IN) + journal — single atomic transaction. */
  router.post('/stock-adjustment', requirePermission('inventory_adjust'), async (req, res) => {
    applyWriteBranchOverride(req, req.body, ['warehouseId', 'warehouse_id'], 'STOCK ADJUSTMENT');
    const client = await db.pool.connect();
    try {
      await client.query('BEGIN');
      const result = await processStockAdjustment(client, {
        direction: req.body.direction,
        warehouseId: req.body.warehouseId ?? req.body.warehouse_id,
        referenceNumber: req.body.referenceNumber ?? req.body.reference_number,
        referenceType: req.body.referenceType ?? req.body.reference_type ?? req.body.reason,
        entryDate: req.body.entryDate ?? req.body.entry_date ?? req.body.date ?? req.body.adjustmentDate ?? req.body.adjustment_date,
        notes: req.body.notes,
        createdBy: req.user?.id,
        clientRequestId: req.body.clientRequestId ?? req.body.client_request_id,
        lines: req.body.lines,
        landingCosts: req.body.landingCosts ?? req.body.landing_costs,
        freightSourceAccount: req.body.freightSourceAccount ?? req.body.freight_source_account,
        freightSourceName: req.body.freightSourceName ?? req.body.freight_source_name,
        supplierId: req.body.supplierId ?? req.body.supplier_id,
        supplierName: req.body.supplierName ?? req.body.supplier_name,
      });
      await client.query('COMMIT');
      // Respond first — broadcasts must not block Adjust In Save over Tailscale.
      res.status(201).json(result);
      setImmediate(() => {
        try {
          require('../lib/inventoryGridServerCache').invalidateInventoryGridResultCache();
        } catch (_) { /* ignore */ }
        try {
          broadcastTable('products');
          // CoA listens to journal_entries; avoid a second full CoA pull on every Adjust In.
          broadcastTable('journal_entries');
        } catch (_) { /* ignore */ }
      });
      return;
    } catch (error) {
      await client.query('ROLLBACK');
      if (error?.code === 'STOCK_ADJUSTMENT_REQUEST_CONFLICT') {
        try {
          const clientRequestId = req.body?.clientRequestId || req.body?.client_request_id;
          const existing = clientRequestId
            ? await lookupStockAdjustmentRequest(db, clientRequestId)
            : null;
          if (existing) return res.status(201).json(existing);
        } catch (_) { /* replay the original error below */ }
      }
      const msg = error.message || 'Failed to process stock adjustment';
      const status = stockAdjustmentErrorStatus(error, msg);
      res.status(status).json({ error: msg });
    } finally {
      client.release();
    }
  });

  /** Void (delete) a stock adjustment document — reverses stock and journal. */
  router.delete('/stock-adjustment/:documentId', requirePermission('inventory_adjust'), async (req, res) => {
    const warehouseId = await stockAdjustmentWarehouseId(req.params.documentId);
    if (warehouseId && isForeignBranch(req.branchScope, warehouseId)) {
      return res.status(403).json({ error: 'Não pode alterar stock de outra filial' });
    }
    const client = await db.pool.connect();
    try {
      await client.query('BEGIN');
      const result = await voidStockAdjustment(client, {
        documentId: req.params.documentId,
        voidedBy: req.user?.id,
        reason: req.body?.reason,
      });
      await client.query('COMMIT');
      try {
        require('../lib/inventoryGridServerCache').invalidateInventoryGridResultCache();
      } catch (_) { /* ignore */ }
      await broadcastTable('products');
      await broadcastTable('journal_entries');
      res.json(result);
    } catch (error) {
      await client.query('ROLLBACK');
      const msg = error.message || 'Failed to void stock adjustment';
      const status = /não encontrado|já foi anulado|insuficiente|Período|obrigatório/i.test(msg) ? 400 : 500;
      res.status(status).json({ error: msg });
    } finally {
      client.release();
    }
  });

  /** Edit a stock adjustment — void original and post replacement. */
  router.put('/stock-adjustment/:documentId', requirePermission('inventory_adjust'), async (req, res) => {
    const warehouseId = await stockAdjustmentWarehouseId(req.params.documentId);
    if (warehouseId && isForeignBranch(req.branchScope, warehouseId)) {
      return res.status(403).json({ error: 'Não pode alterar stock de outra filial' });
    }
    applyWriteBranchOverride(req, req.body, ['warehouseId', 'warehouse_id'], 'STOCK ADJUSTMENT');
    const client = await db.pool.connect();
    try {
      await client.query('BEGIN');
      const result = await replaceStockAdjustment(client, {
        documentId: req.params.documentId,
        direction: req.body.direction,
        warehouseId: req.body.warehouseId ?? req.body.warehouse_id,
        referenceNumber: req.body.referenceNumber ?? req.body.reference_number,
        referenceType: req.body.referenceType ?? req.body.reference_type ?? req.body.reason,
        entryDate: req.body.entryDate ?? req.body.entry_date ?? req.body.date ?? req.body.adjustmentDate ?? req.body.adjustment_date,
        notes: req.body.notes,
        createdBy: req.user?.id,
        lines: req.body.lines,
        landingCosts: req.body.landingCosts ?? req.body.landing_costs,
        freightSourceAccount: req.body.freightSourceAccount ?? req.body.freight_source_account,
        freightSourceName: req.body.freightSourceName ?? req.body.freight_source_name,
        supplierId: req.body.supplierId ?? req.body.supplier_id,
        supplierName: req.body.supplierName ?? req.body.supplier_name,
        voidReason: req.body.voidReason,
      });
      await client.query('COMMIT');
      try {
        require('../lib/inventoryGridServerCache').invalidateInventoryGridResultCache();
      } catch (_) { /* ignore */ }
      await broadcastTable('products');
      await broadcastTable('chart_of_accounts');
      await broadcastTable('journal_entries');
      res.json(result);
    } catch (error) {
      await client.query('ROLLBACK');
      const msg = error.message || 'Failed to update stock adjustment';
      const status = stockAdjustmentErrorStatus(error, msg, { edit: true });
      res.status(status).json({ error: msg });
    } finally {
      client.release();
    }
  });

  // ==================== OPEN ITEMS ====================
  router.get('/open-items', async (req, res) => {
    try {
      const { entityType, entityId, status, branchId } = req.query;
      if (!entityType || entityType === 'customer') {
        try {
          const { backfillMissingDebitNoteOpenItems } = require('../customerBalanceRepair');
          await backfillMissingDebitNoteOpenItems();
        } catch (repairErr) {
          console.warn('[TX] debit note receivables:', repairErr.message);
        }
      }
      let query = `
        SELECT oi.*,
          CASE
            WHEN oi.entity_type = 'supplier' THEN s.name
            WHEN oi.entity_type = 'customer' THEN c.name
            ELSE NULL
          END AS entity_name
        FROM open_items oi
        LEFT JOIN suppliers s ON oi.entity_type = 'supplier' AND s.id = oi.entity_id
        LEFT JOIN clients c ON oi.entity_type = 'customer' AND c.id = oi.entity_id
        WHERE 1=1`;
      const params = [];
      let idx = 1;
      if (entityType) { query += ` AND oi.entity_type = $${idx++}`; params.push(entityType); }
      if (entityId) { query += ` AND oi.entity_id = $${idx++}`; params.push(entityId); }
      if (branchId) { query += ` AND oi.branch_id = $${idx++}`; params.push(branchId); }
      if (status) { query += ` AND oi.status = $${idx++}`; params.push(status); }
      else { query += ` AND oi.status != 'cleared'`; }
      query += ' ORDER BY oi.document_date ASC';
      const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 2000, 1), 20000);
      query += ` LIMIT $${idx++}`;
      params.push(limit);
      const result = await db.query(query, params);
      res.json(result.rows);
    } catch (error) {
      res.status(500).json({ error: 'Failed to fetch open items' });
    }
  });

  router.post('/open-items', requirePermission('accounting_create', 'accounting_journal', 'purchase_create'), async (req, res) => {
    const client = await db.pool.connect();
    try {
      await client.query('BEGIN');
      const item = await createOpenItem(client, req.body);
      await client.query('COMMIT');
      res.status(201).json(item);
    } catch (error) {
      await client.query('ROLLBACK');
      res.status(500).json({ error: error.message || 'Failed to create open item' });
    } finally {
      client.release();
    }
  });

  // ==================== DOCUMENT LINKS ====================
  router.get('/document-links', async (req, res) => {
    try {
      const { sourceType, sourceId, targetType, targetId } = req.query;
      let query = 'SELECT * FROM document_links WHERE 1=1';
      const params = [];
      let idx = 1;
      if (sourceType && sourceId) {
        query += ` AND ((source_type = $${idx} AND source_id = $${idx + 1}) OR (target_type = $${idx} AND target_id = $${idx + 1}))`;
        params.push(sourceType, sourceId);
        idx += 2;
      }
      if (targetType && targetId) {
        query += ` AND target_type = $${idx++} AND target_id = $${idx++}`;
        params.push(targetType, targetId);
      }
      query += ' ORDER BY created_at ASC';
      const result = await db.query(query, params);
      res.json(result.rows);
    } catch (error) {
      res.status(500).json({ error: 'Failed to fetch document links' });
    }
  });

  router.post('/document-links', requirePermission('accounting_create', 'purchase_create', 'invoice_create'), async (req, res) => {
    const client = await db.pool.connect();
    try {
      await client.query('BEGIN');
      const { sourceType, sourceId, sourceNumber, targetType, targetId, targetNumber } = req.body;
      const linkId = await linkDocuments(client, sourceType, sourceId, sourceNumber, targetType, targetId, targetNumber);
      await client.query('COMMIT');
      res.status(201).json({ success: true, id: linkId });
    } catch (error) {
      await client.query('ROLLBACK');
      res.status(500).json({ error: error.message || 'Failed to link documents' });
    } finally {
      client.release();
    }
  });

  // Preview next business number (does not consume sequence)
  router.get('/next-number/:documentType', async (req, res) => {
    const { documentType } = req.params;
    if (!SEQUENCE_DOCUMENT_TYPES.has(documentType)) {
      return res.status(400).json({ error: `Invalid document type: ${documentType}` });
    }
    const { prefix } = resolveSequenceConfig(documentType);
    const client = await db.pool.connect();
    try {
      const scope = await resolveSequenceScopeForRequest(client, documentType, req.query.branchId);
      const documentNumber = await peekSequenceNumber(client, documentType, prefix, scope);
      res.json({ documentNumber, documentType, branchId: scope.branchId || null });
    } catch (error) {
      console.error('[TX API] peek number:', error);
      res.status(error.message?.includes('obrigatório') || error.message?.includes('encontrada') ? 400 : 500)
        .json({ error: error.message || 'Failed to preview document number' });
    } finally {
      client.release();
    }
  });

  // Allocate next business number atomically (consumes sequence)
  router.post('/allocate-number', requirePermission(
    'accounting_create',
    'accounting_journal',
    'purchase_create',
    'invoice_create',
  ), async (req, res) => {
    const documentType = String(req.body?.documentType || '').trim();
    if (!SEQUENCE_DOCUMENT_TYPES.has(documentType)) {
      return res.status(400).json({ error: `Invalid document type: ${documentType}` });
    }
    const { prefix } = resolveSequenceConfig(documentType);
    const client = await db.pool.connect();
    try {
      const scope = await resolveSequenceScopeForRequest(client, documentType, req.body?.branchId);
      await client.query('BEGIN');
      const documentNumber = await generateSequenceNumber(client, documentType, prefix, scope);
      await client.query('COMMIT');
      res.status(201).json({ documentNumber, documentType, branchId: scope.branchId || null });
    } catch (error) {
      await client.query('ROLLBACK');
      console.error('[TX API] allocate number:', error);
      const status = error.message?.includes('obrigatório') || error.message?.includes('encontrada') ? 400 : 500;
      res.status(status).json({ error: error.message || 'Failed to allocate document number' });
    } finally {
      client.release();
    }
  });

  // ==================== GENERIC TRANSACTION PROCESSOR ====================
  router.post('/process', requirePermission(
    'accounting_create',
    'accounting_journal',
    'purchase_create',
    'purchase_receive',
    'inventory_adjust',
  ), async (req, res) => {
    applyTransactionBodyScope(req, req.body, 'TX PROCESS');
    const client = await db.pool.connect();
    try {
      const txType = String(req.body?.transactionType || '').toLowerCase();
      await assertCanProcessTransaction(req, req.body);
      if (txType !== 'purchase_invoice') {
        const postingDate = toISODateOnly(
          req.body.date || req.body.entryDate || req.body.entry_date,
        );
        assertCanUsePostingDate(req.user, postingDate || undefined);
      }

      await client.query('BEGIN');
      const body = { ...(req.body || {}) };
      if (req.user?.id) {
        body.userId = req.user.id;
        body.userName = req.user.name || req.user.username || body.userName;
        if (body.createdBy) body.createdBy = req.user.id;
      }
      body.canAuthorizeNewReceipt = userHasPermission(
        req.user?.role,
        req.user?.permissionOverrides,
        'purchase_receive',
      );
      const result = await processTransactionBody(client, body);
      await client.query('COMMIT');

      if (result.alreadyProcessed) {
        return res.status(200).json(result);
      }

      if (req.body.transactionType === 'purchase_invoice' && req.body.documentId) {
        try {
          const { enqueuePurchaseInvoiceCreated } = require('../sync/outbox');
          await enqueuePurchaseInvoiceCreated(
            null,
            req.body.documentId,
            req.body.branchId,
            result.stockMovementIds
          );
        } catch (syncErr) {
          console.warn('[TX API] purchase sync enqueue skipped:', syncErr.message);
        }
        const warehouseId =
          req.body.stockEntries?.[0]?.warehouseId
          || req.body.branchId;
        if (warehouseId && result.stockMovementIds?.length > 0) {
          try {
            const { ensureFilialProductsForWarehouse } = require('../lib/filialStockRepair');
            await ensureFilialProductsForWarehouse(warehouseId, client);
          } catch (filialErr) {
            console.warn('[TX API] filial stock repair after purchase:', filialErr.message);
          }
        }
      }

      await broadcastTable('products');
      if (result.journalEntryId) {
        await broadcastTable('journal_entries');
      }
      return res.status(201).json(result);
    } catch (error) {
      try { await client.query('ROLLBACK'); } catch (_) { /* no open transaction (e.g. backdate denied before BEGIN) */ }
      console.error('[TX API ERROR]', error.message);
      console.error('[TX API ERROR STACK]', error.stack);
      console.error('[TX API ERROR PAYLOAD]', JSON.stringify({
        transactionType: req.body.transactionType,
        documentNumber: req.body.documentNumber,
        branchId: req.body.branchId,
        userId: req.body.userId,
        stockEntriesCount: req.body.stockEntries?.length,
        journalLinesCount: req.body.journalLines?.length,
        journalLines: req.body.journalLines?.map(l => ({ code: l.accountCode, d: l.debit, c: l.credit })),
      }, null, 2));
      const friendly = isUniqueSkuBranchError(error)
        ? 'Já existe um produto com este código (SKU) nesta filial. Seleccione-o na lista da fatura em vez de criar um duplicado.'
        : (error.message || 'Transaction failed');
      const status = isUniqueSkuBranchError(error)
        ? 409
        : (error.status === 403 || error.code === 'BACKDATE_DENIED' || error.code === 'EDIT_HISTORICAL_DENIED' || error.code === 'TX_TYPE_DENIED')
          ? 403
          : 500;
      return res.status(status).json({
        success: false,
        error: friendly,
        errors: [friendly],
        code: error.code || undefined,
        stockMovementIds: [],
        documentLinkIds: [],
      });
    } finally {
      client.release();
    }
  });

  return router;
};
