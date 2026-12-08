/**
 * Fiscal document processors — credit notes, debit notes, transport guides.
 * Issued sales invoices are immutable; corrections flow through these documents.
 */
const { randomUUID } = require('crypto');
const {
  createJournalEntry,
  generateSequenceNumber,
} = require('./accounting');
const {
  recordStockMovement,
  applyWeightedAverageCostAfterIn,
  auditLog,
  validatePeriod,
  linkDocuments,
  createOpenItem,
  syncClientBalanceFromOpenItems,
} = require('./transactionEngine');
const { ensureCreditNoteRestoreStockColumn } = require('./lib/ensurePhaseSchema');
const { resolveBranchRow } = require('./lib/branchIdMatch');
const {
  isCashPaymentMethod,
  planMixedCashRefund,
  priorCreditNotesTotal,
  recordCashRefundOnOpenSession,
} = require('./lib/caixaCashRefund');
const { requireBranchCaixaGlAccountCode, linkOrphanBranchCaixaAccounts } = require('./lib/resolveBranchCaixaGlAccount');
const {
  resolveRevenueAccountForDocument,
  postedSaleSettlementAccount,
} = require('./lib/branchPostingAccounts');
const db = require('./db');

function roundMoney(value) {
  return Math.round((Number(value) + Number.EPSILON) * 100) / 100;
}

function requireParam(value, name) {
  if (value === undefined || value === null || value === '') {
    throw new Error(`Parâmetro obrigatório em falta: ${name}`);
  }
  return value;
}

/** First candidate that is a real filial (id, code, or name such as "Soyo 05"). */
async function knownBranchRow(...candidates) {
  for (const raw of candidates) {
    const text = String(raw || '').trim();
    if (!text) continue;
    const row = await resolveBranchRow(db, text);
    if (row?.id) return row;
  }
  return null;
}

async function reduceCustomerInvoiceOpenItem(client, invoiceDocumentId, amount) {
  const reduction = Number(amount || 0);
  if (!invoiceDocumentId || reduction <= 0) return null;

  const result = await client.query(
    `SELECT id, remaining_amount, document_number
     FROM open_items
     WHERE entity_type = 'customer'
       AND document_id = $1
       AND status != 'cleared'
     ORDER BY created_at ASC
     LIMIT 1`,
    [invoiceDocumentId],
  );
  if (!result.rows.length) return null;

  const row = result.rows[0];
  const applied = Math.min(reduction, Number(row.remaining_amount || 0));
  if (applied <= 0) return null;

  await client.query(
    `UPDATE open_items SET
       remaining_amount = remaining_amount - $1,
       status = CASE WHEN remaining_amount - $1 <= 0.01 THEN 'cleared' ELSE 'partial' END,
       cleared_at = CASE WHEN remaining_amount - $1 <= 0.01 THEN CURRENT_TIMESTAMP ELSE cleared_at END
     WHERE id = $2`,
    [applied, row.id],
  );
  return { id: row.id, applied, documentNumber: row.document_number };
}

const CREDIT_QTY_TOLERANCE = 0.0001;
const CREDIT_VALUE_TOLERANCE = 0.5;

/**
 * A credit note may only return what was sold, minus what earlier notes already returned.
 * The screen shows the same limit; this is the server's copy so a stale screen or a
 * direct request cannot refund or restock more than the invoice.
 */
