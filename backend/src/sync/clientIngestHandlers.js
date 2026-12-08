/**
 * Phase B3 — shop client → city server event handlers (idempotent).
 */
const db = require('../db');
const {
  processSale,
  processPayment,
  recordStockMovement,
  processStockAdjustment,
  lookupStockAdjustmentRequest,
} = require('../transactionEngine');
const { enqueueSaleCreated, enqueuePaymentCreated, enqueueStockMovementCreated, enqueuePurchaseInvoiceCreated } = require('./outbox');
const { upsertPurchaseInvoice } = require('./purchaseInvoiceUpsert');
const { applyCaixaClose } = require('./caixaIngest');
const { fromRow } = require('../purchaseInvoiceMappers');
const { postPurchaseInvoiceAccountingPhased } = require('../lib/purchaseInvoicePosting');
const { signSaleInvoice } = require('../agt/signSale');
const { userHasPermission } = require('../lib/rolePermissions');

async function ingestLogTableExists() {
  try {
    const r = await db.query(
      db.engine === 'postgres'
        ? `SELECT 1 FROM information_schema.tables WHERE table_name = 'client_ingest_log' LIMIT 1`
        : `SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'client_ingest_log' LIMIT 1`
    );
    return r.rows.length > 0;
  } catch {
    return false;
  }
}

async function findIngestReceipt(idempotencyKey) {
  if (!(await ingestLogTableExists())) return null;
  const r = await db.query(
    `SELECT event_type, entity_id, branch_id FROM client_ingest_log WHERE idempotency_key = $1 LIMIT 1`,
    [idempotencyKey]
  );
  return r.rows[0] || null;
}

function lockedBranchId(syncAuth) {
  if (!syncAuth || syncAuth.source !== 'user-jwt' || !syncAuth.isBranchLocked) return null;
  return syncAuth.branchId || null;
}

function forceBranchId(body, branchId) {
  if (!body || typeof body !== 'object' || !branchId) return;
  body.branchId = branchId;
  if (body.branch_id != null) body.branch_id = branchId;
}

/** Branch-locked tills cannot aim a sale or a stock line at another filial. */
function applyLockedUserScope(syncAuth, type, payload) {
  const branchId = lockedBranchId(syncAuth);
  if (!branchId || !payload || typeof payload !== 'object') return;

  if (type === 'sale.created') {
    const body = payload.saleData || payload;
    forceBranchId(body, branchId);
    const items = body.items || body.lines;
    if (Array.isArray(items)) {
      for (const item of items) {
        if (!item || typeof item !== 'object') continue;
        item.warehouseId = branchId;
        item.warehouse_id = branchId;
        item.branchId = branchId;
        item.branch_id = branchId;
      }
    }
    return;
  }

  if (type === 'stock_movement') {
    const body = payload.movementData || payload;
    forceBranchId(body, branchId);
    body.warehouseId = branchId;
    body.warehouse_id = branchId;
    return;
  }

  if (type === 'stock_adjustment') {
    const body = payload.adjustmentData || payload.adjustment || payload;
    forceBranchId(body, branchId);
    body.warehouseId = branchId;
    body.warehouse_id = branchId;
    return;
  }

  if (type === 'payment.created') {
    forceBranchId(payload.paymentData || payload, branchId);
    return;
  }

  if (type === 'purchase_invoice.created') {
    forceBranchId(payload.invoiceData || payload.invoice, branchId);
    if (payload.transactionData) forceBranchId(payload.transactionData, branchId);
    if (payload.transaction) forceBranchId(payload.transaction, branchId);
    return;
  }

  if (type === 'caixa.close') {
    forceBranchId(payload.sessionData || payload.session || payload, branchId);
    if (payload.caixaData) forceBranchId(payload.caixaData, branchId);
    if (payload.caixa) forceBranchId(payload.caixa, branchId);
  }
}

async function writeIngestReceipt(client, idempotencyKey, eventType, entityId, branchId) {
  if (!(await ingestLogTableExists())) return;
  const q = client?.query ? client.query.bind(client) : db.query.bind(db);
  await q(
    `INSERT INTO client_ingest_log (idempotency_key, event_type, entity_id, branch_id)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (idempotency_key) DO NOTHING`,
    [idempotencyKey, eventType, entityId || null, branchId || null]
  );
}

