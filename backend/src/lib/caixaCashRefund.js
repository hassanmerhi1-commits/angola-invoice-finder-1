/**
 * Record cash leaving the drawer when a credit note is issued against a cash POS sale.
 */
const db = require('../db');
const { resolveBranchFilterId, normalizeBranchIdKey } = require('./branchIdMatch');

function roundMoney(value) {
  return Math.round((Number(value) + Number.EPSILON) * 100) / 100;
}

function normalizePayMethod(paymentMethod) {
  return String(paymentMethod || '').trim().toLowerCase();
}

function isCashPaymentMethod(paymentMethod) {
  const method = normalizePayMethod(paymentMethod);
  // mixed still has a cash leg. Callers that move the drawer must cap via planMixedCashRefund.
  return method === 'cash' || method === 'mixed';
}

/**
 * Cash that may leave the drawer on a credit note.
 * Mixed sales refund cash only up to the original cash tender minus change.
 * The remainder is card/transfer/cheque and is not in the drawer.
 * Earlier credit notes on the same sale (priorCredited) used up the cash leg first.
 */
function planMixedCashRefund({ requestedAmount, payments, change, priorCredited = 0 } = {}) {
  const requested = roundMoney(requestedAmount);
  const rows = Array.isArray(payments) ? payments : [];
  let cashTendered = 0;
  const otherMethods = [];
  for (const row of rows) {
    const method = normalizePayMethod(row?.method || row?.paymentMethod);
    const amount = roundMoney(row?.amount);
    if (!(amount > 0)) continue;
    if (method === 'cash') cashTendered = roundMoney(cashTendered + amount);
    else otherMethods.push({ method, amount });
  }
  const netCash = roundMoney(Math.max(0, cashTendered - roundMoney(change || 0)));
  const cashLeft = roundMoney(Math.max(0, netCash - Math.max(0, roundMoney(priorCredited))));
  const cashRefund = roundMoney(Math.min(Math.max(0, requested), cashLeft));
  const nonCashRemainder = roundMoney(Math.max(0, requested - cashRefund));
  const needs = nonCashRemainder > 0.001
    ? otherMethods.map((row) => ({ method: row.method, amount: row.amount }))
    : [];
  return { cashRefund, nonCashRemainder, netCash, otherMethods, needs };
}

/** Total of other live credit notes against the sale (excluding excludeCreditNoteId). */
async function priorCreditNotesTotal(query, saleId, excludeCreditNoteId) {
  try {
    const res = await query(
      `SELECT COALESCE(SUM(total), 0) AS total
       FROM credit_notes
       WHERE CAST(original_invoice_id AS TEXT) = CAST($1 AS TEXT)
         AND CAST(id AS TEXT) <> CAST($2 AS TEXT)
         AND COALESCE(status, 'issued') NOT IN ('cancelled', 'draft')`,
      [saleId, excludeCreditNoteId || ''],
    );
    return roundMoney(res.rows[0]?.total || 0);
  } catch (err) {
    if (/no such table|does not exist|42P01/i.test(String(err.message || ''))) return 0;
    throw err;
  }
}

function branchText(column) {
  return db.engine === 'postgres' ? `${column}::text` : `CAST(${column} AS TEXT)`;
}

function openSessionOrderBy() {
  return db.engine === 'postgres' ? 'opened_at DESC NULLS LAST' : 'opened_at DESC';
}

function personKey(value) {
  return String(value || '').trim().toLowerCase().replace(/\s+/g, ' ');
}

function openSessionBranchClause(startIdx = 1) {
  const col = branchText('branch_id');
  const p1 = `$${startIdx}`;
  const p2 = `$${startIdx + 1}`;
  return {
    sql: `(${col} = ${p1} OR REPLACE(LOWER(TRIM(COALESCE(${col}, ''))), '-', '') = ${p2})`,
    paramsCount: 2,
  };
}

