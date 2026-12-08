/**
 * AR/AP aging as of a past business day (Africa/Luanda).
 *
 * Today's report reads open_items.remaining_amount. That figure already has every
 * receipt, allocation and credit note applied, so a past end date was only hiding
 * later documents — the money was still "open now".
 *
 * Here each debit document starts at its original amount (documents dated on or
 * before asOf) and loses only settlements whose own date is on or before asOf.
 * clearings.created_at is the insert clock; a backdated receipt stores the
 * business day on the credit open item, so that document_date wins.
 * A void with no timestamp cannot be placed, so the document stays out.
 */
const { normalizeSqlDate, luandaToday } = require('./dateSql');
const { emptyBranchIdClause, openItemIsDebitSql } = require('./sqlDialect');

const VOID_STATUSES = new Set(['voided', 'cancelled', 'canceled']);

function ymd(value) {
  return normalizeSqlDate(value, { allowNull: true }) || '';
}

function round2(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  return Math.round(n * 100) / 100;
}

function idKey(value) {
  return String(value || '').trim().toLowerCase().replace(/-/g, '');
}

function isDebitFlag(value) {
  return value === true || value === 1 || value === '1' || String(value).toLowerCase() === 'true';
}

function isVoidStatus(value) {
  return VOID_STATUSES.has(String(value || '').trim().toLowerCase());
}

function idMatchSql(db, left, right) {
  const norm = (col) => {
    const cast = db.engine === 'postgres' ? `${col}::text` : `CAST(${col} AS TEXT)`;
    return `REPLACE(LOWER(TRIM(${cast})), '-', '')`;
  };
  return `${norm(left)} = ${norm(right)}`;
}

function pickAgingAsOf(query) {
  const q = query || {};
  const raw = q.asOf ?? q.as_of ?? q.dateTo ?? q.date_to ?? q.endDate ?? q.end_date ?? '';
  return ymd(raw);
}

function isPastAsOf(asOf) {
  const day = ymd(asOf);
  if (!day) return false;
  return day < luandaToday();
}

async function safeRows(db, sql, params, label) {
  try {
    const result = await db.query(sql, params);
    return result.rows || [];
  } catch (err) {
    console.warn(`[agingAsOf] ${label} skipped:`, err.message);
    return [];
  }
}

function branchSql(db, column, params, branchId, mode) {
  const id = String(branchId || '').trim();
  if (!id) return '';
  params.push(id);
  const p = `$${params.length}`;
  const cast = db.engine === 'postgres' ? `${column}::text` : `CAST(${column} AS TEXT)`;
  if (mode === 'ar-open') {
    return ` AND (${cast} = ${p} OR ${emptyBranchIdClause(db, column)})`;
  }
  if (mode === 'ap-open') {
    return ` AND (${column} IS NULL OR ${cast} = ${p})`;
  }
  return ` AND ${cast} = ${p}`;
}

