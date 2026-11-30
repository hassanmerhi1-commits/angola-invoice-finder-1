/**
 * Guards added before go-live: supplier return limit + full cancel,
 * credit note limit, and stored-code rewrite when chart codes swap.
 */
require('./helpers/pinIsolatedSqliteEnv');

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('crypto');
const path = require('path');
const { createSqliteHarness, seedSupplierAndProduct, BACKEND_SRC } = require('./helpers/sqliteHarness');

async function insertPurchaseInvoice(client, { id, supplierId, supplierCode, lines, total }) {
  await client.query(
    `INSERT INTO purchase_invoices
       (id, invoice_number, supplier_account_code, supplier_name, supplier_id, supplier_balance, date,
        currency_rate, tax_rate_2, surcharge_percent, change_price, is_pending, freight_cost,
        freight_other_costs, lines_json, journal_lines_json, subtotal, iva_total, total, status,
        branch_id, created_at, updated_at, allow_new_receipt)
     VALUES ($1, $2, $3, 'Test Supplier', $4, 0, date('now'),
        1, 0, 0, 0, 0, 0,
        0, $5, '[]', $6, 0, $6, 'confirmed',
        'branch-main', datetime('now'), datetime('now'), 0)`,
    [id, `FC-${id.slice(0, 6)}`, supplierCode, supplierId, JSON.stringify(lines), total],
  );
}