async function identityKeys(query, userId) {
  const keys = [personKey(userId)].filter(Boolean);
  if (!userId) return keys;
  try {
    const found = await query(
      `SELECT id, name FROM users WHERE id = $1 LIMIT 1`,
      [userId],
    );
    const row = found.rows[0];
    if (row) {
      keys.push(personKey(row.id), personKey(row.name));
    }
  } catch (_) {
    /* users lookup is best-effort */
  }
  return [...new Set(keys.filter(Boolean))];
}

function sessionMatches(row, keys) {
  const opened = personKey(row?.opened_by);
  return !!opened && keys.includes(opened);
}

/**
 * @param {import('pg').PoolClient|null} client - When inside a transaction, pass the client.
 * Prefer the open shift of userId (or the credit note's issued_by). Then the original
 * sale's cashier. Only then the latest open shift on the branch.
 */
async function recordCashRefundOnOpenSession(
  client,
  {
    branchId,
    amount,
    creditNoteId,
    documentNumber,
    originalInvoiceNumber,
    userId,
    cashierId,
    cashierName,
  },
) {
  let refundAmount = roundMoney(amount);
  let mixedPlan = null;
  if (!branchId || refundAmount <= 0) {
    return { recorded: false, reason: 'invalid_input' };
  }

  const query = client ? client.query.bind(client) : db.query.bind(db);

  if (originalInvoiceNumber) {
    try {
      const saleRes = await query(
        `SELECT id, payment_method, change
         FROM sales
         WHERE invoice_number = $1
         ORDER BY created_at DESC
         LIMIT 1`,
        [originalInvoiceNumber],
      );
      const sale = saleRes.rows[0];
      if (sale && normalizePayMethod(sale.payment_method) === 'mixed') {
        let payments = [];
        try {
          const payRes = await query(
            `SELECT method, amount FROM sale_payments WHERE CAST(sale_id AS TEXT) = CAST($1 AS TEXT)`,
            [sale.id],
          );
          payments = payRes.rows || [];
        } catch (payErr) {
          if (!/no such table|does not exist|42P01|sale_payments/i.test(String(payErr.message || ''))) {
            throw payErr;
          }
        }
        mixedPlan = planMixedCashRefund({
          requestedAmount: refundAmount,
          payments,
          change: sale.change,
          priorCredited: await priorCreditNotesTotal(query, sale.id, creditNoteId),
        });
        if (!(mixedPlan.cashRefund > 0)) {
          return {
            recorded: false,
            reason: 'mixed_non_cash',
            amount: 0,
            ...mixedPlan,
            creditNoteId,
            documentNumber,
            originalInvoiceNumber,
          };
        }
        refundAmount = mixedPlan.cashRefund;
      }
    } catch (lookupErr) {
      if (!/no such table|does not exist|42P01/i.test(String(lookupErr.message || ''))) throw lookupErr;
    }
  }

  const resolvedBranchId = (await resolveBranchFilterId(db, branchId)) || branchId;
  const branchKey = normalizeBranchIdKey(resolvedBranchId) || normalizeBranchIdKey(branchId);
  const branchClause = openSessionBranchClause(1);
  const sessionRes = await query(
    `SELECT id, caixa_id, total_out, opened_by
     FROM caixa_sessions
     WHERE status = 'open'
       AND ${branchClause.sql}
     ORDER BY ${openSessionOrderBy()}`,
    [resolvedBranchId, branchKey],
  );
  if (!sessionRes.rows.length) {
    return {
      recorded: false,
      reason: 'no_open_session',
      ...(mixedPlan ? {
        amount: mixedPlan.cashRefund,
        nonCashRemainder: mixedPlan.nonCashRemainder,
        needs: mixedPlan.needs,
        netCash: mixedPlan.netCash,
      } : {}),
    };
  }

  let actorId = userId || null;
  if (!actorId && creditNoteId) {
    try {
      const note = await query(
        `SELECT issued_by FROM credit_notes WHERE id = $1 LIMIT 1`,
        [creditNoteId],
      );
      actorId = note.rows[0]?.issued_by || null;
    } catch (_) {
      actorId = null;
    }
  }
  const actorKeys = await identityKeys(query, actorId);

  let cashierKeys = [personKey(cashierId), personKey(cashierName)].filter(Boolean);
  if (!cashierKeys.length && originalInvoiceNumber) {
    try {
      const sale = await query(
        `SELECT cashier_id, cashier_name FROM sales
         WHERE invoice_number = $1
         ORDER BY created_at DESC
         LIMIT 1`,
        [originalInvoiceNumber],
      );
      const saleRow = sale.rows[0];
      if (saleRow) {
        cashierKeys = [personKey(saleRow.cashier_id), personKey(saleRow.cashier_name)].filter(Boolean);
      }
    } catch (_) {
      cashierKeys = [];
    }
  }

  const rows = sessionRes.rows;
  const session = rows.find((row) => sessionMatches(row, actorKeys))
    || rows.find((row) => sessionMatches(row, cashierKeys))
    || rows[0];
  const sessionId = session.id;
  const caixaId = session.caixa_id;

  await query(
    `UPDATE caixa_sessions
     SET total_out = COALESCE(total_out, 0) + $1
     WHERE id = $2`,
    [refundAmount, sessionId],
  );

  if (caixaId) {
    await query(
      `UPDATE caixas
       SET current_balance = COALESCE(current_balance, 0) - $1,
           updated_at = CURRENT_TIMESTAMP
       WHERE id = $2`,
      [refundAmount, caixaId],
    );
  }

  return {
    recorded: true,
    sessionId,
    caixaId,
    amount: refundAmount,
    ...(mixedPlan ? {
      nonCashRemainder: mixedPlan.nonCashRemainder,
      needs: mixedPlan.needs,
      netCash: mixedPlan.netCash,
    } : {}),
    creditNoteId,
    documentNumber,
    originalInvoiceNumber,
  };
}

