/**
 * Post balanced GL journal entries for cash movements against the branch caixa (45x).
 * Shared by HTTP routes and internal sync from Electron record storage.
 */
const db = require('../db');
const { requireBranchCaixaGlAccountCode } = require('./resolveBranchCaixaGlAccount');
const { createJournalEntry } = require('../accounting');

const EXPENSE_GL_ACCOUNTS = {
  staff: '722',
  transport: '752',
  utilities: '752',
  materials: '752',
  maintenance: '752',
  other: '758',
};

function expenseGlAccount(category) {
  return (category && EXPENSE_GL_ACCOUNTS[category]) || '758';
}

function pick(record, ...keys) {
  if (!record || typeof record !== 'object') return undefined;
  for (const key of keys) {
    if (record[key] != null && record[key] !== '') return record[key];
  }
  return undefined;
}

async function resolveTransferBankGl(bankAccountId, branchId) {
  const { resolveBankGlForTreasury } = require('./bankGlAccounts');
  if (db.pool) {
    const c = await db.pool.connect();
    try {
      return await resolveBankGlForTreasury(c, {
        bankAccountId,
        branchId: String(branchId || ''),
      });
    } finally {
      c.release();
    }
  }
  return resolveBankGlForTreasury(db, {
    bankAccountId,
    branchId: String(branchId || ''),
  });
}

function rejectGl(status, message) {
  const error = new Error(message);
  error.status = status;
  return error;
}

function flagTrue(value) {
  return value === true || value === 1 || value === '1' || value === 't' || value === 'true';
}

function flagFalse(value) {
  return value === false || value === 0 || value === '0' || value === 'f' || value === 'false';
}

/**
 * Counter accounts the till actually posts. Anything else is refused.
 * expense: 722 / 752 / 758 and other class-7 expense leaves the expense form can pick.
 * transfer: pooled bank 431 or a 431xxxx leaf.
 * manual: sangria / reforço clearing 452.
 * caixa_close: drawer short 758 / over 638.
 */
async function assertCounterAccountAllowed(client, referenceType, code) {
  const ref = String(referenceType || '').trim().toLowerCase();
  const account = String(code || '').trim();
  if (ref === 'manual') {
    if (account === '452') return;
    throw rejectGl(400, 'counter account not allowed for manual');
  }
  if (ref === 'caixa_close') {
    if (account === '638' || account === '758') return;
    throw rejectGl(400, 'counter account not allowed for caixa_close');
  }
  if (ref === 'transfer') {
    // Till posts 431. Bank leaves created under that parent are 431xxxx / other 43x.
    if (account === '431' || /^43\d+$/.test(account)) return;
    throw rejectGl(400, 'counter account not allowed for transfer');
  }
  if (ref === 'expense') {
    if (account === '722' || account === '752' || account === '758') return;
    let row = null;
    let chartReadable = true;
    try {
      const found = await client.query(
        `SELECT code, account_type, is_header, is_active
         FROM chart_of_accounts WHERE code = $1 LIMIT 1`,
        [account],
      );
      row = found.rows[0] || null;
    } catch (_) {
      chartReadable = false;
    }
    if (!chartReadable) {
      throw rejectGl(400, 'counter account not allowed for expense');
    }
    const type = String(row?.account_type || '').toLowerCase();
    const expenseLeaf = !!row
      && !flagTrue(row.is_header)
      && !flagFalse(row.is_active)
      && (type === 'expense' || /^7\d{2,}$/.test(account));
    if (expenseLeaf) return;
    throw rejectGl(400, 'counter account not allowed for expense');
  }
  throw rejectGl(400, 'referenceType not allowed');
}

/**
 * @param {object} params
 * @param {import('pg').PoolClient|null} [dbClient] join the caller's transaction
 * @returns {Promise<{ journalEntryId: string, entryNumber: string, alreadyPosted?: boolean }>}
 */