describe('go-live guards', { concurrency: 1 }, () => {
  let harness;
  let returns;
  let coa;
  let processTransactionBody;
  let engine;
  let fiscal;

  before(() => {
    harness = createSqliteHarness();
    returns = require(path.join(BACKEND_SRC, 'lib/supplierReturnPosting'));
    coa = require(path.join(BACKEND_SRC, 'lib/entityCoaAccounts'));
    ({ processTransactionBody } = require(path.join(BACKEND_SRC, 'transactionProcessor')));
    engine = require(path.join(BACKEND_SRC, 'transactionEngine'));
    fiscal = require(path.join(BACKEND_SRC, 'fiscalDocumentEngine'));
  });

  after(() => harness.dispose());

  it('rewrites stored codes correctly when two chart codes swap', async () => {
    const a = randomUUID();
    const b = randomUUID();
    await harness.withClient(async (client) => {
      const { supplierId } = await seedSupplierAndProduct(client);
      await insertPurchaseInvoice(client, { id: a, supplierId, supplierCode: '32100071', lines: [], total: 1 });
      await insertPurchaseInvoice(client, { id: b, supplierId, supplierCode: '32100072', lines: [], total: 1 });
      await coa.rewriteMovedCodes(client, [
        { id: 'x', oldCode: '32100071', newCode: '32100072' },
        { id: 'y', oldCode: '32100072', newCode: '32100071' },
      ]);
    });
    const rows = await harness.db.query(
      'SELECT id, supplier_account_code FROM purchase_invoices WHERE id IN ($1, $2)',
      [a, b],
    );
    const byId = new Map(rows.rows.map((r) => [r.id, r.supplier_account_code]));
    assert.equal(byId.get(a), '32100072');
    assert.equal(byId.get(b), '32100071');
  });

  it('refuses a supplier return above what the invoice bought', async () => {
    const invoiceId = randomUUID();
    await assert.rejects(
      harness.withClient(async (client) => {
        const { supplierId, productId } = await seedSupplierAndProduct(client);
        await insertPurchaseInvoice(client, {
          id: invoiceId,
          supplierId,
          supplierCode: '32100081',
          lines: [{ productId, quantity: 5, packaging: 2 }],
          total: 1000,
        });
        await client.query(
          `INSERT INTO supplier_returns (id, return_number, branch_id, purchase_order_id, items_json,
             subtotal, tax_amount, total, status, created_at)
           VALUES ($1, 'DF-1', 'branch-main', $2, $3, 0, 0, 0, 'pending', datetime('now'))`,
          [randomUUID(), invoiceId, JSON.stringify([{ productId, quantity: 7 }])],
        );
        // bought 10, earlier return 7, asking 4
        await returns.assertSupplierReturnWithinInvoice(client, {
          invoiceId,
          documentId: randomUUID(),
          stockEntries: [{ productId, quantity: 4, productName: 'Widget' }],
        });
      }),
      /restam 3/,
    );
  });

  it('allows the rest of the invoice to be returned and ignores cancelled returns', async () => {
    await harness.withClient(async (client) => {
      const { supplierId, productId } = await seedSupplierAndProduct(client);
      const invoiceId = randomUUID();
      await insertPurchaseInvoice(client, {
        id: invoiceId,
        supplierId,
        supplierCode: '32100082',
        lines: [{ productId, quantity: 10 }],
        total: 1000,
      });
      await client.query(
        `INSERT INTO supplier_returns (id, return_number, branch_id, purchase_order_id, items_json,
           subtotal, tax_amount, total, status, created_at)
         VALUES ($1, 'DF-2', 'branch-main', $2, $3, 0, 0, 0, 'cancelled', datetime('now'))`,
        [randomUUID(), invoiceId, JSON.stringify([{ productId, quantity: 10 }])],
      );
      await returns.assertSupplierReturnWithinInvoice(client, {
        invoiceId,
        documentId: randomUUID(),
        stockEntries: [{ productId, quantity: 10 }],
      });
    });
  });

  it('cancel puts stock back, reverses the entry and the supplier credit, once', async () => {
    const returnId = randomUUID();
    let productId;
    let supplierId;
    await harness.withClient(async (client) => {
      const seeded = await seedSupplierAndProduct(client);
      productId = seeded.productId;
      supplierId = seeded.supplierId;
      await engine.recordStockMovement(client, {
        productId,
        warehouseId: 'branch-main',
        movementType: 'IN',
        quantity: 10,
        unitCost: 100,
        referenceType: 'adjustment',
        referenceId: randomUUID(),
        referenceNumber: 'ADJ-RET',
        createdBy: 'user-admin',
      });
      const invoiceId = randomUUID();
      await insertPurchaseInvoice(client, {
        id: invoiceId,
        supplierId,
        supplierCode: '32100083',
        lines: [{ productId, quantity: 10 }],
        total: 1000,
      });
      const parent = await client.query(`SELECT id FROM chart_of_accounts WHERE code = '321' LIMIT 1`);
      await client.query(
        `INSERT INTO chart_of_accounts
           (id, code, name, account_type, account_nature, parent_id, level, is_header, is_active)
         VALUES ($1, '32100083', 'Test Supplier', 'liability', 'credit', $2, 4, 0, 1)`,
        [randomUUID(), parent.rows[0]?.id || null],
      );
      const goods = await client.query(
        `SELECT code FROM chart_of_accounts
         WHERE code LIKE '2%' AND COALESCE(is_header, 0) = 0 AND COALESCE(is_active, 1) = 1
         ORDER BY LENGTH(code), code LIMIT 1`,
      );
      const goodsCode = goods.rows[0]?.code;
      assert.ok(goodsCode, 'need a 2x leaf');
      const body = {
        transactionType: 'credit_note',
        documentId: returnId,
        documentNumber: 'DF-RET-1',
        branchId: 'branch-main',
        userId: 'user-admin',
        userName: 'Admin',
        date: new Date().toISOString().slice(0, 10),
        description: 'Devolução teste',
        amount: 300,
        stockEntries: [{ productId, quantity: 3, unitCost: 100, direction: 'OUT', warehouseId: 'branch-main' }],
        journalLines: [
          { accountCode: '32100083', debit: 300, credit: 0 },
          { accountCode: goodsCode, debit: 0, credit: 300 },
        ],
        openItem: {
          entityType: 'supplier',
          entityId: supplierId,
          documentType: 'credit_note',
          originalAmount: 300,
          isDebit: false,
        },
        documentLinks: [{
          sourceType: 'nota_credito',
          sourceId: returnId,
          sourceNumber: 'DF-RET-1',
          targetType: 'fatura_compra',
          targetId: invoiceId,
          targetNumber: 'FC',
        }],
      };
      const tx = await processTransactionBody(client, JSON.parse(JSON.stringify(body)));
      assert.equal(tx.success, true, JSON.stringify(tx.errors));
      const retry = await processTransactionBody(client, JSON.parse(JSON.stringify(body)));
      assert.equal(retry.alreadyProcessed, true);
      await client.query(
        `INSERT INTO supplier_returns (id, return_number, branch_id, purchase_order_id, supplier_id, items_json,
           subtotal, tax_amount, total, status, created_at)
         VALUES ($1, 'DF-RET-1', 'branch-main', $2, $3, $4, 300, 0, 300, 'pending', datetime('now'))`,
        [returnId, invoiceId, supplierId, JSON.stringify([{ productId, quantity: 3 }])],
      );
      assert.equal(await engine.getStock(productId, 'branch-main'), 7);
    });

    const result = await harness.withClient((client) => returns.cancelSupplierReturn(client, returnId, { userId: 'user-admin' }));
    assert.equal(result.stockRestored, 1);
    assert.equal(result.journalsReversed, 1);
    assert.equal(await engine.getStock(productId, 'branch-main'), 10);

    const status = await harness.db.query('SELECT status FROM supplier_returns WHERE id = $1', [returnId]);
    assert.equal(status.rows[0].status, 'cancelled');
    const reversal = await harness.db.query(
      `SELECT COUNT(*) AS n FROM journal_entries WHERE reference_type = 'journal_reversal'
         AND description LIKE '%DF-RET-1%' OR (reference_type = 'journal_reversal' AND CAST(reference_id AS TEXT) IN (
           SELECT CAST(id AS TEXT) FROM journal_entries WHERE reference_type = 'credit_note' AND CAST(reference_id AS TEXT) = $1))`,
      [returnId],
    );
    assert.ok(Number(reversal.rows[0].n) >= 1);
    const credit = await harness.db.query(
      'SELECT status, remaining_amount FROM open_items WHERE document_id = $1',
      [returnId],
    );
    for (const row of credit.rows) {
      assert.ok(row.status === 'cleared' || Number(row.remaining_amount) <= 0.01);
    }

    await assert.rejects(
      harness.withClient((client) => returns.cancelSupplierReturn(client, returnId, { userId: 'user-admin' })),
      (err) => err.status === 409,
    );
    assert.equal(await engine.getStock(productId, 'branch-main'), 10);
  });

  it('cancel of an old "sr_" return finds its stock by return number', async () => {
    const returnId = `sr_${Date.now()}_old`;
    let productId;
    await harness.withClient(async (client) => {
      ({ productId } = await seedSupplierAndProduct(client));
      await engine.recordStockMovement(client, {
        productId,
        warehouseId: 'branch-main',
        movementType: 'IN',
        quantity: 5,
        unitCost: 10,
        referenceType: 'adjustment',
        referenceId: randomUUID(),
        referenceNumber: 'ADJ-OLD',
        createdBy: 'user-admin',
      });
      await engine.recordStockMovement(client, {
        productId,
        warehouseId: 'branch-main',
        movementType: 'OUT',
        quantity: 2,
        unitCost: 10,
        referenceType: 'supplier_return',
        referenceId: returnId,
        referenceNumber: 'DF-OLD-1',
        createdBy: 'user-admin',
      });
      await client.query(
        `INSERT INTO supplier_returns (id, return_number, branch_id, items_json, subtotal, tax_amount, total, status, created_at)
         VALUES ($1, 'DF-OLD-1', 'branch-main', '[]', 20, 0, 20, 'pending', datetime('now'))`,
        [returnId],
      );
    });
    assert.equal(await engine.getStock(productId, 'branch-main'), 3);
    const result = await harness.withClient((client) => returns.cancelSupplierReturn(client, returnId, {}));
    assert.equal(result.stockRestored, 1);
    assert.equal(await engine.getStock(productId, 'branch-main'), 5);
  });

  it('refuses a credit note above what is left on the invoice', async () => {
    await harness.withClient(async (client) => {
      const { productId } = await seedSupplierAndProduct(client);
      const saleId = randomUUID();
      await client.query(
        `INSERT INTO sales (id, invoice_number, branch_id, subtotal, tax_amount, total, status, created_at, updated_at, invoice_type)
         VALUES ($1, 'FT T/1', 'branch-main', 1000, 0, 1000, 'completed', datetime('now'), datetime('now'), 'FT')`,
        [saleId],
      );
      await client.query(
        `INSERT INTO sale_items (id, sale_id, product_id, product_name, quantity, unit_price, subtotal, created_at)
         VALUES ($1, $2, $3, 'Widget', 10, 100, 1000, datetime('now'))`,
        [randomUUID(), saleId, productId],
      );
      const noteId = randomUUID();
      await client.query(
        `INSERT INTO credit_notes (id, document_number, branch_id, original_invoice_id, reason, subtotal, tax_amount,
           total, status, restore_stock, created_at)
         VALUES ($1, 'NC T/1', 'branch-main', $2, 'return', 600, 0, 600, 'issued', 1, datetime('now'))`,
        [noteId, saleId],
      );
      await client.query(
        `INSERT INTO credit_note_items (id, credit_note_id, product_id, product_name, quantity, unit_price, tax_rate,
           tax_amount, subtotal)
         VALUES ($1, $2, $3, 'Widget', 6, 100, 0, 0, 600)`,
        [randomUUID(), noteId, productId],
      );
      const sale = { id: saleId, invoice_number: 'FT T/1', total: 1000 };
      await assert.rejects(
        fiscal.assertCreditNoteWithinInvoice(client, sale, [{ productId, quantity: 5, productName: 'Widget' }], 500),
        /restam 4/,
      );
      await assert.rejects(
        fiscal.assertCreditNoteWithinInvoice(client, sale, [{ productId: randomUUID(), quantity: 1 }], 100),
        /não está na fatura/,
      );
      await fiscal.assertCreditNoteWithinInvoice(client, sale, [{ productId, quantity: 4 }], 400);
    });
  });
});
