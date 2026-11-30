/**
 * Supplier returns (devoluções a fornecedor): server-side limit and full cancel.
 * Posting itself goes through processTransactionBody (credit_note + supplier open item).
 */
const { openItemIsDebitSql } = require('./sqlDialect');
const db = require('../db');

const QTY_TOLERANCE = 0.0001;

function parseJson(val, fallback) {
  if (val == null || val === '') return fallback;
  if (typeof val !== 'string') return val;
  try {
    return JSON.parse(val);
  } catch {
    return fallback;
  }
}

function invoiceLineQty(line) {
  const total = Number(line?.totalQty ?? line?.total_qty);
  if (Number.isFinite(total) && total > 0) return total;
  const qty = Number(line?.quantity) || 0;
  const pkg = Number(line?.packaging) || 1;
  return Math.max(0, qty * (pkg > 0 ? pkg : 1));
}

function addQty(map, key, qty) {
  const k = String(key || '').trim();
  if (!k) return;
  map.set(k, (map.get(k) || 0) + (Number(qty) || 0));
}

/**
 * Refuse a return that takes back more than the invoice bought, counting earlier
 * returns that were not cancelled. Locks the invoice row so two returns queue.
 */
async function assertSupplierReturnWithinInvoice(client, { invoiceId, documentId, stockEntries }) {
  const id = String(invoiceId || '').trim();
  if (!id || !Array.isArray(stockEntries) || stockEntries.length === 0) return;

  const invRes = await client.query(
    'SELECT id, invoice_number, lines_json FROM purchase_invoices WHERE id = $1 LIMIT 1 FOR UPDATE',
    [id],
  );
  const inv = invRes.rows[0];
  if (!inv) return;
  const lines = parseJson(inv.lines_json, []);
  if (!Array.isArray(lines) || lines.length === 0) return;

  const bought = new Map();
  for (const line of lines) {
    addQty(bought, line.productId || line.product_id, invoiceLineQty(line));
  }

  const priorRes = await client.query(
    `SELECT id, items_json FROM supplier_returns
     WHERE CAST(purchase_order_id AS TEXT) = CAST($1 AS TEXT)
       AND LOWER(COALESCE(status, '')) <> 'cancelled'`,
    [id],
  );
  const returned = new Map();
  for (const row of priorRes.rows || []) {
    if (documentId && String(row.id) === String(documentId)) continue;
    for (const item of parseJson(row.items_json, [])) {
      addQty(returned, item.productId || item.product_id, item.quantity);
    }
  }

  const requested = new Map();
  for (const entry of stockEntries) {
    addQty(requested, entry.productId || entry.product_id, entry.quantity);
  }

  for (const [productId, qty] of requested) {
    if (!bought.has(productId)) {
      const name = stockEntries.find((e) => String(e.productId || e.product_id) === productId)?.productName;
      throw new Error(`Devolução: ${name || productId} não está na fatura ${inv.invoice_number}`);
    }
    const left = bought.get(productId) - (returned.get(productId) || 0);
    if (qty > left + QTY_TOLERANCE) {
      const name = stockEntries.find((e) => String(e.productId || e.product_id) === productId)?.productName;
      throw new Error(
        `Devolução: ${name || productId} — restam ${Math.max(0, left)} na fatura ${inv.invoice_number}, pedido ${qty}`,
      );
    }
  }
}

/**
 * Cancel a posted supplier return in one transaction: stock back in, return journal
 * reversed, supplier debt restored, then status cancelled. Safe to call twice.
 */