async function handleSaleCreated(poolClient, idempotencyKey, payload, syncAuth) {
  const receipt = await findIngestReceipt(idempotencyKey);
  if (receipt?.entity_id) {
    const existing = await db.query(
      `SELECT invoice_number FROM sales WHERE id = $1 LIMIT 1`,
      [receipt.entity_id]
    );
    return {
      ok: true,
      duplicate: true,
      saleId: receipt.entity_id,
      invoiceNumber: existing.rows[0]?.invoice_number,
      eventType: 'sale.created',
    };
  }

  const dupSale = await db.query(
    `SELECT id, invoice_number FROM sales WHERE client_request_id = $1 LIMIT 1`,
    [idempotencyKey]
  );
  if (dupSale.rows.length > 0) {
    return {
      ok: true,
      duplicate: true,
      saleId: dupSale.rows[0].id,
      invoiceNumber: dupSale.rows[0].invoice_number,
      eventType: 'sale.created',
    };
  }

  const body = payload?.saleData || payload;
  body.clientRequestId = idempotencyKey;
  if (body.caixaId == null && body.caixa_id != null) body.caixaId = body.caixa_id;
  if (body.caixaSessionId == null && body.caixa_session_id != null) {
    body.caixaSessionId = body.caixa_session_id;
  }
  if (body.payments == null && Array.isArray(payload?.payments)) {
    body.payments = payload.payments;
  }
  applyLockedUserScope(syncAuth, 'sale.created', payload);
  // The till must not supply the fiscal chain. The server signs after commit.
  delete body.saftHash;
  delete body.saft_hash;
  delete body.hash;

  let sale;
  try {
    await poolClient.query('BEGIN');
    sale = await processSale(poolClient, body);
    if (sale.duplicate) {
      await poolClient.query('ROLLBACK');
      return {
        ok: true,
        duplicate: true,
        saleId: sale.id,
        invoiceNumber: sale.invoice_number,
        eventType: 'sale.created',
      };
    }
    await poolClient.query('COMMIT');
  } catch (e) {
    await poolClient.query('ROLLBACK').catch(() => {});
    throw e;
  }

  await db.query(`UPDATE sales SET client_request_id = $1 WHERE id = $2`, [idempotencyKey, sale.id]);

  const agtStatus = body.agtStatus || body.agt_status;
  const agtCode = body.agtCode || body.agt_code;
  if (agtStatus || agtCode) {
    await db.query(
      `UPDATE sales SET
         agt_status = COALESCE($1, agt_status),
         agt_code = COALESCE($2, agt_code),
         agt_validated_at = COALESCE(agt_validated_at, CURRENT_TIMESTAMP)
       WHERE id = $3`,
      [agtStatus || null, agtCode || null, sale.id]
    );
  }

  let saftHash = null;
  try {
    const signed = await signSaleInvoice(sale.id);
    saftHash = signed?.shortHash || null;
  } catch (e) {
    console.warn('[SYNC SIGN]', e.message);
  }

  await enqueueSaleCreated(null, sale.id, body.branchId, idempotencyKey);
  await writeIngestReceipt(poolClient, idempotencyKey, 'sale.created', sale.id, body.branchId);

  return {
    ok: true,
    saleId: sale.id,
    invoiceNumber: sale.invoice_number,
    saftHash,
    eventType: 'sale.created',
  };
}

async function handlePaymentCreated(poolClient, idempotencyKey, payload, syncAuth) {
  const receipt = await findIngestReceipt(idempotencyKey);
  if (receipt?.entity_id) {
    return { ok: true, duplicate: true, paymentId: receipt.entity_id, eventType: 'payment.created' };
  }

  applyLockedUserScope(syncAuth, 'payment.created', payload);
  const body = payload?.paymentData || payload;
  if (!body.branchId) throw new Error('payment.branchId obrigatório');
  body.reference = body.reference || `sync:${idempotencyKey}`;

  let payment;
  try {
    await poolClient.query('BEGIN');
    payment = await processPayment(poolClient, body);
    await poolClient.query('COMMIT');
  } catch (e) {
    await poolClient.query('ROLLBACK').catch(() => {});
    throw e;
  }

  await enqueuePaymentCreated(null, payment.id, body.branchId);
  await writeIngestReceipt(poolClient, idempotencyKey, 'payment.created', payment.id, body.branchId);

  return {
    ok: true,
    paymentId: payment.id,
    paymentNumber: payment.payment_number,
    eventType: 'payment.created',
  };
}