async function postCaixaGlMovement(params, dbClient = null) {
  const source = params || {};
  const {
    branchId,
    amount,
    direction,
    counterAccountCode,
    description,
    referenceType: referenceTypeIn,
    referenceId: referenceIdIn,
    createdBy,
    createdByName,
    entryDate,
    caixaId,
  } = source;

  const amt = Number(amount);
  if (!branchId) throw new Error('branchId required');
  if (!Number.isFinite(amt) || amt <= 0) throw new Error('amount must be > 0');
  if (direction !== 'in' && direction !== 'out') {
    throw new Error("direction must be 'in' or 'out'");
  }
  if (!counterAccountCode) throw new Error('counterAccountCode required');

  const refType = String(referenceTypeIn || source.reference_type || '').trim();
  if (!refType) throw rejectGl(400, 'referenceType required');
  const refIdRaw = referenceIdIn != null ? referenceIdIn : source.reference_id;
  const refId = refIdRaw != null ? String(refIdRaw).trim() : '';
  if (!refId) throw rejectGl(400, 'referenceId required');

  const own = !dbClient;
  const client = dbClient || await db.pool.connect();
  try {
    if (own) await client.query('BEGIN');

    if (db.engine === 'postgres') {
      await client.query(
        `SELECT pg_advisory_xact_lock(hashtext($1))`,
        [`caixa-gl:${refType}:${refId}`],
      );
    }

    await assertCounterAccountAllowed(client, refType, counterAccountCode);

    const existing = await client.query(
      `SELECT id, entry_number FROM journal_entries
       WHERE reference_type = $1 AND reference_id = $2 LIMIT 1`,
      [refType, refId],
    );
    if (existing.rows.length > 0) {
      if (own) await client.query('COMMIT');
      return {
        alreadyPosted: true,
        journalEntryId: existing.rows[0].id,
        entryNumber: existing.rows[0].entry_number,
      };
    }

    const caixaCode = await requireBranchCaixaGlAccountCode(client, { branchId, caixaId });

    const lines = direction === 'out'
      ? [
          { accountCode: counterAccountCode, description: description || undefined, debit: amt, credit: 0 },
          { accountCode: caixaCode, description: description || undefined, debit: 0, credit: amt },
        ]
      : [
          { accountCode: caixaCode, description: description || undefined, debit: amt, credit: 0 },
          { accountCode: counterAccountCode, description: description || undefined, debit: 0, credit: amt },
        ];

    const entry = await createJournalEntry(client, {
      description: description || 'Movimento de caixa',
      referenceType: refType,
      referenceId: refId,
      branchId,
      createdBy: createdBy || null,
      createdByName: createdByName || null,
      entryDate: entryDate || undefined,
      lines,
    });

    if (own) await client.query('COMMIT');
    return { journalEntryId: entry.id, entryNumber: entry.entry_number };
  } catch (error) {
    if (own) {
      try { await client.query('ROLLBACK'); } catch (_) { /* ignore */ }
    }
    throw error;
  } finally {
    if (own) client.release();
  }
}

/**
 * Derive a GL post request from an Electron/nexor_records row (expense, caixa txn, transfer).
 * @returns {Promise<{ skipped: true, reason: string } | { skipped: false, result: object }>}
 */
