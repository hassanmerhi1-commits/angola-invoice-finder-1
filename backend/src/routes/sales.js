// Sales API routes — ALL writes through Transaction Engine
const express = require('express');
const db = require('../db');
const { processSale } = require('../transactionEngine');
const { peekSequenceNumber, isSequenceUnavailableError, DOCUMENT_SEQUENCE_UNAVAILABLE } = require('../accounting');
const { enqueueSaleCreated } = require('../sync/outbox');
const { signSaleInvoice } = require('../agt/signSale');
const { logFiscalEventFromReq } = require('../lib/fiscalAudit');
const { dateRangeSql } = require('../lib/dateRangeFilter');
const { loadMovementUnitCosts, stampMovementUnitCost, fillMissingHistoricalCosts } = require('../lib/saleLineCost');
const { requireAuth } = require('../middleware/requireAuth');
const { requirePermission } = require('../middleware/requirePermission');
const {
  attachUserBranchScope,
  resolveListBranchId,
  resolveWriteBranchId,
  isForeignBranch,
} = require('../middleware/branchScope');

function isRealSaftHash(hash) {
  const value = String(hash || '').trim();
  return value.length >= 4 && value !== '0' && value !== '----';
}

function isPaymentMethodConstraintError(err) {
  const msg = String(err?.message || err || '');
  return /sales_payment_method_check|payment_method_check|violates check constraint.*payment_method/i.test(msg);
}

async function attachSalePayments(database, sales) {
  if (!sales?.length) return;
  const ids = sales.map((sale) => sale.id).filter(Boolean);
  if (!ids.length) return;
  let rows = [];
  try {
    if (database.engine === 'postgres') {
      const result = await database.query(
        `SELECT sale_id, method, amount
         FROM sale_payments
         WHERE sale_id = ANY($1::uuid[])
         ORDER BY created_at ASC, id ASC`,
        [ids.map(String)],
      );
      rows = result.rows || [];
    } else {
      const result = await database.query(
        `SELECT sale_id, method, amount
         FROM sale_payments
         WHERE sale_id IN (${ids.map((_, i) => `$${i + 1}`).join(', ')})
         ORDER BY created_at ASC, id ASC`,
        ids,
      );
      rows = result.rows || [];
    }
  } catch (err) {
    if (/no such table|does not exist|42P01/i.test(String(err.message || ''))) {
      for (const sale of sales) sale.payments = [];
      return;
    }
    throw err;
  }
  const bySale = new Map();
  for (const row of rows) {
    const key = String(row.sale_id);
    if (!bySale.has(key)) bySale.set(key, []);
    bySale.get(key).push({
      method: String(row.method || '').trim().toLowerCase(),
      amount: Number(row.amount) || 0,
    });
  }
  for (const sale of sales) {
    sale.payments = bySale.get(String(sale.id)) || [];
  }
}

/** ALTER TABLE sales locks every till; do it once per process, not per credit sale. */
let creditSchemaReady = null;
function ensureCreditSaleSchemaOnce() {
  if (!creditSchemaReady) {
    creditSchemaReady = (async () => {
      const { ensureSalesCreditPaymentMethod, ensureSalesClientIdColumn } = require('../lib/ensurePhaseSchema');
      const { salesAllowsCreditPayment } = require('../lib/schemaChecks');
      if (!(await salesAllowsCreditPayment(db))) {
        await ensureSalesCreditPaymentMethod(db);
      }
      await ensureSalesClientIdColumn(db);
    })().catch((err) => {
      creditSchemaReady = null;
      console.warn('[SALES] credit schema check:', err.message);
    });
  }
  return creditSchemaReady;
}

async function repairCreditPaymentSchema() {
  const { ensureSalesCreditPaymentMethod } = require('../lib/ensurePhaseSchema');
  const { salesAllowsCreditPayment } = require('../lib/schemaChecks');
  await ensureSalesCreditPaymentMethod(db);
  return salesAllowsCreditPayment(db);
}

