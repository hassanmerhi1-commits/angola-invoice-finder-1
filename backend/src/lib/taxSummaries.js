/**
 * IVA summaries that feed v_iva_monthly / VatSummaryReport.
 * Sales write positive output. Voids delete. Credit notes write negative
 * output. Supplier returns write negative input.
 */
const { randomUUID } = require('crypto');

function taxCodeForRate(rate) {
  const n = Number(rate) || 0;
  if (n <= 0) return 'ISE';
  if (Math.abs(n - 5) < 0.01) return 'RED';
  if (Math.abs(n - 14) < 0.01) return 'NOR';
  return 'NOR';
}

function periodFrom(dateValue) {
  const d = new Date(dateValue || new Date().toISOString());
  const year = Number.isFinite(d.getTime()) ? d.getFullYear() : new Date().getFullYear();
  const month = Number.isFinite(d.getTime()) ? d.getMonth() + 1 : new Date().getMonth() + 1;
  return { year, month };
}

async function deleteTaxSummaries(client, documentType, documentId) {
  await client.query(
    'DELETE FROM tax_summaries WHERE document_type = $1 AND document_id = $2',
    [documentType, documentId],
  );
  try {
    await client.query(
      'DELETE FROM tax_lines WHERE document_type = $1 AND document_id = $2',
      [documentType, documentId],
    );
  } catch {
    /* tax_lines may be missing on older DBs */
  }
}

/**
 * @param {'output'|'input'} direction
 * @param {number} sign 1 for normal, -1 for reverse (NC / supplier return)
 */
async function writeTaxSummariesFromItems(client, {
  documentType,
  documentId,
  items,
  direction,
  sign = 1,
  date,
}) {
  const byRate = new Map();
  for (const item of items || []) {
    const rate = Number(item.taxRate ?? item.tax_rate) || 0;
    const base = Number(item.subtotal ?? item.baseAmount ?? item.base_amount) || 0;
    const tax = item.taxAmount != null && item.taxAmount !== ''
      ? Number(item.taxAmount)
      : item.tax_amount != null && item.tax_amount !== ''
        ? Number(item.tax_amount)
        : (base * rate) / 100;
    const prev = byRate.get(rate) || { base: 0, tax: 0 };
    prev.base += Number.isFinite(base) ? base : 0;
    prev.tax += Number.isFinite(tax) ? tax : 0;
    byRate.set(rate, prev);
  }
  if (!byRate.size) return;

  await deleteTaxSummaries(client, documentType, documentId);
  const { year, month } = periodFrom(date);
  const factor = sign < 0 ? -1 : 1;

  for (const [rate, sums] of byRate) {
    if (Math.abs(sums.tax) < 0.0005 && Math.abs(sums.base) < 0.0005) continue;
    await client.query(
      `INSERT INTO tax_summaries
         (id, document_type, document_id, tax_code, tax_rate, total_base, total_tax, direction, period_year, period_month)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
      [
        randomUUID(),
        documentType,
        documentId,
        taxCodeForRate(rate),
        Number(rate),
        sums.base * factor,
        sums.tax * factor,
        direction,
        year,
        month,
      ],
    );
  }
}

module.exports = {
  deleteTaxSummaries,
  writeTaxSummariesFromItems,
  taxCodeForRate,
};