/**
 * Record cash leaving the open drawer when an expense is paid from a caixa.
 * Updates session total_out + expenses_total (EOD / POS open register).
 * Does NOT change caixas.current_balance — caller applies that separately.
 *
 * Matches credit notes: prefer the open session for this caixa, else any open
 * session on the same branch (users often open "Caixa Principal" but pay from
 * the COA-synced "Caixa - SOYO XX" register).
 */
async function recordExpenseOnOpenSession(
  client,
  {
    caixaId,
    branchId,
    amount,
    expenseId,
  },
) {
  const expenseAmount = roundMoney(amount);
  const registerId = String(caixaId || '').trim();
  const branchKey = String(branchId || '').trim();
  if ((!registerId && !branchKey) || expenseAmount <= 0) {
    return { recorded: false, reason: 'invalid_input' };
  }

  const query = client ? client.query.bind(client) : db.query.bind(db);

  let sessionRes;
  if (registerId) {
    const caixaCol = branchText('caixa_id');
    sessionRes = await query(
      `SELECT id, caixa_id, branch_id
       FROM caixa_sessions
       WHERE status = 'open' AND ${caixaCol} = $1
       ORDER BY ${openSessionOrderBy()}
       LIMIT 1`,
      [registerId],
    );
  }
  if ((!sessionRes || !sessionRes.rows.length) && branchKey) {
    const resolvedBranchId = (await resolveBranchFilterId(db, branchKey)) || branchKey;
    const branchNorm = normalizeBranchIdKey(resolvedBranchId) || normalizeBranchIdKey(branchKey);
    const branchClause = openSessionBranchClause(1);
    sessionRes = await query(
      `SELECT id, caixa_id, branch_id
       FROM caixa_sessions
       WHERE status = 'open'
         AND ${branchClause.sql}
       ORDER BY ${openSessionOrderBy()}
       LIMIT 1`,
      [resolvedBranchId, branchNorm],
    );
  }
  if (!sessionRes?.rows?.length) {
    return { recorded: false, reason: 'no_open_session' };
  }

  const session = sessionRes.rows[0];

  await query(
    `UPDATE caixa_sessions
     SET total_out = COALESCE(total_out, 0) + $1,
         expenses_total = COALESCE(expenses_total, 0) + $1
     WHERE id = $2`,
    [expenseAmount, session.id],
  );

  return {
    recorded: true,
    sessionId: session.id,
    caixaId: session.caixa_id || registerId || null,
    amount: expenseAmount,
    expenseId,
    matchedBy: registerId && String(session.caixa_id || '') === registerId ? 'caixa' : 'branch',
  };
}