async function loadOpenItems(db, party, branchId) {
  const params = [];
  const clientName = `COALESCE(NULLIF(TRIM(c.name), ''), NULLIF(TRIM(s.customer_name), ''), 'Cliente')`;
  const supplierName = `COALESCE(NULLIF(TRIM(sup.name), ''), NULLIF(TRIM(pi.supplier_name), ''), 'Fornecedor')`;
  let sql;
  if (party === 'customer') {
    sql = `
      SELECT oi.id, oi.entity_id, oi.document_id, oi.document_number, oi.document_date, oi.due_date,
             oi.original_amount, oi.remaining_amount, oi.document_type, oi.is_debit, oi.status,
             oi.cleared_at, oi.created_at, oi.branch_id,
             ${clientName} AS party_name,
             COALESCE(c.nif, s.customer_nif, '') AS party_nif,
             '' AS payment_terms,
             LOWER(COALESCE(s.status, '')) AS sale_status,
             '' AS purchase_status
      FROM open_items oi
      LEFT JOIN clients c ON ${idMatchSql(db, 'c.id', 'oi.entity_id')}
      LEFT JOIN sales s ON ${idMatchSql(db, 's.id', 'oi.document_id')}
      WHERE oi.entity_type = 'customer'`;
  } else {
    sql = `
      SELECT oi.id, oi.entity_id, oi.document_id, oi.document_number, oi.document_date, oi.due_date,
             oi.original_amount, oi.remaining_amount, oi.document_type, oi.is_debit, oi.status,
             oi.cleared_at, oi.created_at, oi.branch_id,
             ${supplierName} AS party_name,
             COALESCE(sup.nif, pi.supplier_nif, '') AS party_nif,
             COALESCE(sup.payment_terms, '30_days') AS payment_terms,
             '' AS sale_status,
             LOWER(COALESCE(pi.status, '')) AS purchase_status
      FROM open_items oi
      LEFT JOIN suppliers sup ON ${idMatchSql(db, 'sup.id', 'oi.entity_id')}
      LEFT JOIN purchase_invoices pi ON ${idMatchSql(db, 'pi.id', 'oi.document_id')}
      WHERE oi.entity_type = 'supplier'`;
  }
  sql += branchSql(db, 'oi.branch_id', params, branchId, party === 'customer' ? 'ar-open' : 'ap-open');
  return safeRows(db, sql, params, `${party} open items`);
}

async function loadClearings(db, party) {
  return safeRows(
    db,
    `SELECT c.id, c.amount, c.clearing_date, c.created_at,
            debit.document_id AS debit_document_id,
            debit.id AS debit_item_id,
            credit.id AS credit_item_id,
            credit.document_id AS credit_document_id,
            credit.document_date AS credit_document_date,
            credit.document_type AS credit_document_type
     FROM clearings c
     JOIN open_items debit ON debit.id = c.debit_item_id
     LEFT JOIN open_items credit ON credit.id = c.credit_item_id
     WHERE debit.entity_type = $1`,
    [party],
    `${party} clearings`,
  );
}

async function loadCreditNotes(db) {
  return safeRows(
    db,
    `SELECT id, document_number, original_invoice_id, original_invoice_number, total,
            issued_at, created_at, status
     FROM credit_notes
     WHERE LOWER(COALESCE(status, '')) IN ('issued', 'transmitted')`,
    [],
    'credit notes',
  );
}

async function loadSupplierReturns(db) {
  return safeRows(
    db,
    `SELECT id, return_number, purchase_order_id, supplier_id, total, status,
            created_at, approved_at, completed_at
     FROM supplier_returns
     WHERE LOWER(COALESCE(status, '')) NOT IN ('cancelled', 'canceled', 'voided', 'draft')`,
    [],
    'supplier returns',
  );
}

async function loadVoidDates(db) {
  const rows = await safeRows(
    db,
    `SELECT record_id, created_at
     FROM audit_log
     WHERE LOWER(COALESCE(action, '')) IN ('void', 'cancel', 'cancelled')
       AND LOWER(COALESCE(table_name, '')) IN ('sales', 'purchase_invoices', 'purchase_invoice')`,
    [],
    'void audit',
  );
  const byDoc = new Map();
  for (const row of rows) {
    const key = idKey(row.record_id);
    const day = ymd(row.created_at);
    if (!key || !day) continue;
    const prev = byDoc.get(key);
    if (!prev || day < prev) byDoc.set(key, day);
  }
  return byDoc;
}