async function commitSaleCreation(client, sale, body) {
  const idemKey = body.clientRequestId || body.idempotencyKey || `sale:${sale.id}`;
  if (body.clientRequestId || body.idempotencyKey) {
    await client.query(
      `UPDATE sales SET client_request_id = $1 WHERE id = $2`,
      [idemKey, sale.id],
    );
  }
  // Thermal print often happens on the POS before the outbox reaches the city —
  // honour an already-printed flag so checklist "to print" stays empty.
  if (body.printedAt || body.alreadyPrinted || body.printed_at) {
    await client.query(
      `UPDATE sales SET printed_at = COALESCE(printed_at, CURRENT_TIMESTAMP) WHERE id = $1`,
      [sale.id],
    );
    sale.printed_at = sale.printed_at || new Date().toISOString();
    sale.printedAt = sale.printedAt || sale.printed_at;
  }
  // Outbox must not abort a completed sale transaction.
  const { runOptionalInSavepoint } = require('../lib/pgSavepoint');
  await runOptionalInSavepoint(client, 'sale_outbox', async () => {
    await enqueueSaleCreated(client, sale.id, body.branchId, idemKey);
  }, (e) => {
    console.warn('[SALES] outbox enqueue skipped:', e.message);
  });
  await client.query('COMMIT');
  return sale;
}