/**
 * Idempotent: set open-session expenses_total from paid caixa expenses since opened_at.
 * Safe to call after every pay (avoids double-count on GL-already-posted retries).
 */
async function syncOpenSessionExpensesFromLedger(client, branchId) {
  const query = client ? client.query.bind(client) : db.query.bind(db);
  const rawBranch = String(branchId || '').trim();
  if (!rawBranch) return { synced: false, reason: 'no_branch' };

  const resolvedBranchId = (await resolveBranchFilterId(db, rawBranch)) || rawBranch;
  const branchNorm = normalizeBranchIdKey(resolvedBranchId) || normalizeBranchIdKey(rawBranch);
  const branchClause = openSessionBranchClause(1);
  const sessionRes = await query(
    `SELECT * FROM caixa_sessions
     WHERE status = 'open' AND ${branchClause.sql}
     ORDER BY ${openSessionOrderBy()}
     LIMIT 1`,
    [resolvedBranchId, branchNorm],
  );
  if (!sessionRes.rows.length) return { synced: false, reason: 'no_open_session' };

  const sessionRow = sessionRes.rows[0];
  const openedAt =
    sessionRow.opened_at instanceof Date
      ? sessionRow.opened_at.toISOString()
      : String(sessionRow.opened_at || '');
  if (!openedAt) return { synced: false, reason: 'no_opened_at', sessionId: sessionRow.id };

  const branchCol = branchText('branch_id');
  const paidAtPredicate = db.engine === 'postgres'
    ? 'paid_at >= $3::timestamptz'
    : 'paid_at >= $3';
  const sumRes = await query(
    `SELECT COALESCE(SUM(total_amount), 0) AS total
     FROM expenses
     WHERE status = 'paid'
       AND LOWER(TRIM(COALESCE(payment_source, 'caixa'))) = 'caixa'
       AND (${branchCol} = $1 OR REPLACE(LOWER(TRIM(COALESCE(${branchCol}, ''))), '-', '') = $2)
       AND paid_at IS NOT NULL
       AND ${paidAtPredicate}`,
    [resolvedBranchId, branchNorm, openedAt],
  );
  const expenseSum = roundMoney(sumRes.rows[0]?.total);
  const current = roundMoney(sessionRow.expenses_total);
  if (expenseSum <= current) {
    return { synced: true, sessionId: sessionRow.id, expensesTotal: current, changed: false };
  }

  const delta = roundMoney(expenseSum - current);
  await query(
    `UPDATE caixa_sessions
     SET expenses_total = $1,
         total_out = COALESCE(total_out, 0) + $2
     WHERE id = $3 AND status = 'open'`,
    [expenseSum, delta, sessionRow.id],
  );
  return {
    synced: true,
    sessionId: sessionRow.id,
    expensesTotal: expenseSum,
    changed: true,
    delta,
  };
}

module.exports = {
  isCashPaymentMethod,
  planMixedCashRefund,
  priorCreditNotesTotal,
  recordCashRefundOnOpenSession,
  recordExpenseOnOpenSession,
  syncOpenSessionExpensesFromLedger,
};
