/**
 * Average cost on adjustment edit/void, server-priced stock OUT,
 * purchase without a supplier, and backdated movement dates.
 */
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('crypto');
const path = require('path');
const { createSqliteHarness, seedSupplierAndProduct, BACKEND_SRC } = require('./helpers/sqliteHarness');

describe('stock adjustment fixes', { concurrency: 1 }, () => {
  let harness;
  let engine;

  before(() => {
    harness = createSqliteHarness();
    engine = require(path.join(BACKEND_SRC, 'transactionEngine'));
  });

  after(() => {
    harness?.dispose();
  });

  async function resetCost(client, productId) {
    await client.query(
      `UPDATE products
       SET stock = 0, cost = 0, avg_cost = 0, last_cost = 0
       WHERE id = $1`,
      [productId],
    );
  }

  it('keeps average cost on an unchanged edit and restores it on void', async () => {
    await harness.withClient(async (client) => {
      const { productId, branchId, userId } = await seedSupplierAndProduct(client);
      await resetCost(client, productId);
      await engine.recordStockMovement(client, {
        productId,
        warehouseId: branchId,
        movementType: 'IN',
        quantity: 10,
        unitCost: 100,
        referenceType: 'initial',
        referenceId: randomUUID(),
        referenceNumber: 'OPEN-10',
        createdBy: userId,
      });

      const posted = await engine.processStockAdjustment(client, {
        direction: 'IN',
        warehouseId: branchId,
        referenceType: 'correction',
        referenceNumber: 'AJ-WAC',
        createdBy: userId,
        lines: [{ productId, quantity: 10, unitCost: 200 }],
      });

      const afterIn = await client.query('SELECT avg_cost, stock FROM products WHERE id = $1', [productId]);
      assert.ok(Math.abs(Number(afterIn.rows[0].avg_cost) - 150) < 0.0001);
      assert.equal(Number(afterIn.rows[0].stock), 20);

      const edited = await engine.replaceStockAdjustment(client, {
        documentId: posted.documentId,
        direction: 'IN',
        warehouseId: branchId,
        referenceType: 'correction',
        referenceNumber: 'AJ-WAC',
        createdBy: userId,
        lines: [{ productId, quantity: 10, unitCost: 200 }],
      });
      const afterEdit = await client.query('SELECT avg_cost, stock FROM products WHERE id = $1', [productId]);
      assert.ok(Math.abs(Number(afterEdit.rows[0].avg_cost) - 150) < 0.0001, `edit avg ${afterEdit.rows[0].avg_cost}`);
      assert.equal(Number(afterEdit.rows[0].stock), 20);

      await engine.voidStockAdjustment(client, {
        documentId: edited.documentId,
        voidedBy: userId,
        reason: 'teste',
      });
      const afterVoid = await client.query('SELECT avg_cost, cost, stock FROM products WHERE id = $1', [productId]);
      assert.ok(Math.abs(Number(afterVoid.rows[0].avg_cost) - 100) < 0.0001, `void avg ${afterVoid.rows[0].avg_cost}`);
      assert.equal(Number(afterVoid.rows[0].stock), 10);
    });
  });

  it('prices an OUT from the product cost and warns when that cost is zero', async () => {
    await harness.withClient(async (client) => {
      const { productId, branchId, userId } = await seedSupplierAndProduct(client);
      await resetCost(client, productId);
      await engine.recordStockMovement(client, {
        productId,
        warehouseId: branchId,
        movementType: 'IN',
        quantity: 4,
        unitCost: 25,
        referenceType: 'initial',
        referenceId: randomUUID(),
        referenceNumber: 'OPEN-25',
        createdBy: userId,
      });

      const priced = await engine.processStockAdjustment(client, {
        direction: 'OUT',
        warehouseId: branchId,
        referenceType: 'damage',
        referenceNumber: 'AJ-OUT',
        createdBy: userId,
        lines: [{ productId, quantity: 1, unitCost: 999 }],
      });
      assert.equal(priced.totalValue, 25);
      assert.deepEqual(priced.warnings, []);
      const mov = await client.query(
        `SELECT unit_cost FROM stock_movements
         WHERE reference_id = $1 AND movement_type = 'OUT'`,
        [priced.documentId],
      );
      assert.equal(Number(mov.rows[0].unit_cost), 25);

      const zeroId = randomUUID();
      await client.query(
        `INSERT INTO products (id, name, sku, stock, cost, avg_cost, last_cost, is_active, branch_id, created_at, updated_at)
         VALUES ($1, 'Sem custo', $2, 0, 0, 0, 0, 1, $3, datetime('now'), datetime('now'))`,
        [zeroId, `ZERO-${randomUUID().slice(0, 8)}`, branchId],
      );
      await engine.recordStockMovement(client, {
        productId: zeroId,
        warehouseId: branchId,
        movementType: 'IN',
        quantity: 2,
        unitCost: 0,
        referenceType: 'initial',
        referenceId: randomUUID(),
        referenceNumber: 'OPEN-0',
        createdBy: userId,
      });
      const free = await engine.processStockAdjustment(client, {
        direction: 'OUT',
        warehouseId: branchId,
        referenceType: 'damage',
        referenceNumber: 'AJ-FREE',
        createdBy: userId,
        lines: [{ productId: zeroId, quantity: 1, unitCost: 80 }],
      });
      assert.equal(free.totalValue, 0);
      assert.equal(free.journalEntryId, null);
      assert.equal(free.warnings.length, 1);
      assert.match(free.warnings[0], /sem lançamento contabilístico/i);
      const left = await client.query('SELECT stock FROM products WHERE id = $1', [zeroId]);
      assert.equal(Number(left.rows[0].stock), 1);
    });
  });

  it('rejects a purchase adjustment without a supplier and posts AP when one is given', async () => {
    await harness.withClient(async (client) => {
      const { productId, branchId, userId, supplierId } = await seedSupplierAndProduct(client);
      await resetCost(client, productId);
      await assert.rejects(
        () => engine.processStockAdjustment(client, {
          direction: 'IN',
          warehouseId: branchId,
          referenceType: 'purchase',
          createdBy: userId,
          lines: [{ productId, quantity: 1, unitCost: 40 }],
        }),
        (err) => err.message === 'Para compras use a Factura de Compra (fornecedor obrigatório)' && err.status === 400,
      );

      const posted = await engine.processStockAdjustment(client, {
        direction: 'IN',
        warehouseId: branchId,
        referenceType: 'purchase',
        supplierId,
        createdBy: userId,
        lines: [{ productId, quantity: 2, unitCost: 50 }],
      });
      assert.ok(posted.openItemId);
      const oi = await client.query(
        `SELECT original_amount, entity_id, status FROM open_items WHERE id = $1`,
        [posted.openItemId],
      );
      assert.equal(Number(oi.rows[0].original_amount), 100);
      assert.equal(String(oi.rows[0].entity_id), supplierId);
      const supplier = await client.query('SELECT balance FROM suppliers WHERE id = $1', [supplierId]);
      assert.equal(Number(supplier.rows[0].balance), 100);
    });
  });

  it('stamps a past adjustment at noon in Luanda and clamps a future date to now', async () => {
    await harness.withClient(async (client) => {
      const { productId, branchId, userId } = await seedSupplierAndProduct(client);
      await resetCost(client, productId);

      const past = await engine.processStockAdjustment(client, {
        direction: 'IN',
        warehouseId: branchId,
        referenceType: 'correction',
        entryDate: '2020-06-15',
        createdBy: userId,
        lines: [{ productId, quantity: 1, unitCost: 10 }],
      });
      const pastMov = await client.query(
        'SELECT created_at FROM stock_movements WHERE reference_id = $1',
        [past.documentId],
      );
      assert.equal(String(pastMov.rows[0].created_at), '2020-06-15T11:00:00.000Z');
      const pastJournal = await client.query(
        `SELECT entry_date FROM journal_entries WHERE reference_id = $1 AND reference_type = 'adjustment'`,
        [past.documentId],
      );
      assert.equal(String(pastJournal.rows[0].entry_date).slice(0, 10), '2020-06-15');

      const before = Date.now();
      const future = await engine.processStockAdjustment(client, {
        direction: 'IN',
        warehouseId: branchId,
        referenceType: 'correction',
        date: '2099-01-01',
        createdBy: userId,
        lines: [{ productId, quantity: 1, unitCost: 10 }],
      });
      const futureMov = await client.query(
        'SELECT created_at FROM stock_movements WHERE reference_id = $1',
        [future.documentId],
      );
      const stamped = new Date(futureMov.rows[0].created_at).getTime();
      assert.ok(stamped >= before - 2000 && stamped <= Date.now() + 2000);
      assert.ok(!String(futureMov.rows[0].created_at).startsWith('2099'));
    });
  });

  it('posts a transfer receipt on each branch stock account', async () => {
    await harness.withClient(async (client) => {
      const fromId = randomUUID();
      const toId = randomUUID();
      await client.query(
        `INSERT INTO branches (id, code, name, is_active, is_main, created_at, updated_at)
         VALUES ($1, 'ORI', 'Origem', 1, 0, datetime('now'), datetime('now'))`,
        [fromId],
      );
      await client.query(
        `INSERT INTO branches (id, code, name, is_active, is_main, created_at, updated_at)
         VALUES ($1, 'DST', 'Destino', 1, 0, datetime('now'), datetime('now'))`,
        [toId],
      );
      await client.query(
        `INSERT INTO chart_of_accounts
           (id, code, name, account_type, account_nature, level, is_header, is_active, branch_id)
         VALUES ($1, '26100011', 'Stock origem', 'asset', 'debit', 3, 0, 1, $2)`,
        [randomUUID(), fromId],
      );
      await client.query(
        `INSERT INTO chart_of_accounts
           (id, code, name, account_type, account_nature, level, is_header, is_active, branch_id)
         VALUES ($1, '26100022', 'Stock destino', 'asset', 'debit', 3, 0, 1, $2)`,
        [randomUUID(), toId],
      );
      const productId = randomUUID();
      await client.query(
        `INSERT INTO products (id, name, sku, stock, cost, avg_cost, is_active, branch_id, created_at, updated_at)
         VALUES ($1, 'Transferido', $2, 5, 8, 8, 1, $3, datetime('now'), datetime('now'))`,
        [productId, `TRF-${randomUUID().slice(0, 8)}`, fromId],
      );
      const transferId = randomUUID();
      await client.query(
        `INSERT INTO stock_transfers
           (id, transfer_number, from_branch_id, from_branch_name, to_branch_id, to_branch_name, status)
         VALUES ($1, 'TRF-T', $2, 'Origem', $3, 'Destino', 'in_transit')`,
        [transferId, fromId, toId],
      );
      await client.query(
        `INSERT INTO stock_transfer_items (id, transfer_id, product_id, product_name, sku, quantity)
         VALUES ($1, $2, $3, 'Transferido', 'TRF', 2)`,
        [randomUUID(), transferId, productId],
      );

      await engine.processTransferReceive(client, transferId, null, randomUUID());

      const lines = await client.query(
        `SELECT coa.code AS code, jel.debit_amount, jel.credit_amount
         FROM journal_entries je
         JOIN journal_entry_lines jel ON jel.journal_entry_id = je.id
         JOIN chart_of_accounts coa ON coa.id = jel.account_id
         WHERE je.reference_id = $1 AND je.reference_type = 'transfer'
         ORDER BY jel.debit_amount DESC`,
        [transferId],
      );
      assert.equal(lines.rows.length, 2);
      assert.equal(lines.rows[0].code, '26100022');
      assert.equal(Number(lines.rows[0].debit_amount), 16);
      assert.equal(lines.rows[1].code, '26100011');
      assert.equal(Number(lines.rows[1].credit_amount), 16);
    });
  });
});