async function syncCaixaGlFromRecord(table, record) {
  const data = record || {};

  if (table === 'expenses') {
    const status = String(pick(data, 'status') || '').toLowerCase();
    const paymentSource = String(pick(data, 'payment_source', 'paymentSource') || '').toLowerCase();
    if (status !== 'paid' || paymentSource !== 'caixa') {
      return { skipped: true, reason: 'expense not a paid caixa payout' };
    }
    const branchId = pick(data, 'branch_id', 'branchId');
    const amount = Number(pick(data, 'total_amount', 'totalAmount') || 0);
    const category = pick(data, 'category');
    const description = pick(data, 'description') || 'Despesa de caixa';
    const id = pick(data, 'id');
    if (!branchId || !(amount > 0) || !id) {
      return { skipped: true, reason: 'expense missing branch/amount/id' };
    }
    const result = await postCaixaGlMovement({
      branchId: String(branchId),
      amount,
      direction: 'out',
      counterAccountCode: String(pick(data, 'gl_account_code', 'glAccountCode') || '').trim()
        || expenseGlAccount(category),
      description: `Despesa: ${description}`,
      referenceType: 'expense',
      referenceId: String(id),
      createdBy: pick(data, 'paid_by', 'paidBy') || null,
      caixaId: pick(data, 'caixa_id', 'caixaId') || null,
    });
    return { skipped: false, result };
  }

  if (table === 'caixa_transactions') {
    const type = String(pick(data, 'type', 'transaction_type', 'transactionType') || '').toLowerCase();
    const branchId = pick(data, 'branch_id', 'branchId');
    const amount = Number(pick(data, 'amount') || 0);
    const id = pick(data, 'id');
    const description = pick(data, 'description') || `Movimento de caixa: ${type}`;
    const createdBy = pick(data, 'created_by', 'createdBy', 'performed_by', 'performedBy');

    if (!branchId || !(amount > 0) || !id) {
      return { skipped: true, reason: 'caixa_transaction missing branch/amount/id' };
    }

    if (type === 'withdrawal' || type === 'sangria') {
      const result = await postCaixaGlMovement({
        branchId: String(branchId),
        amount,
        direction: 'out',
        counterAccountCode: '452',
        description,
        referenceType: pick(data, 'reference_type', 'referenceType') || 'manual',
        referenceId: String(pick(data, 'reference_id', 'referenceId') || id),
        createdBy,
      });
      return { skipped: false, result };
    }

    if (type === 'deposit' || type === 'reforco' || type === 'adjustment') {
      const result = await postCaixaGlMovement({
        branchId: String(branchId),
        amount,
        direction: 'in',
        counterAccountCode: '452',
        description,
        referenceType: pick(data, 'reference_type', 'referenceType') || 'manual',
        referenceId: String(pick(data, 'reference_id', 'referenceId') || id),
        createdBy,
      });
      return { skipped: false, result };
    }

    return { skipped: true, reason: `caixa_transaction type ${type} has no GL mapping` };
  }

  if (table === 'money_transfers') {
    const branchId = pick(data, 'branch_id', 'branchId');
    const amount = Number(pick(data, 'amount') || 0);
    const id = pick(data, 'id');
    const sourceType = String(pick(data, 'source_type', 'sourceType') || '').toLowerCase();
    const destType = String(pick(data, 'destination_type', 'destinationType') || '').toLowerCase();
    const reason = pick(data, 'reason') || 'Transferência';
    const createdBy = pick(data, 'created_by', 'createdBy');
    const sourceDesc = pick(data, 'source_description', 'sourceDescription') || sourceType;
    const destDesc = pick(data, 'destination_description', 'destinationDescription') || destType;

    if (!branchId || !(amount > 0) || !id) {
      return { skipped: true, reason: 'money_transfer missing branch/amount/id' };
    }

    if (sourceType === 'caixa' && destType === 'bank') {
      const bankAccountId = pick(data, 'destination_bank_account_id', 'destinationBankAccountId');
      const counterAccountCode = await resolveTransferBankGl(bankAccountId, branchId);
      const result = await postCaixaGlMovement({
        branchId: String(branchId),
        amount,
        direction: 'out',
        counterAccountCode,
        description: `Transferência para ${destDesc}: ${reason}`,
        referenceType: 'transfer',
        referenceId: String(id),
        createdBy,
      });
      return { skipped: false, result };
    }

    if (sourceType === 'bank' && destType === 'caixa') {
      const bankAccountId = pick(data, 'source_bank_account_id', 'sourceBankAccountId');
      const counterAccountCode = await resolveTransferBankGl(bankAccountId, branchId);
      const result = await postCaixaGlMovement({
        branchId: String(branchId),
        amount,
        direction: 'in',
        counterAccountCode,
        description: `Transferência de ${sourceDesc}: ${reason}`,
        referenceType: 'transfer',
        referenceId: String(id),
        createdBy,
      });
      return { skipped: false, result };
    }

    return { skipped: true, reason: 'transfer does not affect branch caixa GL' };
  }

  return { skipped: true, reason: `table ${table} not handled` };
}

module.exports = {
  postCaixaGlMovement,
  syncCaixaGlFromRecord,
  expenseGlAccount,
};
