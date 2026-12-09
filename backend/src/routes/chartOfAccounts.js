// Chart of Accounts API routes
const express = require('express');
const crypto = require('crypto');
const db = require('../db');
const { buildCoaTemplate, parseCoaTemplate } = require('../lib/coaTemplate');
const { requirePermission } = require('../middleware/requirePermission');
const { userHasPermission } = require('../lib/rolePermissions');
const { buildJournalBranchFilter } = require('../lib/branchIdMatch');
const { attachUserBranchScope, resolveListBranchId, isForeignBranch } = require('../middleware/branchScope');
const { auditErpSafe } = require('../lib/erpAudit');
const { fetchAccountLedger } = require('../lib/coaLedgerQuery');
const {
  journalFilteredSumSql,
  journalThroughEndJoinSql,
} = require('../lib/journalPeriodSums');
const {
  syncLinkedEntityNameFromCoa,
  deleteLinkedEntityFromCoa,
  closeDeletedLeafCodeGap,
  ensureLeafCodeGapsClosed,
  rewriteMovedCodes,
} = require('../lib/entityCoaAccounts');
const { debitSignedOpening, debitSignedOpeningSql } = require('../accounting');
const { isBranchCaixaLeafCode, upsertOperationalCaixaFromAccount } = require('../lib/branchCaixaAccounts');

const STATEMENT_PERMISSIONS = ['accounting_view', 'reports_financial'];
/** One account's lines: also opened from client, supplier and bank screens. */
const LEDGER_PERMISSIONS = [
  ...STATEMENT_PERMISSIONS,
  'reports_client_statement',
  'reports_supplier_statement',
  'client_manage',
  'purchase_create',
  'bank_manage',
];
const AMOUNT_PERMISSIONS = [...STATEMENT_PERMISSIONS, 'bank_manage'];

/** The server mounts this router behind the JWT gate; a missing user is a direct (test) call. */
function canReadAccountAmounts(user) {
  if (!user) return true;
  return AMOUNT_PERMISSIONS.some((id) => userHasPermission(user.role, user.permissionOverrides, id));
}

const COA_DISPLAY_TABS = new Set([
  'clientes', 'fornecedores', 'caixa', 'bancos',
  'ativos', 'recebimentos', 'custos', 'funcionarios', 'capital',
]);

