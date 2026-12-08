/**
 * Void (anular) an issued sales invoice — stock restore, journals, AGT void, audit.
 */
const crypto = require('crypto');
const db = require('../db');
const { createJournalEntry } = require('../accounting');
const { restoreStockAtCurrentCost, auditLog, validatePeriod, luandaBusinessDate } = require('../transactionEngine');
const { getAgtConfigWithSecrets } = require('./agtConfig');
const { transmitVoid } = require('./connector');
const { requireBranchCaixaGlAccountCode, linkOrphanBranchCaixaAccounts } = require('../lib/resolveBranchCaixaGlAccount');
const {
  resolveRevenueAccountForDocument,
  postedSaleSettlementAccount,
} = require('../lib/branchPostingAccounts');
const { isCashPaymentMethod } = require('../lib/caixaCashRefund');
const { resolveSaleJournalAmounts } = require('../lib/saleJournalAmounts');
const { runOptionalInSavepoint } = require('../lib/pgSavepoint');

function roundMoney(value) {
  return Math.round((Number(value) + Number.EPSILON) * 100) / 100;
}

const SETTLEMENT_SKIP = new Set(['711', '261', '3452']);

/** Every settlement debit on the original sale journal (cash, card, bank, customer). */
async function postedSaleSettlementDebits(client, saleId) {
  const result = await client.query(
    `SELECT coa.code AS code, jel.debit_amount
     FROM journal_entries je
     JOIN journal_entry_lines jel ON jel.journal_entry_id = je.id
     JOIN chart_of_accounts coa ON coa.id = jel.account_id
     WHERE je.reference_type = 'sale' AND CAST(je.reference_id AS TEXT) = CAST($1 AS TEXT)
       AND COALESCE(jel.debit_amount, 0) > 0`,
    [saleId],
  );
  const lines = [];
  for (const row of result.rows || []) {
    const code = String(row.code || '').trim();
    if (!code || SETTLEMENT_SKIP.has(code)) continue;
    const amount = roundMoney(row.debit_amount);
    if (amount <= 0) continue;
    lines.push({ accountCode: code, amount });
  }
  return lines;
}

async function mixedSaleNetCash(client, sale) {
  try {
    const result = await client.query(
      `SELECT COALESCE(SUM(amount), 0) AS cash
       FROM sale_payments
       WHERE CAST(sale_id AS TEXT) = CAST($1 AS TEXT)
         AND LOWER(TRIM(method)) = 'cash'`,
      [sale.id],
    );
    const cash = roundMoney(result.rows[0]?.cash || 0);
    const change = roundMoney(sale.change || 0);
    return roundMoney(Math.max(0, cash - change));
  } catch (err) {
    if (/no such table|does not exist|42P01|sale_payments/i.test(String(err.message || ''))) return 0;
    throw err;
  }
}

