const express = require('express');
const crypto = require('crypto');
const db = require('../db');
const { resolveBranchFilterId, branchKeysEqual } = require('../lib/branchIdMatch');
const { userHasPermission } = require('../lib/rolePermissions');
const { requirePermission } = require('../middleware/requirePermission');
const { attachUserBranchScope, resolveListBranchId, applyWriteBranchOverride } = require('../middleware/branchScope');
const { buildCaixaReconciliation } = require('../lib/caixaReconciliation');
const { applyCaixaClose } = require('../sync/caixaIngest');
const { postCaixaGlMovement, syncCaixaGlFromRecord } = require('../lib/caixaGlPosting');
const { requireLeafAccount } = require('../lib/branchPostingAccounts');
const { auditErpSafe } = require('../lib/erpAudit');
const { syncOpenSessionExpensesFromLedger } = require('../lib/caixaCashRefund');
const { sqlDateOnly } = require('../lib/sqlDateOnly');
const {
  SESSION_OPEN_PERMISSIONS,
  REGISTER_ENSURE_PERMISSIONS,
  REGISTER_SETTINGS_PERMISSIONS,
} = require('../lib/caixaOpenAccess');

async function caixaTablesExist() {
  // Only cache positive results — a sticky false before migrations made
  // GET /registers always return [] and hid every caixa from expense/supplier pay.
  if (caixaTablesExist.cached === true) return true;
  try {
    const r = await db.query(
      db.engine === 'postgres'
        ? `SELECT 1 FROM information_schema.tables
           WHERE table_schema = 'public' AND table_name = 'caixas' LIMIT 1`
        : `SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'caixas' LIMIT 1`,
    );
    const exists = r.rows.length > 0;
    if (exists) caixaTablesExist.cached = true;
    return exists;
  } catch {
    return false;
  }
}
caixaTablesExist.cached = undefined;

function isUuid(value) {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
    String(value || '').trim(),
  );
}

function personKey(value) {
  return String(value || '').trim().toLowerCase().replace(/\s+/g, ' ');
}

/** Who is asking. Identity comes from the signed-in user, never from the body. */
function actorKeys(req) {
  const keys = [req.user?.id, req.user?.name]
    .map(personKey)
    .filter(Boolean);
  return [...new Set(keys)];
}

function actorLabel(req) {
  return String(req.user?.name || req.user?.id || '').trim();
}

function canCloseAnyShift(user) {
  return userHasPermission(user?.role, user?.permissionOverrides, 'caixa_close');
}

function openedByMatches(openedBy, keys) {
  const key = personKey(openedBy);
  if (!key || !keys.length) return false;
  return keys.includes(key);
}

function mapSessionRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    caixaId: row.caixa_id,
    branchId: row.branch_id,
    date: sqlDateOnly(row.date),
    openingBalance: Number(row.opening_balance) || 0,
    closingBalance: row.closing_balance != null ? Number(row.closing_balance) : undefined,
    totalIn: Number(row.total_in) || 0,
    totalOut: Number(row.total_out) || 0,
    salesTotal: Number(row.sales_total) || 0,
    expensesTotal: Number(row.expenses_total) || 0,
    adjustments: Number(row.adjustments) || 0,
    status: row.status,
    openedBy: row.opened_by,
    openedAt: row.opened_at,
    closedBy: row.closed_by,
    closedAt: row.closed_at,
    notes: row.notes,
    createdAt: row.created_at,
  };
}

async function listOpenSessionsForBranch(dbConn, resolvedBranchId, branchId) {
  const engine = dbConn.engine || db.engine;
  const orderBy = engine === 'postgres' ? 'opened_at DESC NULLS LAST' : 'opened_at DESC';
  const branchCol = engine === 'postgres' ? 'branch_id::text' : 'CAST(branch_id AS TEXT)';
  const norm = (expr) => `REPLACE(LOWER(TRIM(COALESCE(${expr}, ''))), '-', '')`;
  const result = await dbConn.query.bind(dbConn)(
    `SELECT * FROM caixa_sessions
     WHERE status = 'open'
       AND (
         ${branchCol} = $1
         OR ${branchCol} = $2
         OR ${norm(branchCol)} = ${norm('$1')}
         OR ${norm(branchCol)} = ${norm('$2')}
       )
     ORDER BY ${orderBy}`,
    [resolvedBranchId, branchId],
  );
  return result.rows || [];
}

function mapCaixaRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    branchId: row.branch_id,
    branchName: row.branch_name || '',
    name: row.name || '',
    openingBalance: Number(row.opening_balance) || 0,
    currentBalance: Number(row.current_balance ?? row.closing_balance ?? 0),
    status: row.status || 'closed',
    pettyLimit: row.petty_limit != null ? Number(row.petty_limit) : undefined,
    dailyLimit: row.daily_limit != null ? Number(row.daily_limit) : undefined,
    requiresApproval: !!row.requires_approval,
    openedBy: row.opened_by,
    openedAt: row.opened_at,
    closedBy: row.closed_by,
    closedAt: row.closed_at,
    closingBalance: row.closing_balance != null ? Number(row.closing_balance) : undefined,
    closingNotes: row.notes,
    glAccountCode: String(row.gl_account_code || '').trim(),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/**
 * Ensure SEDE / head-office branch has is_main=true so HQ scope works.
 * Also create operational caixas from COA 45x leaf accounts (users often have
 * many GL caixas but only auto "Caixa Principal" registers).
 */
