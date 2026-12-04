// Chart of Accounts API routes
const express = require('express');
const crypto = require('crypto');
const db = require('../db');
const { buildCoaTemplate, parseCoaTemplate } = require('../lib/coaTemplate');
const { requirePermission } = require('../middleware/requirePermission');
const { buildJournalBranchFilter } = require('../lib/branchIdMatch');
const { attachUserBranchScope, resolveListBranchId } = require('../middleware/branchScope');
const { auditErpSafe } = require('../lib/erpAudit');
const { fetchAccountLedger } = require('../lib/coaLedgerQuery');
const {
  journalFilteredSumSql,
  journalThroughEndJoinSql,
  journalBeforeStartJoinSql,
  movementSumExprs,
  natureClosingSql,
} = require('../lib/journalPeriodSums');
const { syncLinkedEntityNameFromCoa, deleteLinkedEntityFromCoa, closeDeletedLeafCodeGap, ensureLeafCodeGapsClosed } = require('../lib/entityCoaAccounts');
const { isBranchCaixaLeafCode, upsertOperationalCaixaFromAccount } = require('../lib/branchCaixaAccounts');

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
  const placeholders = ids.map((_, index) => `$${index + 4}`).join(', ');
  await dbConn.query(
    `UPDATE chart_of_accounts
     SET display_tab = $1,
         account_type = COALESCE($2, account_type),
         account_nature = COALESCE($3, account_nature),
         updated_at = CURRENT_TIMESTAMP
     WHERE id IN (${placeholders})`,
    [tab, accounting?.accountType || null, accounting?.nature || null, ...ids],
  );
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
    try {
      await ensureLeafCodeGapsClosed(db);
      const balanceExpr = wantLive
        ? `COALESCE(coa.opening_balance, 0) + COALESCE(j.net, 0)`
        : `COALESCE(coa.current_balance, coa.opening_balance, 0)`;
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
      res.json(result.rows);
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
            COALESCE(coa.current_balance, coa.opening_balance, 0) AS current_balance
          FROM chart_of_accounts coa
          LEFT JOIN chart_of_accounts parent ON coa.parent_id = parent.id
          WHERE ${activeClauseSql('coa')}
          ORDER BY coa.code
        `);
        res.set('Cache-Control', 'no-store');
        res.json(fallback.rows);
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

  async function accountBalancesAsOf(asOf, branchId) {
    let dateFilter = '';
    const params = [];
    if (asOf) {
      dateFilter = 'AND je.entry_date <= $1';
      params.push(asOf);
    }
    let branchFilter = '';
    if (branchId) {
      const branchClause = await buildJournalBranchFilter(db, branchId, params.length + 1);
      if (branchClause.sql) {
        branchFilter = branchClause.sql;
        params.push(...branchClause.params);
      }
    }
    const sums = journalFilteredSumSql();
    const result = await db.query(
      `
        SELECT 
          coa.id,
          coa.code,
          coa.name,
          coa.account_type,
          coa.account_nature,
          coa.level,
          coa.is_header,
          coa.opening_balance,
          ${sums.totalDebits},
          ${sums.totalCredits},
          ${sums.closingBalance}
        FROM chart_of_accounts coa
        LEFT JOIN journal_entry_lines jel ON jel.account_id = coa.id
        LEFT JOIN journal_entries je ON je.id = jel.journal_entry_id AND je.is_posted = true ${dateFilter} ${branchFilter}
        WHERE coa.is_active = true
        GROUP BY coa.id
        ORDER BY coa.code
      `,
      params,
    );
    return result.rows;
  }

  // Report routes must be registered before /:id
  router.get('/reports/balance-sheet', async (req, res) => {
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

      const currentRows = await accountBalancesAsOf(asOf, branchId);
      const previousRows = previousAsOf ? await accountBalancesAsOf(previousAsOf, branchId) : [];
      const previousById = new Map(
        previousRows.map((row) => [row.id, Number(row.closing_balance) || 0]),
      );

      const rows = currentRows.map((row) => ({
        id: row.id,
        code: row.code,
        name: row.name,
        account_type: row.account_type,
        account_nature: row.account_nature,
        level: row.level,
        is_header: !!row.is_header,
        current_balance: Number(row.closing_balance) || 0,
        previous_balance: previousById.get(row.id) ?? 0,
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

  router.get('/reports/trial-balance', async (req, res) => {
    try {
      const { start_date, end_date, branchId } = req.query;
      const scopedBranchId = resolveListBranchId(req, branchId);
      if (scopedBranchId === undefined) return res.json([]);

      let dateFilter = '';
      const params = [];
      let paramIndex = 1;
      let closeJoin = '';
      const hasPeriod = Boolean(start_date && end_date);

      if (hasPeriod) {
        dateFilter = `AND je.entry_date BETWEEN $${paramIndex++} AND $${paramIndex++}`;
        params.push(start_date, end_date);
      }

      let branchFilter = '';
      let closeBranchFilter = '';
      if (scopedBranchId) {
        const branchClause = await buildJournalBranchFilter(db, scopedBranchId, paramIndex);
        if (branchClause.sql) {
          branchFilter = branchClause.sql;
          params.push(...branchClause.params);
          paramIndex += branchClause.params.length;
        }
      }

      let sums = journalFilteredSumSql();
      let openJoin = '';
      let openingSelect = 'coa.opening_balance';
      if (hasPeriod) {
        const startParam = '$1';
        const endParam = '$2';
        if (scopedBranchId) {
          const closeBranch = await buildJournalBranchFilter(db, scopedBranchId, paramIndex);
          if (closeBranch.sql) {
            closeBranchFilter = closeBranch.sql.replace(/\bje\./g, 'je_close.');
            params.push(...closeBranch.params);
            paramIndex += closeBranch.params.length;
          }
          const openBranch = await buildJournalBranchFilter(db, scopedBranchId, paramIndex);
          if (openBranch.sql) {
            openJoin = journalBeforeStartJoinSql({
              alias: 'je_open',
              startDateParam: startParam,
              extraAnd: openBranch.sql.replace(/\bje\./g, 'je_open.'),
            });
            params.push(...openBranch.params);
          } else {
            openJoin = journalBeforeStartJoinSql({ alias: 'je_open', startDateParam: startParam });
          }
        } else {
          openJoin = journalBeforeStartJoinSql({ alias: 'je_open', startDateParam: startParam });
        }
        closeJoin = journalThroughEndJoinSql({
          alias: 'je_close',
          endDateParam: endParam,
          extraAnd: closeBranchFilter,
        });
        sums = journalFilteredSumSql({ periodAlias: 'je', closeAlias: 'je_close' });
        const open = movementSumExprs('je_open');
        openingSelect = `${natureClosingSql(open.debits, open.credits)} AS opening_balance`;
      }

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
          ${sums.totalDebits},
          ${sums.totalCredits},
          ${sums.closingBalance}
        FROM chart_of_accounts coa
        LEFT JOIN journal_entry_lines jel ON jel.account_id = coa.id
        LEFT JOIN journal_entries je ON je.id = jel.journal_entry_id AND je.is_posted = true ${dateFilter} ${branchFilter}
        ${openJoin}
        ${closeJoin}
        WHERE coa.is_active = true
        GROUP BY coa.id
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
        for (const account of accounts) {
          const changed = await q.query(
            `UPDATE chart_of_accounts
               SET name = $1, description = $2, account_type = $3, account_nature = $4,
                   level = $5, is_header = $6, display_tab = $7, is_active = true,
                   updated_at = CURRENT_TIMESTAMP
             WHERE code = $8`,
            [
              account.name,
              account.description,
              account.account_type,
              account.account_nature,
              account.level,
              account.is_header,
              account.display_tab,
              account.code,
            ],
          );
          if (changed.rowCount) {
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
          const parentId = account.parent_code ? (idByCode.get(account.parent_code) || null) : null;
          if (account.parent_code && !parentId) missingParents.push(account.code);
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
        return { inserted, updated, missingParents };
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
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $9, $10, $11)
        RETURNING *
      `, [code, name, description, account_type, account_nature, parent_id, level || 1, wantHeader, opening_balance || 0, branch_id, normalizeDisplayTab(display_tab)]);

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
      const { 
        code, name, description, account_type, account_nature,
        parent_id, level, is_header, is_active, opening_balance, branch_id, display_tab
      } = req.body;
      const parentId = parent_id === '' || parent_id === undefined ? null : parent_id;

      // Check for duplicate code (excluding current account)
      if (code) {
        const existing = await db.query('SELECT id FROM chart_of_accounts WHERE code = $1 AND id != $2', [code, id]);
        if (existing.rows.length > 0) {
          return res.status(400).json({ error: 'Account code already exists' });
        }
      }

      const before = await db.query(
        'SELECT id, code, name, description, branch_id FROM chart_of_accounts WHERE id = $1',
        [id],
      );
      if (before.rows.length === 0) {
        return res.status(404).json({ error: 'Account not found' });
      }

      const nextBranchId = branch_id === undefined
        ? before.rows[0]?.branch_id
        : (branch_id || null);

      const result = await db.query(`
        UPDATE chart_of_accounts SET
          code = COALESCE($1, code),
          name = COALESCE($2, name),
          description = COALESCE($3, description),
          account_type = COALESCE($4, account_type),
          account_nature = COALESCE($5, account_nature),
          parent_id = $6,
          level = COALESCE($7, level),
          is_header = COALESCE($8, is_header),
          is_active = COALESCE($9, is_active),
          opening_balance = COALESCE($10, opening_balance),
          branch_id = $12,
          updated_at = CURRENT_TIMESTAMP
        WHERE id = $11
        RETURNING *
      `, [code, name, description, account_type, account_nature, parentId, level, is_header, is_active, opening_balance, id, nextBranchId]);

      if (result.rows.length === 0) {
        return res.status(404).json({ error: 'Account not found' });
      }

      const updated = result.rows[0];
      if (display_tab !== undefined) {
        try {
          await cascadeDisplayTab(db, id, display_tab);
          updated.display_tab = normalizeDisplayTab(display_tab);
          const accounting = accountingForTab(display_tab);
          if (accounting) {
            updated.account_type = accounting.accountType;
            updated.account_nature = accounting.nature;
          }
        } catch (tabErr) {
          console.warn('[CHART OF ACCOUNTS] display_tab cascade:', tabErr.message);
        }
      }
      try {
        const linked = await syncLinkedEntityNameFromCoa(db, {
          code: updated.code,
          oldName: before.rows[0].name,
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
        newValues: { code, name, is_active, opening_balance },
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
  router.get('/:id/ledger', async (req, res) => {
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
      res.json(result.rows);
    } catch (error) {
      console.error('[CHART OF ACCOUNTS ERROR]', error);
      res.status(500).json({ error: error.message || 'Failed to fetch account ledger' });
    }
  });

  // Get account balance with movements
  router.get('/:id/balance', async (req, res) => {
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

      let sums = journalFilteredSumSql();
      if (hasPeriod) {
        closeJoin = journalThroughEndJoinSql({
          alias: 'je_close',
          endDateParam: '$3',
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
        LEFT JOIN journal_entries je ON je.id = jel.journal_entry_id AND je.is_posted = true ${dateFilter}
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
