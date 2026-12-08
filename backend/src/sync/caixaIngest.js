/**
 * Phase B3+ — shop client caixa.close → city server mirror.
 */
const db = require('../db');
const { branchKeysEqual } = require('../lib/branchIdMatch');
const { userHasPermission } = require('../lib/rolePermissions');
const { postCaixaGlMovement } = require('../lib/caixaGlPosting');
const { cashCloseVariance } = require('../lib/caixaCloseVariance');

function pick(obj, ...keys) {
  for (const k of keys) {
    if (obj?.[k] != null && obj[k] !== '') return obj[k];
  }
  return null;
}

function finiteNumber(value) {
  if (value == null || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function personKey(value) {
  return String(value || '').trim().toLowerCase().replace(/\s+/g, ' ');
}

function counterExpr(column, paramRef) {
  // Missing client fields are omitted by the caller. A sent number never lowers
  // the server counter (a till snapshot of 0 must not wipe sales already posted).
  if (db.engine === 'postgres') {
    return `GREATEST(COALESCE(${column}, 0), ${paramRef})`;
  }
  return `MAX(COALESCE(${column}, 0), ${paramRef})`;
}

async function caixaTablesExist() {
  try {
    const r = await db.query(
      db.engine === 'postgres'
        ? `SELECT 1 FROM information_schema.tables WHERE table_name = 'caixa_sessions' LIMIT 1`
        : `SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'caixa_sessions' LIMIT 1`
    );
    return r.rows.length > 0;
  } catch {
    return false;
  }
}

async function postVarianceOnClient(client, session) {
  const expected = pick(session, 'expectedCash', 'expected_cash');
  if (expected == null) return { skipped: true, reason: 'no expected cash' };
  const variance = cashCloseVariance(
    expected,
    pick(session, 'closingBalance', 'closing_balance'),
  );
  if (!variance || variance.kind === 'balanced') {
    return { skipped: true, reason: variance ? 'balanced' : 'no variance' };
  }
  const branchId = pick(session, 'branchId', 'branch_id');
  const sessionId = pick(session, 'id');
  if (!branchId || !sessionId) return { skipped: true, reason: 'missing branch or session' };
  const posted = await postCaixaGlMovement({
    branchId: String(branchId),
    caixaId: pick(session, 'caixaId', 'caixa_id'),
    amount: variance.amount,
    direction: variance.direction,
    counterAccountCode: variance.accountCode,
    description: variance.description,
    referenceType: 'caixa_close',
    referenceId: String(sessionId),
    createdByName: pick(session, 'closedBy', 'closed_by') || '',
    entryDate: pick(session, 'date', 'closedAt', 'closed_at') || undefined,
  }, client);
  return { skipped: false, ...variance, ...posted };
}

function assertActorMayClose(actor, row) {
  if (!actor) return;
  if (actor.isBranchLocked && row?.branch_id && !branchKeysEqual(row.branch_id, actor.branchId)) {
    const err = new Error('Session not found');
    err.status = 404;
    throw err;
  }
  const keys = [actor.userId, actor.name].map(personKey).filter(Boolean);
  const openedKey = personKey(row?.opened_by);
  const allowed = userHasPermission(actor.role, actor.permissionOverrides, 'caixa_close');
  if (!allowed && (!openedKey || !keys.includes(openedKey))) {
    const err = new Error('You can only close your own shift');
    err.status = 403;
    throw err;
  }
}

/**
 * Close one shift inside a single transaction.
 * @param {object} payload
 * @param {import('pg').PoolClient|null} [dbClient] caller-owned transaction
 * @param {{ allowInsert?: boolean, actor?: object|null }} [options]
 */
async function applyCaixaClose(payload, dbClient = null, options = {}) {
  if (!(await caixaTablesExist())) {
    return { skipped: true, reason: 'caixa tables not migrated' };
  }

  const session = payload?.sessionData || payload?.session || payload;
  const caixa = payload?.caixaData || payload?.caixa || null;
  const sessionId = pick(session, 'id');
  if (!sessionId) return { skipped: true, reason: 'no session id' };

  const allowInsert = options.allowInsert !== false;
  const own = !dbClient;
  const client = dbClient || await db.pool.connect();

  try {
    if (own) await client.query('BEGIN');

    if (db.engine === 'postgres') {
      await client.query(
        `SELECT pg_advisory_xact_lock(hashtext($1))`,
        [`caixa-close:${sessionId}`],
      );
    }

    const existing = await client.query(
      `SELECT * FROM caixa_sessions WHERE id = $1 LIMIT 1 FOR UPDATE`,
      [sessionId],
    );
    const row = existing.rows[0] || null;
    if (!row && !allowInsert) {
      if (own) await client.query('ROLLBACK');
      return { skipped: true, reason: 'session not found', id: sessionId };
    }
    if (row) assertActorMayClose(options.actor, row);

    const caixaId = row?.caixa_id || pick(session, 'caixaId', 'caixa_id');
    const branchId = row?.branch_id
      || pick(session, 'branchId', 'branch_id')
      || pick(caixa, 'branchId', 'branch_id');
    const closing = finiteNumber(pick(session, 'closingBalance', 'closing_balance'));
    const closedAt = pick(session, 'closedAt', 'closed_at') || new Date().toISOString();
    const closedBy = pick(session, 'closedBy', 'closed_by') || '';

    const varianceSession = {
      ...session,
      id: sessionId,
      caixaId,
      branchId,
      closingBalance: closing != null ? closing : pick(session, 'closingBalance', 'closing_balance'),
      closedBy,
      closedAt,
    };

    if (row?.status === 'closed') {
      const variance = await postVarianceOnClient(client, varianceSession);
      if (own) await client.query('COMMIT');
      return { skipped: true, reason: 'duplicate', id: sessionId, variance };
    }

    if (row) {
      const params = [];
      const sets = [`status = 'closed'`];
      params.push(closedBy);
      sets.push(`closed_by = $${params.length}`);
      params.push(closedAt);
      sets.push(`closed_at = $${params.length}`);
      if (closing != null) {
        params.push(closing);
        sets.push(`closing_balance = $${params.length}`);
      }
      const counters = [
        ['total_in', finiteNumber(pick(session, 'totalIn', 'total_in'))],
        ['total_out', finiteNumber(pick(session, 'totalOut', 'total_out'))],
        ['sales_total', finiteNumber(pick(session, 'salesTotal', 'sales_total'))],
        ['expenses_total', finiteNumber(pick(session, 'expensesTotal', 'expenses_total'))],
        ['adjustments', finiteNumber(pick(session, 'adjustments'))],
      ];
      for (const [column, value] of counters) {
        if (value == null) continue;
        params.push(value);
        sets.push(`${column} = ${counterExpr(column, `$${params.length}`)}`);
      }
      const notes = pick(session, 'notes');
      if (notes != null) {
        params.push(String(notes));
        sets.push(`notes = $${params.length}`);
      }
      params.push(sessionId);
      await client.query(
        `UPDATE caixa_sessions SET ${sets.join(', ')} WHERE id = $${params.length}`,
        params,
      );
    } else {
      await client.query(
        `INSERT INTO caixa_sessions (
          id, caixa_id, branch_id, date, opening_balance, closing_balance,
          total_in, total_out, sales_total, expenses_total, adjustments,
          status, opened_by, closed_by, opened_at, closed_at, notes
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)`,
        [
          sessionId,
          caixaId,
          branchId,
          pick(session, 'date') || new Date().toISOString().slice(0, 10),
          finiteNumber(pick(session, 'openingBalance', 'opening_balance')) ?? 0,
          closing,
          finiteNumber(pick(session, 'totalIn', 'total_in')) ?? 0,
          finiteNumber(pick(session, 'totalOut', 'total_out')) ?? 0,
          finiteNumber(pick(session, 'salesTotal', 'sales_total')) ?? 0,
          finiteNumber(pick(session, 'expensesTotal', 'expenses_total')) ?? 0,
          finiteNumber(pick(session, 'adjustments')) ?? 0,
          'closed',
          pick(session, 'openedBy', 'opened_by') || '',
          closedBy,
          pick(session, 'openedAt', 'opened_at'),
          closedAt,
          pick(session, 'notes') || '',
        ],
      );
    }

    if (caixaId) {
      if (db.engine === 'postgres') {
        await client.query(
          `SELECT pg_advisory_xact_lock(hashtext($1))`,
          [`caixa-bal:${caixaId}`],
        );
      }
      const others = await client.query(
        `SELECT COUNT(*) AS n FROM caixa_sessions
         WHERE caixa_id = $1 AND status = 'open' AND id != $2`,
        [caixaId, sessionId],
      );
      const othersOpen = Number(others.rows[0]?.n || 0);
      if (othersOpen === 0 && closing != null) {
        const counted = closing;
        const caixaExists = await client.query(
          `SELECT id FROM caixas WHERE id = $1 LIMIT 1`,
          [caixaId],
        );
        if (caixaExists.rows.length) {
          await client.query(
            `UPDATE caixas SET
               current_balance = $2,
               closing_balance = $2,
               status = 'closed',
               closed_by = $3,
               closed_at = $4,
               updated_at = CURRENT_TIMESTAMP
             WHERE id = $1`,
            [caixaId, counted, closedBy, closedAt],
          );
        } else if (caixa) {
          await client.query(
            `INSERT INTO caixas (
              id, branch_id, branch_name, name, opening_balance, current_balance, closing_balance,
              status, petty_limit, daily_limit, requires_approval,
              opened_by, closed_by, opened_at, closed_at, notes, updated_at
            ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,CURRENT_TIMESTAMP)`,
            [
              caixaId,
              branchId,
              pick(caixa, 'branchName', 'branch_name') || '',
              pick(caixa, 'name') || 'Caixa',
              finiteNumber(pick(caixa, 'openingBalance', 'opening_balance')) ?? 0,
              counted,
              counted,
              'closed',
              finiteNumber(pick(caixa, 'pettyLimit', 'petty_limit')) ?? 0,
              finiteNumber(pick(caixa, 'dailyLimit', 'daily_limit')) ?? 0,
              !!(pick(caixa, 'requiresApproval', 'requires_approval')),
              pick(caixa, 'openedBy', 'opened_by') || pick(session, 'openedBy', 'opened_by') || '',
              closedBy,
              pick(caixa, 'openedAt', 'opened_at') || pick(session, 'openedAt', 'opened_at'),
              closedAt,
              pick(session, 'notes') || pick(caixa, 'closingNotes', 'notes') || '',
            ],
          );
        }
      } else if (othersOpen === 0) {
        await client.query(
          `UPDATE caixas SET
             status = 'closed',
             closed_by = $2,
             closed_at = $3,
             updated_at = CURRENT_TIMESTAMP
           WHERE id = $1`,
          [caixaId, closedBy, closedAt],
        );
      } else {
        await client.query(
          `UPDATE caixas SET status = 'open', updated_at = CURRENT_TIMESTAMP WHERE id = $1`,
          [caixaId],
        );
      }
    }

    const variance = await postVarianceOnClient(client, varianceSession);
    if (own) await client.query('COMMIT');
    return { ok: true, sessionId, caixaId, branchId, variance };
  } catch (error) {
    if (own) {
      try { await client.query('ROLLBACK'); } catch (_) { /* ignore */ }
    }
    throw error;
  } finally {
    if (own) client.release();
  }
}

module.exports = { applyCaixaClose };