async function loadOrphanSales(db, branchId) {
  const isDebit = openItemIsDebitSql(db, 'oi');
  const body = `
      SELECT s.id, c.id AS entity_id, s.id AS document_id, s.invoice_number AS document_number,
             s.created_at AS document_date, s.due_date,
             COALESCE(s.total, 0) AS original_amount,
             COALESCE(s.amount_paid, 0) AS amount_paid,
             'sale' AS document_type,
             COALESCE(NULLIF(TRIM(s.customer_name), ''), c.name, 'Cliente') AS party_name,
             COALESCE(s.customer_nif, c.nif, '') AS party_nif,
             LOWER(COALESCE(s.status, '')) AS sale_status,
             s.updated_at
             ${branchId ? ', s.branch_id AS branch_id' : ''}
      FROM sales s
      INNER JOIN clients c ON (
        (TRIM(COALESCE(s.client_id, '')) != '' AND ${idMatchSql(db, 'c.id', 's.client_id')})
        OR (
          TRIM(COALESCE(s.client_id, '')) = ''
          AND TRIM(COALESCE(s.customer_nif, '')) != ''
          AND TRIM(COALESCE(s.customer_nif, '')) NOT IN ('999999999', '9999999999', '000000000', '0000000000')
          AND TRIM(COALESCE(c.nif, '')) = TRIM(s.customer_nif)
        )
      )
      WHERE LOWER(COALESCE(s.status, '')) NOT IN ('draft', 'pending')
        AND COALESCE(s.total, 0) > 0.01
        AND (
          LOWER(COALESCE(s.payment_method, '')) = 'credit'
          OR COALESCE(s.amount_paid, 0) < COALESCE(s.total, 0) - 0.01
        )
        AND (
          TRIM(COALESCE(s.client_id, '')) != ''
          OR (
            TRIM(COALESCE(s.customer_nif, '')) != ''
            AND TRIM(COALESCE(s.customer_nif, '')) NOT IN ('999999999', '9999999999', '000000000', '0000000000')
          )
        )
        AND NOT EXISTS (
          SELECT 1 FROM open_items oi
          WHERE ${idMatchSql(db, 'oi.document_id', 's.id')}
            AND oi.entity_type = 'customer'
            AND ${isDebit}
        )`;
  const params = [];
  let sql = body;
  if (branchId) {
    params.push(String(branchId));
    sql += ` AND CAST(s.branch_id AS TEXT) = $${params.length}`;
  }
  try {
    return (await db.query(sql, params)).rows || [];
  } catch (err) {
    if (!branchId && /branch_id/i.test(String(err.message || ''))) {
      try {
        const bare = body.replace(', s.branch_id AS branch_id', '');
        return (await db.query(bare, [])).rows || [];
      } catch (err2) {
        console.warn('[agingAsOf] orphan sales skipped:', err2.message);
        return [];
      }
    }
    console.warn('[agingAsOf] orphan sales skipped:', err.message);
    return [];
  }
}

async function loadOrphanPurchases(db, branchId) {
  const isDebit = openItemIsDebitSql(db, 'oi');
  const params = [];
  let sql = `
    SELECT pi.id, pi.supplier_id AS entity_id, pi.id AS document_id, pi.invoice_number AS document_number,
           pi.date AS document_date, pi.payment_date AS due_date,
           COALESCE(pi.total, 0) AS original_amount,
           0 AS amount_paid,
           'purchase_invoice' AS document_type,
           COALESCE(NULLIF(TRIM(pi.supplier_name), ''), sup.name, 'Fornecedor') AS party_name,
           COALESCE(sup.nif, pi.supplier_nif, '') AS party_nif,
           COALESCE(sup.payment_terms, '30_days') AS payment_terms,
           LOWER(COALESCE(pi.status, '')) AS purchase_status,
           pi.branch_id, pi.warehouse_id, pi.updated_at
    FROM purchase_invoices pi
    LEFT JOIN suppliers sup ON ${idMatchSql(db, 'sup.id', 'pi.supplier_id')}
    WHERE LOWER(COALESCE(pi.status, 'confirmed')) NOT IN ('draft')
      AND COALESCE(pi.total, 0) > 0.01
      AND NULLIF(TRIM(COALESCE(pi.supplier_id, '')), '') IS NOT NULL
      AND NOT EXISTS (
        SELECT 1 FROM open_items oi
        WHERE ${idMatchSql(db, 'oi.document_id', 'pi.id')}
          AND oi.entity_type = 'supplier'
          AND ${isDebit}
      )`;
  if (branchId) {
    params.push(String(branchId));
    const p = `$${params.length}`;
    const cast = (col) => (db.engine === 'postgres' ? `${col}::text` : `CAST(${col} AS TEXT)`);
    sql += ` AND (${cast('pi.branch_id')} = ${p} OR ${cast('pi.warehouse_id')} = ${p})`;
  }
  return safeRows(db, sql, params, 'orphan purchases');
}