async function ensureTreasuryRegistersFromCoa() {
  try {
    // Prefer a branch named/coded SEDE as head office (fixes Sede Soyo treated like a shop).
    // This used to re-run this SELECT (with no deterministic tiebreak) on every caixa/
    // registers sync and every server restart, then unconditionally clear is_main from
    // every other branch and force it onto whatever row won that query. When more than
    // one branch matches the SEDE/MAIN pattern (e.g. two regional "Sede <City>" hubs),
    // Postgres does not guarantee a stable winner for tied rows, so which branch held
    // is_main could flip between runs — cascading into branch-switch permissions,
    // consolidated/all-branch reads, and inventory-grid scope for whichever branch lost
    // the flag (its own inventory would intermittently render as a blended all-branch
    // view, or an empty one, instead of its own stock). Now: leave an existing is_main
    // branch alone entirely — only assign one when none exists — and break ties
    // deterministically (oldest branch first) so repeat runs are stable.
    if (db.engine === 'postgres') {
      const hasMain = await db.query('SELECT 1 FROM branches WHERE is_main IS TRUE LIMIT 1');
      if (!hasMain.rows[0]) {
        const sede = await db.query(
          `SELECT id FROM branches
           WHERE name ILIKE '%sede%' OR code ILIKE 'SEDE%' OR UPPER(code) = 'MAIN'
           ORDER BY CASE WHEN name ILIKE '%sede%' THEN 0 ELSE 1 END, created_at ASC, id ASC
           LIMIT 1`,
        );
        if (sede.rows[0]?.id) {
          await db.query('UPDATE branches SET is_main = TRUE WHERE id = $1', [sede.rows[0].id]);
        }
      }
    }

    if (!(await caixaTablesExist())) return;

    // Link orphan 45x COA leaves (e.g. "Soyo 03") to branches by name BEFORE syncing registers.
    try {
      const { linkOrphanBranchCaixaAccounts } = require('../lib/resolveBranchCaixaGlAccount');
      await linkOrphanBranchCaixaAccounts(db);
    } catch (linkErr) {
      console.warn('[CAIXA] linkOrphanBranchCaixaAccounts:', linkErr.message);
    }

    // Linked COA leaves + name-matched orphans (multi-caixa filiais like "Soyo 03"
    // often never get coa.branch_id when another 45x already claimed the branch).
    const coa = await db.query(
      db.engine === 'postgres'
        ? `SELECT coa.id, coa.code, coa.name, coa.current_balance,
                  COALESCE(coa.branch_id, b_name.id) AS branch_id,
                  COALESCE(b_link.name, b_name.name) AS branch_name
           FROM chart_of_accounts coa
           LEFT JOIN branches b_link ON b_link.id::text = coa.branch_id::text
           LEFT JOIN LATERAL (
             SELECT b.id, b.name
             FROM branches b
             WHERE coa.branch_id IS NULL
               AND (
                 coa.name ILIKE '%' || b.name || '%'
                 OR (NULLIF(TRIM(b.code), '') IS NOT NULL AND coa.name ILIKE '%' || b.code || '%')
               )
             ORDER BY CASE
               WHEN coa.name ILIKE 'Caixa - ' || b.name THEN 0
               WHEN coa.name ILIKE '%' || b.name || '%' THEN 1
               ELSE 2
             END
             LIMIT 1
           ) b_name ON true
           WHERE coa.is_active = true
             AND coa.is_header = false
             AND coa.code LIKE '45%'
             AND coa.code NOT IN ('45', '451')
             AND LENGTH(TRIM(coa.code)) >= 3
             AND (coa.branch_id IS NOT NULL OR b_name.id IS NOT NULL)`
        : `SELECT coa.id, coa.code, coa.name, coa.current_balance, coa.branch_id,
                  b.name AS branch_name
           FROM chart_of_accounts coa
           LEFT JOIN branches b ON CAST(b.id AS TEXT) = CAST(coa.branch_id AS TEXT)
           WHERE COALESCE(coa.is_active, 1) != 0
             AND COALESCE(coa.is_header, 0) = 0
             AND coa.code LIKE '45%'
             AND coa.code NOT IN ('45', '451')
             AND coa.branch_id IS NOT NULL
             AND LENGTH(TRIM(coa.code)) >= 3`,
    );

    const now = new Date().toISOString();
    for (const row of coa.rows || []) {
      try {
        const branchId = String(row.branch_id || '').trim();
        // Do NOT skip seed UUID 22222222-… — SOYO 03 was assigned that id in production.
        if (!branchId) continue;
        const branchName = String(row.branch_name || '').trim() || branchId;
        const name = String(row.name || '').trim() || `Caixa ${row.code}`;
        const balance = Number(row.current_balance) || 0;
        // caixas.id is UUID — reuse COA account id (stable 1:1).
        const id = String(row.id);

        const existing = await db.query(
          db.engine === 'postgres'
            ? `SELECT id FROM caixas
               WHERE id::text = $1
                  OR (branch_id::text = $2 AND LOWER(TRIM(name)) = LOWER(TRIM($3)))
               LIMIT 1`
            : `SELECT id FROM caixas
               WHERE CAST(id AS TEXT) = $1
                  OR (CAST(branch_id AS TEXT) = $2 AND LOWER(TRIM(name)) = LOWER(TRIM($3)))
               LIMIT 1`,
          [id, branchId, name],
        );
        if (existing.rows?.[0]) {
          await db.query(
            `UPDATE caixas
             SET branch_id = $2, branch_name = $3, name = $4, current_balance = $5, updated_at = $6
             WHERE id = $1`,
            [existing.rows[0].id, branchId, branchName, name, balance, now],
          );
          continue;
        }

        await db.query(
          `INSERT INTO caixas (
            id, branch_id, branch_name, name, opening_balance, current_balance,
            status, created_at, updated_at
          ) VALUES ($1,$2,$3,$4,$5,$5,'closed',$6,$6)`,
          [id, branchId, branchName, name, balance, now],
        );
      } catch (rowErr) {
        console.warn('[CAIXA] sync register skipped:', row?.code || row?.id, rowErr.message);
      }
    }

    // Heal operational caixas that lost branch_id but still have a branch_name / name match.
    // Never steal caixas from a real branch that happens to use the old seed UUID (SOYO 03).
    try {
      if (db.engine === 'postgres') {
        await db.query(
          `UPDATE caixas c
           SET branch_id = b.id,
               branch_name = COALESCE(NULLIF(TRIM(c.branch_name), ''), b.name),
               updated_at = CURRENT_TIMESTAMP
           FROM branches b
           WHERE (
               c.branch_id IS NULL
               OR (
                 c.branch_id = '22222222-2222-2222-2222-222222222222'::uuid
                 AND NOT EXISTS (
                   SELECT 1 FROM branches bx
                   WHERE bx.id = '22222222-2222-2222-2222-222222222222'::uuid
                 )
               )
             )
             AND (
               (NULLIF(TRIM(c.branch_name), '') IS NOT NULL
                 AND LOWER(TRIM(c.branch_name)) = LOWER(TRIM(b.name)))
               OR LOWER(TRIM(c.name)) LIKE '%' || LOWER(TRIM(b.name)) || '%'
               OR (NULLIF(TRIM(b.code), '') IS NOT NULL
                   AND LOWER(TRIM(c.name)) LIKE '%' || LOWER(TRIM(b.code)) || '%')
             )`,
        );

        // Fix labels when branch_name/name were stored as the raw UUID (SOYO 03 case).
        await db.query(
          `UPDATE caixas c
           SET branch_name = b.name,
               name = CASE
                 WHEN NULLIF(TRIM(c.name), '') IS NULL
                   OR c.name = c.branch_id::text
                   OR c.name ILIKE 'Caixa Principal - ' || c.branch_id::text
                   OR c.name ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                 THEN 'Caixa Principal - ' || b.name
                 ELSE c.name
               END,
               updated_at = CURRENT_TIMESTAMP
           FROM branches b
           WHERE c.branch_id = b.id
             AND (
               NULLIF(TRIM(c.branch_name), '') IS NULL
               OR c.branch_name = c.branch_id::text
               OR c.branch_name ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
               OR c.name ILIKE '%' || c.branch_id::text || '%'
             )`,
        );
      }
    } catch (healErr) {
      console.warn('[CAIXA] heal branch_id:', healErr.message);
    }

    // Remove orphan seed caixa with UUID label when that seed branch is gone.
    await db.query(
      `DELETE FROM caixas
       WHERE branch_id::text = '22222222-2222-2222-2222-222222222222'
         AND NOT EXISTS (
           SELECT 1 FROM branches b WHERE b.id::text = '22222222-2222-2222-2222-222222222222'
         )`,
    );
  } catch (err) {
    console.warn('[CAIXA] ensureTreasuryRegistersFromCoa:', err.message);
  }
}

