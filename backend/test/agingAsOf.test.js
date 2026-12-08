const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('crypto');
const path = require('path');
const { createSqliteHarness, BACKEND_SRC } = require('./helpers/sqliteHarness');

const D1 = '2026-01-10';
const D2 = '2026-01-20';
const D3 = '2026-02-05';

function round2(value) {
  return Math.round(Number(value || 0) * 100) / 100;
}

function sumFor(rows, entityId) {
  const key = String(entityId);
  return round2(
    (rows || [])
      .filter((row) => String(row.entity_id) === key)
      .reduce((sum, row) => sum + Number(row.remaining_amount || 0), 0),
  );
}

function amountFor(rows, entityId, documentNumber) {
  const row = (rows || []).find(
    (item) => String(item.entity_id) === String(entityId) && item.document_number === documentNumber,
  );
  assert.ok(row, `missing ${documentNumber}`);
  return round2(row.remaining_amount);
}

describe('agingAsOf', { concurrency: 1 }, () => {
  let harness;
  let aging;
  let receivables;
  let payables;

  before(() => {
    harness = createSqliteHarness();
    aging = require(path.join(BACKEND_SRC, 'lib/agingAsOf'));
    receivables = require(path.join(BACKEND_SRC, 'lib/customerReceivablesList'));
    payables = require(path.join(BACKEND_SRC, 'lib/supplierPayablesList'));
  });

  after(() => {
    harness?.dispose();
  });

  it('rebuilds a customer invoice from the payment and credit note dates', async () => {
    const clientId = randomUUID();
    const saleId = randomUUID();
    const invoiceItemId = randomUUID();
    const paymentId = randomUUID();
    const paymentItemId = randomUUID();
    const noteId = randomUUID();

    await harness.db.query(
      `INSERT INTO clients (id, name, nif, current_balance, is_active, created_at, updated_at)
       VALUES ($1, 'Cliente Aging', '5417003210', 500, 1, datetime('now'), datetime('now'))`,
      [clientId],
    );
    await harness.db.query(
      `INSERT INTO sales (id, invoice_number, customer_name, customer_nif, client_id, total, amount_paid,
                          payment_method, status, created_at, due_date, subtotal, tax_amount)
       VALUES ($1, 'FT-AGE-1', 'Cliente Aging', '5417003210', $2, 1000, 0, 'credit', 'completed',
               $3, '2026-02-10', 1000, 0)`,
      [saleId, clientId, `${D1}T10:00:00`],
    );
    await harness.db.query(
      `INSERT INTO open_items (id, entity_type, entity_id, document_type, document_id, document_number,
                               document_date, due_date, original_amount, remaining_amount, is_debit, status, created_at)
       VALUES ($1, 'customer', $2, 'sale', $3, 'FT-AGE-1', $4, '2026-02-10', 1000, 500, 1, 'partial', $5)`,
      [invoiceItemId, clientId, saleId, D1, `${D1}T10:00:00`],
    );
    await harness.db.query(
      `INSERT INTO payments (id, payment_number, payment_type, entity_type, entity_id, entity_name,
                             payment_method, amount, created_at, posted_at)
       VALUES ($1, 'REC-AGE-1', 'receipt', 'customer', $2, 'Cliente Aging', 'transfer', 400, datetime('now'), datetime('now'))`,
      [paymentId, clientId],
    );
    // Business day lives on the credit open item. clearings.created_at is the insert clock.
    await harness.db.query(
      `INSERT INTO open_items (id, entity_type, entity_id, document_type, document_id, document_number,
                               document_date, original_amount, remaining_amount, is_debit, status, created_at)
       VALUES ($1, 'customer', $2, 'payment', $3, 'REC-AGE-1', $4, 400, 0, 0, 'cleared', datetime('now'))`,
      [paymentItemId, clientId, paymentId, D2],
    );
    await harness.db.query(
      `INSERT INTO clearings (id, debit_item_id, credit_item_id, amount, clearing_date, created_at)
       VALUES ($1, $2, $3, 400, $4, datetime('now'))`,
      [randomUUID(), invoiceItemId, paymentItemId, D2],
    );
    await harness.db.query(
      `INSERT INTO credit_notes (id, document_number, original_invoice_id, original_invoice_number,
                                 reason, total, subtotal, tax_amount, status, issued_at, created_at)
       VALUES ($1, 'NC-AGE-1', $2, 'FT-AGE-1', 'devolucao', 100, 100, 0, 'issued', $3, datetime('now'))`,
      [noteId, saleId, `${D3}T11:00:00`],
    );

    const atD1 = await aging.computeArAgingAsOf(harness.db, { asOf: D1 });
    const atD2 = await aging.computeArAgingAsOf(harness.db, { asOf: D2 });
    const atD3 = await aging.computeArAgingAsOf(harness.db, { asOf: D3 });
    assert.equal(amountFor(atD1, clientId, 'FT-AGE-1'), 1000);
    assert.equal(sumFor(atD1, clientId), 1000);
    assert.equal(amountFor(atD2, clientId, 'FT-AGE-1'), 600);
    assert.equal(sumFor(atD2, clientId), 600);
    assert.equal(amountFor(atD3, clientId, 'FT-AGE-1'), 500);
    assert.equal(sumFor(atD3, clientId), 500);

    const { luandaToday } = require(path.join(BACKEND_SRC, 'lib/dateSql'));
    const today = luandaToday();
    const todayRows = await aging.computeArAgingAsOf(harness.db, { asOf: today });
    const currentRows = await receivables.listCustomerReceivables(harness.db, { sinceDays: null });
    assert.equal(sumFor(todayRows, clientId), 500);
    assert.equal(sumFor(todayRows, clientId), sumFor(currentRows, clientId));
    assert.equal(amountFor(todayRows, clientId, 'FT-AGE-1'), amountFor(currentRows, clientId, 'FT-AGE-1'));

    const futureRows = await aging.computeArAgingAsOf(harness.db, { asOf: '2999-01-01' });
    assert.equal(sumFor(futureRows, clientId), sumFor(currentRows, clientId));
  });

  it('rebuilds a supplier invoice from the payment and return dates', async () => {
    const supplierId = randomUUID();
    const invoiceId = randomUUID();
    const invoiceItemId = randomUUID();
    const paymentId = randomUUID();
    const paymentItemId = randomUUID();

    await harness.db.query(
      `INSERT INTO suppliers (id, name, nif, is_active, balance, payment_terms, created_at, updated_at)
       VALUES ($1, 'Fornecedor Aging', '5417003211', 1, 500, '30_days', datetime('now'), datetime('now'))`,
      [supplierId],
    );
    await harness.db.query(
      `INSERT INTO purchase_invoices (id, invoice_number, supplier_id, supplier_name, supplier_nif, date, total, status, created_at)
       VALUES ($1, 'FC-AGE-1', $2, 'Fornecedor Aging', '5417003211', $3, 1000, 'confirmed', $4)`,
      [invoiceId, supplierId, D1, `${D1}T09:00:00`],
    );
    await harness.db.query(
      `INSERT INTO open_items (id, entity_type, entity_id, document_type, document_id, document_number,
                               document_date, due_date, original_amount, remaining_amount, is_debit, status, created_at)
       VALUES ($1, 'supplier', $2, 'purchase_invoice', $3, 'FC-AGE-1', $4, '2026-02-10', 1000, 500, 1, 'partial', $5)`,
      [invoiceItemId, supplierId, invoiceId, D1, `${D1}T09:00:00`],
    );
    await harness.db.query(
      `INSERT INTO payments (id, payment_number, payment_type, entity_type, entity_id, entity_name,
                             payment_method, amount, created_at, posted_at)
       VALUES ($1, 'PAG-AGE-1', 'payment', 'supplier', $2, 'Fornecedor Aging', 'transfer', 400, datetime('now'), datetime('now'))`,
      [paymentId, supplierId],
    );
    await harness.db.query(
      `INSERT INTO open_items (id, entity_type, entity_id, document_type, document_id, document_number,
                               document_date, original_amount, remaining_amount, is_debit, status, created_at)
       VALUES ($1, 'supplier', $2, 'payment', $3, 'PAG-AGE-1', $4, 400, 0, 0, 'cleared', datetime('now'))`,
      [paymentItemId, supplierId, paymentId, D2],
    );
    await harness.db.query(
      `INSERT INTO clearings (id, debit_item_id, credit_item_id, amount, clearing_date, created_at)
       VALUES ($1, $2, $3, 400, $4, datetime('now'))`,
      [randomUUID(), invoiceItemId, paymentItemId, D2],
    );
    await harness.db.query(
      `INSERT INTO supplier_returns (id, return_number, purchase_order_id, supplier_id, supplier_name,
                                     total, subtotal, tax_amount, status, completed_at, created_at)
       VALUES ($1, 'DV-AGE-1', $2, $3, 'Fornecedor Aging', 100, 100, 0, 'pending', $4, datetime('now'))`,
      [randomUUID(), invoiceId, supplierId, `${D3}T12:00:00`],
    );

    const atD1 = await aging.computeApAgingAsOf(harness.db, { asOf: D1 });
    const atD2 = await aging.computeApAgingAsOf(harness.db, { asOf: D2 });
    const atD3 = await aging.computeApAgingAsOf(harness.db, { asOf: D3 });
    assert.equal(amountFor(atD1, supplierId, 'FC-AGE-1'), 1000);
    assert.equal(sumFor(atD1, supplierId), 1000);
    assert.equal(amountFor(atD2, supplierId, 'FC-AGE-1'), 600);
    assert.equal(sumFor(atD2, supplierId), 600);
    assert.equal(amountFor(atD3, supplierId, 'FC-AGE-1'), 500);
    assert.equal(sumFor(atD3, supplierId), 500);

    const { luandaToday } = require(path.join(BACKEND_SRC, 'lib/dateSql'));
    const todayRows = await aging.computeApAgingAsOf(harness.db, { asOf: luandaToday() });
    const currentRows = await payables.listSupplierPayables(harness.db, { sinceDays: null });
    assert.equal(sumFor(todayRows, supplierId), 500);
    assert.equal(sumFor(todayRows, supplierId), sumFor(currentRows, supplierId));
  });

  it('keeps a document that was voided after the as-of date and drops one voided earlier', async () => {
    const clientId = randomUUID();
    const saleId = randomUUID();
    await harness.db.query(
      `INSERT INTO clients (id, name, nif, current_balance, is_active, created_at, updated_at)
       VALUES ($1, 'Cliente Anulado', '5417003212', 0, 1, datetime('now'), datetime('now'))`,
      [clientId],
    );
    await harness.db.query(
      `INSERT INTO sales (id, invoice_number, customer_name, customer_nif, client_id, total, amount_paid,
                          payment_method, status, created_at, subtotal, tax_amount)
       VALUES ($1, 'FT-VOID-1', 'Cliente Anulado', '5417003212', $2, 200, 0, 'credit', 'voided',
               $3, 200, 0)`,
      [saleId, clientId, `${D1}T10:00:00`],
    );
    await harness.db.query(
      `INSERT INTO open_items (id, entity_type, entity_id, document_type, document_id, document_number,
                               document_date, original_amount, remaining_amount, is_debit, status, cleared_at, created_at)
       VALUES ($1, 'customer', $2, 'sale', $3, 'FT-VOID-1', $4, 200, 0, 1, 'cleared', $5, $6)`,
      [randomUUID(), clientId, saleId, D1, `${D2}T15:00:00`, `${D1}T10:00:00`],
    );

    const beforeVoid = await aging.computeArAgingAsOf(harness.db, { asOf: D1 });
    const onVoid = await aging.computeArAgingAsOf(harness.db, { asOf: D2 });
    assert.equal(amountFor(beforeVoid, clientId, 'FT-VOID-1'), 200);
    assert.equal(sumFor(onVoid, clientId), 0);
  });

  it('excludes a void with no date, placeholder-NIF orphans, and other branches', async () => {
    const clientId = randomUUID();
    const placeholderId = randomUUID();
    const realOrphanId = randomUUID();
    const saleVoid = randomUUID();
    const saleOrphan = randomUUID();
    const salePlaceholder = randomUUID();
    const branchA = randomUUID();
    const branchB = randomUUID();

    await harness.db.query(
      `INSERT INTO clients (id, name, nif, current_balance, is_active, created_at, updated_at)
       VALUES
         ($1, 'Cliente Sem Data', '5417003213', 0, 1, datetime('now'), datetime('now')),
         ($2, 'Consumidor Final', '999999999', 0, 1, datetime('now'), datetime('now')),
         ($3, 'Cliente Orfao', '5417003214', 0, 1, datetime('now'), datetime('now'))`,
      [clientId, placeholderId, realOrphanId],
    );
    await harness.db.query(
      `INSERT INTO sales (id, invoice_number, customer_name, customer_nif, client_id, total, amount_paid,
                          payment_method, status, created_at, subtotal, tax_amount)
       VALUES ($1, 'FT-NODATE-1', 'Cliente Sem Data', '5417003213', $2, 50, 0, 'credit', 'voided',
               $3, 50, 0)`,
      [saleVoid, clientId, `${D1}T10:00:00`],
    );
    await harness.db.query(
      `INSERT INTO open_items (id, entity_type, entity_id, document_type, document_id, document_number,
                               document_date, original_amount, remaining_amount, is_debit, status, branch_id, created_at)
       VALUES ($1, 'customer', $2, 'sale', $3, 'FT-NODATE-1', $4, 50, 0, 1, 'cleared', $5, $6)`,
      [randomUUID(), clientId, saleVoid, D1, branchA, `${D1}T10:00:00`],
    );
    await harness.db.query(
      `INSERT INTO sales (id, invoice_number, customer_name, customer_nif, client_id, total, amount_paid,
                          payment_method, status, created_at, subtotal, tax_amount)
       VALUES ($1, 'FT-ORPHAN-1', 'Cliente Orfao', '5417003214', $2, 800, 0, 'credit', 'completed',
               $3, 800, 0)`,
      [saleOrphan, realOrphanId, `${D1}T10:00:00`],
    );
    await harness.db.query(
      `INSERT INTO sales (id, invoice_number, customer_name, customer_nif, client_id, total, amount_paid,
                          payment_method, status, created_at, subtotal, tax_amount)
       VALUES ($1, 'FT-WALK-1', 'Consumidor Final', '999999999', '', 900, 0, 'credit', 'completed',
               $2, 900, 0)`,
      [salePlaceholder, `${D1}T10:00:00`],
    );

    const rows = await aging.computeArAgingAsOf(harness.db, { asOf: D3 });
    assert.equal(sumFor(rows, clientId), 0, 'void without a date stays out');
    assert.equal(amountFor(rows, realOrphanId, 'FT-ORPHAN-1'), 800);
    assert.equal(
      rows.some((row) => row.document_number === 'FT-WALK-1'),
      false,
      'placeholder NIF orphan stays out',
    );

    const branchClient = randomUUID();
    const saleA = randomUUID();
    const saleB = randomUUID();
    await harness.db.query(
      `INSERT INTO clients (id, name, nif, current_balance, is_active, created_at, updated_at)
       VALUES ($1, 'Cliente Filial', '5417003215', 0, 1, datetime('now'), datetime('now'))`,
      [branchClient],
    );
    await harness.db.query(
      `INSERT INTO open_items (id, entity_type, entity_id, document_type, document_id, document_number,
                               document_date, original_amount, remaining_amount, is_debit, status, branch_id, created_at)
       VALUES
         ($1, 'customer', $2, 'sale', $3, 'FT-BR-A', $4, 70, 70, 1, 'open', $5, $6),
         ($7, 'customer', $2, 'sale', $8, 'FT-BR-B', $4, 30, 30, 1, 'open', $9, $6)`,
      [randomUUID(), branchClient, saleA, D1, branchA, `${D1}T10:00:00`, randomUUID(), saleB, branchB],
    );
    const scoped = await aging.computeArAgingAsOf(harness.db, { asOf: D1, branchId: branchA });
    assert.equal(amountFor(scoped, branchClient, 'FT-BR-A'), 70);
    assert.equal(scoped.some((row) => row.document_number === 'FT-BR-B'), false);
  });

  it('treats today and a missing date as the live balance', () => {
    const { luandaToday } = require(path.join(BACKEND_SRC, 'lib/dateSql'));
    assert.equal(aging.isPastAsOf(D1), true);
    assert.equal(aging.isPastAsOf(luandaToday()), false);
    assert.equal(aging.isPastAsOf(''), false);
    assert.equal(aging.isPastAsOf('2999-12-31'), false);
    assert.equal(aging.pickAgingAsOf({ dateTo: `${D2}T23:59:59` }), D2);
    assert.equal(aging.pickAgingAsOf({ asOf: D3 }), D3);
    assert.equal(aging.pickAgingAsOf({}), '');
  });
});