module.exports = function(broadcastTable) {
  const router = express.Router();

  router.use(attachUserBranchScope);

  // READ — default capped list; items loaded in one IN() query (no N+1).
  router.get('/', async (req, res) => {
    try {
      const { parseListPagination, parseTruthyQuery } = require('../lib/listPagination');
      const { branchId, dateFrom, dateTo } = req.query;
      const light = parseTruthyQuery(req.query.light);
      const from = String(dateFrom || '').trim().slice(0, 10);
      const to = String(dateTo || '').trim().slice(0, 10);
      const dated = !!(from && to);
      const csvTokens = (raw) => String(raw || '')
        .split(',')
        .map((s) => String(s || '').trim())
        .filter(Boolean)
        .slice(0, 80);
      const requestIds = csvTokens(req.query.clientRequestIds);
      const invoiceNumbers = csvTokens(req.query.invoiceNumbers);
      const extraIds = csvTokens(req.query.ids);
      const { limit, offset } = parseListPagination(req, {
        defaultLimit: 200,
        maxLimit: dated ? 10000 : 2000,
      });
      const scopedBranchId = resolveListBranchId(req, branchId);
      if (scopedBranchId === undefined) {
        return res.json([]);
      }
      let query = 'SELECT * FROM sales WHERE 1=1';
      const params = [];
      if (scopedBranchId) {
        params.push(scopedBranchId);
        query += ` AND branch_id = $${params.length}`;
      }
      query += dateRangeSql(db, 'created_at', params, from, to);
      query += ` ORDER BY created_at DESC LIMIT $${params.length + 1} OFFSET $${params.length + 2}`;
      params.push(limit, offset);
      const result = await db.query(query, params);
      const sales = result.rows || [];
      const mergeExtra = (rows) => {
        const seen = new Set(sales.map((s) => String(s.id)));
        for (const row of rows || []) {
          if (isForeignBranch(req.branchScope, row.branch_id)) continue;
          if (!seen.has(String(row.id))) {
            seen.add(String(row.id));
            sales.push(row);
          }
        }
      };
      // Explicit lookups match /search: no date and no branch. Changing the
      // Invoices date picker must not hide a sale global search already found.
      const loadExtra = async (label, run) => {
        try {
          const extra = await run();
          mergeExtra(extra.rows);
        } catch (extraErr) {
          // A lookup for pending till copies must not fail the whole list.
          // When it did, the till threw away the city sales and showed only
          // its own pending copies.
          console.warn(`[SALES] extra ${label} lookup skipped:`, extraErr.message);
        }
      };
      if (requestIds.length) {
        await loadExtra('clientRequestIds', () => {
          if (db.engine !== 'postgres') {
            return db.query(
              `SELECT * FROM sales WHERE client_request_id IN (${requestIds.map(() => '?').join(',')}) OR id IN (${requestIds.map(() => '?').join(',')})`,
              [...requestIds, ...requestIds],
            );
          }
          const extraParams = [requestIds];
          const dateSql = dateRangeSql(db, 'created_at', extraParams, from, to);
          return db.query(
            `SELECT * FROM sales WHERE (client_request_id = ANY($1::text[]) OR id::text = ANY($1::text[]))${dateSql}`,
            extraParams,
          );
        });
      }
      if (extraIds.length) {
        await loadExtra('ids', () => {
          if (db.engine !== 'postgres') {
            return db.query(
              `SELECT * FROM sales WHERE id IN (${extraIds.map(() => '?').join(',')}) OR client_request_id IN (${extraIds.map(() => '?').join(',')})`,
              [...extraIds, ...extraIds],
            );
          }
          const extraParams = [extraIds];
          const dateSql = dateRangeSql(db, 'created_at', extraParams, from, to);
          return db.query(
            `SELECT * FROM sales WHERE (id::text = ANY($1::text[]) OR client_request_id = ANY($1::text[]))${dateSql}`,
            extraParams,
          );
        });
      }
      if (invoiceNumbers.length) {
        await loadExtra('invoiceNumbers', () => {
          if (db.engine === 'postgres') {
            const extraParams = [
              invoiceNumbers.map((n) => n.toUpperCase()),
              invoiceNumbers.map((n) => `%${n}%`),
            ];
            const dateSql = dateRangeSql(db, 'created_at', extraParams, from, to);
            return db.query(
              `SELECT * FROM sales
               WHERE (UPPER(TRIM(invoice_number)) = ANY($1::text[])
                  OR invoice_number ILIKE ANY($2::text[]))
               ${dateSql}`,
              extraParams,
            );
          }
          const clauses = invoiceNumbers
            .map(() => '(UPPER(TRIM(invoice_number)) = UPPER(?) OR invoice_number LIKE ?)')
            .join(' OR ');
          return db.query(
            `SELECT * FROM sales WHERE ${clauses}`,
            invoiceNumbers.flatMap((n) => [n, `%${n}%`]),
          );
        });
      }
      if (sales.length > 0 && !light) {
        const ids = sales.map((s) => s.id);
        // Report periods ask for up to 10k sales — one array bind instead of 10k placeholders.
        const itemsResult = db.engine === 'postgres'
          ? await db.query(
            'SELECT * FROM sale_items WHERE sale_id = ANY($1::uuid[]) ORDER BY sale_id',
            [ids.map(String)],
          )
          : await db.query(
            `SELECT * FROM sale_items WHERE sale_id IN (${ids.map((_, i) => `$${i + 1}`).join(', ')}) ORDER BY sale_id`,
            ids,
          );
        const bySale = new Map();
        for (const item of itemsResult.rows || []) {
          const key = String(item.sale_id);
          if (!bySale.has(key)) bySale.set(key, []);
          bySale.get(key).push(item);
        }
        for (const sale of sales) {
          sale.items = bySale.get(String(sale.id)) || [];
        }
        try {
          const costs = await loadMovementUnitCosts(db, {
            referenceType: 'sale',
            movementType: 'OUT',
            ids,
          });
          for (const sale of sales) stampMovementUnitCost(sale.items, 'sale_id', costs);
          await fillMissingHistoricalCosts(db, sales);
        } catch (costError) {
          console.warn('[SALES] line cost:', costError.message);
        }
      } else {
        // Light list: skip sale_items entirely (COUNT over hundreds of ids was slowing Invoices).
        for (const sale of sales) {
          sale.items = [];
          sale.items_count = 0;
        }
      }
      if (sales.length > 0) {
        await attachSalePayments(db, sales);
      }
      sales.sort((a, b) => {
        const tb = new Date(b.created_at || b.createdAt || 0).getTime();
        const ta = new Date(a.created_at || a.createdAt || 0).getTime();
        const nb = Number.isFinite(tb) ? tb : 0;
        const na = Number.isFinite(ta) ? ta : 0;
        if (nb !== na) return nb - na;
        return String(b.invoice_number || '').localeCompare(String(a.invoice_number || ''), undefined, { numeric: true });
      });
      res.json(sales);
    } catch (error) {
      console.error('[SALES ERROR]', error);
      res.status(500).json({ error: 'Failed to fetch sales' });
    }
  });

  // CREATE: Delegated to Transaction Engine
  // POS cashiers (pos_access) and back-office invoicing (invoice_create) may create sales.
  router.post('/', requirePermission('pos_access', 'invoice_create'), async (req, res) => {
    // A branch-locked user may only sell from their own branch. Correct the
    // branch instead of rejecting: a bad branchId must never be the reason a
    // cashier cannot finish a sale. Head office keeps forceBranchId null and is
    // untouched. processSale reads only saleData.branchId, so this is the single
    // field that decides where the stock movement and journal entry land.
    const writeBranchId = resolveWriteBranchId(req.branchScope, req.body?.branchId);
    if (req.body && writeBranchId && req.body.branchId !== writeBranchId) {
      console.warn(
        `[SALES CREATE] branch corrected user=${String(req.user?.id || '?').slice(0, 8)} `
        + `sent=${String(req.body.branchId || 'none').slice(0, 8)} `
        + `used=${String(writeBranchId).slice(0, 8)}`,
      );
      req.body.branchId = writeBranchId;
    }
    if (req.body) {
      if (req.body.caixaId == null && req.body.caixa_id != null) req.body.caixaId = req.body.caixa_id;
      if (req.body.caixaSessionId == null && req.body.caixa_session_id != null) {
        req.body.caixaSessionId = req.body.caixa_session_id;
      }
    }
    if (req.body && req.branchScope?.forceBranchId && Array.isArray(req.body.items)) {
      const lockedBranch = req.branchScope.forceBranchId;
      for (const item of req.body.items) {
        if (!item || typeof item !== 'object') continue;
        item.warehouseId = lockedBranch;
        item.warehouse_id = lockedBranch;
        item.branchId = lockedBranch;
        item.branch_id = lockedBranch;
      }
    }
    let client = await db.pool.connect();
    const { trackFirstSqlError } = require('../lib/trackFirstSqlError');
    trackFirstSqlError(client);
    let attempt = 0;
    const isCredit = String(req.body?.paymentMethod || req.body?.payment_method || '').toLowerCase() === 'credit';
    if (isCredit && db.engine === 'postgres') {
      await ensureCreditSaleSchemaOnce();
    }
    try {
      for (;;) {
        try {
          await client.query('BEGIN');
          const sale = await processSale(client, req.body);
          const pm = String(req.body?.paymentMethod || req.body?.payment_method || '').toLowerCase();
          console.log(
            `[SALES CREATE] ${sale.invoice_number || sale.invoiceNumber || '?'} `
            + `payment=${pm || 'cash'} type=${sale.invoice_type || sale.invoiceType || '?'} `
            + `client=${String(req.body?.clientId || req.body?.client_id || '').slice(0, 8) || 'none'} `
            + `paid=${req.body?.amountPaid ?? req.body?.amount_paid ?? '?'}`,
          );
          await commitSaleCreation(client, sale, req.body);
          // Sign after commit so PKCS#12 I/O cannot abort the sale. Wait for the
          // hash before answering POS — print is blocked until this is on the sale.
          let saftHash = sale.saft_hash || sale.saftHash || null;
          if (!sale.duplicate && !isRealSaftHash(saftHash)) {
            try {
              const signed = await signSaleInvoice(sale.id);
              saftHash = signed?.shortHash || saftHash;
            } catch (e) {
              console.warn('[AGT SIGN]', e.message);
            }
          }
          sale.saft_hash = saftHash || sale.saft_hash || null;
          sale.saftHash = saftHash || sale.saftHash || null;
          setImmediate(() => {
            const { enqueueWebhookEvent } = require('../lib/webhooks');
            enqueueWebhookEvent('sale.created', {
              id: sale.id,
              invoiceNumber: sale.invoice_number || sale.invoiceNumber,
              total: sale.total,
              branchId: sale.branch_id || sale.branchId || req.body.branchId,
              paymentMethod: sale.payment_method || sale.paymentMethod || req.body.paymentMethod,
            }).catch((e) => console.warn('[WEBHOOKS] sale.created:', e.message));
          });
          await broadcastTable('sales');
          await broadcastTable('products');
          if (isCredit) {
            await broadcastTable('open_items');
            await broadcastTable('clients');
            await broadcastTable('journal_entries');
          }
          return res.status(201).json({
            ...sale,
            items: req.body.items,
            saft_hash: saftHash,
            saftHash,
            atcud: sale.atcud || '0',
            duplicate: !!sale.duplicate,
            unsigned: !isRealSaftHash(saftHash),
          });
        } catch (error) {
          try { await client.query('ROLLBACK'); } catch (_) { /* ignore */ }
          if (error?.code === 'SALE_CLIENT_REQUEST_CONFLICT') {
            const clientReqId = req.body?.clientRequestId
              || req.body?.client_request_id
              || req.body?.idempotencyKey
              || null;
            if (clientReqId) {
              const existing = await client.query(
                'SELECT * FROM sales WHERE client_request_id = $1 LIMIT 1',
                [clientReqId],
              );
              const row = existing.rows[0];
              if (row) {
                await attachSalePayments(db, [row]);
                const saftHash = row.saft_hash || null;
                return res.status(201).json({
                  id: row.id,
                  invoice_number: row.invoice_number,
                  invoice_type: row.invoice_type,
                  total: parseFloat(row.total),
                  status: row.status,
                  payment_method: row.payment_method,
                  amount_paid: row.amount_paid,
                  change: row.change,
                  payments: row.payments || [],
                  created_at: row.created_at,
                  saft_hash: saftHash,
                  saftHash,
                  atcud: row.atcud || '0',
                  duplicate: true,
                  items: req.body.items,
                  unsigned: !isRealSaftHash(saftHash),
                });
              }
            }
          }
          if (attempt === 0 && isCredit && isPaymentMethodConstraintError(error)) {
            console.warn('[SALES] credit constraint hit — auto-repairing schema and retrying once');
            const repaired = await repairCreditPaymentSchema();
            if (!repaired) throw error;
            attempt += 1;
            // Fresh client after schema repair — previous may be poisoned.
            try { client.release(); } catch (_) { /* ignore */ }
            client = await db.pool.connect();
            trackFirstSqlError(client);
            continue;
          }
          throw error;
        }
      }
    } catch (error) {
      const first = typeof client.getFirstSqlError === 'function' ? client.getFirstSqlError() : null;
      console.error('[SALES ERROR]', error);
      if (first && first !== error) console.error('[SALES FIRST SQL]', first.message);
      const raw = (first && /current transaction is aborted/i.test(String(error.message || ''))
        ? first.message
        : error.message) || 'Failed to create sale';
      const errorMessage = /chk_products_stock_nonneg/i.test(raw)
        ? 'Stock insuficiente para concluir a venda. Verifique o inventário nesta filial.'
        : isPaymentMethodConstraintError(error) || isPaymentMethodConstraintError(first)
          ? 'Não foi possível registar venda a prazo: a base de dados do servidor ainda não permite pagamento "credit". Reinicie o contentor backend ou execute: docker compose exec backend node scripts/ensure-server-schema.js'
        : /column .*client_id.*does not exist/i.test(raw)
          ? 'Esquema desatualizado: falta sales.client_id. Atualize o backend do servidor (sync-nexor-backend) e reinicie o NEXOR.'
        : raw;
      const { isBranchCaixaMissingError, BRANCH_CAIXA_GL_MISSING } = require('../lib/resolveBranchCaixaGlAccount');
      const missingCaixa = isBranchCaixaMissingError(error) || isBranchCaixaMissingError({ message: errorMessage });
      const sequenceMissing = isSequenceUnavailableError(error) || isSequenceUnavailableError({ message: errorMessage });
      const validationError = /Totais da venda não conferem|Quantidade inválida|Valor pago inferior|Pagamento misto/i.test(errorMessage);
      const status = validationError
        ? 400
        : missingCaixa || sequenceMissing || /stock insuficiente/i.test(errorMessage)
        ? 409
        : isPaymentMethodConstraintError(error) || isPaymentMethodConstraintError(first)
          ? 503
          : 500;
      res.status(status).json({
        error: errorMessage,
        ...(missingCaixa ? { code: BRANCH_CAIXA_GL_MISSING } : {}),
        ...(sequenceMissing ? { code: DOCUMENT_SEQUENCE_UNAVAILABLE } : {}),
      });
    } finally {
      client.release();
    }
  });

  // Support / diagnostics — lookup one sale by invoice number (includes open item + journal hints)
  router.get('/by-number/:invoiceNumber', async (req, res) => {
    try {
      const num = decodeURIComponent(String(req.params.invoiceNumber || '').trim());
      if (!num) return res.status(400).json({ error: 'invoiceNumber required' });
      const saleRes = await db.query(
        'SELECT * FROM sales WHERE invoice_number = $1 LIMIT 1',
        [num],
      );
      const sale = saleRes.rows[0];
      if (!sale || isForeignBranch(req.branchScope, sale.branch_id)) {
        return res.status(404).json({ error: 'Sale not found' });
      }

      const [oiRes, jeRes] = await Promise.all([
        db.query(
          `SELECT id, entity_type, entity_id, remaining_amount, status, is_debit
           FROM open_items WHERE document_id = $1 LIMIT 5`,
          [sale.id],
        ),
        db.query(
          `SELECT je.id, je.description, je.created_at
           FROM journal_entries je
           WHERE je.reference_type = 'sale' AND je.reference_id = $1
           ORDER BY je.created_at LIMIT 5`,
          [sale.id],
        ),
      ]);

      res.json({
        sale,
        openItems: oiRes.rows || [],
        journalEntries: jeRes.rows || [],
        diagnosis: {
          isOnAccount: String(sale.payment_method || '').toLowerCase() === 'credit',
          isFinalConsumerFs: ['FS', 'TV'].includes(String(sale.invoice_type || '').toUpperCase()),
          hasReceivableOpenItem: (oiRes.rows || []).some(
            (r) => r.entity_type === 'customer' && r.is_debit && r.status !== 'cleared',
          ),
        },
      });
    } catch (error) {
      console.error('[SALES by-number]', error);
      res.status(500).json({ error: 'Failed to lookup sale' });
    }
  });

  router.post('/:id/mark-printed', requireAuth, async (req, res) => {
    try {
      const { format, reprint, source, documentNumber, clientRequestId } = req.body || {};
      const idOrKey = String(req.params.id || '').trim();
      const invoiceNo = String(documentNumber || '').trim();
      const crid = String(clientRequestId || '').trim();

      // POS often prints before/while offline sync finishes — stub id is the
      // client_request_id, so resolve by id, invoice number, or client_request_id.
      const forced = req.branchScope?.forceBranchId || null;
      const branchSql = forced ? ' AND CAST(branch_id AS TEXT) = CAST($2 AS TEXT)' : '';
      const withBranch = (value) => (forced ? [value, forced] : [value]);
      let result = await db.query(
        `UPDATE sales SET printed_at = COALESCE(printed_at, CURRENT_TIMESTAMP)
         WHERE id = $1${branchSql} RETURNING id, invoice_number, printed_at`,
        withBranch(idOrKey),
      );
      if (!result.rows[0] && invoiceNo) {
        result = await db.query(
          `UPDATE sales SET printed_at = COALESCE(printed_at, CURRENT_TIMESTAMP)
           WHERE UPPER(TRIM(invoice_number)) = UPPER(TRIM($1))${branchSql}
           RETURNING id, invoice_number, printed_at`,
          withBranch(invoiceNo),
        );
      }
      if (!result.rows[0] && (crid || idOrKey)) {
        result = await db.query(
          `UPDATE sales SET printed_at = COALESCE(printed_at, CURRENT_TIMESTAMP)
           WHERE client_request_id = $1${branchSql}
           RETURNING id, invoice_number, printed_at`,
          withBranch(crid || idOrKey),
        );
      }
      if (!result.rows[0]) {
        return res.status(404).json({ error: 'Sale not found' });
      }
      const row = result.rows[0];
      const formatLabel = format === 'thermal' ? 'térmica' : format === 'a4' ? 'A4' : 'documento';
      const reprintSuffix = reprint ? ' (reimpressão)' : '';
      await logFiscalEventFromReq(req, {
        tableName: 'sales',
        recordId: row.id,
        action: 'print',
        description: `Fatura ${row.invoice_number} impressa (${formatLabel})${reprintSuffix}`,
        metadata: {
          format: format || null,
          reprint: !!reprint,
          source: source || null,
          documentNumber: documentNumber || row.invoice_number,
        },
        newValues: {
          printedAt: row.printed_at,
          format: format || null,
          reprint: !!reprint,
          source: source || null,
        },
      });
      await broadcastTable('sales');
      res.json(row);
    } catch (error) {
      console.error('[SALES mark-printed]', error);
      res.status(500).json({ error: error.message || 'Failed to mark printed' });
    }
  });

  // Issued fiscal invoices are immutable — only due date may be adjusted.
  router.patch('/:id', requirePermission('invoice_create'), async (req, res) => {
    try {
      const { dueDate } = req.body;
      const extraKeys = Object.keys(req.body || {}).filter((k) => k !== 'dueDate');
      if (extraKeys.length > 0) {
        return res.status(403).json({
          error: 'Issued invoices cannot be edited. Use a credit note or debit note to correct.',
        });
      }
      if (!dueDate) {
        return res.status(400).json({ error: 'dueDate is required' });
      }
      const existing = await db.query(
        'SELECT id, fiscal_status, branch_id FROM sales WHERE id = $1',
        [req.params.id],
      );
      if (!existing.rows.length || isForeignBranch(req.branchScope, existing.rows[0].branch_id)) {
        return res.status(404).json({ error: 'Sale not found' });
      }
      if (String(existing.rows[0].fiscal_status || 'issued') === 'cancelled') {
        return res.status(403).json({ error: 'Cancelled invoices cannot be modified' });
      }
      const due = String(dueDate).slice(0, 10);
      const result = await db.query(
        `UPDATE sales SET due_date = $1 WHERE id = $2 RETURNING *`,
        [due, req.params.id],
      );
      if (result.rows.length === 0) {
        return res.status(404).json({ error: 'Sale not found' });
      }
      await db.query(
        `UPDATE open_items SET due_date = $1
         WHERE document_id = $2 AND document_type = 'invoice' AND status != 'cleared'`,
        [due, req.params.id],
      );
      await broadcastTable('sales');
      res.json(result.rows[0]);
    } catch (error) {
      console.error('[SALES ERROR]', error);
      res.status(500).json({ error: error.message || 'Failed to update sale' });
    }
  });

  // Preview next invoice number (actual number assigned atomically in processSale)
  router.get('/generate-invoice-number/:branchCode', async (req, res) => {
    const client = await db.pool.connect();
    try {
      const {
        resolveSaleInvoiceType,
        normalizeCustomerNif,
        sequenceKeyForInvoiceType,
        prefixForInvoiceType,
      } = require('../lib/fiscalInvoiceType');
      const { peekSequenceNumber, normalizeBranchCode, bumpSequenceFromExistingSales } = require('../accounting');

      const branchCode = normalizeBranchCode(req.params.branchCode);
      const branchRow = await client.query(
        'SELECT id FROM branches WHERE UPPER(REPLACE(code, \' \', \'\')) = $1 OR id::text = $1 LIMIT 1',
        [branchCode],
      );
      const branchId = branchRow.rows[0]?.id;
      const { getFinalConsumerDocType } = require('../agt/companySettings');
      const invoiceType = resolveSaleInvoiceType({
        customerNif: normalizeCustomerNif(req.query.customerNif),
        paymentMethod: req.query.paymentMethod || 'cash',
        total: Number(req.query.total) || 0,
        finalConsumerDocType: await getFinalConsumerDocType(),
      });
      const seqKey = sequenceKeyForInvoiceType(invoiceType);
      const prefix = prefixForInvoiceType(invoiceType);
      const scope = branchId ? { branchId, branchCode } : { branchCode };
      if (branchId) {
        await bumpSequenceFromExistingSales(client, seqKey, prefix, scope);
      }
      const invoiceNumber = await peekSequenceNumber(client, seqKey, prefix, scope);
      res.json({ invoiceNumber, invoiceType });
    } catch (error) {
      console.error('[SALES ERROR]', error);
      res.status(500).json({ error: 'Failed to generate invoice number' });
    } finally {
      client.release();
    }
  });

  // Single sale with line items (invoice open after light list).
  // Registered after /by-number and /generate-invoice-number so those paths win.
  router.get('/:id', async (req, res) => {
    const id = String(req.params.id || '').trim();
    if (!id) {
      return res.status(400).json({ error: 'Sale id required' });
    }
    try {
      let result = await db.query('SELECT * FROM sales WHERE id = $1 LIMIT 1', [id]);
      if (!result.rows[0]) {
        result = await db.query('SELECT * FROM sales WHERE client_request_id = $1 LIMIT 1', [id]);
      }
      if (!result.rows[0]) {
        result = await db.query(
          'SELECT * FROM sales WHERE UPPER(TRIM(invoice_number)) = UPPER(TRIM($1)) LIMIT 1',
          [id],
        );
      }
      const sale = result.rows[0];
      if (!sale || isForeignBranch(req.branchScope, sale.branch_id)) {
        return res.status(404).json({ error: 'Sale not found' });
      }
      const itemsResult = await db.query(
        'SELECT * FROM sale_items WHERE sale_id = $1 ORDER BY sale_id',
        [sale.id],
      );
      sale.items = itemsResult.rows || [];
      await attachSalePayments(db, [sale]);
      res.json(sale);
    } catch (error) {
      console.error('[SALES get]', error);
      res.status(500).json({ error: 'Failed to fetch sale' });
    }
  });

  return router;
};