async function loadUnlinkedPayments(db, party, openDocIds) {
  const rows = await safeRows(
    db,
    `SELECT id, entity_id, entity_name, amount, payment_number, payment_type,
            created_at, posted_at, branch_id
     FROM payments
     WHERE entity_type = $1`,
    [party],
    `${party} payments`,
  );
  return rows.filter((row) => !openDocIds.has(idKey(row.id)));
}

function settlementDate(row) {
  return ymd(row.credit_document_date) || ymd(row.clearing_date) || ymd(row.created_at);
}

function voidMarker(status, clearedAt, auditYmd) {
  if (!isVoidStatus(status)) return null;
  return auditYmd || ymd(clearedAt) || '';
}

function excludedByVoid(marker, asOf) {
  if (marker == null) return false;
  if (!marker) return true;
  return marker <= asOf;
}

function pushSettlement(map, docKey, numberKey, entry) {
  if (!(entry.amount > 0.009)) return;
  const target = docKey || numberKey;
  if (!target) return;
  const list = map.get(target) || [];
  if (entry.key && list.some((row) => row.key === entry.key)) return;
  list.push(entry);
  map.set(target, list);
}

function settledAmount(map, doc, asOf) {
  const keys = [idKey(doc.documentId), doc.documentNumber ? `num:${String(doc.documentNumber).trim().toLowerCase()}` : ''];
  let sum = 0;
  const seen = new Set();
  for (const key of keys) {
    if (!key) continue;
    for (const entry of map.get(key) || []) {
      if (entry.key && seen.has(entry.key)) continue;
      if (entry.key) seen.add(entry.key);
      if (entry.date && entry.date <= asOf) sum += entry.amount;
    }
  }
  return round2(sum);
}

function toOutputRow(party, doc, signedRemaining) {
  const row = {
    id: doc.id,
    entity_id: doc.entityId,
    document_id: doc.documentId,
    document_number: doc.documentNumber,
    document_date: doc.documentDate,
    due_date: doc.dueDate || null,
    remaining_amount: round2(signedRemaining),
    original_amount: round2(doc.original),
    document_type: doc.documentType || (party === 'customer' ? 'sale' : 'purchase_invoice'),
  };
  if (party === 'customer') {
    row.client_name = doc.name || 'Cliente';
    row.client_nif = doc.nif || '';
  } else {
    row.supplier_name = doc.name || 'Fornecedor';
    row.supplier_nif = doc.nif || '';
    row.payment_terms = doc.paymentTerms || '30_days';
  }
  return row;
}

function docDateOf(row) {
  return ymd(row.document_date) || ymd(row.created_at) || ymd(row.updated_at);
}