let lastCoaSyncAt = 0;

function caixaRouter(broadcastTable) {
  const router = express.Router();
  router.use(attachUserBranchScope);

  /** List cash registers (caixas) — plain SELECT (COA sync runs at startup / ?sync=1). */
  router.get('/registers', async (req, res) => {
    try {
      if (!(await caixaTablesExist())) {
        return res.json({ data: [] });
      }
      const forceSync = String(req.query.sync || '') === '1' || String(req.query.sync || '') === 'true';
      if (forceSync && Date.now() - lastCoaSyncAt > 5_000) {
        lastCoaSyncAt = Date.now();
        await ensureTreasuryRegistersFromCoa();
      }

      const scopedBranchId = resolveListBranchId(req, req.query.branchId);
      if (scopedBranchId === undefined) {
        return res.json({ data: [] });
      }
      const branchId = scopedBranchId ? String(scopedBranchId).trim() : '';
      const branchJoin = db.engine === 'postgres'
        ? `LEFT JOIN branches b ON b.id::text = c.branch_id::text`
        : `LEFT JOIN branches b ON CAST(b.id AS TEXT) = CAST(c.branch_id AS TEXT)`;
      const branchNameExpr = db.engine === 'postgres'
        ? `COALESCE(NULLIF(TRIM(c.branch_name), ''), b.name, c.branch_id::text)`
        : `COALESCE(NULLIF(TRIM(c.branch_name), ''), b.name, CAST(c.branch_id AS TEXT))`;
      const orderBy = db.engine === 'postgres'
        ? 'c.updated_at DESC NULLS LAST, c.created_at DESC'
        : 'c.updated_at DESC, c.created_at DESC';

      async function queryRegisters() {
        const params = [];
        let sql = `SELECT c.*, ${branchNameExpr} AS branch_name FROM caixas c ${branchJoin}`;
        if (branchId) {
          const resolved = await resolveBranchFilterId(db, branchId);
          const matchId = resolved || branchId;
          if (db.engine === 'postgres') {
            sql += ' WHERE c.branch_id::text = $1';
          } else {
            sql += ' WHERE CAST(c.branch_id AS TEXT) = $1';
          }
          params.push(matchId);
        } else if (db.engine === 'postgres') {
          // Hide seed UUID only when it is NOT a real branch (SOYO 03 reuses that id).
          sql += ` WHERE (
            c.branch_id::text IS DISTINCT FROM '22222222-2222-2222-2222-222222222222'
            OR EXISTS (
              SELECT 1 FROM branches bx
              WHERE bx.id::text = '22222222-2222-2222-2222-222222222222'
            )
          )`;
        }
        sql += ` ORDER BY ${orderBy}`;
        return db.query(sql, params);
      }

      let result = await queryRegisters();
      // Empty DB only: one COA→caixa heal (startup usually already did this).
      if (!(result.rows || []).length && Date.now() - lastCoaSyncAt > 5_000) {
        lastCoaSyncAt = Date.now();
        await ensureTreasuryRegistersFromCoa();
        result = await queryRegisters();
      }
      res.json({ data: (result.rows || []).map(mapCaixaRow).filter(Boolean) });
    } catch (error) {
      console.error('[CAIXA] registers list:', error);
      res.status(500).json({ error: error.message || 'Failed to list caixas' });
    }
  });

  /** Create a default caixa for a branch when none exists (expenses form). */
  router.post('/registers/ensure', requirePermission(...REGISTER_ENSURE_PERMISSIONS), async (req, res) => {
    try {
      if (!(await caixaTablesExist())) {
        return res.status(503).json({ error: 'Caixa tables not available on server' });
      }
      applyWriteBranchOverride(req, req.body, ['branchId'], 'CAIXA ENSURE');
      const branchId = String(req.body?.branchId || '').trim();
      const branchName = String(req.body?.branchName || '').trim();
      if (!branchId) return res.status(400).json({ error: 'branchId required' });

      const resolvedBranchId = (await resolveBranchFilterId(db, branchId)) || branchId;
      let resolvedBranchName = branchName;
      if (!resolvedBranchName || resolvedBranchName === resolvedBranchId) {
        const br = await db.query(
          db.engine === 'postgres'
            ? 'SELECT name FROM branches WHERE id::text = $1 LIMIT 1'
            : 'SELECT name FROM branches WHERE CAST(id AS TEXT) = $1 LIMIT 1',
          [resolvedBranchId],
        );
        resolvedBranchName = br.rows[0]?.name || branchName || '';
      }

      const existing = await db.query(
        db.engine === 'postgres'
          ? 'SELECT * FROM caixas WHERE branch_id::text = $1 ORDER BY updated_at DESC NULLS LAST, created_at DESC LIMIT 1'
          : 'SELECT * FROM caixas WHERE CAST(branch_id AS TEXT) = $1 ORDER BY updated_at DESC, created_at DESC LIMIT 1',
        [resolvedBranchId],
      );
      if (existing.rows[0]) {
        // Heal UUID-as-name labels when ensure is called for a real branch (SOYO 03).
        const row = existing.rows[0];
        if (resolvedBranchName && (
          !row.branch_name || String(row.branch_name) === resolvedBranchId
          || String(row.name || '').includes(resolvedBranchId)
        )) {
          await db.query(
            `UPDATE caixas SET branch_name = $2,
               name = CASE
                 WHEN name IS NULL OR TRIM(name) = '' OR name = $1 OR name ILIKE 'Caixa Principal - ' || $1
                 THEN $3 ELSE name
               END,
               updated_at = CURRENT_TIMESTAMP
             WHERE id = $4`,
            [resolvedBranchId, resolvedBranchName, `Caixa Principal - ${resolvedBranchName}`, row.id],
          );
          const healed = await db.query('SELECT * FROM caixas WHERE id = $1', [row.id]);
          return res.json({ data: mapCaixaRow(healed.rows[0]) });
        }
        return res.json({ data: mapCaixaRow(row) });
      }

      const id = crypto.randomUUID();
      const now = new Date().toISOString();
      const name = `Caixa Principal - ${resolvedBranchName || resolvedBranchId}`;
      await db.query(
        `INSERT INTO caixas (
          id, branch_id, branch_name, name, opening_balance, current_balance,
          status, requires_approval, created_at, updated_at
        ) VALUES ($1,$2,$3,$4,0,0,'closed',false,$5,$5)`,
        [id, resolvedBranchId, resolvedBranchName || '', name, now],
      );
      const row = await db.query('SELECT * FROM caixas WHERE id = $1', [id]);
      if (broadcastTable) await broadcastTable('caixas');
      res.status(201).json({ data: mapCaixaRow(row.rows[0]) });
    } catch (error) {
      console.error('[CAIXA] registers ensure:', error);
      res.status(500).json({ error: error.message || 'Failed to ensure caixa' });
    }
  });

  /** Create a named cash register for a branch (Gestão de Caixa). */
  router.post('/registers', requirePermission(...REGISTER_SETTINGS_PERMISSIONS), async (req, res) => {
    try {
      if (!(await caixaTablesExist())) {
        return res.status(503).json({ error: 'Caixa tables not available on server' });
      }
      applyWriteBranchOverride(req, req.body, ['branchId'], 'CAIXA CREATE');
      const branchId = String(req.body?.branchId || '').trim();
      const branchName = String(req.body?.branchName || '').trim();
      const name = String(req.body?.name || '').trim();
      if (!branchId) return res.status(400).json({ error: 'branchId required' });
      if (!name) return res.status(400).json({ error: 'name required' });

      const resolvedBranchId = (await resolveBranchFilterId(db, branchId)) || branchId;
      let resolvedBranchName = branchName;
      if (!resolvedBranchName) {
        const br = await db.query(
          db.engine === 'postgres'
            ? 'SELECT name FROM branches WHERE id::text = $1 LIMIT 1'
            : 'SELECT name FROM branches WHERE CAST(id AS TEXT) = $1 LIMIT 1',
          [resolvedBranchId],
        );
        resolvedBranchName = br.rows[0]?.name || '';
      }

      const id = String(req.body?.id || '').trim() || crypto.randomUUID();
      const now = new Date().toISOString();
      const openingBalance = Number(req.body?.openingBalance) || 0;
      const pettyLimit = req.body?.pettyLimit != null ? Number(req.body.pettyLimit) : null;
      const dailyLimit = req.body?.dailyLimit != null ? Number(req.body.dailyLimit) : null;
      const requiresApproval = !!req.body?.requiresApproval;
      const glAccountCode = await requireLeafAccount(
        db,
        req.body?.glAccountCode ?? req.body?.gl_account_code ?? '',
        'cash',
      );

      await db.query(
        `INSERT INTO caixas (
          id, branch_id, branch_name, name, opening_balance, current_balance,
          status, petty_limit, daily_limit, requires_approval, gl_account_code, created_at, updated_at
        ) VALUES ($1,$2,$3,$4,$5,$5,'closed',$6,$7,$8,$9,$10,$10)
        ON CONFLICT (id) DO UPDATE SET
          branch_id = EXCLUDED.branch_id,
          branch_name = EXCLUDED.branch_name,
          name = EXCLUDED.name,
          opening_balance = EXCLUDED.opening_balance,
          current_balance = EXCLUDED.current_balance,
          petty_limit = EXCLUDED.petty_limit,
          daily_limit = EXCLUDED.daily_limit,
          requires_approval = EXCLUDED.requires_approval,
          gl_account_code = EXCLUDED.gl_account_code,
          updated_at = EXCLUDED.updated_at`,
        [
          id,
          resolvedBranchId,
          resolvedBranchName,
          name,
          openingBalance,
          pettyLimit,
          dailyLimit,
          requiresApproval,
          glAccountCode,
          now,
        ],
      );
      const row = await db.query('SELECT * FROM caixas WHERE id = $1', [id]);
      if (!row.rows[0]) {
        return res.status(500).json({ error: 'Failed to save caixa' });
      }
      try {
        const {
          ensureBranchCaixaAccount,
          createExtraBranchCaixaAccount,
        } = require('../lib/branchCaixaAccounts');
        const countRes = await db.query(
          'SELECT COUNT(*) AS n FROM caixas WHERE CAST(branch_id AS TEXT) = $1',
          [resolvedBranchId],
        );
        const registerCount = Number(countRes.rows[0]?.n || 0);
        if (registerCount <= 1) {
          await ensureBranchCaixaAccount(db, resolvedBranchId, resolvedBranchName);
        } else {
          await createExtraBranchCaixaAccount(db, resolvedBranchId, resolvedBranchName, name);
        }
        if (broadcastTable) await broadcastTable('chart_of_accounts');
      } catch (glErr) {
        console.warn('[CAIXA] extra GL account:', glErr.message);
      }
      if (broadcastTable) await broadcastTable('caixas');
      res.status(201).json({ data: mapCaixaRow(row.rows[0]) });
    } catch (error) {
      console.error('[CAIXA] registers create:', error);
      res.status(error.status || 500).json({ error: error.message || 'Failed to create caixa' });
    }
  });

  /** Update caixa settings (name, limits) — not for posting balances. */
  router.put('/registers/:id', requirePermission(...REGISTER_SETTINGS_PERMISSIONS), async (req, res) => {
    try {
      if (!(await caixaTablesExist())) {
        return res.status(503).json({ error: 'Caixa tables not available on server' });
      }
      const { id } = req.params;
      const body = req.body || {};
      const name = body.name != null ? String(body.name).trim() : null;
      const pettyLimit = body.pettyLimit != null ? Number(body.pettyLimit) : null;
      const dailyLimit = body.dailyLimit != null ? Number(body.dailyLimit) : null;
      const requiresApproval = body.requiresApproval != null ? !!body.requiresApproval : null;
      const glRaw = body.glAccountCode != null ? body.glAccountCode : body.gl_account_code;

      const existing = await db.query('SELECT * FROM caixas WHERE id = $1', [id]);
      if (!existing.rows[0]) return res.status(404).json({ error: 'Caixa not found' });
      const forced = req.branchScope?.forceBranchId;
      if (forced && String(existing.rows[0].branch_id) !== String(forced)) {
        return res.status(404).json({ error: 'Caixa not found' });
      }

      const now = new Date().toISOString();
      const glAccountCode = glRaw == null
        ? String(existing.rows[0].gl_account_code || '')
        : await requireLeafAccount(db, glRaw, 'cash');
      await db.query(
        `UPDATE caixas SET
          name = COALESCE($2, name),
          petty_limit = COALESCE($3, petty_limit),
          daily_limit = COALESCE($4, daily_limit),
          requires_approval = COALESCE($5, requires_approval),
          gl_account_code = $6,
          updated_at = $7
         WHERE id = $1`,
        [id, name, pettyLimit, dailyLimit, requiresApproval, glAccountCode, now],
      );
      if (name) {
        try {
          await db.query(
            `UPDATE chart_of_accounts
             SET name = $2, updated_at = CURRENT_TIMESTAMP
             WHERE CAST(id AS TEXT) = $1
                OR (
                  CAST(branch_id AS TEXT) = $3
                  AND LOWER(TRIM(name)) = LOWER(TRIM($4))
                )`,
            [id, name, existing.rows[0].branch_id, existing.rows[0].name],
          );
          if (broadcastTable) await broadcastTable('chart_of_accounts');
        } catch (glErr) {
          console.warn('[CAIXA] rename GL account:', glErr.message);
        }
      }
      const row = await db.query('SELECT * FROM caixas WHERE id = $1', [id]);
      if (broadcastTable) await broadcastTable('caixas');
      res.json({ data: mapCaixaRow(row.rows[0]) });
    } catch (error) {
      console.error('[CAIXA] registers update:', error);
      res.status(error.status || 500).json({ error: error.message || 'Failed to update caixa' });
    }
  });

  router.get('/reconciliation', async (req, res) => {
    try {
      const scopedBranchId = resolveListBranchId(req, req.query.branchId);
      if (scopedBranchId === undefined) {
        return res.status(400).json({ error: 'branchId required' });
      }
      const branchId = String(scopedBranchId || req.query.branchId || '').trim();
      const date = String(req.query.date || new Date().toISOString().slice(0, 10)).slice(0, 10);
      const session = {
        openingBalance: req.query.sessionOpening,
        totalIn: req.query.sessionCashIn,
        totalOut: req.query.sessionCashOut,
        salesTotal: req.query.sessionSalesTotal,
        expensesTotal: req.query.sessionExpensesTotal,
        openedAt: req.query.sessionOpenedAt,
      };
      const report = await buildCaixaReconciliation({ branchId, date, session });
      res.json(report);
    } catch (error) {
      console.error('[CAIXA] reconciliation:', error);
      const { isBranchCaixaMissingError, BRANCH_CAIXA_GL_MISSING } = require('../lib/resolveBranchCaixaGlAccount');
      if (isBranchCaixaMissingError(error)) {
        return res.status(409).json({ error: error.message, code: BRANCH_CAIXA_GL_MISSING });
      }
      res.status(400).json({ error: error.message || 'Failed to build reconciliation' });
    }
  });

  router.get('/sessions/open', async (req, res) => {
    try {
      if (!(await caixaTablesExist())) {
        // Do not return null — clients treat null as "confirmed closed" and may drop sticky state.
        return res.status(503).json({ error: 'Caixa tables not available on server' });
      }
      const scopedBranchId = resolveListBranchId(req, req.query.branchId);
      if (scopedBranchId === undefined) {
        return res.status(400).json({ error: 'branchId required' });
      }
      const branchId = String(scopedBranchId || req.query.branchId || '').trim();
      if (!branchId) return res.status(400).json({ error: 'branchId required' });

      const resolvedBranchId = (await resolveBranchFilterId(db, branchId)) || branchId;
      const keys = actorKeys(req);
      const openRows = await listOpenSessionsForBranch(db, resolvedBranchId, branchId);
      // This till's shift only. Another cashier's open drawer stays theirs.
      let sessionRow = openRows.find((row) => openedByMatches(row.opened_by, keys)) || null;
      // Expense ledger sync is useful for end-of-day, but it slows every POS open /
      // session probe over Tailscale. Opt in with ?syncExpenses=1.
      const syncExpenses = String(req.query.syncExpenses || '').trim() === '1'
        || String(req.query.syncExpenses || '').toLowerCase() === 'true';
      if (sessionRow && syncExpenses) {
        try {
          await syncOpenSessionExpensesFromLedger(null, resolvedBranchId);
          const refreshed = await db.query(
            'SELECT * FROM caixa_sessions WHERE id = $1',
            [sessionRow.id],
          );
          sessionRow = refreshed.rows[0] || sessionRow;
        } catch (syncErr) {
          console.warn('[CAIXA] open session expense sync:', syncErr.message);
        }
      }
      res.json(mapSessionRow(sessionRow));
    } catch (error) {
      console.error('[CAIXA] open session get:', error);
      res.status(500).json({ error: error.message || 'Failed to fetch open session' });
    }
  });

  router.post('/sessions/open', requirePermission(...SESSION_OPEN_PERMISSIONS), async (req, res) => {
    let client = null;
    let committed = false;
    try {
      if (!(await caixaTablesExist())) {
        return res.status(503).json({ error: 'Caixa tables not available on server' });
      }
      applyWriteBranchOverride(req, req.body, ['branchId'], 'CAIXA OPEN');
      const {
        id,
        caixaId,
        branchId,
        branchName,
        openingBalance,
        date,
        forceNew,
      } = req.body || {};

      if (!branchId) return res.status(400).json({ error: 'branchId required' });
      const owner = actorLabel(req);
      const userId = String(req.user?.id || '').trim();
      if (!owner || !userId) {
        return res.status(401).json({ error: 'Authentication required' });
      }
      const openBal = openingBalance == null || openingBalance === '' ? 0 : Number(openingBalance);
      if (!Number.isFinite(openBal) || openBal < 0) {
        return res.status(400).json({ error: 'Opening balance must be zero or greater' });
      }
      let cxId = isUuid(caixaId) ? String(caixaId).trim() : '';

      const resolvedBranchId = (await resolveBranchFilterId(db, branchId)) || branchId;
      const keys = actorKeys(req);
      const wantForceNew = forceNew === true || forceNew === 1 || forceNew === '1' || forceNew === 'true';
      const today = sqlDateOnly(date) || sqlDateOnly(new Date());
      const now = new Date().toISOString();
      const openedAt = req.body?.openedAt && String(req.body.openedAt).trim()
        ? String(req.body.openedAt).trim()
        : now;

      client = await db.pool.connect();
      await client.query('BEGIN');
      if (db.engine === 'postgres') {
        await client.query(
          `SELECT pg_advisory_xact_lock(hashtext($1 || ':' || $2))`,
          [String(resolvedBranchId), userId],
        );
      }

      const caixaRow = cxId
        ? await client.query(`SELECT id, branch_id FROM caixas WHERE id = $1 LIMIT 1 FOR UPDATE`, [cxId])
        : { rows: [] };
      if (caixaRow.rows.length) {
        const caixaBranch = caixaRow.rows[0].branch_id;
        if (!branchKeysEqual(caixaBranch, resolvedBranchId) && !branchKeysEqual(caixaBranch, branchId)) {
          await client.query('ROLLBACK');
          return res.status(400).json({ error: 'Caixa not found for this branch' });
        }
      } else {
        // Cashiers with only pos_access cannot create registers; the first shift creates the branch register.
        const branchCaixa = await client.query(
          `SELECT id FROM caixas WHERE branch_id = $1 ORDER BY created_at ASC LIMIT 1`,
          [resolvedBranchId],
        );
        if (branchCaixa.rows.length) {
          cxId = String(branchCaixa.rows[0].id);
        } else {
          cxId = cxId || crypto.randomUUID();
          await client.query(
            `INSERT INTO caixas (id, branch_id, branch_name, name, opening_balance, current_balance, status, updated_at)
             VALUES ($1, $2, $3, $4, $5, $5, 'closed', $6)`,
            [cxId, resolvedBranchId, branchName || '', `Caixa Principal - ${branchName || branchId}`, openBal, now],
          );
        }
      }

      let openRows = await listOpenSessionsForBranch(client, resolvedBranchId, branchId);
      let mine = openRows.filter((row) => openedByMatches(row.opened_by, keys));

      // A new shift closes only this cashier's leftover. Other drawers stay open.
      if (wantForceNew) {
        for (const row of mine) {
          await applyCaixaClose({
            session: {
              id: row.id,
              caixaId: row.caixa_id,
              branchId: row.branch_id || resolvedBranchId,
              date: row.date,
              openingBalance: row.opening_balance,
              closingBalance: Number(row.opening_balance || 0)
                + Number(row.total_in || 0)
                - Number(row.total_out || 0),
              totalIn: row.total_in,
              totalOut: row.total_out,
              salesTotal: row.sales_total,
              expensesTotal: row.expenses_total,
              adjustments: row.adjustments,
              openedBy: row.opened_by,
              closedBy: owner,
              openedAt: row.opened_at,
              closedAt: now,
              notes: 'Auto-closed before opening a new shift',
            },
          }, client);
        }
        openRows = await listOpenSessionsForBranch(client, resolvedBranchId, branchId);
        mine = openRows.filter((row) => openedByMatches(row.opened_by, keys));
      }

      if (mine.length > 0 && !wantForceNew) {
        await client.query('COMMIT');
        committed = true;
        return res.json(mapSessionRow(mine[0]));
      }

      const sessionId = isUuid(id) ? String(id).trim() : crypto.randomUUID();
      const othersStillOpen = openRows.some((row) => !openedByMatches(row.opened_by, keys));
      if (othersStillOpen) {
        await client.query(
          `UPDATE caixas SET status = 'open', updated_at = $2 WHERE id = $1`,
          [cxId, now],
        );
      } else {
        await client.query(
          `UPDATE caixas SET
             status = 'open',
             opening_balance = $2,
             current_balance = $2,
             opened_by = $3,
             opened_at = $4,
             updated_at = $5
           WHERE id = $1`,
          [cxId, openBal, owner, openedAt, now],
        );
      }

      await client.query(
        `INSERT INTO caixa_sessions (
          id, caixa_id, branch_id, date, opening_balance, total_in, total_out,
          sales_total, expenses_total, adjustments, status, opened_by, opened_at
        ) VALUES ($1,$2,$3,$4,$5,0,0,0,0,0,'open',$6,$7)`,
        [sessionId, cxId, resolvedBranchId, today, openBal, owner, openedAt],
      );

      await client.query('COMMIT');
      committed = true;

      if (broadcastTable) await broadcastTable('caixa_sessions');
      const row = await db.query(`SELECT * FROM caixa_sessions WHERE id = $1`, [sessionId]);
      auditErpSafe(req, {
        table: 'caixa_sessions',
        id: sessionId,
        action: 'open',
        branchId,
        description: `Caixa aberta — ${branchName || branchId} (saldo ${openBal})`,
        newValues: { openingBalance: openBal, openedBy: owner, forceNew: wantForceNew },
      });
      res.status(201).json(mapSessionRow(row.rows[0]));
    } catch (error) {
      if (client && !committed) {
        try { await client.query('ROLLBACK'); } catch (_) { /* ignore */ }
      }
      console.error('[CAIXA] session open:', error);
      res.status(500).json({ error: error.message || 'Failed to open caixa session' });
    } finally {
      if (client) client.release();
    }
  });

  // Post a balanced GL journal entry for a cash movement (expense, withdrawal/sangria,
  // deposit/reforço, or transfer leg) against the branch-specific caixa account (45x).
  router.post('/gl/post', requirePermission('pos_access', 'caixa_open', 'caixa_close', 'admin_settings'), async (req, res) => {
    try {
      applyWriteBranchOverride(req, req.body, ['branchId'], 'CAIXA GL');
      const body = req.body || {};
      const direction = String(body.direction || '').toLowerCase();
      const refType = String(body.referenceType || body.reference_type || '').trim().toLowerCase();
      if (direction === 'out' && !canCloseAnyShift(req.user)) {
        // Cashiers still pay till expenses (expense_create). Other cash-out journals need caixa_close.
        const expenseOut = refType === 'expense'
          && userHasPermission(req.user?.role, req.user?.permissionOverrides, 'expense_create');
        if (!expenseOut) {
          return res.status(403).json({ error: 'Permission denied', required: ['caixa_close'] });
        }
      }
      const result = await postCaixaGlMovement(body);
      if (broadcastTable) {
        try { await broadcastTable('journal_entries'); } catch (_) { /* non-fatal */ }
      }
      auditErpSafe(req, {
        table: 'caixa_gl',
        id: result?.journalEntryId || result?.id || null,
        action: 'gl_post',
        branchId: req.body?.branchId,
        description: `Caixa GL: ${req.body?.description || req.body?.referenceType || 'movimento'} (${Number(req.body?.amount) || 0} AOA)`,
        newValues: req.body || {},
      });
      if (result.alreadyPosted) {
        return res.json(result);
      }
      res.status(201).json(result);
    } catch (error) {
      console.error('[CAIXA] gl post:', error);
      const { isBranchCaixaMissingError, BRANCH_CAIXA_GL_MISSING } = require('../lib/resolveBranchCaixaGlAccount');
      if (isBranchCaixaMissingError(error)) {
        return res.status(409).json({ error: error.message, code: BRANCH_CAIXA_GL_MISSING });
      }
      const status = Number(error.status) || 500;
      res.status(status).json({ error: error.message || 'Failed to post GL entry' });
    }
  });

  // Loopback-only: Electron server posts GL after saving expense/caixa records (no user JWT).
  router.post('/gl/sync-record', async (req, res) => {
    try {
      const { table, record } = req.body || {};
      if (!table || !record) {
        return res.status(400).json({ error: 'table and record required' });
      }
      const outcome = await syncCaixaGlFromRecord(String(table), record);
      if (outcome.skipped) {
        return res.json({ skipped: true, reason: outcome.reason });
      }
      if (broadcastTable) {
        try { await broadcastTable('journal_entries'); } catch (_) { /* non-fatal */ }
      }
      res.status(201).json(outcome.result);
    } catch (error) {
      console.error('[CAIXA] gl sync-record:', error);
      res.status(500).json({ error: error.message || 'Failed to sync GL from record' });
    }
  });

  router.post('/sessions/:id/close', requirePermission('caixa_close', 'pos_access'), async (req, res) => {
    try {
      if (!(await caixaTablesExist())) {
        return res.status(503).json({ error: 'Caixa tables not available on server' });
      }
      const { id } = req.params;
      const body = req.body || {};
      applyWriteBranchOverride(req, body, ['branchId'], 'CAIXA CLOSE');
      const existingSession = await db.query(
        'SELECT branch_id, opened_by, caixa_id, date, opening_balance, opened_at FROM caixa_sessions WHERE id = $1',
        [id],
      );
      if (!existingSession.rows.length) {
        return res.status(404).json({ error: 'Session not found' });
      }
      const sessionRow = existingSession.rows[0];
      const forced = req.branchScope?.forceBranchId;
      if (forced && !branchKeysEqual(sessionRow.branch_id, forced)) {
        return res.status(404).json({ error: 'Session not found' });
      }
      const keys = actorKeys(req);
      const ownerKey = sessionRow.opened_by;
      if ((!ownerKey || !openedByMatches(ownerKey, keys)) && !canCloseAnyShift(req.user)) {
        return res.status(403).json({ error: 'You can only close your own shift' });
      }
      const caixaId = sessionRow.caixa_id || null;
      if (caixaId) {
        const caixa = await db.query(
          'SELECT id, branch_id FROM caixas WHERE id = $1',
          [caixaId],
        );
        if (!caixa.rows.length
          || (sessionRow.branch_id && !branchKeysEqual(caixa.rows[0].branch_id, sessionRow.branch_id))) {
          return res.status(400).json({ error: 'Caixa does not belong to this session branch' });
        }
      }
      const closer = actorLabel(req);
      const closingBalance = body.closingBalance ?? body.countedCash;
      const closedAt = body.closedAt || new Date().toISOString();
      const branchId = sessionRow.branch_id;
      const result = await applyCaixaClose({
        session: {
          id,
          caixaId,
          branchId,
          date: body.date || sessionRow.date,
          openingBalance: sessionRow.opening_balance,
          closingBalance,
          totalIn: body.totalIn,
          totalOut: body.totalOut,
          salesTotal: body.salesTotal,
          expensesTotal: body.expensesTotal,
          adjustments: body.adjustments,
          openedBy: ownerKey,
          closedBy: closer,
          openedAt: sessionRow.opened_at,
          closedAt,
          notes: body.notes,
          expectedCash: body.expectedCash,
        },
      }, null, { allowInsert: false });
      if (result?.reason === 'session not found') {
        return res.status(404).json({ error: 'Session not found' });
      }

      // A duplicate row for this same cashier can be sealed. Another cashier's
      // open shift on this branch must stay open.
      let sealedExtra = 0;
      const ownerKeys = [personKey(ownerKey)].filter(Boolean);
      if (branchId) {
        const resolvedBranchId = (await resolveBranchFilterId(db, branchId)) || branchId;
        const leftovers = await listOpenSessionsForBranch(db, resolvedBranchId, branchId);
        for (const row of leftovers) {
          if (String(row.id) === String(id)) continue;
          if (!openedByMatches(row.opened_by, ownerKeys)) continue;
          await applyCaixaClose({
            session: {
              id: row.id,
              caixaId: row.caixa_id,
              branchId: row.branch_id || resolvedBranchId,
              date: row.date,
              openingBalance: row.opening_balance,
              closingBalance: Number(row.opening_balance || 0)
                + Number(row.total_in || 0)
                - Number(row.total_out || 0),
              totalIn: row.total_in,
              totalOut: row.total_out,
              salesTotal: row.sales_total,
              expensesTotal: row.expenses_total,
              adjustments: row.adjustments,
              openedBy: row.opened_by,
              closedBy: closer,
              openedAt: row.opened_at,
              closedAt,
              notes: body.notes || 'Closed duplicate shift for this cashier',
            },
          }, null, { allowInsert: false });
          sealedExtra += 1;
        }
      }

      if (broadcastTable) {
        await broadcastTable('caixa_sessions');
        await broadcastTable('caixas');
      }
      auditErpSafe(req, {
        table: 'caixa_sessions',
        id,
        action: 'close',
        branchId,
        description: `Caixa fechada — ${branchId || id}${sealedExtra ? ` (+${sealedExtra} leftover)` : ''}`,
        newValues: {
          closingBalance,
          closedBy: closer,
          sealedExtra,
        },
      });
      res.json({ ...result, sealedExtra });
    } catch (error) {
      console.error('[CAIXA] session close:', error);
      const status = Number(error.status) || 500;
      res.status(status).json({ error: error.message || 'Failed to close caixa session' });
    }
  });

  return router;
}

module.exports = caixaRouter;
module.exports.ensureTreasuryRegistersFromCoa = ensureTreasuryRegistersFromCoa;
