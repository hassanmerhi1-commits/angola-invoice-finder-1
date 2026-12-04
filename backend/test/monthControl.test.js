/**
 * Month control sheet: opening stock, purchases, card sales, transfers, and the balance.
 */
require('./helpers/pinIsolatedSqliteEnv');

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const { createSqliteHarness, BACKEND_SRC } = require('./helpers/sqliteHarness');

describe('month control sheet', { concurrency: 1 }, () => {
  let harness;
  let buildMonthControl;

  before(async () => {
    harness = createSqliteHarness();
    buildMonthControl = require(path.join(BACKEND_SRC, 'lib/monthControl')).buildMonthControl;
    const db = harness.db;
    await db.query(
      `INSERT INTO products (id, name, sku, avg_cost, cost, stock, branch_id, is_active)
       VALUES ('p1', 'Item', 'SKU1', 100, 100, 8, 'branch-main', 1)`,
    );
    await db.query(
      `INSERT INTO stock_movements
         (id, product_id, warehouse_id, movement_type, quantity, unit_cost, reference_type, reference_id, created_at)
       VALUES
         ('m-open', 'p1', 'branch-main', 'IN', 10, 100, 'adjustment', 'open', '2026-10-15 10:00:00'),
         ('m-sale', 'p1', 'branch-main', 'OUT', 2, 100, 'sale', 's1', '2026-11-10 12:00:00')`,
    );
    await db.query(
      `INSERT INTO sales
         (id, invoice_number, branch_id, subtotal, tax_amount, discount, total, payment_method, status, created_at, updated_at)
       VALUES
         ('s1', 'FT 1', 'branch-main', 400, 50, 0, 450, 'multicaixa', 'completed', '2026-11-10 12:00:00', '2026-11-10 12:00:00'),
         ('s-old', 'FT 0', 'branch-main', 999, 0, 0, 999, 'cash', 'completed', '2026-10-01 12:00:00', '2026-10-01 12:00:00')`,
    );
    await db.query(
      `INSERT INTO purchase_invoices
         (id, invoice_number, supplier_account_code, supplier_name, supplier_id, supplier_balance, date,
          currency_rate, tax_rate_2, surcharge_percent, change_price, is_pending, freight_cost,
          freight_other_costs, lines_json, journal_lines_json, subtotal, iva_total, total, status,
          branch_id, created_at, updated_at)
       VALUES
         ('pi1', 'FC-1', '221', 'Fornecedor', 'sup1', 0, '2026-11-05',
          1, 0, 0, 0, 0, 50,
          20, '[]', '[]', 1000, 140, 1210, 'confirmed',
          'branch-main', '2026-11-05', '2026-11-05')`,
    );
    await db.query(
      `INSERT INTO payments
         (id, payment_number, payment_type, entity_type, entity_id, payment_method, amount, branch_id, created_at)
       VALUES ('pay1', 'PAG-1', 'payment', 'supplier', 'sup1', 'cash', 80, 'branch-main', '2026-11-12 09:00:00')`,
    );
    await db.query(
      `INSERT INTO credit_notes
         (id, document_number, branch_id, reason, subtotal, tax_amount, total, status, issued_at, created_at)
       VALUES ('cn1', 'NC-1', 'branch-main', 'return', 40, 5, 45, 'issued', '2026-11-20 09:00:00', '2026-11-20 09:00:00')`,
    );
    await db.query(
      `INSERT INTO debit_notes
         (id, document_number, branch_id, reason, subtotal, tax_amount, total, status, issued_at, created_at)
       VALUES ('dn1', 'ND-1', 'branch-main', 'interest', 30, 3, 33, 'issued', '2026-11-21 09:00:00', '2026-11-21 09:00:00')`,
    );
    await db.query(
      `INSERT INTO supplier_returns
         (id, return_number, branch_id, items_json, subtotal, tax_amount, total, status, created_at)
       VALUES
         ('sr1', 'DV-1', 'branch-main', '[]', 100, 14, 114, 'pending', '2026-11-18 10:00:00'),
         ('sr-void', 'DV-2', 'branch-main', '[]', 500, 70, 570, 'cancelled', '2026-11-19 10:00:00')`,
    );
    await db.query(
      `INSERT INTO stock_transfers
         (id, transfer_number, from_branch_id, from_branch_name, to_branch_id, to_branch_name, status, approved_at, received_at, created_at)
       VALUES
         ('t-out', 'TR-1', 'branch-main', 'Soyo', 'branch-bg', 'Benguela', 'received', '2026-11-08 09:00:00', '2026-11-09 09:00:00', '2026-11-08 09:00:00'),
         ('t-in', 'TR-2', 'branch-lua', 'Luanda', 'branch-main', 'Soyo', 'received', '2026-11-03 09:00:00', '2026-11-04 09:00:00', '2026-11-03 09:00:00')`,
    );
    await db.query(
      `INSERT INTO stock_transfer_items (id, transfer_id, product_id, product_name, quantity, received_quantity)
       VALUES
         ('ti-out', 't-out', 'p1', 'Item', 1, 1),
         ('ti-in', 't-in', 'p1', 'Item', 1, 1)`,
    );
  });

  after(() => harness?.dispose());

  it('fills the month sheet from posted documents and stock', async () => {
    const sheet = await buildMonthControl({
      dateFrom: '2026-11-01',
      dateTo: '2026-11-30',
      branchId: 'branch-main',
    });
    const line = (key, city) => sheet.lines.find((row) => row.key === key && (city ? row.city === city : true));

    assert.equal(line('opening').amount, 1000);
    assert.equal(line('purchases').amount, 1026);
    assert.equal(line('freight').amount, 50);
    assert.equal(line('expenses').amount, 20);
    assert.equal(line('vat-sales').amount, 48);
    assert.equal(line('transfer-in', 'Luanda').amount, 100);
    assert.equal(line('transfer-out', 'Benguela').amount, 100);
    assert.equal(line('closing').amount, 800);
    assert.equal(line('card').amount, 450);
    assert.equal(line('payments').amount, 80);
    assert.equal(line('cogs').amount, 200);
    assert.equal(line('credit-notes').amount, 45);
    assert.equal(line('profit').amount, 190);

    const totalIn = sheet.lines.filter((row) => row.side === 'in').reduce((sum, row) => sum + row.amount, 0);
    const totalOut = sheet.lines.filter((row) => row.side === 'out').reduce((sum, row) => sum + row.amount, 0);
    assert.equal(sheet.totalIn, Math.round(totalIn * 100) / 100);
    assert.equal(sheet.totalOut, Math.round(totalOut * 100) / 100);
    assert.equal(sheet.balance, Math.round((sheet.totalIn - sheet.totalOut) * 100) / 100);
    assert.ok(Math.abs(sheet.balance) > 0);
  });
});