async function computeHistorical(db, party, asOf, branchId) {
  const [openItems, clearings, voidDates, notes, returns, orphans] = await Promise.all([
    loadOpenItems(db, party, branchId),
    loadClearings(db, party),
    loadVoidDates(db),
    party === 'customer' ? loadCreditNotes(db) : Promise.resolve([]),
    party === 'supplier' ? loadSupplierReturns(db) : Promise.resolve([]),
    party === 'customer' ? loadOrphanSales(db, branchId) : loadOrphanPurchases(db, branchId),
  ]);

  const openDocIds = new Set(openItems.map((row) => idKey(row.document_id)).filter(Boolean));

  const settlements = new Map();
  const appliedOnCreditItem = new Map();
  for (const clearing of clearings) {
    const date = settlementDate(clearing);
    const amount = round2(clearing.amount);
    pushSettlement(
      settlements,
      idKey(clearing.debit_document_id),
      '',
      { date, amount, key: `clr:${clearing.id || `${clearing.debit_item_id}:${clearing.credit_item_id}:${amount}`}` },
    );
    const creditItem = idKey(clearing.credit_item_id);
    if (creditItem && date && date <= asOf) {
      appliedOnCreditItem.set(creditItem, round2((appliedOnCreditItem.get(creditItem) || 0) + amount));
    }
  }

  for (const note of notes) {
    if (openDocIds.has(idKey(note.id))) continue;
    const date = ymd(note.issued_at) || ymd(note.created_at);
    pushSettlement(
      settlements,
      idKey(note.original_invoice_id),
      note.original_invoice_number ? `num:${String(note.original_invoice_number).trim().toLowerCase()}` : '',
      { date, amount: round2(note.total), key: `cn:${note.id}` },
    );
  }

  for (const ret of returns) {
    if (openDocIds.has(idKey(ret.id))) continue;
    const date = ymd(ret.completed_at) || ymd(ret.approved_at) || ymd(ret.created_at);
    pushSettlement(
      settlements,
      idKey(ret.purchase_order_id),
      '',
      { date, amount: round2(ret.total), key: `sr:${ret.id}` },
    );
  }

  const debits = [];
  const credits = [];
  const seen = new Set();

  function considerOpen(row) {
    const documentId = String(row.document_id || row.id || '').trim();
    const key = idKey(documentId);
    if (!key || seen.has(key)) return;
    const documentDate = docDateOf(row);
    if (documentDate && documentDate > asOf) return;
    const status = row.sale_status || row.purchase_status || '';
    const marker = voidMarker(status, row.cleared_at, voidDates.get(key) || '');
    if (excludedByVoid(marker, asOf)) return;
    seen.add(key);
    const original = round2(row.original_amount);
    if (original <= 0.009) return;
    const doc = {
      id: String(row.id || documentId),
      entityId: String(row.entity_id || '').trim(),
      documentId,
      documentNumber: String(row.document_number || ''),
      documentDate: documentDate || asOf,
      dueDate: ymd(row.due_date),
      original,
      documentType: String(row.document_type || ''),
      name: String(row.party_name || '').trim(),
      nif: String(row.party_nif || '').trim(),
      paymentTerms: String(row.payment_terms || '30_days'),
      openItemId: String(row.id || ''),
    };
    if (!doc.entityId) return;
    if (isDebitFlag(row.is_debit)) {
      const paidAtSale = 0;
      doc.remaining = round2(Math.max(0, original - paidAtSale - settledAmount(settlements, doc, asOf)));
      debits.push(doc);
      return;
    }
    const applied = appliedOnCreditItem.get(idKey(doc.openItemId)) || 0;
    doc.remaining = round2(Math.max(0, original - applied));
    credits.push(doc);
  }

  for (const row of openItems) considerOpen(row);

  for (const row of orphans) {
    const documentId = String(row.document_id || row.id || '').trim();
    const key = idKey(documentId);
    if (!key || seen.has(key)) continue;
    const documentDate = docDateOf(row);
    if (documentDate && documentDate > asOf) continue;
    if (party === 'supplier' && branchId) {
      const want = idKey(branchId);
      const branch = idKey(row.branch_id);
      const warehouse = idKey(row.warehouse_id);
      if (want && branch !== want && warehouse !== want) continue;
    }
    const status = party === 'customer' ? row.sale_status : row.purchase_status;
    const marker = voidMarker(status, '', voidDates.get(key) || '');
    if (excludedByVoid(marker, asOf)) continue;
    seen.add(key);
    const original = round2(row.original_amount);
    const paidAtSale = party === 'customer' ? round2(Math.max(0, row.amount_paid)) : 0;
    if (original <= 0.009) continue;
    const doc = {
      id: String(row.id || documentId),
      entityId: String(row.entity_id || '').trim(),
      documentId,
      documentNumber: String(row.document_number || ''),
      documentDate: documentDate || asOf,
      dueDate: ymd(row.due_date),
      original,
      documentType: String(row.document_type || ''),
      name: String(row.party_name || '').trim(),
      nif: String(row.party_nif || '').trim(),
      paymentTerms: String(row.payment_terms || '30_days'),
      openItemId: '',
    };
    if (!doc.entityId) continue;
    doc.remaining = round2(Math.max(0, original - Math.min(original, paidAtSale) - settledAmount(settlements, doc, asOf)));
    if (doc.remaining <= 0.009) continue;
    debits.push(doc);
  }

  const unlinked = await loadUnlinkedPayments(db, party, openDocIds);
  for (const pay of unlinked) {
    const date = ymd(pay.posted_at) || ymd(pay.created_at);
    if (!date || date > asOf) continue;
    if (branchId && idKey(pay.branch_id) && idKey(pay.branch_id) !== idKey(branchId)) continue;
    const amount = round2(pay.amount);
    if (amount <= 0.009) continue;
    credits.push({
      id: String(pay.id),
      entityId: String(pay.entity_id || '').trim(),
      documentId: String(pay.id),
      documentNumber: String(pay.payment_number || ''),
      documentDate: date,
      dueDate: date,
      original: amount,
      documentType: 'payment',
      name: String(pay.entity_name || '').trim(),
      nif: '',
      paymentTerms: '30_days',
      openItemId: '',
      remaining: amount,
    });
  }

  debits.sort((a, b) => a.documentDate.localeCompare(b.documentDate) || a.documentNumber.localeCompare(b.documentNumber));
  credits.sort((a, b) => a.documentDate.localeCompare(b.documentDate) || a.documentNumber.localeCompare(b.documentNumber));

  for (const credit of credits) {
    let left = credit.remaining;
    if (!(left > 0.009)) continue;
    for (const debit of debits) {
      if (!(left > 0.009)) break;
      if (idKey(debit.entityId) !== idKey(credit.entityId)) continue;
      if (debit.documentDate > credit.documentDate) continue;
      if (!(debit.remaining > 0.009)) continue;
      const take = round2(Math.min(left, debit.remaining));
      debit.remaining = round2(debit.remaining - take);
      left = round2(left - take);
    }
    credit.remaining = left;
  }

  const rows = [];
  for (const debit of debits) {
    if (debit.remaining <= 0.009) continue;
    rows.push(toOutputRow(party, debit, debit.remaining));
  }
  for (const credit of credits) {
    if (credit.remaining <= 0.009) continue;
    rows.push(toOutputRow(party, credit, -credit.remaining));
  }
  return rows;
}

async function computeArAgingAsOf(db, options = {}) {
  const asOf = ymd(options.asOf);
  const branchId = options.branchId ? String(options.branchId).trim() : '';
  if (!isPastAsOf(asOf)) {
    const { listCustomerReceivables } = require('./customerReceivablesList');
    return listCustomerReceivables(db, { branchId, sinceDays: null });
  }
  return computeHistorical(db, 'customer', asOf, branchId);
}

async function computeApAgingAsOf(db, options = {}) {
  const asOf = ymd(options.asOf);
  const branchId = options.branchId ? String(options.branchId).trim() : '';
  if (!isPastAsOf(asOf)) {
    const { listSupplierPayables } = require('./supplierPayablesList');
    return listSupplierPayables(db, { branchId, sinceDays: null });
  }
  return computeHistorical(db, 'supplier', asOf, branchId);
}

module.exports = {
  computeArAgingAsOf,
  computeApAgingAsOf,
  pickAgingAsOf,
  isPastAsOf,
};
