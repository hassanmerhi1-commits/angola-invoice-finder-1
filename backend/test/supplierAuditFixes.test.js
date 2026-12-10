/**
 * Supplier audit (SUP-1..7): one payable account across a rename, deactivate
 * instead of delete, branch-scoped balances, list permission, advances that
 * do not clear bills, statements matched by supplier id, partial updates.
 */
require('./helpers/pinIsolatedSqliteEnv');

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const http = require('http');
const { randomUUID } = require('crypto');
const { createSqliteHarness, BACKEND_SRC } = require('./helpers/sqliteHarness');

describe('supplier audit fixes', { concurrency: 1 }, () => {
  let harness;
  let engine;
  let server;
  let baseUrl;
  let currentUser;

  before(async () => {
    harness = createSqliteHarness();
    try {
      harness.db.sqlite.exec("ALTER TABLE suppliers ADD COLUMN accountant_phone TEXT DEFAULT ''");
    } catch (_) { /* column already present */ }
    engine = require(path.join(BACKEND_SRC, 'transactionEngine'));

    const express = require('express');
    const router = require(path.join(BACKEND_SRC, 'routes/suppliers'))(async () => {});
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      if (currentUser) req.user = { ...currentUser };
      next();
    });
    app.use('/api/suppliers', router);
    server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${server.address().port}/api/suppliers`;
  });

  after(async () => {
    if (server) await new Promise((resolve) => server.close(resolve));
    harness?.dispose();
  });

  async function api(method, url, body, user = { id: 'user-admin', role: 'admin' }) {
    currentUser = user;
    const res = await fetch(`${baseUrl}${url}`, {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const json = await res.json().catch(() => null);
    return { status: res.status, body: json };
  }

  async function leavesFor(nif) {
    const r = await harness.db.query(
      `SELECT code, name, description, is_active FROM chart_of_accounts
        WHERE description LIKE $1 AND code LIKE '321%' AND is_header IS NOT TRUE
        ORDER BY code`,
      [`%${nif}%`],
    );
    return r.rows;
  }

  async function addCaixa(branchId) {
    const code = `451${randomUUID().replace(/\D/g, '').padEnd(5, '0').slice(0, 5)}`;
    await harness.db.query(
      `INSERT INTO chart_of_accounts
         (id, code, name, account_type, account_nature, level, is_header, is_active, branch_id)
       VALUES ($1, $2, $3, 'asset', 'debit', 4, 0, 1, $4)`,
      [randomUUID(), code, `Caixa ${branchId}`, branchId],
    );
  }

  it('SUP-1 rename keeps the same 321 leaf', async () => {
    const created = await api('POST', '/', { name: 'Alfa Comercial', nif: '50009991' });
    assert.equal(created.status, 201);
    const before = await leavesFor('50009991');
    assert.equal(before.length, 1);
    assert.equal(before[0].name, 'Alfa Comercial');

    const renamed = await api('PUT', `/${created.body.id}`, {
      name: 'Beta Distribuidora',
      nif: '50009991',
      isActive: true,
    });
    assert.equal(renamed.status, 200);
    const after = await leavesFor('50009991');
    assert.equal(after.length, 1);
    assert.equal(after[0].code, before[0].code);
    assert.equal(after[0].name, 'Beta Distribuidora');

    let resolved = null;
    await harness.withClient(async (client) => {
      const { resolveEntityAccountCode } = require(path.join(BACKEND_SRC, 'lib/entityCoaAccounts'));
      resolved = await resolveEntityAccountCode(client, 'supplier', created.body.id, 'Beta Distribuidora');
    });
    assert.equal(resolved, before[0].code);
    assert.equal((await leavesFor('50009991')).length, 1);
  });

  it('SUP-1 the startup repair does not rename the leaf back to the name typed on an old order', async () => {
    const created = await api('POST', '/', { name: 'Antigo Nome', nif: '50004321' });
    const productId = randomUUID();
    await harness.db.query(
      `INSERT INTO products (id, name, sku, stock, cost, is_active, branch_id, created_at, updated_at)
       VALUES ($1, 'W', 'W-REN', 0, 10, 1, 'branch-main', datetime('now'), datetime('now'))`,
      [productId],
    );
    await harness.withClient(async (client) => {
      const order = await engine.createPurchaseOrder(client, {
        supplierId: created.body.id, branchId: 'branch-main', createdBy: 'user-admin',
        items: [{ productId, productName: 'W', sku: 'W-REN', quantity: 1, unitCost: 100, taxRate: 0, subtotal: 100 }],
      });
      await engine.processPurchaseReceive(client, order.id, { [productId]: 1 }, 'user-admin');
    });
    await api('PUT', `/${created.body.id}`, { name: 'Novo Nome', nif: '50004321', isActive: true });
    const { repairParentEntityCoaPostings } = require(path.join(BACKEND_SRC, 'lib/repairParentEntityCoa'));
    await repairParentEntityCoaPostings(harness.db, { dryRun: false, pruneUnused: true });
    const leaves = await leavesFor('50004321');
    assert.equal(leaves.length, 1);
    assert.equal(leaves[0].name, 'Novo Nome');
  });

  it('SUP-7 a supplier saved without a NIF can still be reactivated', async () => {
    await harness.db.query(
      `INSERT INTO suppliers (id, name, nif, is_active, balance, created_at, updated_at)
       VALUES ('legacy-no-nif', 'Sem NIF Lda', NULL, 0, 0, datetime('now'), datetime('now'))`,
    );
    const res = await api('PUT', '/legacy-no-nif', {
      id: 'legacy-no-nif', name: 'Sem NIF Lda', nif: '', isActive: true, phone: '', balance: 0,
    });
    assert.equal(res.status, 200);
    assert.equal(Number(res.body.is_active), 1);
    assert.equal(res.body.nif, null);
  });

  it('SUP-2 deactivate keeps the supplier and the open debt on the list', async () => {
    const created = await api('POST', '/', { name: 'Gama Lda', nif: '50008881' });
    assert.equal(created.status, 201);
    await harness.db.query(
      `INSERT INTO open_items
         (id, entity_type, entity_id, document_type, document_id, document_number, document_date,
          original_amount, remaining_amount, is_debit, status, branch_id)
       VALUES ($1, 'supplier', $2, 'invoice', $3, 'FC-G', '2026-06-01', 1400, 1400, 1, 'open', 'branch-a')`,
      [randomUUID(), created.body.id, randomUUID()],
    );
    const del = await api('DELETE', `/${created.body.id}`);
    assert.equal(del.status, 200);
    assert.equal(del.body.deactivated, true);

    const list = await api('GET', '/');
    const row = (list.body || []).find((s) => s.id === created.body.id);
    assert.ok(row);
    assert.equal(Number(row.is_active), 0);
    assert.equal(Number(row.balance), 1400);
    const still = await harness.db.query('SELECT id FROM suppliers WHERE id = $1', [created.body.id]);
    assert.equal(still.rows.length, 1);
  });

  it('SUP-3 a branch-locked user does not see another branch in the balance', async () => {
    const created = await api('POST', '/', { name: 'Ramo Lda', nif: '50007771' });
    await harness.db.query(
      `INSERT INTO open_items
         (id, entity_type, entity_id, document_type, document_id, document_number, document_date,
          original_amount, remaining_amount, is_debit, status, branch_id)
       VALUES ($1, 'supplier', $2, 'invoice', $3, 'FC-A', '2026-06-01', 1000, 1000, 1, 'open', 'branch-a'),
              ($4, 'supplier', $2, 'invoice', $5, 'FC-B', '2026-06-02', 400, 400, 1, 'open', 'branch-b')`,
      [randomUUID(), created.body.id, randomUUID(), randomUUID(), randomUUID()],
    );
    const all = await api('GET', '/');
    const company = (all.body || []).find((s) => s.id === created.body.id);
    assert.equal(Number(company.balance), 1400);

    const locked = await api('GET', '/', undefined, {
      id: 'user-shop',
      role: 'viewer',
      branchId: 'branch-a',
    });
    assert.equal(locked.status, 200);
    const shop = (locked.body || []).find((s) => s.id === created.body.id);
    assert.equal(Number(shop.balance), 1000);
  });

  it('SUP-4 a cashier cannot read the supplier list', async () => {
    const res = await api('GET', '/', undefined, { id: 'user-cashier', role: 'cashier', branchId: 'branch-a' });
    assert.equal(res.status, 403);
  });

  it('SUP-5 an empty selection does not clear bills, and another branch stays open', async () => {
    const created = await api('POST', '/', { name: 'Paga Lda', nif: '50006661' });
    await addCaixa('branch-main');
    const here = randomUUID();
    const there = randomUUID();
    await harness.withClient(async (client) => {
      await engine.createOpenItem(client, {
        entityType: 'supplier', entityId: created.body.id, documentType: 'purchase_invoice',
        documentId: here, documentNumber: 'FC-HERE', documentDate: '2026-06-01',
        originalAmount: 1000, isDebit: true, branchId: 'branch-main',
      });
      await engine.createOpenItem(client, {
        entityType: 'supplier', entityId: created.body.id, documentType: 'purchase_invoice',
        documentId: there, documentNumber: 'FC-THERE', documentDate: '2026-05-01',
        originalAmount: 400, isDebit: true, branchId: 'branch-b',
      });
      await engine.processPayment(client, {
        paymentType: 'payment', entityType: 'supplier', entityId: created.body.id,
        entityName: 'Paga Lda', paymentMethod: 'cash', amount: 400,
        branchId: 'branch-main', createdBy: 'user-admin', invoiceIds: [],
      });
    });
    const afterAdvance = await harness.db.query(
      `SELECT document_number, status, remaining_amount FROM open_items
        WHERE entity_id = $1 AND document_type = 'purchase_invoice' ORDER BY document_number`,
      [created.body.id],
    );
    for (const row of afterAdvance.rows) {
      assert.equal(row.status, 'open', row.document_number);
      assert.ok(Number(row.remaining_amount) > 0);
    }

    // A branch-locked payer selecting another branch's bill: it stays open.
    await harness.withClient(async (client) => {
      await engine.processPayment(client, {
        paymentType: 'payment', entityType: 'supplier', entityId: created.body.id,
        entityName: 'Paga Lda', paymentMethod: 'cash', amount: 400,
        branchId: 'branch-main', createdBy: 'user-admin', invoiceIds: [there],
        restrictBillsToBranch: true,
      });
    });
    const other = await harness.db.query(
      `SELECT status, remaining_amount FROM open_items WHERE document_id = $1`,
      [there],
    );
    assert.equal(other.rows[0].status, 'open');
    assert.equal(Number(other.rows[0].remaining_amount), 400);

    // Head office (no restriction) can pay that same bill on purpose.
    await harness.withClient(async (client) => {
      await engine.processPayment(client, {
        paymentType: 'payment', entityType: 'supplier', entityId: created.body.id,
        entityName: 'Paga Lda', paymentMethod: 'cash', amount: 400,
        branchId: 'branch-main', createdBy: 'user-admin', invoiceIds: [there],
      });
    });
    const paidByHq = await harness.db.query(
      `SELECT status FROM open_items WHERE document_id = $1`,
      [there],
    );
    assert.equal(paidByHq.rows[0].status, 'cleared');

    await harness.withClient(async (client) => {
      await engine.processPayment(client, {
        paymentType: 'payment', entityType: 'supplier', entityId: created.body.id,
        entityName: 'Paga Lda', paymentMethod: 'cash', amount: 1000,
        branchId: 'branch-main', createdBy: 'user-admin', invoiceIds: [here],
      });
    });
    const same = await harness.db.query(
      `SELECT status, remaining_amount FROM open_items WHERE document_id = $1`,
      [here],
    );
    assert.equal(same.rows[0].status, 'cleared');
    assert.equal(Number(same.rows[0].remaining_amount), 0);
  });

  it('SUP-6 a statement does not include another supplier with the same name', async () => {
    const a = await api('POST', '/', { name: 'Delta Comercio', nif: '50003333' });
    const b = await api('POST', '/', { name: 'Delta Comercio', nif: '50004444' });
    assert.equal(a.status, 201);
    assert.equal(b.status, 201);
    await harness.db.query(
      `INSERT INTO purchase_invoices
         (id, invoice_number, supplier_id, supplier_name, date, lines_json, subtotal, iva_total, total, status, branch_id)
       VALUES ($1, 'FC-DELTA-A', $2, 'Delta Comercio', '2026-06-01', '[]', 500, 0, 500, 'confirmed', 'branch-main')`,
      [randomUUID(), a.body.id],
    );
    const { loadAccountStatement } = require(path.join(BACKEND_SRC, 'lib/accountStatement'));
    const stA = await loadAccountStatement(harness.db, 'supplier', a.body.id);
    const stB = await loadAccountStatement(harness.db, 'supplier', b.body.id);
    assert.deepEqual(stA.purchases.map((p) => p.invoice_number), ['FC-DELTA-A']);
    assert.deepEqual(stB.purchases.map((p) => p.invoice_number), []);
  });

  it('SUP-7 a partial update does not clear the NIF, and an empty name is rejected', async () => {
    const created = await api('POST', '/', { name: 'Parcial Lda', nif: '50005551', phone: '111' });
    const phoneOnly = await api('PUT', `/${created.body.id}`, { phone: '222' });
    assert.equal(phoneOnly.status, 200);
    assert.equal(phoneOnly.body.name, 'Parcial Lda');
    assert.equal(phoneOnly.body.nif, '50005551');
    assert.equal(phoneOnly.body.phone, '222');

    const balanceOnly = await api('PUT', `/${created.body.id}`, { balance: 999 });
    assert.equal(balanceOnly.status, 200);
    assert.equal(balanceOnly.body.name, 'Parcial Lda');
    assert.equal(balanceOnly.body.nif, '50005551');

    const blank = await api('PUT', `/${created.body.id}`, { name: '   ' });
    assert.equal(blank.status, 400);
    const blankNif = await api('PUT', `/${created.body.id}`, { name: 'Parcial Lda', nif: '' });
    assert.equal(blankNif.status, 400);
    const still = await harness.db.query('SELECT name, nif FROM suppliers WHERE id = $1', [created.body.id]);
    assert.equal(still.rows[0].nif, '50005551');
  });
});
