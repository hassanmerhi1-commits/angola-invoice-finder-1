/**
 * Journal and invoice audit: a manual journal cannot post to 311/321,
 * and a posted purchase invoice cannot change its quantity, price or total.
 */
require('./helpers/pinIsolatedSqliteEnv');

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const http = require('http');
const { randomUUID } = require('crypto');
const { createSqliteHarness, seedSupplierAndProduct, BACKEND_SRC } = require('./helpers/sqliteHarness');

describe('journal and invoice audit fixes', { concurrency: 1 }, () => {
  let harness;
  let server;
  let baseUrl;

  before(async () => {
    harness = createSqliteHarness();
    const express = require('express');
    const router = require(path.join(BACKEND_SRC, 'routes/purchaseInvoices'))(async () => {});
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.user = { id: 'user-admin', role: 'admin' };
      next();
    });
    app.use('/api/purchase-invoices', router);
    server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${server.address().port}/api/purchase-invoices`;
  });

  after(async () => {
    if (server) await new Promise((resolve) => server.close(resolve));
    harness?.dispose();
  });

  async function api(method, url, body) {
    const res = await fetch(`${baseUrl}${url}`, {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const json = await res.json().catch(() => null);
    return { status: res.status, body: json };
  }

  it('JRN-1 a manual journal cannot post to the supplier group', async () => {
    const { createJournalEntry } = require(path.join(BACKEND_SRC, 'accounting'));
    await assert.rejects(
      () => harness.withClient((client) => createJournalEntry(client, {
        description: 'Manual to parent 321',
        referenceType: 'adjustment',
        referenceId: randomUUID(),
        branchId: 'branch-main',
        lines: [
          { accountCode: '321', debit: 0, credit: 250 },
          { accountCode: '212', debit: 250, credit: 0 },
        ],
      })),
      /321/,
    );
    const rows = await harness.db.query(
      `SELECT id FROM journal_entries WHERE description = 'Manual to parent 321'`,
    );
    assert.equal(rows.rows.length, 0);
  });

  it('INV-1 a posted purchase invoice keeps its total when the save changes it', async () => {
    const { postPurchaseInvoiceAccountingPhased } = require(path.join(BACKEND_SRC, 'lib/purchaseInvoicePosting'));
    const seed = await harness.withClient((client) => seedSupplierAndProduct(client));
    const supplier = await harness.db.query('SELECT name FROM suppliers WHERE id = $1', [seed.supplierId]);
    const invId = randomUUID();
    const lines = [{ productId: seed.productId, quantity: 10, totalQty: 10, unitPrice: 100, total: 1000 }];
    const inv = {
      id: invId,
      invoiceNumber: 'FC-LOCK-1',
      supplierId: seed.supplierId,
      supplierName: supplier.rows[0].name,
      date: '2026-06-01',
      warehouseId: seed.branchId,
      branchId: seed.branchId,
      lines,
      subtotal: 1000,
      taxAmount: 0,
      total: 1000,
      status: 'confirmed',
      createdBy: 'user-admin',
    };
    await harness.db.query(
      `INSERT INTO purchase_invoices (
         id, invoice_number, supplier_id, supplier_name, date,
         warehouse_id, branch_id, branch_name, lines_json,
         subtotal, iva_total, total, status, created_by, created_at)
       VALUES ($1,'FC-LOCK-1',$2,$3,'2026-06-01',$4,$4,'Main Branch',$5,1000,0,1000,'confirmed',$6,datetime('now'))`,
      [invId, seed.supplierId, supplier.rows[0].name, seed.branchId, JSON.stringify(lines), 'user-admin'],
    );
    await harness.withClient((client) => postPurchaseInvoiceAccountingPhased(client, inv));

    const changed = await api('POST', '/', {
      ...inv,
      lines: [{ productId: seed.productId, quantity: 25, totalQty: 25, unitPrice: 100, total: 2500 }],
      subtotal: 2500,
      total: 2500,
    });
    assert.equal(changed.status, 409);

    const note = await api('POST', '/', { ...inv, extraNote: 'referência interna' });
    assert.equal(note.status, 201);

    const saved = await harness.db.query(
      'SELECT total, extra_note FROM purchase_invoices WHERE id = $1',
      [invId],
    );
    assert.equal(Number(saved.rows[0].total), 1000);
    assert.equal(saved.rows[0].extra_note, 'referência interna');
    const oi = await harness.db.query(
      'SELECT original_amount FROM open_items WHERE document_id = $1',
      [invId],
    );
    assert.equal(Number(oi.rows[0].original_amount), 1000);
  });
});