async function handleStockMovement(poolClient, idempotencyKey, payload, syncAuth) {
  const receipt = await findIngestReceipt(idempotencyKey);
  if (receipt?.entity_id) {
    return { ok: true, duplicate: true, movementId: receipt.entity_id, eventType: 'stock_movement' };
  }

  if (syncAuth?.source === 'user-jwt'
    && !userHasPermission(syncAuth.role, syncAuth.permissionOverrides, 'inventory_adjust')) {
    const err = new Error('Permission denied: inventory_adjust');
    err.status = 403;
    throw err;
  }
  applyLockedUserScope(syncAuth, 'stock_movement', payload);
  const body = payload?.movementData || payload;
  if (!body.productId || !body.warehouseId) {
    throw new Error('stock_movement requer productId e warehouseId');
  }

  let movement;
  try {
    await poolClient.query('BEGIN');
    movement = await recordStockMovement(poolClient, {
    productId: body.productId,
    warehouseId: body.warehouseId || body.branchId,
    movementType: body.movementType || body.movement_type,
    quantity: body.quantity,
    unitCost: body.unitCost ?? body.unit_cost,
    referenceType: body.referenceType || body.reference_type || 'client_sync',
    referenceId: body.referenceId || body.reference_id || idempotencyKey,
    referenceNumber: body.referenceNumber || body.reference_number || '',
    notes: body.notes || `client-sync:${idempotencyKey}`,
    createdBy: body.createdBy || body.created_by,
    });
    await require('../lib/standaloneStockJournal').postStandaloneStockJournal(poolClient, movement, body);
    await poolClient.query('COMMIT');
  } catch (e) {
    await poolClient.query('ROLLBACK').catch(() => {});
    throw e;
  }

  await enqueueStockMovementCreated(null, movement.id, body.branchId || body.warehouseId);
  await writeIngestReceipt(
    poolClient,
    idempotencyKey,
    'stock_movement',
    movement.id,
    body.branchId || body.warehouseId
  );

  return { ok: true, movementId: movement.id, eventType: 'stock_movement' };
}

async function handlePurchaseInvoiceCreated(poolClient, idempotencyKey, payload, syncAuth) {
  const receipt = await findIngestReceipt(idempotencyKey);
  if (receipt?.entity_id) {
    return {
      ok: true,
      duplicate: true,
      purchaseInvoiceId: receipt.entity_id,
      eventType: 'purchase_invoice.created',
    };
  }

  applyLockedUserScope(syncAuth, 'purchase_invoice.created', payload);
  const invoiceData = payload?.invoiceData || payload?.invoice;
  if (!invoiceData?.id) throw new Error('purchase_invoice.id obrigatório');

  const branchId = invoiceData.branchId || invoiceData.branch_id
    || payload?.transactionData?.branchId
    || payload?.transaction?.branchId;

  let txResult;
  try {
    await poolClient.query('BEGIN');
    await upsertPurchaseInvoice(poolClient, invoiceData);
    const saved = await poolClient.query(
      'SELECT * FROM purchase_invoices WHERE CAST(id AS TEXT) = CAST($1 AS TEXT) LIMIT 1',
      [invoiceData.id],
    );
    const inv = fromRow(saved.rows[0]);
    txResult = await postPurchaseInvoiceAccountingPhased(poolClient, inv, {
      allowNewReceipt: inv?.allowNewReceipt === true,
      canAuthorizeNewReceipt: payload?.canAuthorizeNewReceipt === true,
    });
    await poolClient.query('COMMIT');
  } catch (e) {
    await poolClient.query('ROLLBACK').catch(() => {});
    throw e;
  }

  if (!txResult?.success) {
    return {
      ok: true,
      posted: false,
      purchaseInvoiceId: invoiceData.id,
      errors: txResult?.errors || [],
      eventType: 'purchase_invoice.created',
    };
  }

  await enqueuePurchaseInvoiceCreated(
    null,
    invoiceData.id,
    branchId,
    txResult.stockMovementIds
  );
  await writeIngestReceipt(
    poolClient,
    idempotencyKey,
    'purchase_invoice.created',
    invoiceData.id,
    branchId
  );

  return {
    ok: true,
    purchaseInvoiceId: invoiceData.id,
    invoiceNumber: invoiceData.invoiceNumber || invoiceData.invoice_number,
    eventType: 'purchase_invoice.created',
  };
}

async function handleCaixaClose(poolClient, idempotencyKey, payload, syncAuth) {
  const receipt = await findIngestReceipt(idempotencyKey);
  if (receipt?.entity_id) {
    return { ok: true, duplicate: true, sessionId: receipt.entity_id, eventType: 'caixa.close' };
  }

  applyLockedUserScope(syncAuth, 'caixa.close', payload);
  const sessionId =
    payload?.sessionData?.id || payload?.session?.id || payload?.id;
  if (!sessionId) throw new Error('caixa.close requer session.id');

  const userJwt = syncAuth?.source === 'user-jwt';
  if (userJwt) {
    const session = payload?.sessionData || payload?.session || payload;
    session.closedBy = syncAuth.name || syncAuth.userId || '';
    if (session.closed_by != null) session.closed_by = session.closedBy;
  }

  const result = await applyCaixaClose(payload, null, {
    allowInsert: !userJwt,
    actor: userJwt ? syncAuth : null,
  });
  if (result.reason === 'session not found') {
    const err = new Error('caixa.close session not found');
    err.status = 404;
    throw err;
  }
  if (result.skipped && result.reason !== 'duplicate') {
    throw new Error(result.reason || 'caixa.close falhou');
  }

  const branchId =
    payload?.sessionData?.branchId
    || payload?.session?.branchId
    || payload?.caixaData?.branchId
    || payload?.caixa?.branchId;

  await writeIngestReceipt(poolClient, idempotencyKey, 'caixa.close', sessionId, branchId);

  return {
    ok: true,
    sessionId,
    duplicate: !!result.skipped,
    eventType: 'caixa.close',
  };
}

