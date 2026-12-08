/**
 * Mixed POS tenders and transfer cost frozen at ship time.
 */
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('crypto');
const path = require('path');
const { createSqliteHarness, BACKEND_SRC } = require('./helpers/sqliteHarness');

function roundMoney(value) {
  return Math.round((Number(value) + Number.EPSILON) * 100) / 100;
}

describe('mixed payment and transfer cost', { concurrency: 1 }, () => {
  let harness;
  let engine;
  let voidFiscalInvoice;
  let planMixedCashRefund;
  let isCashPaymentMethod;
  let recordCashRefundOnOpenSession;

  before(() => {
    harness = createSqliteHarness();
    engine = require(path.join(BACKEND_SRC, 'transactionEngine'));
    voidFiscalInvoice = require(path.join(BACKEND_SRC, 'agt/voidFiscalInvoice')).voidFiscalInvoice;
    ({
      planMixedCashRefund,
      isCashPaymentMethod,
      recordCashRefundOnOpenSession,
    } = require(path.join(BACKEND_SRC, 'lib/caixaCashRefund')));
  });

  after(() => harness?.dispose());

  it('caps a mixed credit-note refund at the original cash leg', () => {
    assert.equal(isCashPaymentMethod('cash'), true);
    assert.equal(isCashPaymentMethod('mixed'), true);
    assert.equal(isCashPaymentMethod('card'), false);
    const full = planMixedCashRefund({
      requestedAmount: 1000,
      change: 0,
      payments: [{ method: 'cash', amount: 400 }, { method: 'card', amount: 600 }],
    });
    assert.equal(full.cashRefund, 400);
    assert.equal(full.nonCashRemainder, 600);
    assert.deepEqual(full.needs, [{ method: 'card', amount: 600 }]);
    const partial = planMixedCashRefund({
      requestedAmount: 200,
      change: 0,
      payments: [{ method: 'cash', amount: 400 }, { method: 'card', amount: 600 }],
    });
    assert.equal(partial.cashRefund, 200);
    assert.equal(partial.nonCashRemainder, 0);
    assert.deepEqual(partial.needs, []);
  });

  it('posts a mixed cash+card sale, gives the drawer only net cash, and voids both lines', async () => {
    const branchId = randomUUID();
    const cashierId = randomUUID();
    const productId = randomUUID();
    const caixaId = randomUUID();
    const sessionId = randomUUID();
    const caixaCode = '45191001';
    const sku = `MIX-${randomUUID().slice(0, 8)}`;

    const sale = await harness.withClient(async (client) => {
      await client.query(
        `INSERT INTO branches (id, code, name, is_active, is_main, created_at, updated_at)
         VALUES ($1, 'MX1', 'Loja Mista', 1, 0, datetime('now'), datetime('now'))`,
        [branchId],
      );
      await client.query(
        `INSERT INTO chart_of_accounts
           (id, code, name, account_type, account_nature, level, is_header, is_active, branch_id)
         VALUES ($1, $2, 'Caixa - Loja Mista', 'asset', 'debit', 4, 0, 1, $3)`,
        [randomUUID(), caixaCode, branchId],
      );
      await client.query(
        `INSERT INTO products (id, name, sku, stock, cost, avg_cost, price, is_active, branch_id, created_at, updated_at)
         VALUES ($1, 'Artigo misto', $2, 5, 0, 0, 100, 1, $3, datetime('now'), datetime('now'))`,
        [productId, sku, branchId],
      );
      await client.query(
        `INSERT INTO caixas (id, branch_id, branch_name, name, current_balance, status)
         VALUES ($1, $2, 'Loja Mista', 'Caixa', 0, 'open')`,
        [caixaId, branchId],
      );
      await client.query(
        `INSERT INTO caixa_sessions (id, caixa_id, branch_id, date, total_in, sales_total, status, opened_at)
         VALUES ($1, $2, $3, date('now'), 0, 0, 'open', datetime('now'))`,
        [sessionId, caixaId, branchId],
      );
      return engine.processSale(client, {
        branchId,
        cashierId,
        cashierName: 'Caixa',
        caixaId,
        caixaSessionId: sessionId,
        paymentMethod: 'mixed',
        payments: [
          { method: 'cash', amount: 60 },
          { method: 'card', amount: 50 },
        ],
        items: [{
          productId,
          productName: 'Artigo misto',
          sku,
          quantity: 1,
          unitPrice: 100,
          discount: 0,
          taxRate: 0,
        }],
        subtotal: 100,
        taxAmount: 0,
        discount: 0,
        total: 100,
      });
    });

    assert.equal(sale.payment_method, 'mixed');
    assert.equal(sale.amount_paid, 110);
    assert.equal(sale.change, 10);
    assert.deepEqual(sale.payments, [
      { method: 'cash', amount: 60 },
      { method: 'card', amount: 50 },
    ]);

    const lines = await harness.db.query(
      `SELECT coa.code AS code, jel.debit_amount, jel.credit_amount
       FROM journal_entries je
       JOIN journal_entry_lines jel ON jel.journal_entry_id = je.id
       JOIN chart_of_accounts coa ON coa.id = jel.account_id
       WHERE je.reference_type = 'sale' AND je.reference_id = $1`,
      [sale.id],
    );
    const debit = roundMoney(lines.rows.reduce((sum, row) => sum + Number(row.debit_amount || 0), 0));
    const credit = roundMoney(lines.rows.reduce((sum, row) => sum + Number(row.credit_amount || 0), 0));
    assert.equal(debit, credit);
    assert.equal(debit, 100);
    const debits = lines.rows.filter((row) => Number(row.debit_amount) > 0);
    assert.equal(debits.length, 2);
    const byCode = new Map(debits.map((row) => [row.code, Number(row.debit_amount)]));
    assert.equal(byCode.get(caixaCode), 50);
    assert.equal(byCode.get('43100000'), 50);

    const caixa = await harness.db.query('SELECT current_balance FROM caixas WHERE id = $1', [caixaId]);
    const session = await harness.db.query(
      'SELECT total_in, sales_total FROM caixa_sessions WHERE id = $1',
      [sessionId],
    );
    assert.equal(Number(caixa.rows[0].current_balance), 50);
    assert.equal(Number(session.rows[0].total_in), 50);
    assert.equal(Number(session.rows[0].sales_total), 50);

    await voidFiscalInvoice(sale.id, { reason: 'teste misto', userId: cashierId, userName: 'Caixa' });

    const voidLines = await harness.db.query(
      `SELECT coa.code AS code, jel.debit_amount, jel.credit_amount
       FROM journal_entries je
       JOIN journal_entry_lines jel ON jel.journal_entry_id = je.id
       JOIN chart_of_accounts coa ON coa.id = jel.account_id
       WHERE je.reference_type = 'void' AND je.reference_id = $1`,
      [sale.id],
    );
    const voidCredit = roundMoney(voidLines.rows.reduce((sum, row) => sum + Number(row.credit_amount || 0), 0));
    const voidDebit = roundMoney(voidLines.rows.reduce((sum, row) => sum + Number(row.debit_amount || 0), 0));
    assert.equal(voidDebit, voidCredit);
    const credits = voidLines.rows.filter((row) => Number(row.credit_amount) > 0);
    const creditByCode = new Map(credits.map((row) => [row.code, Number(row.credit_amount)]));
    assert.equal(creditByCode.get(caixaCode), 50);
    assert.equal(creditByCode.get('43100000'), 50);

    const caixaAfter = await harness.db.query('SELECT current_balance FROM caixas WHERE id = $1', [caixaId]);
    const sessionAfter = await harness.db.query(
      'SELECT total_in, sales_total FROM caixa_sessions WHERE id = $1',
      [sessionId],
    );
    assert.equal(Number(caixaAfter.rows[0].current_balance), 0);
    assert.equal(Number(sessionAfter.rows[0].total_in), 0);
    assert.equal(Number(sessionAfter.rows[0].sales_total), 0);

    const refund = await recordCashRefundOnOpenSession(null, {
      branchId,
      amount: 100,
      originalInvoiceNumber: sale.invoice_number,
      documentNumber: 'NC-MIX',
    });
    assert.equal(refund.recorded, true);
    assert.equal(refund.amount, 50);
    assert.equal(refund.nonCashRemainder, 50);
    assert.deepEqual(refund.needs, [{ method: 'card', amount: 50 }]);
  });

  it('splits mixed credit notes between the drawer and the card account, cash first', async () => {
    const { processCreditNote } = require(path.join(BACKEND_SRC, 'fiscalDocumentEngine'));
    const branchId = randomUUID();
    const cashierId = randomUUID();
    const productId = randomUUID();
    const caixaId = randomUUID();
    const sessionId = randomUUID();
    const caixaCode = '45191002';
    const sku = `MXN-${randomUUID().slice(0, 8)}`;

    const sale = await harness.withClient(async (client) => {
      await client.query(
        `INSERT INTO branches (id, code, name, is_active, is_main, created_at, updated_at)
         VALUES ($1, 'MX2', 'Loja Mista NC', 1, 0, datetime('now'), datetime('now'))`,
        [branchId],
      );
      await client.query(
        `INSERT INTO chart_of_accounts
           (id, code, name, account_type, account_nature, level, is_header, is_active, branch_id)
         VALUES ($1, $2, 'Caixa - Loja Mista NC', 'asset', 'debit', 4, 0, 1, $3)`,
        [randomUUID(), caixaCode, branchId],
      );
      await client.query(
        `INSERT INTO products (id, name, sku, stock, cost, avg_cost, price, is_active, branch_id, created_at, updated_at)
         VALUES ($1, 'Artigo NC', $2, 5, 0, 0, 50, 1, $3, datetime('now'), datetime('now'))`,
        [productId, sku, branchId],
      );
      await client.query(
        `INSERT INTO caixas (id, branch_id, branch_name, name, current_balance, status)
         VALUES ($1, $2, 'Loja Mista NC', 'Caixa', 0, 'open')`,
        [caixaId, branchId],
      );
      await client.query(
        `INSERT INTO caixa_sessions (id, caixa_id, branch_id, date, total_in, sales_total, status, opened_at)
         VALUES ($1, $2, $3, date('now'), 0, 0, 'open', datetime('now'))`,
        [sessionId, caixaId, branchId],
      );
      return engine.processSale(client, {
        branchId,
        cashierId,
        cashierName: 'Caixa',
        caixaId,
        caixaSessionId: sessionId,
        paymentMethod: 'mixed',
        payments: [
          { method: 'cash', amount: 60 },
          { method: 'card', amount: 50 },
        ],
        items: [{
          productId,
          productName: 'Artigo NC',
          sku,
          quantity: 2,
          unitPrice: 50,
          discount: 0,
          taxRate: 0,
        }],
        subtotal: 100,
        taxAmount: 0,
        discount: 0,
        total: 100,
      });
    });

    const issueNote = () => harness.withClient((client) => processCreditNote(client, {
      branchId,
      originalInvoiceId: sale.id,
      reason: 'devolucao',
      issuedBy: cashierId,
      issuedByName: 'Caixa',
      items: [{ productId, productName: 'Artigo NC', sku, quantity: 1, unitPrice: 50, subtotal: 50, taxAmount: 0 }],
    }));
    const noteCredits = async (noteId) => {
      const rows = await harness.db.query(
        `SELECT coa.code AS code, jel.debit_amount, jel.credit_amount
         FROM journal_entries je
         JOIN journal_entry_lines jel ON jel.journal_entry_id = je.id
         JOIN chart_of_accounts coa ON coa.id = jel.account_id
         WHERE je.reference_type = 'credit_note' AND je.reference_id = $1
           AND coa.code NOT IN ('261', '711')`,
        [noteId],
      );
      const debit = roundMoney(rows.rows.reduce((sum, row) => sum + Number(row.debit_amount || 0), 0));
      const credit = roundMoney(rows.rows.reduce((sum, row) => sum + Number(row.credit_amount || 0), 0));
      assert.equal(debit, credit);
      return new Map(rows.rows
        .filter((row) => Number(row.credit_amount) > 0)
        .map((row) => [row.code, Number(row.credit_amount)]));
    };

    const first = await issueNote();
    const firstId = first.id;
    const firstCredits = await noteCredits(firstId);
    assert.equal(firstCredits.get(caixaCode), 50);
    assert.equal(firstCredits.has('43100000'), false);

    const second = await issueNote();
    const secondId = second.id;
    const secondCredits = await noteCredits(secondId);
    assert.equal(secondCredits.has(caixaCode), false);
    assert.equal(secondCredits.get('43100000'), 50);

    const session = await harness.db.query('SELECT total_out FROM caixa_sessions WHERE id = $1', [sessionId]);
    assert.equal(Number(session.rows[0].total_out), 50);
  });

  it('rejects mixed change larger than the cash tender', async () => {
    await assert.rejects(
      () => harness.withClient((client) => engine.processSale(client, {
        branchId: randomUUID(),
        cashierId: randomUUID(),
        cashierName: 'Caixa',
        paymentMethod: 'mixed',
        payments: [
          { method: 'cash', amount: 10 },
          { method: 'card', amount: 110 },
        ],
        items: [{
          productId: randomUUID(),
          productName: 'X',
          sku: 'X',
          quantity: 1,
          unitPrice: 100,
          taxRate: 0,
        }],
        total: 100,
      })),
      (err) => /troco não pode ser superior/i.test(err.message),
    );
  });

  it('receives a transfer at the cost captured when it shipped', async () => {
    await harness.withClient(async (client) => {
      const fromId = randomUUID();
      const toId = randomUUID();
      const productId = randomUUID();
      const transferId = randomUUID();
      const sku = `TRF-${randomUUID().slice(0, 8)}`;
      await client.query(
        `INSERT INTO branches (id, code, name, is_active, is_main, created_at, updated_at)
         VALUES ($1, 'ORI2', 'Origem Custo', 1, 0, datetime('now'), datetime('now'))`,
        [fromId],
      );
      await client.query(
        `INSERT INTO branches (id, code, name, is_active, is_main, created_at, updated_at)
         VALUES ($1, 'DST2', 'Destino Custo', 1, 0, datetime('now'), datetime('now'))`,
        [toId],
      );
      await client.query(
        `INSERT INTO products
           (id, name, sku, stock, cost, avg_cost, last_cost, price, is_active, branch_id, created_at, updated_at)
         VALUES ($1, 'Transferido', $2, 10, 100, 100, 80, 200, 1, $3, datetime('now'), datetime('now'))`,
        [productId, sku, fromId],
      );
      await client.query(
        `INSERT INTO stock_transfers
           (id, transfer_number, from_branch_id, from_branch_name, to_branch_id, to_branch_name, status)
         VALUES ($1, 'TRF-COST', $2, 'Origem Custo', $3, 'Destino Custo', 'pending')`,
        [transferId, fromId, toId],
      );
      await client.query(
        `INSERT INTO stock_transfer_items (id, transfer_id, product_id, product_name, sku, quantity)
         VALUES ($1, $2, $3, 'Transferido', $4, 2)`,
        [randomUUID(), transferId, productId, sku],
      );

      await engine.processTransferApprove(client, transferId, randomUUID());
      const shipped = await client.query(
        'SELECT unit_cost FROM stock_transfer_items WHERE transfer_id = $1',
        [transferId],
      );
      assert.equal(Number(shipped.rows[0].unit_cost), 100);

      await client.query(
        `UPDATE products SET cost = 150, avg_cost = 150, last_cost = 150 WHERE id = $1`,
        [productId],
      );
      await engine.processTransferReceive(client, transferId, null, randomUUID());

      const movements = await client.query(
        `SELECT movement_type, warehouse_id, unit_cost
         FROM stock_movements
         WHERE reference_type = 'transfer' AND reference_id = $1
         ORDER BY movement_type`,
        [transferId],
      );
      const inbound = movements.rows.filter((row) => row.movement_type === 'IN');
      const outbound = movements.rows.filter((row) => row.movement_type === 'OUT');
      assert.equal(outbound.length, 1);
      assert.equal(Number(outbound[0].unit_cost), 100);
      assert.ok(inbound.length >= 1);
      for (const row of inbound) {
        assert.equal(Number(row.unit_cost), 100);
      }
      const destIn = inbound.find((row) => String(row.warehouse_id) === String(toId));
      assert.ok(destIn);

      const journal = await client.query(
        `SELECT COALESCE(SUM(jel.debit_amount), 0) AS debit,
                COALESCE(SUM(jel.credit_amount), 0) AS credit
         FROM journal_entries je
         JOIN journal_entry_lines jel ON jel.journal_entry_id = je.id
         WHERE je.reference_type = 'transfer' AND je.reference_id = $1`,
        [transferId],
      );
      assert.equal(Number(journal.rows[0].debit), 200);
      assert.equal(Number(journal.rows[0].credit), 200);

      const origin = await client.query('SELECT cost FROM products WHERE id = $1', [productId]);
      assert.equal(Number(origin.rows[0].cost), 150);
      const dest = await client.query(
        `SELECT cost, avg_cost FROM products
         WHERE sku = $1 AND branch_id = $2`,
        [sku, toId],
      );
      assert.equal(dest.rows.length, 1);
      assert.equal(Number(dest.rows[0].cost), 100);
      assert.equal(Number(dest.rows[0].avg_cost), 100);
    });
  });
});