async function runInTransaction(work) {
  if (db.pool) {
    const client = await db.pool.connect();
    try {
      await client.query('BEGIN');
      const result = await work(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      try { await client.query('ROLLBACK'); } catch (_) { /* ignore */ }
      throw error;
    } finally {
      client.release();
    }
  }
  await db.query('BEGIN');
  try {
    const result = await work(db);
    await db.query('COMMIT');
    return result;
  } catch (error) {
    try { await db.query('ROLLBACK'); } catch (_) { /* ignore */ }
    throw error;
  }
}

function normalizeDisplayTab(raw) {
  const value = String(raw || '').trim();
  return COA_DISPLAY_TABS.has(value) ? value : null;
}

const TAB_ACCOUNT_TYPE = {
  clientes: 'asset',
  fornecedores: 'liability',
  caixa: 'asset',
  bancos: 'asset',
  ativos: 'asset',
  recebimentos: 'revenue',
  custos: 'expense',
  funcionarios: 'expense',
  capital: 'equity',
};

function accountingForTab(tab) {
  const key = normalizeDisplayTab(tab);
  if (!key) return null;
  const accountType = TAB_ACCOUNT_TYPE[key];
  const nature = (accountType === 'liability' || accountType === 'equity' || accountType === 'revenue')
    ? 'credit'
    : 'debit';
  return { accountType, nature };
}

async function cascadeDisplayTab(dbConn, rootId, displayTab) {
  const tab = normalizeDisplayTab(displayTab);
  const accounting = accountingForTab(tab);
  const tree = await dbConn.query(`
    WITH RECURSIVE tree AS (
      SELECT id FROM chart_of_accounts WHERE id = $1
      UNION ALL
      SELECT c.id
      FROM chart_of_accounts c
      INNER JOIN tree t ON c.parent_id = t.id
    )
    SELECT id FROM tree
  `, [rootId]);
  const ids = (tree.rows || []).map((row) => row.id).filter(Boolean);
  if (!ids.length) return [];
  const placeholders = (offset) => ids.map((_, index) => `$${index + offset}`).join(', ');
  await dbConn.query(
    `UPDATE chart_of_accounts
     SET display_tab = $1, updated_at = CURRENT_TIMESTAMP
     WHERE id IN (${placeholders(2)})`,
    [tab, ...ids],
  );
  if (accounting) {
    // Posted history is read with the account's nature, so only accounts without lines take the tab's.
    await dbConn.query(
      `UPDATE chart_of_accounts
       SET account_type = $1,
           account_nature = $2,
           current_balance = CASE WHEN $2 = 'credit'
             THEN -COALESCE(opening_balance, 0) ELSE COALESCE(opening_balance, 0) END
       WHERE id IN (${placeholders(3)})
         AND NOT EXISTS (
           SELECT 1 FROM journal_entry_lines jel
           WHERE CAST(jel.account_id AS TEXT) = CAST(chart_of_accounts.id AS TEXT)
              OR CAST(jel.account_id AS TEXT) = CAST(chart_of_accounts.code AS TEXT)
         )`,
      [accounting.accountType, accounting.nature, ...ids],
    );
  }
  return ids;
}

async function syncCaixaRegisterFromAccount(account) {
  if (!account || !isBranchCaixaLeafCode(account.code) || account.is_header) return;
  const branchId = String(account.branch_id || '').trim();
  if (!branchId) return;
  let branchName = '';
  try {
    const br = await db.query(
      'SELECT name FROM branches WHERE CAST(id AS TEXT) = $1 LIMIT 1',
      [branchId],
    );
    branchName = br.rows[0]?.name || '';
  } catch { /* ignore */ }
  await upsertOperationalCaixaFromAccount(db, account, branchName);
}

let leafGapCloseFlight = null;
function scheduleLeafGapClose(database) {
  if (leafGapCloseFlight) return;
  leafGapCloseFlight = Promise.resolve()
    .then(() => ensureLeafCodeGapsClosed(database))
    .catch((err) => console.warn('[CHART OF ACCOUNTS] leaf gap close:', err.message))
    .finally(() => { leafGapCloseFlight = null; });
}

module.exports = function(broadcastTable) {
  const router = express.Router();
  router.use(attachUserBranchScope);

  const idText = (col) => (db.engine === 'postgres' ? `${col}::text` : `CAST(${col} AS TEXT)`);
  const postedClauseSql = () => (db.engine === 'postgres'
    ? '(je.is_posted IS DISTINCT FROM false)'
    : '(je.is_posted = 1 OR je.is_posted IS NULL OR je.is_posted = true)');
  const activeClauseSql = (alias = 'coa') => (db.engine === 'postgres'
    ? `(${alias}.is_active IS DISTINCT FROM false)`
    : `(${alias}.is_active = 1 OR ${alias}.is_active IS NULL OR ${alias}.is_active = true)`);

  const flagTrue = (v) => v === true || v === 1 || v === '1' || v === 't' || v === 'true';
  const flagFalse = (v) => v === false || v === 0 || v === '0' || v === 'f' || v === 'false';

  /** Journals may store the account UUID or, on old rows, the code. */
  async function accountHasJournalLines(q, account) {
    const result = await q.query(
      `SELECT 1 FROM journal_entry_lines
        WHERE ${idText('account_id')} = ${idText('$1')}
           OR ${idText('account_id')} = ${idText('$2')}
        LIMIT 1`,
      [account.id, String(account.code || '')],
    );
    return result.rows.length > 0;
  }

  async function accountHasActiveChildren(q, accountId) {
    const result = await q.query(
      `SELECT 1 FROM chart_of_accounts
        WHERE parent_id = $1 AND ${activeClauseSql('chart_of_accounts')}
        LIMIT 1`,
      [accountId],
    );
    return result.rows.length > 0;
  }

  async function isSelfOrDescendant(q, accountId, candidateParentId) {
    const seen = new Set();
    let current = candidateParentId ? String(candidateParentId) : '';
    while (current && !seen.has(current)) {
      if (current === String(accountId)) return true;
      seen.add(current);
      const row = await q.query('SELECT parent_id FROM chart_of_accounts WHERE id = $1 LIMIT 1', [current]);
      current = row.rows[0]?.parent_id ? String(row.rows[0].parent_id) : '';
    }
    return false;
  }

  async function hasClosedAccountingPeriod(q) {
    try {
      const result = await q.query(`SELECT 1 FROM accounting_periods WHERE status <> 'open' LIMIT 1`);
      return result.rows.length > 0;
    } catch (_) {
      return false;
    }
  }

  /** current_balance = signed opening + posted lines, so the chart matches the trial balance. */
  async function refreshStoredBalance(q, accountId) {
    const account = await q.query('SELECT id, code FROM chart_of_accounts WHERE id = $1 LIMIT 1', [accountId]);
    const row = account.rows[0];
    if (!row) return;
    const net = await q.query(
      `SELECT COALESCE(SUM(COALESCE(jel.debit_amount, 0) - COALESCE(jel.credit_amount, 0)), 0) AS net
         FROM journal_entry_lines jel
         INNER JOIN journal_entries je ON ${idText('je.id')} = ${idText('jel.journal_entry_id')}
        WHERE ${postedClauseSql()}
          AND (${idText('jel.account_id')} = ${idText('$1')} OR ${idText('jel.account_id')} = ${idText('$2')})`,
      [row.id, String(row.code || '')],
    );
    await q.query(
      `UPDATE chart_of_accounts
          SET current_balance = ${debitSignedOpeningSql()} + $1, updated_at = CURRENT_TIMESTAMP
        WHERE id = $2`,
      [Number(net.rows[0]?.net) || 0, row.id],
    );
  }

  /**
   * Live journal net per account — SAME match rules as GET /:id/ledger
   * (cast joins on journal id + account id OR PGC code).
   */
  function journalNetSubquery() {
    const posted = postedClauseSql();
    return `
      SELECT u.account_key AS account_key, SUM(u.net) AS net
      FROM (
        SELECT ${idText('jel.account_id')} AS account_key,
               COALESCE(jel.debit_amount, 0) - COALESCE(jel.credit_amount, 0) AS net
        FROM journal_entry_lines jel
        INNER JOIN journal_entries je
          ON ${idText('je.id')} = ${idText('jel.journal_entry_id')}
        WHERE ${posted}
        UNION ALL
        SELECT ${idText('coa_c.id')} AS account_key,
               COALESCE(jel.debit_amount, 0) - COALESCE(jel.credit_amount, 0) AS net
        FROM journal_entry_lines jel
        INNER JOIN journal_entries je
          ON ${idText('je.id')} = ${idText('jel.journal_entry_id')}
        INNER JOIN chart_of_accounts coa_c
          ON ${idText('coa_c.code')} = ${idText('jel.account_id')}
        WHERE ${posted}
          AND ${idText('coa_c.id')} <> ${idText('jel.account_id')}
      ) u
      GROUP BY u.account_key
    `;
  }

  // Fast by default (stored current_balance). Pass ?liveBalances=1 for journal-join parity.
  // Do not recompute balances on list GET — that full journal scan stalled invoices/journals.

  router.get('/', async (req, res) => {
    const wantLive = /^(1|true|yes)$/i.test(String(req.query.liveBalances || ''));
    // Pickers (clients, suppliers, caixa, expenses) need codes and names; amounts need an accounting right.
    // Another branch's caixa/bank rows stay listed (transfers pick them) but without their amounts.
    const hideAmounts = !canReadAccountAmounts(req.user);
    const send = (rows) => res.json(rows.map((row) => (
      hideAmounts || isForeignBranch(req.branchScope, row.branch_id)
        ? { ...row, current_balance: null, opening_balance: null }
        : row
    )));
    try {
      // Startup already closes number gaps. Doing it again here held the chart
      // list (and every screen that loads it) until a full rewrite finished.
      scheduleLeafGapClose(db);
      const balanceExpr = wantLive
        ? `${debitSignedOpeningSql('coa')} + COALESCE(j.net, 0)`
        : `COALESCE(coa.current_balance, ${debitSignedOpeningSql('coa')})`;
      const joinLive = wantLive
        ? `LEFT JOIN (
          ${journalNetSubquery()}
        ) j ON j.account_key = ${idText('coa.id')}`
        : '';

      const result = await db.query(`
        SELECT 
          coa.id,
          coa.code,
          coa.name,
          coa.description,
          coa.account_type,
          coa.account_nature,
          coa.parent_id,
          coa.level,
          coa.is_header,
          coa.is_active,
          coa.opening_balance,
          coa.branch_id,
          coa.display_tab,
          coa.created_at,
          coa.updated_at,
          parent.name as parent_name,
          parent.code as parent_code,
          COALESCE(coa.children_count, 0) as children_count,
          ${balanceExpr} AS current_balance
        FROM chart_of_accounts coa
        LEFT JOIN chart_of_accounts parent ON coa.parent_id = parent.id
        ${joinLive}
        WHERE ${activeClauseSql('coa')}
        ORDER BY coa.code
      `);
      res.set('Cache-Control', 'no-store');
      send(result.rows);
    } catch (error) {
      console.error('[CHART OF ACCOUNTS ERROR]', error);
      try {
        const fallback = await db.query(`
          SELECT 
            coa.id, coa.code, coa.name, coa.description, coa.account_type, coa.account_nature,
            coa.parent_id, coa.level, coa.is_header, coa.is_active, coa.opening_balance,
            coa.branch_id, coa.created_at, coa.updated_at,
            parent.name as parent_name, parent.code as parent_code,
            COALESCE(coa.children_count, 0) as children_count,
            COALESCE(coa.current_balance, ${debitSignedOpeningSql('coa')}) AS current_balance
          FROM chart_of_accounts coa
          LEFT JOIN chart_of_accounts parent ON coa.parent_id = parent.id
          WHERE ${activeClauseSql('coa')}
          ORDER BY coa.code
        `);
        res.set('Cache-Control', 'no-store');
        send(fallback.rows);
      } catch (e2) {
        res.status(500).json({ error: 'Failed to fetch accounts' });
      }
    }
  });

  router.post('/recompute-balances', requirePermission('admin_settings', 'accounting_create'), async (req, res) => {
    try {
      const { repairParentEntityCoaPostings } = require('../lib/repairParentEntityCoa');
      const { fastRecomputeCoaCurrentBalances, recomputeCoaCurrentBalances } = require('../accounting');
      const repair = await repairParentEntityCoaPostings(db, { dryRun: false });
      let result;
      try {
        result = await fastRecomputeCoaCurrentBalances(db);
      } catch (_) {
        result = await recomputeCoaCurrentBalances(db);
      }
      broadcastTable('chart_of_accounts');
      res.json({ success: true, repair, ...result });
    } catch (error) {
      console.error('[CHART OF ACCOUNTS ERROR]', error);
      res.status(500).json({ error: 'Failed to recompute account balances' });
    }
  });

  /** One journal scan for every as-of date. Closing is opening plus nature-signed movement. */
  function closingFromMovement(row, debit, credit) {
    const opening = Number(row.opening_balance) || 0;
    const net = String(row.account_nature || '').toLowerCase() === 'debit'
      ? debit - credit
      : credit - debit;
    return opening + net;
  }

  async function accountMovementsThrough(dates, branchId) {
    const unique = [...new Set(dates.filter(Boolean))].sort();
    if (!unique.length) return { dates: unique, rows: [] };
    const params = [...unique];
    let branchFilter = '';
    if (branchId) {
      const branchClause = await buildJournalBranchFilter(db, branchId, params.length + 1);
      if (branchClause.sql) {
        branchFilter = branchClause.sql;
        params.push(...branchClause.params);
      }
    }
    const sumCols = unique.map((_, i) => `
      SUM(CASE WHEN je.entry_date <= $${i + 1} THEN COALESCE(jel.debit_amount, 0) ELSE 0 END) AS d${i},
      SUM(CASE WHEN je.entry_date <= $${i + 1} THEN COALESCE(jel.credit_amount, 0) ELSE 0 END) AS c${i}`).join(',');
    const picked = unique.map((_, i) => `COALESCE(m.d${i}, 0) AS d${i}, COALESCE(m.c${i}, 0) AS c${i}`).join(',');
    const cap = unique.length ? `AND je.entry_date <= $${unique.length}` : '';
    const result = await db.query(
      `
        SELECT
          coa.id, coa.code, coa.name, coa.account_type, coa.account_nature,
          coa.level, coa.is_header, coa.opening_balance,
          ${picked}
        FROM chart_of_accounts coa
        LEFT JOIN (
          SELECT jel.account_id, ${sumCols}
          FROM journal_entry_lines jel
          INNER JOIN journal_entries je
            ON je.id = jel.journal_entry_id AND je.is_posted = true ${cap} ${branchFilter}
          GROUP BY jel.account_id
        ) m ON m.account_id = coa.id
        WHERE coa.is_active = true
        ORDER BY coa.code
      `,
      params,
    );
    return { dates: unique, rows: result.rows };
  }

  // Report routes must be registered before /:id
  router.get('/reports/balance-sheet', requirePermission(...STATEMENT_PERMISSIONS), async (req, res) => {
    try {
      const asOf = String(req.query.as_of || '').trim();
      if (!asOf) {
        return res.status(400).json({ error: 'as_of query parameter is required' });
      }
      const previousAsOf = String(req.query.previous_as_of || '').trim() || null;
      const scopedBranchId = resolveListBranchId(req, req.query.branchId);
      if (scopedBranchId === undefined) {
        return res.json({ as_of: asOf, previous_as_of: previousAsOf, rows: [] });
      }
      const branchId = scopedBranchId || null;

      // Calendar fiscal year: profit up to the previous 31 December is retained earnings.
      const priorYearEnd = (date) => {
        const year = Number(String(date || '').slice(0, 4));
        return Number.isFinite(year) && year > 1900 ? `${year - 1}-12-31` : null;
      };
      const yearOpen = priorYearEnd(asOf);
      const previousYearOpen = previousAsOf ? priorYearEnd(previousAsOf) : null;
      const { dates, rows: movements } = await accountMovementsThrough(
        [asOf, previousAsOf, yearOpen, previousYearOpen],
        branchId,
      );
      const at = (row, date) => {
        if (!date) return 0;
        const index = dates.indexOf(date);
        if (index < 0) return 0;
        return closingFromMovement(row, Number(row[`d${index}`]) || 0, Number(row[`c${index}`]) || 0);
      };

      const rows = movements.map((row) => ({
        id: row.id,
        code: row.code,
        name: row.name,
        account_type: row.account_type,
        account_nature: row.account_nature,
        level: row.level,
        is_header: !!row.is_header,
        current_balance: at(row, asOf),
        previous_balance: at(row, previousAsOf),
        year_open_balance: at(row, yearOpen),
        previous_year_open_balance: at(row, previousYearOpen),
      }));

      res.json({
        as_of: asOf,
        previous_as_of: previousAsOf,
        rows,
      });
    } catch (error) {
      console.error('[CHART OF ACCOUNTS ERROR]', error);
      res.status(500).json({ error: 'Failed to generate balance sheet' });
    }
  });

  router.get('/reports/trial-balance', requirePermission(...STATEMENT_PERMISSIONS), async (req, res) => {
    try {
      const { start_date, end_date, branchId } = req.query;
      const scopedBranchId = resolveListBranchId(req, branchId);
      if (scopedBranchId === undefined) return res.json([]);

      const hasPeriod = Boolean(start_date && end_date);
      const params = [];
      let movementSql;
      if (hasPeriod) {
        params.push(start_date, end_date);
        movementSql = `
          SUM(CASE WHEN je.entry_date BETWEEN $1 AND $2 THEN COALESCE(jel.debit_amount, 0) ELSE 0 END) AS period_debit,
          SUM(CASE WHEN je.entry_date BETWEEN $1 AND $2 THEN COALESCE(jel.credit_amount, 0) ELSE 0 END) AS period_credit,
          SUM(CASE WHEN je.entry_date < $1 THEN COALESCE(jel.debit_amount, 0) ELSE 0 END) AS before_debit,
          SUM(CASE WHEN je.entry_date < $1 THEN COALESCE(jel.credit_amount, 0) ELSE 0 END) AS before_credit,
          SUM(CASE WHEN je.entry_date <= $2 THEN COALESCE(jel.debit_amount, 0) ELSE 0 END) AS close_debit,
          SUM(CASE WHEN je.entry_date <= $2 THEN COALESCE(jel.credit_amount, 0) ELSE 0 END) AS close_credit`;
      } else {
        movementSql = `
          SUM(COALESCE(jel.debit_amount, 0)) AS period_debit,
          SUM(COALESCE(jel.credit_amount, 0)) AS period_credit,
          0 AS before_debit,
          0 AS before_credit,
          SUM(COALESCE(jel.debit_amount, 0)) AS close_debit,
          SUM(COALESCE(jel.credit_amount, 0)) AS close_credit`;
      }
      let postedLimit = hasPeriod ? 'AND je.entry_date <= $2' : '';
      let branchFilter = '';
      if (scopedBranchId) {
        const branchClause = await buildJournalBranchFilter(db, scopedBranchId, params.length + 1);
        if (branchClause.sql) {
          branchFilter = branchClause.sql;
          params.push(...branchClause.params);
        }
      }
      const signed = (debit, credit) =>
        `COALESCE(coa.opening_balance, 0) + CASE WHEN coa.account_nature = 'debit' THEN ${debit} - ${credit} ELSE ${credit} - ${debit} END`;
      const openingSelect = hasPeriod
        ? `${signed('COALESCE(m.before_debit, 0)', 'COALESCE(m.before_credit, 0)')} AS opening_balance`
        : 'coa.opening_balance';

      const result = await db.query(`
        SELECT
          coa.id,
          coa.code,
          coa.name,
          coa.account_type,
          coa.account_nature,
          coa.level,
          coa.is_header,
          ${openingSelect},
          COALESCE(m.period_debit, 0) AS total_debits,
          COALESCE(m.period_credit, 0) AS total_credits,
          ${signed('COALESCE(m.close_debit, 0)', 'COALESCE(m.close_credit, 0)')} AS closing_balance
        FROM chart_of_accounts coa
        LEFT JOIN (
          SELECT jel.account_id, ${movementSql}
          FROM journal_entry_lines jel
          INNER JOIN journal_entries je
            ON je.id = jel.journal_entry_id AND je.is_posted = true ${postedLimit} ${branchFilter}
          GROUP BY jel.account_id
        ) m ON m.account_id = coa.id
        WHERE coa.is_active = true
        ORDER BY coa.code
      `, params);

      res.json(result.rows);
    } catch (error) {
      console.error('[CHART OF ACCOUNTS ERROR]', error);
      res.status(500).json({ error: 'Failed to generate trial balance' });
    }
  });

  // Find-or-create one supplier leaf (321xxxxx) — used by purchase Save.
  // Never download the full chart for a single ensure (Tailscale).
  router.post('/ensure-supplier', requirePermission('purchase_create', 'accounting_create', 'admin_settings'), async (req, res) => {
    let client = null;
    try {
      const name = String(req.body?.name || req.body?.supplierName || '').trim();
      const nif = String(req.body?.nif || req.body?.supplierNif || '').trim() || null;
      const parentCode = String(req.body?.parentCode || req.body?.accountParentCode || '').trim() || undefined;
      if (!name) {
        return res.status(400).json({ error: 'Supplier name is required' });
      }
      const { ensureSupplierSubAccount } = require('../lib/entityCoaAccounts');
      if (db.engine === 'postgres' && db.pool) {
        client = await db.pool.connect();
      }
      const q = client || db;
      const code = await ensureSupplierSubAccount(q, name, nif, parentCode);
      if (!code) {
        return res.status(500).json({ error: 'Failed to ensure supplier account' });
      }
      const row = await q.query(
        `SELECT id, code, name, description, parent_id FROM chart_of_accounts WHERE code = $1 LIMIT 1`,
        [code],
      );
      try { broadcastTable('chart_of_accounts'); } catch (_) { /* ignore */ }
      res.json({
        id: row.rows[0]?.id || null,
        code,
        name: row.rows[0]?.name || name,
        description: row.rows[0]?.description || null,
        parent_id: row.rows[0]?.parent_id || null,
      });
    } catch (error) {
      console.error('[CHART OF ACCOUNTS ensure-supplier]', error);
      res.status(500).json({ error: error.message || 'Failed to ensure supplier account' });
    } finally {
      if (client) {
        try { client.release(); } catch (_) { /* ignore */ }
      }
    }
  });

  // Move a leaf under a category without dropping its journal UUID.
  router.post('/move-entity-leaf', requirePermission('accounting_create', 'purchase_create', 'admin_settings'), async (req, res) => {
    try {
      const { moveEntityLeafToParent } = require('../lib/entityCoaAccounts');
      const parentCode = String(req.body?.parentCode || req.body?.accountParentCode || '').trim();
      const accountId = String(req.body?.accountId || req.body?.id || '').trim() || null;
      const name = String(req.body?.name || req.body?.supplierName || '').trim() || null;
      const nif = String(req.body?.nif || req.body?.supplierNif || '').trim() || null;
      if (!parentCode) {
        return res.status(400).json({ error: 'parentCode is required' });
      }
      if (!accountId && !name && !nif) {
        return res.status(400).json({ error: 'accountId or supplier name/NIF is required' });
      }
      const result = await moveEntityLeafToParent(db, { accountId, name, nif, parentCode });
      await broadcastTable('chart_of_accounts');
      auditErpSafe(req, {
        table: 'chart_of_accounts',
        id: result.id,
        action: 'update',
        description: result.moved
          ? `Conta movida: ${result.oldCode} → ${result.newCode} (${result.parentCode})`
          : `Conta já está em ${result.parentCode}`,
        newValues: result,
      });
      res.json(result);
    } catch (error) {
      console.error('[CHART OF ACCOUNTS move-entity-leaf]', error);
      res.status(400).json({ error: error.message || 'Failed to move account' });
    }
  });

  router.post('/ensure-entity-leaves', requirePermission('accounting_create', 'admin_settings'), async (req, res) => {
    let client = null;
    try {
      const { repairParentEntityCoaPostings } = require('../lib/repairParentEntityCoa');
      const { fastRecomputeCoaCurrentBalances } = require('../accounting');
      if (db.engine === 'postgres' && db.pool) {
        client = await db.pool.connect();
      }
      const q = client || db;
      const result = await repairParentEntityCoaPostings(q, {
        dryRun: false,
        classifyOrphans: false,
        pruneUnused: true,
      });
      if ((result.moved || 0) > 0) {
        try { await fastRecomputeCoaCurrentBalances(q); } catch (_) { /* balances refresh later */ }
      }
      try { broadcastTable('chart_of_accounts'); } catch (_) { /* ignore */ }
      res.json(result);
    } catch (error) {
      console.error('[CHART OF ACCOUNTS ensure-entity-leaves]', error);
      res.status(500).json({ error: error.message || 'Failed to repair supplier/customer postings' });
    } finally {
      if (client) {
        try { client.release(); } catch (_) { /* ignore */ }
      }
    }
  });

  // Accounts only: codes, names, parents. No balances and no journals.
  router.get('/template', requirePermission('accounting_view', 'admin_settings'), async (req, res) => {
    try {
      const result = await db.query(`
        SELECT coa.code, coa.name, coa.description, coa.account_type, coa.account_nature,
               coa.level, coa.is_header, coa.display_tab, parent.code AS parent_code
        FROM chart_of_accounts coa
        LEFT JOIN chart_of_accounts parent ON parent.id = coa.parent_id
        WHERE coa.is_active = true
        ORDER BY coa.level, coa.code
      `);
      res.json(buildCoaTemplate(result.rows || []));
    } catch (error) {
      console.error('[CHART OF ACCOUNTS template export]', error);
      res.status(500).json({ error: 'Failed to export chart template' });
    }
  });

  router.post('/template', requirePermission('admin_settings'), async (req, res) => {
    try {
      const accounts = parseCoaTemplate(req.body);
      const result = await runInTransaction(async (q) => {
        let inserted = 0;
        let updated = 0;
        const keptStructure = new Set();
        const skippedInactive = [];
        const protectedPosted = [];
        for (const account of accounts) {
          const found = await q.query(
            'SELECT id, code, is_active FROM chart_of_accounts WHERE code = $1 LIMIT 1',
            [account.code],
          );
          const current = found.rows[0];
          if (current && flagFalse(current.is_active)) {
            skippedInactive.push(account.code);
            keptStructure.add(account.code);
            continue;
          }
          if (current && await accountHasJournalLines(q, current)) {
            // Posted history is read with this type, nature and header flag: names only.
            await q.query(
              `UPDATE chart_of_accounts
                 SET name = $1, description = $2, display_tab = $3, updated_at = CURRENT_TIMESTAMP
               WHERE id = $4`,
              [account.name, account.description, account.display_tab, current.id],
            );
            protectedPosted.push(account.code);
            keptStructure.add(account.code);
            updated += 1;
            continue;
          }
          if (current) {
            await q.query(
              `UPDATE chart_of_accounts
                 SET name = $1, description = $2, account_type = $3, account_nature = $4,
                     level = $5, is_header = $6, display_tab = $7,
                     current_balance = CASE WHEN $4 = 'credit'
                       THEN -COALESCE(opening_balance, 0) ELSE COALESCE(opening_balance, 0) END,
                     updated_at = CURRENT_TIMESTAMP
               WHERE id = $8`,
              [
                account.name,
                account.description,
                account.account_type,
                account.account_nature,
                account.level,
                account.is_header,
                account.display_tab,
                current.id,
              ],
            );
            updated += 1;
            continue;
          }
          await q.query(
            `INSERT INTO chart_of_accounts
               (id, code, name, description, account_type, account_nature, level, is_header,
                is_active, opening_balance, current_balance, display_tab)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, true, 0, 0, $9)`,
            [
              crypto.randomUUID(),
              account.code,
              account.name,
              account.description,
              account.account_type,
              account.account_nature,
              account.level,
              account.is_header,
              account.display_tab,
            ],
          );
          inserted += 1;
        }

        const idRows = await q.query('SELECT id, code FROM chart_of_accounts');
        const idByCode = new Map((idRows.rows || []).map((row) => [String(row.code), row.id]));
        const missingParents = [];
        for (const account of accounts) {
          if (keptStructure.has(account.code)) continue;
          const parentId = account.parent_code ? (idByCode.get(account.parent_code) || null) : null;
          if (account.parent_code && !parentId) {
            missingParents.push(account.code);
            continue;
          }
          await q.query(
            'UPDATE chart_of_accounts SET parent_id = $1 WHERE code = $2',
            [parentId, account.code],
          );
        }
        await q.query(`
          UPDATE chart_of_accounts
          SET children_count = (
            SELECT COUNT(*) FROM chart_of_accounts child
            WHERE child.parent_id = chart_of_accounts.id AND child.is_active = true
          )
        `);
        return { inserted, updated, missingParents, skippedInactive, protectedPosted };
      });
      if (broadcastTable) {
        try { await broadcastTable('chart_of_accounts'); } catch (_) { /* non-fatal */ }
      }
      res.json({ success: true, ...result });
    } catch (error) {
      const status = error.status || 500;
      if (status >= 500) console.error('[CHART OF ACCOUNTS template import]', error);
      res.status(status).json({ error: error.message || 'Failed to import chart template' });
    }
  });

  // Get accounts by type
  router.get('/type/:type', async (req, res) => {
    try {
      const { type } = req.params;
      const result = await db.query(`
        SELECT * FROM chart_of_accounts 
        WHERE account_type = $1 AND is_active = true
        ORDER BY code
      `, [type]);
      res.json(result.rows);
    } catch (error) {
      console.error('[CHART OF ACCOUNTS ERROR]', error);
      res.status(500).json({ error: 'Failed to fetch accounts by type' });
    }
  });

  // Get account by ID
  router.get('/:id', async (req, res) => {
    try {
      const { id } = req.params;
      const result = await db.query(`
        SELECT 
          coa.*,
          parent.name as parent_name,
          parent.code as parent_code
        FROM chart_of_accounts coa
        LEFT JOIN chart_of_accounts parent ON coa.parent_id = parent.id
        WHERE coa.id = $1
      `, [id]);
      
      if (result.rows.length === 0) {
        return res.status(404).json({ error: 'Account not found' });
      }
      res.json(result.rows[0]);
    } catch (error) {
      console.error('[CHART OF ACCOUNTS ERROR]', error);
      res.status(500).json({ error: 'Failed to fetch account' });
    }
  });

  // Get children of an account
  router.get('/:id/children', async (req, res) => {
    try {
      const { id } = req.params;
      const result = await db.query(`
        SELECT * FROM chart_of_accounts 
        WHERE parent_id = $1 AND is_active = true
        ORDER BY code
      `, [id]);
      res.json(result.rows);
    } catch (error) {
      console.error('[CHART OF ACCOUNTS ERROR]', error);
      res.status(500).json({ error: 'Failed to fetch child accounts' });
    }
  });

  // Create new account
  router.post('/', requirePermission('accounting_create'), async (req, res) => {
    try {
      const { 
        name, description, account_type, account_nature,
        parent_id, level, is_header, opening_balance, branch_id, display_tab
      } = req.body;
      let { code } = req.body;
      const wantHeader = is_header === true || is_header === 1 || is_header === 'true';

      // Validate required fields
      if (!code || !name || !account_type || !account_nature) {
        return res.status(400).json({ error: 'Missing required fields' });
      }

      const {
        claimChartAccountCode,
        nextEntityAccountCode,
        forceEightDigitLeaf,
        isCompactCategoryParent,
        promoteToCategoryHeader,
        SUPPLIER_PARENT_CODE,
        CLIENT_PARENT_CODE,
        CASH_PARENT_CODE,
      } = require('../lib/entityCoaAccounts');

      // Leaves are always 8 digits (32100001, 45100001, 43110001). Categories keep compact codes.
      if (!wantHeader && String(code).trim().length < 8) {
        let parentCode = '';
        if (parent_id) {
          const parentRow = await db.query(
            'SELECT code FROM chart_of_accounts WHERE id = $1 LIMIT 1',
            [parent_id],
          );
          parentCode = String(parentRow.rows[0]?.code || '').trim();
        }
        let resolvedParent = parentCode;
        if (parentCode === '32') resolvedParent = SUPPLIER_PARENT_CODE;
        else if (parentCode === '31') resolvedParent = CLIENT_PARENT_CODE;
        else if (isCompactCategoryParent(parentCode)) {
          resolvedParent = parentCode;
        } else if (String(code).startsWith('311')) {
          resolvedParent = CLIENT_PARENT_CODE;
        } else if (String(code).startsWith('321')) {
          resolvedParent = SUPPLIER_PARENT_CODE;
        } else if (String(code).startsWith('45')) {
          resolvedParent = parentCode || CASH_PARENT_CODE;
        } else if (isCompactCategoryParent(String(code).replace(/\d$/, ''))) {
          resolvedParent = String(code).replace(/\d$/, '');
        }
        if (resolvedParent && String(resolvedParent).length < 8) {
          const used = await db.query(
            'SELECT code, is_header FROM chart_of_accounts WHERE CAST(code AS TEXT) LIKE $1',
            [`${resolvedParent}%`],
          );
          const next = nextEntityAccountCode(
            resolvedParent,
            (used.rows || []).map((r) => r.code),
            (used.rows || []).filter((r) => r.is_header === true || r.is_header === 1).map((r) => r.code),
          );
          if (next) code = next;
        }
      }

      if (!wantHeader && !/^\d{8}$/.test(String(code || '').trim())) {
        const fixed = await forceEightDigitLeaf(db, { code, parentId: parent_id });
        if (fixed.code) code = fixed.code;
        if (fixed.parentId) parent_id = fixed.parentId;
        if (fixed.level) level = fixed.level;
      }
      if (wantHeader && String(code || '').trim().length >= 8) {
        return res.status(400).json({ error: 'Um grupo tem de ter menos de 8 dígitos.' });
      }
      if (!wantHeader && !/^\d{8}$/.test(String(code || '').trim())) {
        return res.status(400).json({
          error: 'Uma conta nova tem de ter 8 dígitos. Escolha um grupo, como 451 ou 4512.',
        });
      }

      const claim = await claimChartAccountCode(db, { code, isHeader: wantHeader });
      if (claim.code) code = claim.code;
      if (claim.action === 'reuse' && claim.row?.id) {
        const reused = await db.query(`
          UPDATE chart_of_accounts SET
            name = $1,
            description = COALESCE($2, description),
            account_type = $3,
            account_nature = $4,
            parent_id = $5,
            level = COALESCE($6, level),
            is_header = $7,
            is_active = true,
            opening_balance = COALESCE($8, opening_balance),
            updated_at = CURRENT_TIMESTAMP
          WHERE id = $9
          RETURNING *
        `, [name, description, account_type, account_nature, parent_id || null, level || 1, wantHeader, opening_balance || 0, claim.row.id]);
        if (reused.rows[0]) {
          await refreshStoredBalance(db, claim.row.id);
          const fresh = await db.query('SELECT * FROM chart_of_accounts WHERE id = $1', [claim.row.id]);
          reused.rows[0] = fresh.rows[0] || reused.rows[0];
        }
        await promoteToCategoryHeader(db, parent_id);
        await broadcastTable('chart_of_accounts');
        auditErpSafe(req, {
          table: 'chart_of_accounts',
          id: reused.rows[0]?.id,
          action: 'create',
          description: `Conta reactivada: ${code} — ${name}`,
          newValues: { code, name, account_type, account_nature },
        });
        return res.status(201).json(reused.rows[0]);
      }

      const result = await db.query(`
        INSERT INTO chart_of_accounts 
        (code, name, description, account_type, account_nature, parent_id, level, is_header, opening_balance, current_balance, branch_id, display_tab)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $12, $10, $11)
        RETURNING *
      `, [
        code, name, description, account_type, account_nature, parent_id, level || 1, wantHeader,
        opening_balance || 0, branch_id, normalizeDisplayTab(display_tab),
        debitSignedOpening(account_nature, opening_balance),
      ]);

      await promoteToCategoryHeader(db, parent_id);
      await broadcastTable('chart_of_accounts');
      try {
        await syncCaixaRegisterFromAccount(result.rows[0]);
        await broadcastTable('caixas');
      } catch (caixaErr) {
        console.warn('[CHART OF ACCOUNTS] caixa register sync:', caixaErr.message);
      }
      auditErpSafe(req, {
        table: 'chart_of_accounts',
        id: result.rows[0]?.id,
        action: 'create',
        description: `Conta criada: ${code} — ${name}`,
        newValues: { code, name, account_type, account_nature, opening_balance },
      });
      res.status(201).json(result.rows[0]);
    } catch (error) {
      console.error('[CHART OF ACCOUNTS ERROR]', error);
      if (error.code === 'CODE_EXISTS' || /já existe|already exists/i.test(String(error.message || ''))) {
        return res.status(400).json({ error: error.message || 'Account code already exists' });
      }
      if (error.code === '23505' || error.code === 'SQLITE_CONSTRAINT') {
        return res.status(400).json({ error: 'Account code already exists' });
      }
      res.status(500).json({ error: 'Failed to create account' });
    }
  });

  // Update account
  router.put('/:id', requirePermission('accounting_create'), async (req, res) => {
    try {
      const { id } = req.params;
      const body = req.body || {};
      const {
        code, name, description, account_type, account_nature,
        level, is_header, is_active, opening_balance, branch_id, display_tab
      } = body;
      const reject = (error) => res.status(400).json({ error });

      const beforeResult = await db.query('SELECT * FROM chart_of_accounts WHERE id = $1', [id]);
      const before = beforeResult.rows[0];
      if (!before) {
        return res.status(404).json({ error: 'Account not found' });
      }
      const oldCode = String(before.code || '').trim();
      const nextCode = code ? String(code).trim() : oldCode;
      if (nextCode !== oldCode) {
        const existing = await db.query('SELECT id FROM chart_of_accounts WHERE code = $1 AND id != $2', [nextCode, id]);
        if (existing.rows.length > 0) {
          return reject('Account code already exists');
        }
      }

      const hasLines = await accountHasJournalLines(db, before);

      const parentProvided = Object.prototype.hasOwnProperty.call(body, 'parent_id');
      const parentId = parentProvided ? (body.parent_id || null) : (before.parent_id || null);
      if (parentProvided && parentId && await isSelfOrDescendant(db, id, parentId)) {
        return reject('Uma conta não pode ficar por baixo dela própria.');
      }

      const wasHeader = flagTrue(before.is_header);
      const wantHeader = is_header === undefined || is_header === null ? wasHeader : flagTrue(is_header);
      if (wantHeader && !wasHeader && hasLines) {
        return reject('Esta conta já tem lançamentos: não pode passar a grupo.');
      }
      if (!wantHeader && wasHeader && await accountHasActiveChildren(db, id)) {
        return reject('Este grupo tem contas por baixo: não pode passar a conta de movimento.');
      }

      const deactivating = is_active !== undefined && is_active !== null
        && flagFalse(is_active) && !flagFalse(before.is_active);
      if (deactivating && hasLines) {
        return reject('Esta conta já tem lançamentos: não pode ser desactivada.');
      }
      if (deactivating && await accountHasActiveChildren(db, id)) {
        return reject('Esta conta tem contas por baixo: não pode ser desactivada.');
      }

      let nextType = account_type || before.account_type;
      let nextNature = account_nature || before.account_nature;
      if (hasLines && (nextType !== before.account_type || nextNature !== before.account_nature)) {
        // The edit form sends the tab's type and nature; a tab change alone keeps the posted ones.
        const tab = display_tab !== undefined ? accountingForTab(display_tab) : null;
        const fromTab = !!tab
          && (!account_type || account_type === tab.accountType)
          && (!account_nature || account_nature === tab.nature);
        if (!fromTab) {
          return reject('Esta conta já tem lançamentos: o tipo e a natureza não podem mudar.');
        }
        nextType = before.account_type;
        nextNature = before.account_nature;
      }

      const previousOpening = Number(before.opening_balance) || 0;
      const openingProvided = opening_balance !== undefined && opening_balance !== null && opening_balance !== '';
      const nextOpening = openingProvided ? Number(opening_balance) : previousOpening;
      if (!Number.isFinite(nextOpening)) {
        return reject('Saldo inicial inválido.');
      }
      const openingChanged = Math.abs(nextOpening - previousOpening) >= 0.005;
      if (openingChanged && await hasClosedAccountingPeriod(db)) {
        return reject('Há meses fechados: corrija o saldo com um lançamento de ajuste, não com o saldo inicial.');
      }

      const nextBranchId = branch_id === undefined ? before.branch_id : (branch_id || null);

      const updated = await runInTransaction(async (q) => {
        await q.query(`
          UPDATE chart_of_accounts SET
            code = $1,
            name = COALESCE($2, name),
            description = COALESCE($3, description),
            account_type = $4,
            account_nature = $5,
            parent_id = $6,
            level = COALESCE($7, level),
            is_header = $8,
            is_active = COALESCE($9, is_active),
            opening_balance = $10,
            branch_id = $11,
            updated_at = CURRENT_TIMESTAMP
          WHERE id = $12
        `, [
          nextCode, name ?? null, description ?? null, nextType, nextNature, parentId,
          level ?? null, wantHeader, is_active ?? null, nextOpening, nextBranchId, id,
        ]);
        if (nextCode !== oldCode) {
          await rewriteMovedCodes(q, [{ oldCode, newCode: nextCode }]);
        }
        if (display_tab !== undefined) {
          await cascadeDisplayTab(q, id, display_tab);
        }
        if (openingChanged || nextNature !== before.account_nature) {
          await refreshStoredBalance(q, id);
        }
        const fresh = await q.query('SELECT * FROM chart_of_accounts WHERE id = $1', [id]);
        return fresh.rows[0];
      });
      if (!updated) {
        return res.status(404).json({ error: 'Account not found' });
      }
      try {
        const linked = await syncLinkedEntityNameFromCoa(db, {
          code: updated.code,
          oldName: before.name,
          newName: updated.name,
          description: updated.description,
        });
        if (linked.table && linked.updated > 0) {
          await broadcastTable(linked.table);
        }
      } catch (syncErr) {
        console.warn('[CHART OF ACCOUNTS] Entity name sync skipped:', syncErr.message);
      }

      await broadcastTable('chart_of_accounts');
      try {
        await syncCaixaRegisterFromAccount(updated);
        await broadcastTable('caixas');
      } catch (caixaErr) {
        console.warn('[CHART OF ACCOUNTS] caixa register sync:', caixaErr.message);
      }
      auditErpSafe(req, {
        table: 'chart_of_accounts',
        id,
        action: 'update',
        description: `Conta actualizada: ${updated.code || id} — ${updated.name || ''}`,
        newValues: { code: nextCode, oldCode, name, is_active, opening_balance: nextOpening },
      });
      res.json(updated);
    } catch (error) {
      console.error('[CHART OF ACCOUNTS ERROR]', error);
      res.status(500).json({ error: 'Failed to update account' });
    }
  });

  // Delete (soft) account
  router.delete('/:id', requirePermission('admin_settings', 'accounting_create'), async (req, res) => {
    try {
      const { id } = req.params;

      const existing = await db.query(
        'SELECT id, code, name, description, parent_id, is_header FROM chart_of_accounts WHERE id = $1',
        [id],
      );
      if (existing.rows.length === 0) {
        return res.status(404).json({ error: 'Account not found' });
      }
      const account = existing.rows[0];

      // Inactive children no longer block — they are already gone from the chart.
      const children = await db.query(
        `SELECT id FROM chart_of_accounts
          WHERE parent_id = $1 AND ${activeClauseSql('chart_of_accounts')}
          LIMIT 1`,
        [id],
      );
      if (children.rows.length > 0) {
        return res.status(400).json({
          error: 'Cannot delete account with child accounts',
          code: 'HAS_CHILDREN',
        });
      }

      // Journals may store account UUID or the PGC/leaf code.
      const entries = await db.query(
        `SELECT id FROM journal_entry_lines
          WHERE ${idText('account_id')} = ${idText('$1')}
             OR ${idText('account_id')} = ${idText('$2')}
          LIMIT 1`,
        [id, account.code],
      );
      if (entries.rows.length > 0) {
        return res.status(400).json({
          error: 'Cannot delete account with transactions',
          code: 'HAS_TRANSACTIONS',
        });
      }

      const renumbered = await runInTransaction(async (client) => {
        const moved = await closeDeletedLeafCodeGap(client, account);
        await client.query('UPDATE chart_of_accounts SET is_active = false WHERE id = $1', [id]);
        return moved;
      });
      try {
        const linked = await deleteLinkedEntityFromCoa(db, {
          code: account.code,
          name: account.name,
          description: account.description,
        });
        if (linked.table && linked.updated > 0) {
          await broadcastTable(linked.table);
        }
      } catch (syncErr) {
        console.warn('[CHART OF ACCOUNTS] Entity deactivate skipped:', syncErr.message);
      }
      await broadcastTable('chart_of_accounts');
      auditErpSafe(req, {
        table: 'chart_of_accounts',
        id,
        action: 'delete',
        description: `Conta desactivada: ${account.code || id}`,
      });
      res.json({ success: true, renumbered });
    } catch (error) {
      console.error('[CHART OF ACCOUNTS ERROR]', error);
      res.status(500).json({ error: 'Failed to delete account' });
    }
  });

  // Get account ledger — single account + date window only (see coaLedgerQuery.js).
  // Never expands children: rolling up 321/45 killed the query on busy DBs.
  router.get('/:id/ledger', requirePermission(...LEDGER_PERMISSIONS), async (req, res) => {
    try {
      const { id } = req.params;
      let { start_date, end_date, limit: limitRaw, before_date, before_id } = req.query;
      const parsedLimit = parseInt(String(limitRaw || '50'), 10);
      const limit = Number.isFinite(parsedLimit)
        ? Math.min(Math.max(parsedLimit, 1), 50)
        : 50;

      const idText = (col) => (db.engine === 'postgres' ? `${col}::text` : `CAST(${col} AS TEXT)`);
      const key = String(id || '').trim();
      const looksLikeUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(key);
      const rootSelect = `SELECT id, code, name, opening_balance, current_balance, is_header
         FROM chart_of_accounts`;
      let rootRes;
      if (looksLikeUuid) {
        rootRes = await db.query(
          `${rootSelect} WHERE ${idText('id')} = ${idText('$1')} LIMIT 1`,
          [key],
        );
      } else {
        rootRes = await db.query(
          `${rootSelect} WHERE ${idText('code')} = ${idText('$1')} LIMIT 1`,
          [key],
        );
      }
      if (!rootRes.rows[0] && looksLikeUuid) {
        rootRes = await db.query(
          `${rootSelect} WHERE ${idText('code')} = ${idText('$1')} LIMIT 1`,
          [key],
        );
      } else if (!rootRes.rows[0] && !looksLikeUuid) {
        rootRes = await db.query(
          `${rootSelect} WHERE ${idText('id')} = ${idText('$1')} LIMIT 1`,
          [key],
        );
      }
      const root = rootRes.rows[0];
      if (!root) {
        return res.status(404).json({ error: 'Account not found' });
      }

      const result = await fetchAccountLedger(db, root, {
        start_date,
        end_date,
        limit,
        before_date,
        before_id,
      });

      res.set('X-Ledger-Limit', String(result.hardLimit));
      res.set('X-Ledger-Has-More', String(result.rows.length >= result.hardLimit));
      if (result.isHeader || result.isHighVolumeParent) {
        res.set('X-Ledger-Open-Leaf', '1');
      }
      if (result.defaultedRange) {
        res.set('X-Ledger-Default-Range', 'bounded');
        res.set('X-Ledger-Start', result.startDate);
        res.set('X-Ledger-End', result.endDate);
      }
      res.json(result.rows.filter((row) => !isForeignBranch(req.branchScope, row.branch_id)));
    } catch (error) {
      console.error('[CHART OF ACCOUNTS ERROR]', error);
      res.status(500).json({ error: error.message || 'Failed to fetch account ledger' });
    }
  });

  // Get account balance with movements
  router.get('/:id/balance', requirePermission(...LEDGER_PERMISSIONS), async (req, res) => {
    try {
      const { id } = req.params;
      const { start_date, end_date } = req.query;

      let dateFilter = '';
      let closeJoin = '';
      const params = [id];
      const hasPeriod = Boolean(start_date && end_date);

      if (hasPeriod) {
        dateFilter = 'AND je.entry_date BETWEEN $2 AND $3';
        params.push(start_date, end_date);
      }

      let branchFilter = '';
      const forcedBranchId = req.branchScope?.forceBranchId || null;
      if (forcedBranchId) {
        const branchClause = await buildJournalBranchFilter(db, forcedBranchId, params.length + 1);
        if (branchClause.sql) {
          branchFilter = branchClause.sql;
          params.push(...branchClause.params);
        }
      }

      let sums = journalFilteredSumSql();
      if (hasPeriod) {
        closeJoin = journalThroughEndJoinSql({
          alias: 'je_close',
          endDateParam: '$3',
          extraAnd: branchFilter.replace(/\bje\./g, 'je_close.'),
        });
        sums = journalFilteredSumSql({ periodAlias: 'je', closeAlias: 'je_close' });
      }

      const result = await db.query(`
        SELECT 
          coa.id,
          coa.code,
          coa.name,
          coa.account_type,
          coa.account_nature,
          coa.opening_balance,
          ${sums.totalDebits},
          ${sums.totalCredits},
          ${sums.currentBalance}
        FROM chart_of_accounts coa
        LEFT JOIN journal_entry_lines jel ON jel.account_id = coa.id
        LEFT JOIN journal_entries je ON je.id = jel.journal_entry_id AND je.is_posted = true ${dateFilter} ${branchFilter}
        ${closeJoin}
        WHERE coa.id = $1
        GROUP BY coa.id
      `, params);

      if (result.rows.length === 0) {
        return res.status(404).json({ error: 'Account not found' });
      }
      res.json(result.rows[0]);
    } catch (error) {
      console.error('[CHART OF ACCOUNTS ERROR]', error);
      res.status(500).json({ error: 'Failed to get account balance' });
    }
  });

  return router;
};
