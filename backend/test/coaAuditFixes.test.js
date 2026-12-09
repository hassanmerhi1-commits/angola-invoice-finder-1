/**
 * Chart of accounts audit (COA-1..16): posting never lands on a group, opening balances keep
 * one sign, edits of posted accounts are guarded, HQ mirrors whole entries, reports sum once.
 */
require('./helpers/pinIsolatedSqliteEnv');

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const http = require('http');
const { randomUUID } = require('crypto');
const { createSqliteHarness, BACKEND_SRC } = require('./helpers/sqliteHarness');

const REPO_ROOT = path.resolve(__dirname, '../..');

function loadTsModule(relPath) {
  const ts = require(path.join(REPO_ROOT, 'node_modules/typescript'));
  const source = fs.readFileSync(path.join(REPO_ROOT, relPath), 'utf8');
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  });
  const mod = { exports: {} };
  new Function('module', 'exports', 'require', outputText)(mod, mod.exports, require);
  return mod.exports;
}

describe('coa audit fixes', { concurrency: 1 }, () => {
  let harness;
  let accounting;
  let server;
  let baseUrl;
  let currentUser;

  before(async () => {
    harness = createSqliteHarness();
    accounting = require(path.join(BACKEND_SRC, 'accounting'));

    const express = require('express');
    const coaRouter = require(path.join(BACKEND_SRC, 'routes/chartOfAccounts'))(async () => {});
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      if (currentUser) req.user = { ...currentUser };
      next();
    });
    app.use('/api/chart-of-accounts', coaRouter);
    server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${server.address().port}/api/chart-of-accounts`;
  });

  after(async () => {
    if (server) await new Promise((resolve) => server.close(resolve));
    harness?.dispose();
  });

  async function accountByCode(code) {
    const r = await harness.db.query('SELECT * FROM chart_of_accounts WHERE code = $1', [code]);
    return r.rows[0] || null;
  }

  async function lineCodes(entryId) {
    const r = await harness.db.query(
      `SELECT coa.code AS code FROM journal_entry_lines jel
         JOIN chart_of_accounts coa ON coa.id = jel.account_id
        WHERE jel.journal_entry_id = $1 ORDER BY coa.code`,
      [entryId],
    );
    return r.rows.map((row) => row.code);
  }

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

  async function insertLeaf(code, { type = 'revenue', nature = 'credit', parentCode = '6131' } = {}) {
    const parent = await accountByCode(parentCode);
    const id = randomUUID();
    await harness.db.query(
      `INSERT INTO chart_of_accounts
         (id, code, name, account_type, account_nature, level, is_header, is_active, parent_id,
          opening_balance, current_balance)
       VALUES ($1, $2, $3, $4, $5, 4, 0, 1, $6, 0, 0)`,
      [id, code, `Teste ${code}`, type, nature, parent?.id || null],
    );
    return id;
  }

  describe('posting engine (COA-9, COA-13)', () => {
    it('a header code posts to its general leaf, created once under the header', async () => {
      const first = await harness.withClient((client) => accounting.createJournalEntry(client, {
        description: 'Venda geral',
        referenceType: 'adjustment',
        branchId: 'branch-main',
        entryDate: '2026-04-10',
        lines: [
          { accountCode: '451', debit: 100, credit: 0 },
          { accountCode: '613', debit: 0, credit: 100 },
        ],
      }));
      assert.deepEqual(await lineCodes(first.id), ['451', '61300000']);

      const header = await accountByCode('613');
      const leaf = await accountByCode('61300000');
      assert.ok(leaf, 'general leaf created');
      assert.equal(Number(leaf.is_header), 0);
      assert.equal(String(leaf.parent_id), String(header.id));
      assert.equal(leaf.account_type, header.account_type);
      assert.equal(leaf.account_nature, header.account_nature);

      const second = await harness.withClient((client) => accounting.createJournalEntry(client, {
        description: 'Venda geral 2',
        referenceType: 'adjustment',
        branchId: 'branch-main',
        entryDate: '2026-04-11',
        lines: [
          { accountCode: '451', debit: 20, credit: 0 },
          { accountCode: '613', debit: 0, credit: 20 },
        ],
      }));
      assert.deepEqual(await lineCodes(second.id), ['451', '61300000']);
      const count = await harness.db.query(`SELECT COUNT(*) AS n FROM chart_of_accounts WHERE code = '61300000'`);
      assert.equal(Number(count.rows[0].n), 1);

      const onHeader = await harness.db.query(
        'SELECT COUNT(*) AS n FROM journal_entry_lines WHERE account_id = $1',
        [header.id],
      );
      assert.equal(Number(onHeader.rows[0].n), 0, 'nothing posted on the group itself');
    });

    it('a manual journal on a header is refused with a 400', async () => {
      await assert.rejects(
        () => harness.withClient((client) => accounting.createJournalEntry(client, {
          description: 'Manual',
          referenceType: 'adjustment',
          branchId: 'branch-main',
          entryDate: '2026-04-12',
          rejectHeaderAccounts: true,
          lines: [
            { accountCode: '451', debit: 10, credit: 0 },
            { accountCode: '613', debit: 0, credit: 10 },
          ],
        })),
        (err) => err.status === 400 && /613 é um grupo/.test(err.message),
      );
    });

    it('editing a journal refuses headers and a one-cent imbalance', async () => {
      const created = await harness.withClient((client) => accounting.createJournalEntry(client, {
        description: 'Ajuste',
        referenceType: 'adjustment',
        branchId: null,
        entryDate: '2026-04-13',
        lines: [
          { accountCode: '451', debit: 30, credit: 0 },
          { accountCode: '61310001', debit: 0, credit: 30 },
        ],
      }));
      await assert.rejects(() => harness.withClient((client) => accounting.updateJournalEntry(client, created.id, {
        description: 'Ajuste',
        entryDate: '2026-04-13',
        lines: [
          { accountCode: '451', debit: 30, credit: 0 },
          { accountCode: '613', debit: 0, credit: 30 },
        ],
      })), /é um grupo/);
      await assert.rejects(() => harness.withClient((client) => accounting.updateJournalEntry(client, created.id, {
        description: 'Ajuste',
        entryDate: '2026-04-13',
        lines: [
          { accountCode: '451', debit: 30.01, credit: 0 },
          { accountCode: '61310001', debit: 0, credit: 30 },
        ],
      })));
      const rounded = await harness.withClient((client) => accounting.updateJournalEntry(client, created.id, {
        description: 'Ajuste',
        entryDate: '2026-04-13',
        lines: [
          { accountCode: '451', debit: 30.004, credit: 0 },
          { accountCode: '61310001', debit: 0, credit: 30 },
        ],
      }));
      assert.equal(Number(rounded.total_debit), 30);
      assert.equal(Number(rounded.total_credit), 30);
    });
  });

  describe('opening balance sign (COA-2, COA-10)', () => {
    it('stored balance is debit-positive: a credit opening counts negative', async () => {
      assert.equal(accounting.debitSignedOpening('credit', 100), -100);
      assert.equal(accounting.debitSignedOpening('debit', 100), 100);

      const id = await insertLeaf('61310090');
      await harness.db.query('UPDATE chart_of_accounts SET opening_balance = 100 WHERE id = $1', [id]);
      await harness.withClient((client) => accounting.createJournalEntry(client, {
        description: 'Venda',
        referenceType: 'adjustment',
        branchId: 'branch-main',
        entryDate: '2026-04-14',
        lines: [
          { accountCode: '451', debit: 50, credit: 0 },
          { accountCode: '61310090', debit: 0, credit: 50 },
        ],
      }));
      await harness.withClient((client) => accounting.fastRecomputeCoaCurrentBalances(client));
      assert.equal(Number((await accountByCode('61310090')).current_balance), -150);

      await harness.withClient((client) => accounting.recomputeCoaCurrentBalances(client));
      assert.equal(Number((await accountByCode('61310090')).current_balance), -150);
    });

    it('editing the opening balance moves the stored balance with the right sign', async () => {
      const id = await insertLeaf('61310091');
      const res = await api('PUT', `/${id}`, { opening_balance: 200 });
      assert.equal(res.status, 200, JSON.stringify(res.body));
      assert.equal(Number(res.body.opening_balance), 200);
      assert.equal(Number(res.body.current_balance), -200);
    });
  });

  describe('editing posted accounts (COA-3/4/5/8/12/15)', () => {
    let postedId;
    let groupId;

    before(async () => {
      postedId = await insertLeaf('61310092');
      groupId = (await accountByCode('6131')).id;
      await harness.withClient((client) => accounting.createJournalEntry(client, {
        description: 'Venda',
        referenceType: 'adjustment',
        branchId: 'branch-main',
        entryDate: '2026-04-15',
        lines: [
          { accountCode: '451', debit: 10, credit: 0 },
          { accountCode: '61310092', debit: 0, credit: 10 },
        ],
      }));
    });

    it('refuses to turn a posted account into a group', async () => {
      const res = await api('PUT', `/${postedId}`, { is_header: true });
      assert.equal(res.status, 400);
      assert.match(res.body.error, /não pode passar a grupo/);
    });

    it('refuses to turn a group with children into a posting account', async () => {
      const res = await api('PUT', `/${groupId}`, { is_header: false });
      assert.equal(res.status, 400);
      assert.match(res.body.error, /não pode passar a conta de movimento/);
    });

    it('refuses to deactivate a posted account or a group with children', async () => {
      const posted = await api('PUT', `/${postedId}`, { is_active: false });
      assert.equal(posted.status, 400);
      const group = await api('PUT', `/${groupId}`, { is_active: false });
      assert.equal(group.status, 400);
      assert.equal(Number((await accountByCode('61310092')).is_active), 1);
    });

    it('refuses to change type or nature of a posted account', async () => {
      const res = await api('PUT', `/${postedId}`, { account_type: 'expense', account_nature: 'debit' });
      assert.equal(res.status, 400);
      assert.match(res.body.error, /tipo e a natureza/);
      const row = await accountByCode('61310092');
      assert.equal(row.account_type, 'revenue');
      assert.equal(row.account_nature, 'credit');
    });

    it('refuses to move a group under one of its own children', async () => {
      const res = await api('PUT', `/${groupId}`, { parent_id: postedId });
      assert.equal(res.status, 400);
      assert.match(res.body.error, /por baixo dela própria/);
    });

    it('an edit without parent_id keeps the parent', async () => {
      const res = await api('PUT', `/${postedId}`, { name: 'Vendas renomeadas' });
      assert.equal(res.status, 200, JSON.stringify(res.body));
      assert.equal(String(res.body.parent_id), String(groupId));
      assert.equal(res.body.name, 'Vendas renomeadas');
    });

    it('refuses an opening balance change once a month is closed', async () => {
      const periodId = randomUUID();
      await harness.db.query(
        `INSERT INTO accounting_periods (id, year, month, name, status) VALUES ($1, 2019, 1, 'Jan 2019', 'closed')`,
        [periodId],
      );
      try {
        const res = await api('PUT', `/${postedId}`, { opening_balance: 999 });
        assert.equal(res.status, 400);
        assert.match(res.body.error, /meses fechados/);
      } finally {
        await harness.db.query('DELETE FROM accounting_periods WHERE id = $1', [periodId]);
      }
    });
  });

  describe('read permissions (COA-7)', () => {
    const cashier = { id: 'user-cashier', role: 'cashier' };

    it('a cashier cannot open the trial balance, balance sheet or ledger', async () => {
      const tb = await api('GET', '/reports/trial-balance', undefined, cashier);
      assert.equal(tb.status, 403);
      const bs = await api('GET', '/reports/balance-sheet', undefined, cashier);
      assert.equal(bs.status, 403);
      const cash = await accountByCode('451');
      const ledger = await api('GET', `/${cash.id}/ledger`, undefined, cashier);
      assert.equal(ledger.status, 403);
    });

    it('a cashier sees the chart without amounts', async () => {
      const res = await api('GET', '/', undefined, cashier);
      assert.equal(res.status, 200);
      const rows = Array.isArray(res.body) ? res.body : res.body?.accounts || res.body?.rows || [];
      assert.ok(rows.length > 0);
      assert.ok(rows.every((row) => row.current_balance == null && row.opening_balance == null));
    });

    it('a branch-locked accountant sees other branches\' accounts without their amounts', async () => {
      const own = randomUUID();
      const other = randomUUID();
      for (const [id, code] of [[own, 'LJA'], [other, 'LJB']]) {
        await harness.db.query(
          `INSERT INTO branches (id, code, name, is_active, is_main, created_at, updated_at)
           VALUES ($1, $2, $3, 1, 0, datetime('now'), datetime('now'))`,
          [id, code, `Loja ${code}`],
        );
      }
      for (const [code, branchId] of [['45191071', own], ['45191072', other]]) {
        const accountId = await insertLeaf(code, { type: 'asset', nature: 'debit', parentCode: '451' });
        await harness.db.query(
          'UPDATE chart_of_accounts SET branch_id = $1, current_balance = 75 WHERE id = $2',
          [branchId, accountId],
        );
      }

      const res = await api('GET', '/', undefined, { id: 'user-acc-a', role: 'accountant', branchId: own });
      assert.equal(res.status, 200);
      const byCode = new Map(res.body.map((row) => [row.code, row]));
      assert.equal(Number(byCode.get('45191071').current_balance), 75);
      assert.ok(byCode.has('45191072'), 'other branch account still listed');
      assert.equal(byCode.get('45191072').current_balance, null);
      assert.notEqual(byCode.get('451').current_balance, null, 'shared accounts keep amounts');
    });
  });

  describe('HQ journal mirror (COA-16)', () => {
    let mirrorJournalPostedEvent;

    before(() => {
      ({ mirrorJournalPostedEvent } = require(path.join(BACKEND_SRC, 'sync/hqIngestMirror')));
    });

    function event(lines) {
      return {
        entry: {
          id: randomUUID(),
          entry_number: `FIL-${randomUUID().slice(0, 6)}`,
          entry_date: '2026-04-20',
          description: 'Filial',
          reference_type: 'sale',
          branch_id: 'branch-main',
        },
        lines,
      };
    }

    async function journalExists(id) {
      const r = await harness.db.query('SELECT COUNT(*) AS n FROM journal_entries WHERE id = $1', [id]);
      return Number(r.rows[0].n) > 0;
    }

    it('rejects an unbalanced entry and writes nothing', async () => {
      const payload = event([
        { account_code: '451', debit_amount: 100, credit_amount: 0 },
        { account_code: '61310001', debit_amount: 0, credit_amount: 90 },
      ]);
      await assert.rejects(() => mirrorJournalPostedEvent(payload, null), /não está equilibrado/);
      assert.equal(await journalExists(payload.entry.id), false);
    });

    it('rejects an entry with an account it cannot place, and writes nothing', async () => {
      const before451 = Number((await accountByCode('451')).current_balance);
      const payload = event([
        { account_code: '451', debit_amount: 40, credit_amount: 0 },
        { account_code: 'ZZ01', debit_amount: 0, credit_amount: 40 },
      ]);
      await assert.rejects(() => mirrorJournalPostedEvent(payload, null), /ZZ01/);
      assert.equal(await journalExists(payload.entry.id), false);
      assert.equal(Number((await accountByCode('451')).current_balance), before451);
    });

    it('creates a missing branch leaf under its group and mirrors the whole entry', async () => {
      const payload = event([
        { account_code: '451', debit_amount: 25, credit_amount: 0 },
        {
          account_code: '61310088',
          account_name: 'Vendas filial',
          account_parent_code: '6131',
          debit_amount: 0,
          credit_amount: 25,
        },
      ]);
      const result = await mirrorJournalPostedEvent(payload, null);
      assert.equal(result.mirrored, true);
      assert.equal(result.lines, 2);
      const leaf = await accountByCode('61310088');
      assert.equal(String(leaf.parent_id), String((await accountByCode('6131')).id));
      assert.equal(leaf.account_type, 'revenue');
      assert.equal(Number(leaf.current_balance), -25);
      const header = await harness.db.query(
        'SELECT total_debit, total_credit FROM journal_entries WHERE id = $1',
        [payload.entry.id],
      );
      assert.equal(Number(header.rows[0].total_debit), 25);
      assert.equal(Number(header.rows[0].total_credit), 25);
    });
  });

  describe('statement queries', () => {
    it('trial balance and balance sheet stay in balance from one journal scan', async () => {
      const code = '61310077';
      await insertLeaf(code);
      await harness.withClient((client) => accounting.createJournalEntry(client, {
        description: 'Março',
        referenceType: 'adjustment',
        branchId: 'branch-main',
        entryDate: '2026-03-15',
        lines: [
          { accountCode: '451', debit: 40, credit: 0 },
          { accountCode: code, debit: 0, credit: 40 },
        ],
      }));
      const tb = await api('GET', '/reports/trial-balance?start_date=2026-03-01&end_date=2026-03-31');
      assert.equal(tb.status, 200, JSON.stringify(tb.body));
      const sales = tb.body.find((row) => row.code === code);
      assert.equal(Number(sales.total_credits), 40);
      assert.equal(Number(sales.total_debits), 0);
      const debit = tb.body.reduce((sum, row) => sum + Number(row.total_debits || 0), 0);
      const credit = tb.body.reduce((sum, row) => sum + Number(row.total_credits || 0), 0);
      assert.equal(Math.round(debit * 100), Math.round(credit * 100));

      const bs = await api('GET', '/reports/balance-sheet?as_of=2026-03-31&previous_as_of=2025-12-31');
      assert.equal(bs.status, 200, JSON.stringify(bs.body));
      const row = bs.body.rows.find((item) => item.code === code);
      assert.equal(row.year_open_balance, 0);
      assert.ok(Number(row.current_balance) !== 0);
    });
  });

  describe('report math (COA-1, COA-11, COA-14)', () => {
    it('chart group totals count each balance once', () => {
      const { buildRolledBalanceById } = loadTsModule('src/lib/coaTreeBalances.ts');
      const rolled = buildRolledBalanceById([
        { id: 'c3', code: '3', is_header: true, current_balance: 0, parent_id: null },
        { id: 'c32', code: '32', is_header: true, current_balance: 0, parent_id: 'c3' },
        { id: 'c321', code: '321', is_header: true, current_balance: 0, parent_id: 'c32' },
        { id: 'leaf', code: '32110001', is_header: false, current_balance: 1000, parent_id: 'c321' },
        { id: 'orphan', code: '32110002', is_header: false, current_balance: 500, parent_id: null },
        { id: 'legacy', code: '322', is_header: true, current_balance: 200, parent_id: 'c32' },
      ]);
      assert.equal(rolled.get('c321'), 1500);
      assert.equal(rolled.get('legacy'), 200);
      assert.equal(rolled.get('c32'), 1700);
      assert.equal(rolled.get('c3'), 1700);
    });

    it('contra accounts count against their section', () => {
      const { sumSection, sectionValue } = loadTsModule('src/lib/reports/balanceSheet.ts');
      const rows = [
        { code: '3451', account_type: 'liability', account_nature: 'debit', current_balance: 300 },
        { code: '3452', account_type: 'liability', account_nature: 'credit', current_balance: 1000 },
        { code: '181', account_type: 'asset', account_nature: 'credit', current_balance: 400 },
        { code: '11', account_type: 'asset', account_nature: 'debit', current_balance: 2000 },
      ];
      assert.equal(sectionValue(rows[0], 'current_balance'), -300);
      assert.equal(sumSection(rows, 'liability', 'current_balance'), 700);
      assert.equal(sumSection(rows, 'asset', 'current_balance'), 1600);
    });

    it('net result is this fiscal year; earlier years are retained earnings', () => {
      const { balanceSheetResults } = loadTsModule('src/lib/reports/balanceSheet.ts');
      const rows = [
        {
          code: '61310001', account_type: 'revenue', account_nature: 'credit',
          current_balance: 1500, previous_balance: 900, year_open_balance: 1000, previous_year_open_balance: 600,
        },
        {
          code: '71', account_type: 'expense', account_nature: 'debit',
          current_balance: 700, previous_balance: 400, year_open_balance: 500, previous_year_open_balance: 300,
        },
      ];
      assert.deepEqual(balanceSheetResults(rows), {
        netCurrent: 300,
        netPrevious: 200,
        retainedCurrent: 500,
        retainedPrevious: 300,
      });
      const legacy = balanceSheetResults(rows.map(({ year_open_balance, previous_year_open_balance, ...r }) => r));
      assert.equal(legacy.netCurrent, 800);
      assert.equal(legacy.retainedCurrent, 0);
    });
  });
});