async function handleStockAdjustment(poolClient, idempotencyKey, payload, syncAuth) {
  const receipt = await findIngestReceipt(idempotencyKey);
  if (receipt?.entity_id) {
    return {
      ok: true,
      duplicate: true,
      documentId: receipt.entity_id,
      eventType: 'stock_adjustment',
    };
  }

  if (syncAuth?.source === 'user-jwt'
    && !userHasPermission(syncAuth.role, syncAuth.permissionOverrides, 'inventory_adjust')) {
    const err = new Error('Permission denied: inventory_adjust');
    err.status = 403;
    throw err;
  }

  applyLockedUserScope(syncAuth, 'stock_adjustment', payload);
  const body = payload?.adjustmentData || payload?.adjustment || payload;
  if (!body || typeof body !== 'object') throw new Error('stock_adjustment payload inválido');

  const clientRequestId = String(
    body.clientRequestId || body.client_request_id || idempotencyKey || '',
  ).trim();
  body.clientRequestId = clientRequestId;

  let result;
  try {
    await poolClient.query('BEGIN');
    result = await processStockAdjustment(poolClient, {
      direction: body.direction,
      warehouseId: body.warehouseId ?? body.warehouse_id,
      referenceNumber: body.referenceNumber ?? body.reference_number,
      referenceType: body.referenceType ?? body.reference_type ?? body.reason,
      entryDate: body.entryDate ?? body.entry_date ?? body.date ?? body.adjustmentDate ?? body.adjustment_date,
      notes: body.notes,
      createdBy: body.createdBy ?? body.created_by,
      clientRequestId,
      lines: body.lines,
      landingCosts: body.landingCosts ?? body.landing_costs,
      freightSourceAccount: body.freightSourceAccount ?? body.freight_source_account,
      freightSourceName: body.freightSourceName ?? body.freight_source_name,
      supplierId: body.supplierId ?? body.supplier_id,
      supplierName: body.supplierName ?? body.supplier_name,
    });
    await poolClient.query('COMMIT');
  } catch (e) {
    await poolClient.query('ROLLBACK').catch(() => {});
    if (e?.code === 'STOCK_ADJUSTMENT_REQUEST_CONFLICT' && clientRequestId) {
      const existing = await lookupStockAdjustmentRequest(db, clientRequestId);
      if (existing) {
        return {
          ok: true,
          duplicate: true,
          documentId: existing.documentId,
          eventType: 'stock_adjustment',
        };
      }
    }
    throw e;
  }

  const branchId = body.branchId || body.warehouseId || body.warehouse_id || null;
  await writeIngestReceipt(poolClient, idempotencyKey, 'stock_adjustment', result.documentId, branchId);

  return {
    ok: true,
    duplicate: !!result.duplicate,
    documentId: result.documentId,
    referenceNumber: result.referenceNumber,
    movementIds: result.movementIds,
    journalEntryId: result.journalEntryId,
    totalValue: result.totalValue,
    warnings: result.warnings || [],
    eventType: 'stock_adjustment',
  };
}

const SUPPORTED_TYPES = new Set([
  'sale.created',
  'payment.created',
  'stock_movement',
  'stock_adjustment',
  'purchase_invoice.created',
  'caixa.close',
]);

async function applyClientIngestEvent(poolClient, event, syncAuth) {
  const key = event.idempotencyKey || event.idempotency_key;
  const type = event.type || event.event_type;
  if (!key) return { ok: false, error: 'missing idempotencyKey' };
  if (!SUPPORTED_TYPES.has(type)) {
    return { ok: false, error: `unsupported type ${type}` };
  }

  const payload = event.payload || {};
  switch (type) {
    case 'sale.created':
      return handleSaleCreated(poolClient, key, payload, syncAuth);
    case 'payment.created':
      return handlePaymentCreated(poolClient, key, payload, syncAuth);
    case 'stock_movement':
      return handleStockMovement(poolClient, key, payload, syncAuth);
    case 'stock_adjustment':
      return handleStockAdjustment(poolClient, key, payload, syncAuth);
    case 'purchase_invoice.created':
      return handlePurchaseInvoiceCreated(poolClient, key, payload, syncAuth);
    case 'caixa.close':
      return handleCaixaClose(poolClient, key, payload, syncAuth);
    default:
      return { ok: false, error: `unsupported type ${type}` };
  }
}

module.exports = {
  applyClientIngestEvent,
  SUPPORTED_TYPES,
};