async function assertCreditNoteWithinInvoice(client, sale, items, noteTotal) {
  const soldRes = await client.query(
    'SELECT product_id, quantity FROM sale_items WHERE sale_id = $1',
    [sale.id],
  );
  const sold = new Map();
  for (const row of soldRes.rows || []) {
    const pid = String(row.product_id || '').trim();
    if (!pid) continue;
    sold.set(pid, (sold.get(pid) || 0) + Number(row.quantity || 0));
  }

  const priorRes = await client.query(
    `SELECT cn.id, cn.total, cni.product_id, cni.quantity
     FROM credit_notes cn
     LEFT JOIN credit_note_items cni ON cni.credit_note_id = cn.id
     WHERE cn.original_invoice_id = $1
       AND COALESCE(cn.status, 'issued') NOT IN ('cancelled', 'draft')`,
    [sale.id],
  );
  const credited = new Map();
  const priorTotals = new Map();
  for (const row of priorRes.rows || []) {
    priorTotals.set(String(row.id), Number(row.total || 0));
    const pid = String(row.product_id || '').trim();
    if (!pid) continue;
    credited.set(pid, (credited.get(pid) || 0) + Number(row.quantity || 0));
  }

  const requested = new Map();
  for (const item of items) {
    const pid = String(item.productId || item.product_id || '').trim();
    const qty = Number(item.quantity || 0);
    if (!Number.isFinite(qty) || qty < 0) {
      throw new Error('Nota de crédito: quantidade inválida');
    }
    if (!pid) continue;
    if (!sold.has(pid)) {
      throw new Error(
        `Nota de crédito: o produto ${item.productName || item.product_name || pid} não está na fatura ${sale.invoice_number}`,
      );
    }
    requested.set(pid, (requested.get(pid) || 0) + qty);
  }

  for (const [pid, qty] of requested) {
    const left = (sold.get(pid) || 0) - (credited.get(pid) || 0);
    if (qty > left + CREDIT_QTY_TOLERANCE) {
      const label = items.find((i) => String(i.productId || i.product_id || '') === pid);
      throw new Error(
        `Nota de crédito: ${label?.productName || label?.product_name || pid} — restam ${Math.max(0, left)} na fatura ${sale.invoice_number}, pedido ${qty}`,
      );
    }
  }

  const priorTotal = [...priorTotals.values()].reduce((s, v) => s + v, 0);
  const invoiceTotal = Number(sale.total || 0);
  const rounding = Math.max(CREDIT_VALUE_TOLERANCE, invoiceTotal * 0.002);
  if (invoiceTotal > 0 && priorTotal + noteTotal > invoiceTotal + rounding) {
    throw new Error(
      `Nota de crédito: valor ${noteTotal} maior que o restante da fatura ${sale.invoice_number} (${roundMoney(Math.max(0, invoiceTotal - priorTotal))})`,
    );
  }
}

/**
 * Refund credits for a credit note on a mixed sale. The cash part matches the drawer cap
 * (planMixedCashRefund); the rest goes back to the card/transfer/cheque accounts the sale debited.
 * Returns null when the sale has no stored tender breakdown.
 */
async function mixedCreditNoteRefundLines(client, sale, total, { noteId, branchId, branchName, branchCode, documentNumber }) {
  let payments = [];
  try {
    const payRes = await client.query(
      `SELECT method, amount FROM sale_payments WHERE CAST(sale_id AS TEXT) = CAST($1 AS TEXT)`,
      [sale.id],
    );
    payments = payRes.rows || [];
  } catch (err) {
    if (/no such table|does not exist|42P01|sale_payments/i.test(String(err.message || ''))) return null;
    throw err;
  }
  if (!payments.length) return null;

  const plan = planMixedCashRefund({
    requestedAmount: total,
    payments,
    change: sale.change,
    priorCredited: await priorCreditNotesTotal(client.query.bind(client), sale.id, noteId),
  });
  const lines = [];
  const cashAccountCode = plan.netCash > 0.001
    ? await requireBranchCaixaGlAccountCode(client, {
      branchId,
      branchName,
      branchCode,
      saleId: sale.id,
      caixaId: sale.caixa_id || sale.caixaId,
    })
    : '';
  if (plan.cashRefund > 0.001) {
    lines.push({ accountCode: cashAccountCode, description: `NC ${documentNumber}`, debit: 0, credit: plan.cashRefund });
  }

  let remaining = plan.nonCashRemainder;
  if (remaining > 0.001) {
    const debitRes = await client.query(
      `SELECT coa.code AS code, jel.debit_amount
       FROM journal_entries je
       JOIN journal_entry_lines jel ON jel.journal_entry_id = je.id
       JOIN chart_of_accounts coa ON coa.id = jel.account_id
       WHERE je.reference_type = 'sale' AND CAST(je.reference_id AS TEXT) = CAST($1 AS TEXT)
         AND COALESCE(jel.debit_amount, 0) > 0`,
      [sale.id],
    );
    const skip = new Set(['711', '261', '3452', cashAccountCode]);
    const nonCash = (debitRes.rows || [])
      .map((row) => ({ code: String(row.code || '').trim(), amount: roundMoney(row.debit_amount) }))
      .filter((row) => row.code && !skip.has(row.code) && row.amount > 0)
      .sort((a, b) => b.amount - a.amount);
    if (!nonCash.length) return null;
    for (let i = 0; i < nonCash.length && remaining > 0.001; i += 1) {
      const isLast = i === nonCash.length - 1;
      const part = isLast ? remaining : roundMoney(Math.min(remaining, nonCash[i].amount));
      lines.push({ accountCode: nonCash[i].code, description: `NC ${documentNumber}`, debit: 0, credit: part });
      remaining = roundMoney(remaining - part);
    }
  }
  return lines.length ? lines : null;
}