async function cancelSupplierReturn(client, returnId, { userId, userName } = {}) {
  const { recordStockMovement, syncSupplierBalanceFromOpenItems, resolveSupplierPayableDocumentIds, auditLog } =
    require('../transactionEngine');
  const { reverseJournalEntry } = require('./purchaseInvoicePosting');

  const retRes = await client.query(
    'SELECT * FROM supplier_returns WHERE id = $1 LIMIT 1 FOR UPDATE',
    [returnId],
  );
  const ret = retRes.rows[0];
  if (!ret) {
    const err = new Error('Devolução não encontrada');
    err.status = 404;
    throw err;
  }
  const status = String(ret.status || '').toLowerCase();
  if (status === 'cancelled') {
    const err = new Error('Devolução já está anulada');
    err.status = 409;
    throw err;
  }
  if (status !== 'pending') {
    const err = new Error('Só é possível anular devoluções pendentes');
    err.status = 409;
    throw err;
  }

  const refNumber = ret.return_number || returnId;

  // 1. Stock back in, once.
  // Older returns (id "sr_…") were saved with an empty reference_id; their number still links them.
  const alreadyBack = await client.query(
    `SELECT id FROM stock_movements
     WHERE reference_type = 'supplier_return_cancel'
       AND (CAST(reference_id AS TEXT) = CAST($1 AS TEXT)
         OR (reference_id IS NULL AND reference_number = $2))
     LIMIT 1`,
    [returnId, refNumber],
  );
  let stockRestored = 0;
  if (!alreadyBack.rows.length) {
    const outs = await client.query(
      `SELECT product_id, warehouse_id, quantity, unit_cost FROM stock_movements
       WHERE movement_type = 'OUT'
         AND (
           (reference_type IN ('supplier_return', 'credit_note')
             AND CAST(reference_id AS TEXT) = CAST($1 AS TEXT))
           OR (reference_type = 'supplier_return'
             AND reference_id IS NULL AND reference_number = $2)
         )`,
      [returnId, refNumber],
    );
    for (const mv of outs.rows || []) {
      await recordStockMovement(client, {
        productId: mv.product_id,
        warehouseId: mv.warehouse_id,
        movementType: 'IN',
        quantity: Number(mv.quantity || 0),
        unitCost: Number(mv.unit_cost || 0),
        referenceType: 'supplier_return_cancel',
        referenceId: returnId,
        referenceNumber: refNumber,
        createdBy: userId || null,
        notes: `Anulação devolução ${refNumber}`,
      });
      stockRestored += 1;
    }
  }

  // 2. Reverse the return journal (supplier debit / goods + VAT credit).
  const journals = await client.query(
    `SELECT id FROM journal_entries
     WHERE reference_type = 'credit_note'
       AND CAST(reference_id AS TEXT) = CAST($1 AS TEXT)
       AND COALESCE(description, '') NOT LIKE '%[REVERSED]%'`,
    [returnId],
  );
  let supplierDebit = 0;
  for (const je of journals.rows || []) {
    const debitRes = await client.query(
      `SELECT COALESCE(SUM(jel.debit_amount), 0) AS amount
       FROM journal_entry_lines jel
       JOIN chart_of_accounts coa ON coa.id = jel.account_id
       WHERE jel.journal_entry_id = $1 AND TRIM(coa.code) LIKE '32%'`,
      [je.id],
    );
    supplierDebit += Number(debitRes.rows[0]?.amount || 0);
    await reverseJournalEntry(client, je.id, { createdBy: userId || null });
  }

  // 3. Supplier debt back to what it was.
  const supplierId = String(ret.supplier_id || '').trim();
  const standalone = await client.query(
    `SELECT id, remaining_amount FROM open_items
     WHERE entity_type = 'supplier'
       AND CAST(document_id AS TEXT) = CAST($1 AS TEXT)
       AND status != 'cleared'`,
    [returnId],
  );
  let standaloneAmount = 0;
  for (const oi of standalone.rows || []) {
    standaloneAmount += Number(oi.remaining_amount || 0);
    await client.query(
      `UPDATE open_items SET remaining_amount = 0, status = 'cleared', cleared_at = CURRENT_TIMESTAMP
       WHERE id = $1`,
      [oi.id],
    );
  }

  let toRestore = Math.max(0, Math.round((supplierDebit - standaloneAmount) * 100) / 100);
  const invoiceId = String(ret.purchase_order_id || '').trim();
  if (toRestore > 0.001 && invoiceId) {
    const docIds = await resolveSupplierPayableDocumentIds(client, invoiceId);
    const debitWhere = openItemIsDebitSql(db, '');
    for (const docId of docIds) {
      if (toRestore <= 0.001) break;
      const items = await client.query(
        `SELECT id, original_amount, remaining_amount FROM open_items
         WHERE entity_type = 'supplier'
           AND CAST(document_id AS TEXT) = CAST($1 AS TEXT)
           AND ${debitWhere}
         ORDER BY created_at DESC`,
        [docId],
      );
      for (const oi of items.rows || []) {
        if (toRestore <= 0.001) break;
        const room = Number(oi.original_amount || 0) - Number(oi.remaining_amount || 0);
        if (room <= 0.001) continue;
        const add = Math.min(room, toRestore);
        const nextRemaining = Number(oi.remaining_amount || 0) + add;
        const nextStatus = nextRemaining >= Number(oi.original_amount || 0) - 0.01 ? 'open' : 'partial';
        await client.query(
          `UPDATE open_items SET remaining_amount = $1, status = $2, cleared_at = NULL WHERE id = $3`,
          [nextRemaining, nextStatus, oi.id],
        );
        toRestore = Math.round((toRestore - add) * 100) / 100;
      }
    }
  }
  if (supplierId) {
    await syncSupplierBalanceFromOpenItems(client, supplierId);
  }

  await client.query(`UPDATE supplier_returns SET status = 'cancelled' WHERE id = $1`, [returnId]);

  await auditLog(client, {
    tableName: 'supplier_returns',
    recordId: returnId,
    action: 'cancel',
    userId: userId || null,
    userName: userName || null,
    branchId: ret.branch_id || null,
    oldValues: { status: ret.status },
    newValues: { status: 'cancelled', stockRestored, journalsReversed: journals.rows.length },
    description: `Devolução ${refNumber} anulada`,
  });

  return {
    id: returnId,
    branchId: ret.branch_id,
    invoiceId,
    stockRestored,
    journalsReversed: journals.rows.length,
    unrestoredDebt: toRestore > 0.001 ? toRestore : 0,
  };
}

module.exports = {
  assertSupplierReturnWithinInvoice,
  cancelSupplierReturn,
};