async function voidFiscalInvoice(invoiceId, options = {}) {
  const reason = String(options.reason || '').trim();
  if (reason.length < 3) {
    throw new Error('Motivo de anulação é obrigatório (mínimo 3 caracteres)');
  }

  const saleRes = await db.query('SELECT * FROM sales WHERE id = $1', [invoiceId]);
  if (!saleRes.rows.length) throw new Error('Factura não encontrada');
  const sale = saleRes.rows[0];

  if (String(sale.status || '').toLowerCase() === 'voided') {
    throw new Error('Factura já está anulada');
  }
  if (String(sale.fiscal_status || 'issued') === 'cancelled') {
    throw new Error('Factura já está cancelada');
  }
  if (String(sale.fiscal_status || 'issued') !== 'issued') {
    throw new Error('Só é possível anular facturas emitidas');
  }

  const ncRes = await db.query(
    `SELECT id FROM credit_notes
     WHERE original_invoice_id = $1 AND status IN ('issued', 'transmitted')
     LIMIT 1`,
    [invoiceId],
  );
  if (ncRes.rows.length) {
    throw new Error('Factura tem nota de crédito emitida — use a NC em vez de anular');
  }

  const partialPay = await db.query(
    `SELECT id FROM open_items
     WHERE document_id = $1 AND document_type = 'invoice'
       AND status = 'partial' LIMIT 1`,
    [invoiceId],
  );
  if (partialPay.rows.length) {
    throw new Error('Factura com pagamento parcial — regularize antes de anular');
  }

  const client = await db.pool.connect();
  try {
    await client.query('BEGIN');

    // A second press of Anular waits here, then sees the first void and stops.
    const lockedRes = await client.query(
      'SELECT status, fiscal_status FROM sales WHERE id = $1 FOR UPDATE',
      [invoiceId],
    );
    const locked = lockedRes.rows[0];
    if (!locked) throw new Error('Factura não encontrada');
    if (String(locked.status || '').toLowerCase() === 'voided') {
      throw new Error('Factura já está anulada');
    }
    if (String(locked.fiscal_status || 'issued') !== 'issued') {
      throw new Error('Só é possível anular facturas emitidas');
    }
    const lockedNc = await client.query(
      `SELECT id FROM credit_notes
       WHERE original_invoice_id = $1 AND status IN ('issued', 'transmitted')
       LIMIT 1`,
      [invoiceId],
    );
    if (lockedNc.rows.length) {
      throw new Error('Factura tem nota de crédito emitida — use a NC em vez de anular');
    }
    const priorVoid = await client.query(
      `SELECT id FROM journal_entries
       WHERE reference_type = 'void' AND CAST(reference_id AS TEXT) = CAST($1 AS TEXT) LIMIT 1`,
      [invoiceId],
    );
    if (priorVoid.rows.length) {
      throw new Error('Factura já está anulada');
    }

    const today = luandaBusinessDate(new Date());
    await validatePeriod(client, today);

    const itemsRes = await client.query('SELECT * FROM sale_items WHERE sale_id = $1', [invoiceId]);
    let totalCOGS = 0;
    const branchId = sale.branch_id;
    const invoiceNumber = sale.invoice_number;
    const voidBy = options.userId || null;
    const voidByName = options.userName || 'System';

    for (const item of itemsRes.rows) {
      const productId = item.product_id;
      const qty = Number(item.quantity || 0);
      if (!productId || qty <= 0) continue;

      totalCOGS += await restoreStockAtCurrentCost(client, {
        productId,
        warehouseId: branchId,
        quantity: qty,
        referenceType: 'void',
        referenceId: invoiceId,
        referenceNumber: invoiceNumber,
        createdBy: voidBy,
        notes: reason,
      });
    }

    const saleAmounts = resolveSaleJournalAmounts({
      subtotal: sale.subtotal,
      taxAmount: sale.tax_amount,
      discount: sale.discount,
      total: sale.total,
    });
    const subtotal = saleAmounts.netSales;
    const taxAmount = saleAmounts.tax;
    const total = saleAmounts.total;
    const paymentMethod = sale.payment_method || 'cash';

    const payMethod = String(paymentMethod || '').toLowerCase();
    let settlementCredits = null;
    if (payMethod === 'mixed') {
      const debits = await postedSaleSettlementDebits(client, invoiceId);
      const postedSum = roundMoney(debits.reduce((sum, line) => sum + line.amount, 0));
      if (debits.length && Math.abs(postedSum - total) <= 0.01) {
        settlementCredits = debits.map((line) => ({
          accountCode: line.accountCode,
          description: `Anulação ${invoiceNumber}`,
          debit: 0,
          credit: line.amount,
        }));
      }
    }
    if (!settlementCredits) {
      let cashAccountCode = await postedSaleSettlementAccount(client, invoiceId);
      if (cashAccountCode) {
        // Reverse the till, customer, or bank account the sale actually used.
      } else if (payMethod === 'cash' || (isCashPaymentMethod(paymentMethod) && payMethod !== 'mixed')) {
        await linkOrphanBranchCaixaAccounts(client);
        cashAccountCode = await requireBranchCaixaGlAccountCode(client, {
          branchId,
          branchName: sale.branch_name,
          branchCode: sale.branch_code,
          saleId: invoiceId,
          caixaId: sale.caixa_id,
        });
      } else if (payMethod === 'credit') {
        const { resolveEntityAccountCode } = require('../lib/entityCoaAccounts');
        cashAccountCode = await resolveEntityAccountCode(
          client,
          'client',
          sale.client_id || null,
          sale.customer_name || '',
        );
      } else {
        const { resolveBankGlForTreasury } = require('../lib/bankGlAccounts');
        cashAccountCode = await resolveBankGlForTreasury(client, { branchId });
      }
      settlementCredits = [{
        accountCode: cashAccountCode,
        description: `Anulação ${invoiceNumber}`,
        debit: 0,
        credit: total,
      }];
    }

    const reverseLines = [
      ...settlementCredits,
      { accountCode: await resolveRevenueAccountForDocument(client, { saleId: invoiceId, branchId }), description: `Anulação receita ${invoiceNumber}`, debit: subtotal, credit: 0 },
    ];
    if (taxAmount > 0) {
      reverseLines.push({
        accountCode: '3452',
        description: `Anulação IVA ${invoiceNumber}`,
        debit: taxAmount,
        credit: 0,
      });
    }

    await createJournalEntry(client, {
      description: `Anulação factura ${invoiceNumber}`,
      referenceType: 'void',
      referenceId: invoiceId,
      branchId,
      createdBy: voidBy,
      lines: reverseLines,
    });

    if (totalCOGS > 0) {
      await createJournalEntry(client, {
        description: `Reposição stock anulação ${invoiceNumber}`,
        referenceType: 'void',
        referenceId: invoiceId,
        branchId,
        createdBy: voidBy,
        lines: [
          { accountCode: '261', description: 'Entrada mercadorias', debit: totalCOGS, credit: 0 },
          { accountCode: '711', description: 'CMV reverso', debit: 0, credit: totalCOGS },
        ],
      });
    }

    await client.query(
      `UPDATE open_items
       SET remaining_amount = 0, status = 'cleared', cleared_at = CURRENT_TIMESTAMP
       WHERE document_id = $1 AND document_type = 'invoice' AND status != 'cleared'`,
      [invoiceId],
    );
    if (sale.client_id) {
      const { syncClientBalanceFromOpenItems } = require('../transactionEngine');
      await syncClientBalanceFromOpenItems(client, sale.client_id);
    }

    const config = await getAgtConfigWithSecrets();
    const voidPayload = {
      documentType: 'VOID',
      documentNumber: invoiceNumber,
      originalDocumentNumber: invoiceNumber,
      originalDocumentType: String(sale.invoice_type || 'FT').toUpperCase(),
      reason,
      emitterNif: config.companyNif || '',
      customerNif: sale.customer_nif || '999999990',
      hash: sale.saft_hash || '',
      environment: config.environment,
    };

    const agtResult = await transmitVoid(voidPayload, config);
    const transmissionId = crypto.randomUUID();

    await client.query(
      `INSERT INTO agt_transmissions (
        id, invoice_id, invoice_number, transmission_type, entity_type, entity_id,
        request_payload, response_payload, agt_code, agt_status, validated_at
      ) VALUES ($1,$2,$3,'void','sale',$4,$5,$6,$7,$8,$9)`,
      [
        transmissionId,
        invoiceId,
        invoiceNumber,
        invoiceId,
        JSON.stringify(voidPayload),
        JSON.stringify(agtResult.responsePayload || {}),
        agtResult.agtCode || null,
        agtResult.agtStatus || 'voided',
        agtResult.validatedAt || new Date().toISOString(),
      ],
    );

    await client.query(
      `UPDATE sales
       SET status = 'voided',
           fiscal_status = 'cancelled',
           agt_status = COALESCE($1, agt_status)
       WHERE id = $2`,
      [agtResult.agtStatus || 'voided', invoiceId],
    );

    await runOptionalInSavepoint(client, 'void_tax_summary', async () => {
      const { deleteTaxSummaries } = require('../lib/taxSummaries');
      await deleteTaxSummaries(client, 'sale', invoiceId);
    }, (taxErr) => {
      console.warn('[VOID] tax summary cleanup skipped:', taxErr.message);
    });

    let drawerAmount = 0;
    if (sale.caixa_session_id && payMethod === 'cash') {
      drawerAmount = total;
    } else if (sale.caixa_session_id && payMethod === 'mixed') {
      drawerAmount = await mixedSaleNetCash(client, sale);
    }
    if (drawerAmount > 0.001) {
      await runOptionalInSavepoint(client, 'void_caixa_session', async () => {
        await client.query(
          `UPDATE caixa_sessions
           SET total_in = COALESCE(total_in, 0) - $2,
               sales_total = COALESCE(sales_total, 0) - $2
           WHERE CAST(id AS TEXT) = CAST($1 AS TEXT) AND status = 'open'`,
          [sale.caixa_session_id, drawerAmount],
        );
        if (sale.caixa_id) {
          await client.query(
            `UPDATE caixas
             SET current_balance = COALESCE(current_balance, 0) - $2,
                 updated_at = CURRENT_TIMESTAMP
             WHERE id = $1`,
            [sale.caixa_id, drawerAmount],
          );
        }
      }, (caixaErr) => {
        console.warn('[VOID] caixa session reversal skipped:', caixaErr.message);
      });
    }

    await auditLog(client, {
      tableName: 'sales',
      recordId: invoiceId,
      action: 'void',
      userId: voidBy,
      userName: voidByName,
      branchId,
      oldValues: { status: sale.status, fiscal_status: sale.fiscal_status },
      newValues: { status: 'voided', fiscal_status: 'cancelled', reason },
      description: `Factura ${invoiceNumber} anulada: ${reason}`,
    });

    await client.query('COMMIT');

    return {
      success: true,
      invoiceId,
      invoiceNumber,
      agtStatus: agtResult.agtStatus,
      agtCode: agtResult.agtCode,
      transmissionId,
      simulated: !!agtResult.responsePayload?.simulated,
    };
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

module.exports = { voidFiscalInvoice };