async function processCreditNote(client, data) {
  await ensureCreditNoteRestoreStockColumn(db);

  const {
    branchId: branchIdInput,
    branchCode: branchCodeInput,
    branchName: branchNameInput,
    originalInvoiceId,
    reason,
    reasonDescription,
    items,
    issuedBy,
    issuedByName,
    restoreStock: restoreStockInput = true,
    restore_stock: restoreStockSnake,
  } = data;

  const restoreStock = restoreStockInput !== false
    && restoreStockSnake !== false
    && restoreStockSnake !== 0
    && restoreStockSnake !== '0';

  requireParam(originalInvoiceId, 'originalInvoiceId');
  requireParam(reason, 'reason');
  if (!items || items.length === 0) throw new Error('Nota de crédito deve ter pelo menos um item');

  const saleRes = await client.query(
    `SELECT * FROM sales WHERE id = $1 LIMIT 1 FOR UPDATE`,
    [originalInvoiceId],
  );
  if (!saleRes.rows.length) throw new Error('Fatura original não encontrada');
  const sale = saleRes.rows[0];
  if (String(sale.fiscal_status || 'issued') === 'cancelled') {
    throw new Error('Fatura original está cancelada');
  }
  if (String(sale.status || '').toLowerCase() === 'voided') {
    throw new Error('Fatura original está anulada');
  }
  const voidedJournal = await client.query(
    `SELECT id FROM journal_entries
     WHERE reference_type = 'void' AND CAST(reference_id AS TEXT) = CAST($1 AS TEXT) LIMIT 1`,
    [sale.id],
  );
  if (voidedJournal.rows.length) {
    throw new Error('Fatura original está anulada');
  }

  const requestedTotal = roundMoney(
    items.reduce((s, i) => s + Number(i.subtotal || 0), 0)
    + items.reduce((s, i) => s + Number(i.taxAmount || i.tax_amount || 0), 0),
  );
  await assertCreditNoteWithinInvoice(client, sale, items, requestedTotal);

  const branchRow = await knownBranchRow(branchIdInput, sale.branch_id, branchNameInput, sale.branch_name);
  const branchId = branchRow?.id || null;
  requireParam(branchId, 'branchId');
  const branchCode = branchCodeInput || branchRow?.code || sale.branch_code || 'SEDE';
  const branchName = branchRow?.name || branchNameInput || sale.branch_name || '';

  const today = new Date().toISOString().split('T')[0];
  await validatePeriod(client, today);

  const documentNumber = await generateSequenceNumber(client, 'credit_note', 'NC', {
    branchId,
    branchCode: branchCode || 'SEDE',
  });

  const subtotal = roundMoney(items.reduce((s, i) => s + Number(i.subtotal || 0), 0));
  const taxAmount = roundMoney(items.reduce((s, i) => s + Number(i.taxAmount || i.tax_amount || 0), 0));
  const total = roundMoney(subtotal + taxAmount);

  const noteId = randomUUID();
  const issuedAt = new Date().toISOString();

  await client.query(
    `INSERT INTO credit_notes (
      id, document_number, branch_id, branch_name,
      original_invoice_id, original_invoice_number,
      reason, reason_description,
      subtotal, tax_amount, total,
      customer_nif, customer_name,
      status, restore_stock, issued_by, issued_at
    ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,'issued',$14,$15,$16)`,
    [
      noteId,
      documentNumber,
      branchId,
      branchName || '',
      originalInvoiceId,
      sale.invoice_number,
      reason,
      reasonDescription || '',
      subtotal,
      taxAmount,
      total,
      sale.customer_nif,
      sale.customer_name,
      restoreStock !== false,
      issuedBy,
      issuedAt,
    ],
  );

  let totalCOGS = 0;
  for (const item of items) {
    const lineId = randomUUID();
    const qty = Number(item.quantity || 0);
    const unitPrice = Number(item.unitPrice || item.unit_price || 0);
    const taxRate = Number(item.taxRate || item.tax_rate || 0);
    const lineTax = roundMoney(Number(item.taxAmount || item.tax_amount || 0));
    const lineSub = roundMoney(Number(item.subtotal || 0));
    const productId = item.productId || item.product_id || null;

    await client.query(
      `INSERT INTO credit_note_items (
        id, credit_note_id, product_id, product_name, sku,
        quantity, unit_price, tax_rate, tax_amount, subtotal
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
      [
        lineId,
        noteId,
        productId,
        item.productName || item.product_name || '',
        item.sku || '',
        qty,
        unitPrice,
        taxRate,
        lineTax,
        lineSub,
      ],
    );

    if (restoreStock && productId && qty > 0) {
      const costRes = await client.query('SELECT cost, avg_cost FROM products WHERE id = $1', [productId]);
      let unitCost = 0;
      if (costRes.rows.length) {
        const row = costRes.rows[0];
        if (row.avg_cost != null && row.avg_cost !== '' && Number.isFinite(Number(row.avg_cost))) {
          unitCost = Number(row.avg_cost);
        } else {
          unitCost = Number(row.cost) || 0;
        }
      }
      await recordStockMovement(client, {
        productId,
        warehouseId: branchId,
        movementType: 'IN',
        quantity: qty,
        unitCost,
        referenceType: 'sale_return',
        referenceId: noteId,
        referenceNumber: documentNumber,
        createdBy: issuedBy,
        notes: reasonDescription || `NC ${documentNumber}`,
      });
      if (unitCost > 0) {
        await applyWeightedAverageCostAfterIn(client, productId, qty, unitCost);
      }
      totalCOGS += unitCost * qty;
    }
  }

  const revenueAccountCode = await resolveRevenueAccountForDocument(client, {
    saleId: sale.id,
    branchId,
  });
  const journalLines = [
    { accountCode: revenueAccountCode, description: `NC ${documentNumber}`, debit: subtotal, credit: 0 },
  ];
  if (taxAmount > 0) {
    journalLines.push({ accountCode: '3452', description: `IVA NC ${documentNumber}`, debit: taxAmount, credit: 0 });
  }
  // Credit the SAME account the sale debited: 45x cash, 311 credit AR, or bank leaf / 431.
  let refundAccountCode = await postedSaleSettlementAccount(client, sale.id);
  const salePayMethod = String(sale.payment_method || '').toLowerCase();
  if (refundAccountCode) {
    // The original sale journal already names the till, the customer, or the bank.
  } else if (isCashPaymentMethod(sale.payment_method)) {
    const linkSp = 'branch_caixa_link';
    await client.query(`SAVEPOINT ${linkSp}`);
    try {
      await linkOrphanBranchCaixaAccounts(client);
      await client.query(`RELEASE SAVEPOINT ${linkSp}`);
    } catch (linkErr) {
      try {
        await client.query(`ROLLBACK TO SAVEPOINT ${linkSp}`);
        await client.query(`RELEASE SAVEPOINT ${linkSp}`);
      } catch (_) { /* ignore */ }
      console.warn('[FISCAL] branch caixa link skipped:', linkErr.message);
    }
    refundAccountCode = await requireBranchCaixaGlAccountCode(client, {
      branchId,
      branchName,
      branchCode,
      saleId: sale.id,
      caixaId: sale.caixa_id || sale.caixaId,
    });
  } else if (salePayMethod === 'credit') {
    const { resolveEntityAccountCode } = require('./lib/entityCoaAccounts');
    refundAccountCode = await resolveEntityAccountCode(
      client,
      'client',
      sale.client_id || null,
      sale.customer_name || sale.customerName || '',
    );
  } else {
    const { resolveBankGlForTreasury } = require('./lib/bankGlAccounts');
    refundAccountCode = await resolveBankGlForTreasury(client, { branchId });
  }
  const mixedRefundLines = salePayMethod === 'mixed'
    ? await mixedCreditNoteRefundLines(client, sale, total, { noteId, branchId, branchName, branchCode, documentNumber })
    : null;
  if (mixedRefundLines) {
    journalLines.push(...mixedRefundLines);
  } else {
    journalLines.push({
      accountCode: refundAccountCode,
      description: `NC ${documentNumber}`,
      debit: 0,
      credit: total,
    });
  }

  await createJournalEntry(client, {
    description: `Nota de Crédito ${documentNumber}`,
    referenceType: 'credit_note',
    referenceId: noteId,
    branchId,
    createdBy: issuedBy,
    lines: journalLines,
  });

  if (totalCOGS > 0) {
    await createJournalEntry(client, {
      description: `Reposição stock NC ${documentNumber}`,
      referenceType: 'credit_note',
      referenceId: noteId,
      branchId,
      createdBy: issuedBy,
      lines: [
        { accountCode: '261', description: 'Entrada mercadorias', debit: totalCOGS, credit: 0 },
        { accountCode: '711', description: 'CMV reverso', debit: 0, credit: totalCOGS },
      ],
    });
  }

  await reduceCustomerInvoiceOpenItem(client, originalInvoiceId, total);
  if (sale.client_id) {
    await syncClientBalanceFromOpenItems(client, sale.client_id);
  }

  await linkDocuments(
    client,
    'credit_note',
    noteId,
    documentNumber,
    'invoice',
    originalInvoiceId,
    sale.invoice_number,
  );

  try {
    const { writeTaxSummariesFromItems } = require('./lib/taxSummaries');
    await writeTaxSummariesFromItems(client, {
      documentType: 'credit_note',
      documentId: noteId,
      items,
      direction: 'output',
      sign: -1,
      date: issuedAt,
    });
  } catch (taxErr) {
    console.warn('[FISCAL] credit note tax summary skipped:', taxErr.message);
  }

  await auditLog(client, {
    tableName: 'credit_notes',
    recordId: noteId,
    action: 'issue',
    userId: issuedBy,
    userName: issuedByName,
    branchId,
    newValues: { documentNumber, total, originalInvoiceId, restoreStock: restoreStock !== false },
    description: `Nota de Crédito ${documentNumber} sobre ${sale.invoice_number}`,
  });

  let caixaRefund = null;
  if (isCashPaymentMethod(sale.payment_method)) {
    caixaRefund = await recordCashRefundOnOpenSession(client, {
      branchId,
      amount: total,
      creditNoteId: noteId,
      documentNumber,
      originalInvoiceNumber: sale.invoice_number,
    });
  }

  return {
    id: noteId,
    document_number: documentNumber,
    documentNumber,
    subtotal,
    tax_amount: taxAmount,
    taxAmount,
    total,
    status: 'issued',
    issued_at: issuedAt,
    issuedAt,
    original_invoice_id: originalInvoiceId,
    original_invoice_number: sale.invoice_number,
    originalInvoiceId,
    originalInvoiceNumber: sale.invoice_number,
    customer_nif: sale.customer_nif,
    customerNif: sale.customer_nif,
    customer_name: sale.customer_name,
    customerName: sale.customer_name,
    branch_id: branchId,
    branchId,
    branch_name: branchName,
    branchName,
    reason,
    reason_description: reasonDescription,
    reasonDescription,
    items,
    original_payment_method: sale.payment_method,
    originalPaymentMethod: sale.payment_method,
    caixa_refund: caixaRefund,
    caixaRefund,
  };
}

async function processDebitNote(client, data) {
  const {
    branchId: branchIdInput,
    branchCode: branchCodeInput,
    branchName: branchNameInput,
    originalInvoiceId,
    reason,
    reasonDescription,
    items,
    issuedBy,
    issuedByName,
    customerNif,
    customerName,
  } = data;

  requireParam(reason, 'reason');
  if (!items || items.length === 0) throw new Error('Nota de débito deve ter pelo menos um item');

  let originalInvoiceNumber = null;
  let saleBranchId = '';
  if (originalInvoiceId) {
    const saleRes = await client.query(
      'SELECT invoice_number, fiscal_status, branch_id FROM sales WHERE id = $1',
      [originalInvoiceId],
    );
    if (!saleRes.rows.length) throw new Error('Fatura original não encontrada');
    if (String(saleRes.rows[0].fiscal_status || 'issued') === 'cancelled') {
      throw new Error('Fatura original está cancelada');
    }
    originalInvoiceNumber = saleRes.rows[0].invoice_number;
    saleBranchId = saleRes.rows[0].branch_id;
  }

  const branchRow = await knownBranchRow(branchIdInput, saleBranchId, branchNameInput);
  const branchId = branchRow?.id || null;
  requireParam(branchId, 'branchId');
  const branchCode = branchCodeInput || branchRow?.code || 'SEDE';
  const branchName = branchRow?.name || branchNameInput || '';

  const today = new Date().toISOString().split('T')[0];
  await validatePeriod(client, today);

  const documentNumber = await generateSequenceNumber(client, 'debit_note', 'ND', {
    branchId,
    branchCode: branchCode || 'SEDE',
  });

  const subtotal = roundMoney(items.reduce((s, i) => s + Number(i.subtotal || 0), 0));
  const taxAmount = roundMoney(items.reduce((s, i) => s + Number(i.taxAmount || i.tax_amount || 0), 0));
  const total = roundMoney(subtotal + taxAmount);

  const noteId = randomUUID();
  const issuedAt = new Date().toISOString();

  await client.query(
    `INSERT INTO debit_notes (
      id, document_number, branch_id, branch_name,
      original_invoice_id, original_invoice_number,
      reason, reason_description,
      subtotal, tax_amount, total,
      customer_nif, customer_name,
      status, issued_by, issued_at
    ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,'issued',$14,$15)`,
    [
      noteId,
      documentNumber,
      branchId,
      branchName || '',
      originalInvoiceId || null,
      originalInvoiceNumber,
      reason,
      reasonDescription || '',
      subtotal,
      taxAmount,
      total,
      customerNif || null,
      customerName || null,
      issuedBy,
      issuedAt,
    ],
  );

  for (const item of items) {
    const lineId = randomUUID();
    await client.query(
      `INSERT INTO debit_note_items (
        id, debit_note_id, description, quantity, unit_price, tax_rate, tax_amount, subtotal
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [
        lineId,
        noteId,
        item.description || '',
        Number(item.quantity || 1),
        Number(item.unitPrice || item.unit_price || 0),
        Number(item.taxRate || item.tax_rate || 0),
        roundMoney(Number(item.taxAmount || item.tax_amount || 0)),
        roundMoney(Number(item.subtotal || 0)),
      ],
    );
  }

  let customerId = '';
  let dueDate = today;
  let debitAccountCode = '';
  if (originalInvoiceId) {
    const payRes = await client.query(
      `SELECT payment_method, client_id, customer_name, branch_id, due_date
       FROM sales WHERE id = $1 LIMIT 1`,
      [originalInvoiceId],
    );
    const orig = payRes.rows[0];
    customerId = String(orig?.client_id || '').trim();
    dueDate = orig?.due_date || today;
    if (customerId) {
      // The customer still owes this charge. Cash and bank are touched when the receipt is recorded.
      const { resolveEntityAccountCode } = require('./lib/entityCoaAccounts');
      debitAccountCode = await resolveEntityAccountCode(
        client,
        'client',
        customerId,
        orig?.customer_name || customerName || '',
      );
    } else if (orig && String(orig.payment_method || '').toLowerCase() === 'cash') {
      debitAccountCode = await requireBranchCaixaGlAccountCode(client, {
        branchId: orig.branch_id || branchId,
        caixaId: null,
      });
    } else if (orig) {
      const { resolveBankGlForTreasury } = require('./lib/bankGlAccounts');
      debitAccountCode = await resolveBankGlForTreasury(client, {
        branchId: orig.branch_id || branchId,
      });
    }
  }
  if (!debitAccountCode) {
    debitAccountCode = await postedSaleSettlementAccount(client, originalInvoiceId);
  }
  if (!debitAccountCode) {
    const { resolveBankGlForTreasury } = require('./lib/bankGlAccounts');
    debitAccountCode = await resolveBankGlForTreasury(client, { branchId });
  }

  const journalLines = [
    {
      accountCode: debitAccountCode,
      description: `ND ${documentNumber}`,
      debit: total,
      credit: 0,
    },
    { accountCode: await resolveRevenueAccountForDocument(client, { saleId: originalInvoiceId, branchId }), description: `ND ${documentNumber}`, debit: 0, credit: subtotal },
  ];
  if (taxAmount > 0) {
    journalLines.push({ accountCode: '3452', description: `IVA ND ${documentNumber}`, debit: 0, credit: taxAmount });
  }

  await createJournalEntry(client, {
    description: `Nota de Débito ${documentNumber}`,
    referenceType: 'debit_note',
    referenceId: noteId,
    branchId,
    createdBy: issuedBy,
    lines: journalLines,
  });

  if (originalInvoiceId && originalInvoiceNumber) {
    await linkDocuments(
      client,
      'debit_note',
      noteId,
      documentNumber,
      'invoice',
      originalInvoiceId,
      originalInvoiceNumber,
    );
  }

  if (customerId && total > 0.01) {
    await createOpenItem(client, {
      entityType: 'customer',
      entityId: customerId,
      documentType: 'debit_note',
      documentId: noteId,
      documentNumber,
      documentDate: today,
      dueDate,
      originalAmount: total,
      isDebit: true,
      branchId,
    });
    await syncClientBalanceFromOpenItems(client, customerId);
  }

  await auditLog(client, {
    tableName: 'debit_notes',
    recordId: noteId,
    action: 'issue',
    userId: issuedBy,
    userName: issuedByName,
    branchId,
    newValues: { documentNumber, total, originalInvoiceId },
    description: `Nota de Débito ${documentNumber}`,
  });

  return {
    id: noteId,
    document_number: documentNumber,
    documentNumber,
    subtotal,
    tax_amount: taxAmount,
    taxAmount,
    total,
    status: 'issued',
    issued_at: issuedAt,
    issuedAt,
    original_invoice_id: originalInvoiceId,
    originalInvoiceId,
    original_invoice_number: originalInvoiceNumber,
    originalInvoiceNumber,
    customer_nif: customerNif,
    customerNif,
    customer_name: customerName,
    customerName,
    branch_id: branchId,
    branchId,
    branch_name: branchName,
    branchName,
    reason,
    reason_description: reasonDescription,
    reasonDescription,
    items,
  };
}

async function processTransportDocument(client, data) {
  const {
    branchId,
    branchCode,
    branchName,
    type,
    originAddress,
    originCity,
    destinationAddress,
    destinationCity,
    loadingDate,
    loadingTime,
    items,
    issuedBy,
    issuedByName,
    destinationNif,
    destinationName,
    transporterName,
    transporterNif,
    vehiclePlate,
    relatedInvoiceId,
    relatedInvoiceNumber,
    notes,
    totalWeight,
    totalVolume,
  } = data;

  requireParam(branchId, 'branchId');
  requireParam(type, 'type');
  requireParam(loadingDate, 'loadingDate');
  if (!items || items.length === 0) throw new Error('Guia de transporte deve ter pelo menos um item');

  const documentNumber = await generateSequenceNumber(client, 'transport_document', 'GT', {
    branchId,
    branchCode: branchCode || 'SEDE',
  });

  const docId = randomUUID();
  const issuedAt = new Date().toISOString();

  await client.query(
    `INSERT INTO transport_documents (
      id, document_number, branch_id, branch_name, doc_type,
      origin_address, origin_city, destination_address, destination_city,
      destination_nif, destination_name,
      transporter_name, transporter_nif, vehicle_plate,
      loading_date, loading_time, items_json,
      total_weight, total_volume, status,
      related_invoice_id, related_invoice_number, notes,
      issued_by, issued_at
    ) VALUES (
      $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,'issued',$20,$21,$22,$23,$24
    )`,
    [
      docId,
      documentNumber,
      branchId,
      branchName || '',
      type,
      originAddress || '',
      originCity || '',
      destinationAddress || '',
      destinationCity || '',
      destinationNif || null,
      destinationName || null,
      transporterName || null,
      transporterNif || null,
      vehiclePlate || null,
      loadingDate,
      loadingTime || '08:00',
      JSON.stringify(items),
      totalWeight || null,
      totalVolume || null,
      relatedInvoiceId || null,
      relatedInvoiceNumber || null,
      notes || null,
      issuedBy,
      issuedAt,
    ],
  );

  await auditLog(client, {
    tableName: 'transport_documents',
    recordId: docId,
    action: 'issue',
    userId: issuedBy,
    userName: issuedByName,
    branchId,
    newValues: { documentNumber, type },
    description: `Guia de Transporte ${documentNumber}`,
  });

  return {
    id: docId,
    document_number: documentNumber,
    documentNumber,
    branch_id: branchId,
    branchId,
    branch_name: branchName,
    branchName,
    type,
    status: 'issued',
    issued_at: issuedAt,
    issuedAt,
    items,
  };
}

module.exports = {
  processCreditNote,
  processDebitNote,
  processTransportDocument,
  assertCreditNoteWithinInvoice,
};
