/**
 * Month control sheet: one period, IN column and OUT column, balance = IN − OUT.
 * Numbers come from posted documents and stock movements. City lines appear
 * only when a transfer in that direction has value.
 */
const db = require('../db');

function num(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

function round2(value) {
  return Math.round(num(value) * 100) / 100;
}

function inRange(column) {
  if (db.engine === 'postgres') {
    return `${column} >= $1::date AND ${column} < ($2::date + INTERVAL '1 day')`;
  }
  return `date(${column}) >= date($1) AND date(${column}) <= date($2)`;
}

function beforeStart(column) {
  if (db.engine === 'postgres') return `${column} < $1::date`;
  return `date(${column}) < date($1)`;
}

function upToEnd(column) {
  if (db.engine === 'postgres') return `${column} < ($2::date + INTERVAL '1 day')`;
  return `date(${column}) <= date($2)`;
}

const COST = `COALESCE(NULLIF(sm.unit_cost, 0), NULLIF(p.avg_cost, 0), NULLIF(p.cost, 0), 0)`;
const PRODUCT_COST = `COALESCE(NULLIF(p.avg_cost, 0), NULLIF(p.cost, 0), 0)`;

function branchOnMovement(params) {
  if (!params.branchId) return { sql: '', params };
  const next = params.params.length + 1;
  return {
    sql: ` AND sm.warehouse_id = $${next}`,
    params: [...params.params, params.branchId],
  };
}

async function scalar(sql, params) {
  try {
    const res = await db.query(sql, params);
    return num(res.rows?.[0]?.value);
  } catch (error) {
    console.warn('[month-control]', error.message);
    return 0;
  }
}

async function rowsOf(sql, params) {
  try {
    const res = await db.query(sql, params);
    return res.rows || [];
  } catch (error) {
    console.warn('[month-control]', error.message);
    return [];
  }
}

async function stockValue(cutoffSql, dateParams, branchId) {
  const scoped = branchOnMovement({ branchId, params: dateParams });
  return scalar(
    `SELECT COALESCE(SUM(
        CASE WHEN sm.movement_type = 'IN' THEN sm.quantity
             WHEN sm.movement_type = 'OUT' THEN -sm.quantity
             ELSE 0 END * ${COST}
      ), 0) AS value
     FROM stock_movements sm
     LEFT JOIN products p ON p.id = sm.product_id
     WHERE ${cutoffSql}${scoped.sql}`,
    scoped.params,
  );
}

async function buildMonthControl({ dateFrom, dateTo, branchId }) {
  const range = [dateFrom, dateTo];
  const branchParam = branchId ? [branchId] : [];
  const rangeBranch = [...range, ...branchParam];
  const branchSql = branchId ? ` AND branch_id = $3` : '';

  const opening = await stockValue(beforeStart('sm.created_at'), [dateFrom], branchId);
  const closing = await stockValue(upToEnd('sm.created_at'), range, branchId);

  const purchaseDay = db.engine === 'postgres'
    ? `COALESCE(date, (created_at AT TIME ZONE 'Africa/Luanda')::date)`
    : `COALESCE(date(date), date(created_at))`;
  const postedPurchase = `LOWER(COALESCE(status, 'confirmed')) NOT IN ('draft', 'pending', 'cancelled', 'canceled', 'void', 'voided')
       AND (is_pending IS NULL OR CAST(is_pending AS TEXT) IN ('0', 'false', 'f'))
       AND ${purchaseDay} >= $1 AND ${purchaseDay} <= $2${branchSql}`;

  const purchasesGross = await scalar(
    `SELECT COALESCE(SUM(COALESCE(subtotal, 0) + COALESCE(iva_total, 0)), 0) AS value
     FROM purchase_invoices
     WHERE ${postedPurchase}`,
    rangeBranch,
  );

  const supplierReturns = await scalar(
    `SELECT COALESCE(SUM(COALESCE(subtotal, 0) + COALESCE(tax_amount, 0)), 0) AS value
     FROM supplier_returns
     WHERE LOWER(COALESCE(status, '')) NOT IN ('cancelled', 'canceled')
       AND ${inRange('created_at')}${branchSql}`,
    rangeBranch,
  );
  const purchases = purchasesGross - supplierReturns;

  const freight = await scalar(
    `SELECT COALESCE(SUM(COALESCE(freight_cost, 0)), 0) AS value
     FROM purchase_invoices
     WHERE ${postedPurchase}`,
    rangeBranch,
  );

  const freightOther = await scalar(
    `SELECT COALESCE(SUM(COALESCE(freight_other_costs, 0)), 0) AS value
     FROM purchase_invoices
     WHERE ${postedPurchase}`,
    rangeBranch,
  );

  const paidExpenses = await scalar(
    `SELECT COALESCE(SUM(COALESCE(total_amount, amount, 0)), 0) AS value
     FROM expenses
     WHERE LOWER(COALESCE(status, '')) = 'paid'
       AND ${inRange('COALESCE(paid_at, created_at)')}
       ${branchSql}`,
    rangeBranch,
  );

  const sales = await rowsOf(
    `SELECT
       COALESCE(SUM(subtotal), 0) AS subtotal,
       COALESCE(SUM(tax_amount), 0) AS tax,
       COALESCE(SUM(CASE
         WHEN LOWER(COALESCE(payment_method, '')) IN ('card', 'cartao', 'cartão', 'tpa', 'multicaixa', 'debit', 'debito', 'débito')
         THEN total ELSE 0 END), 0) AS card
     FROM sales
     WHERE status = 'completed' AND ${inRange('created_at')}${branchSql}`,
    rangeBranch,
  );
  const salesSub = num(sales[0]?.subtotal);
  const salesTax = num(sales[0]?.tax);
  const card = num(sales[0]?.card);

  const notes = await rowsOf(
    `SELECT
       COALESCE(SUM(subtotal), 0) AS subtotal,
       COALESCE(SUM(tax_amount), 0) AS tax,
       COALESCE(SUM(total), 0) AS total
     FROM credit_notes
     WHERE status IN ('issued', 'transmitted')
       AND ${inRange('COALESCE(issued_at, created_at)')}${branchSql}`,
    rangeBranch,
  );
  const noteSub = num(notes[0]?.subtotal);
  const noteTax = num(notes[0]?.tax);
  const noteTotal = num(notes[0]?.total);

  const debits = await rowsOf(
    `SELECT
       COALESCE(SUM(subtotal), 0) AS subtotal,
       COALESCE(SUM(tax_amount), 0) AS tax
     FROM debit_notes
     WHERE status IN ('issued', 'transmitted')
       AND ${inRange('COALESCE(issued_at, created_at)')}${branchSql}`,
    rangeBranch,
  );
  const debitSub = num(debits[0]?.subtotal);
  const debitTax = num(debits[0]?.tax);

  const moveBranch = branchOnMovement({ branchId, params: range });
  const cogs = await scalar(
    `SELECT COALESCE(SUM(
        CASE
          WHEN sm.movement_type = 'OUT' AND sm.reference_type = 'sale'
            THEN sm.quantity * ${COST}
          WHEN sm.movement_type = 'IN' AND sm.reference_type IN ('sale_return', 'credit_note')
            THEN -sm.quantity * ${COST}
          ELSE 0
        END
      ), 0) AS value
     FROM stock_movements sm
     LEFT JOIN products p ON p.id = sm.product_id
     WHERE (
         (sm.movement_type = 'OUT' AND sm.reference_type = 'sale')
         OR (sm.movement_type = 'IN' AND sm.reference_type IN ('sale_return', 'credit_note'))
       )
       AND ${inRange('sm.created_at')}${moveBranch.sql}`,
    moveBranch.params,
  );

  const adjustIn = await scalar(
    `SELECT COALESCE(SUM(sm.quantity * ${COST}), 0) AS value
     FROM stock_movements sm
     LEFT JOIN products p ON p.id = sm.product_id
     WHERE sm.movement_type = 'IN'
       AND sm.reference_type = 'adjustment'
       AND ${inRange('sm.created_at')}${moveBranch.sql}`,
    moveBranch.params,
  );

  const adjustOut = await scalar(
    `SELECT COALESCE(SUM(sm.quantity * ${COST}), 0) AS value
     FROM stock_movements sm
     LEFT JOIN products p ON p.id = sm.product_id
     WHERE sm.movement_type = 'OUT'
       AND sm.reference_type = 'adjustment'
       AND ${inRange('sm.created_at')}${moveBranch.sql}`,
    moveBranch.params,
  );

  const payments = await scalar(
    `SELECT COALESCE(SUM(amount), 0) AS value
     FROM payments
     WHERE payment_type = 'payment'
       AND ${inRange('COALESCE(posted_at, created_at)')}${branchSql}`,
    rangeBranch,
  );

  // Transfer items have no stored unit_cost column yet — use product cost.
  const transferOut = await rowsOf(
    `SELECT COALESCE(NULLIF(TRIM(st.to_branch_name), ''), st.to_branch_id, '') AS city,
            COALESCE(SUM(sti.quantity * ${PRODUCT_COST}), 0) AS value
     FROM stock_transfers st
     JOIN stock_transfer_items sti ON sti.transfer_id = st.id
     LEFT JOIN products p ON p.id = sti.product_id
     WHERE LOWER(COALESCE(st.status, '')) IN ('in_transit', 'received')
       AND ${inRange('COALESCE(st.approved_at, st.created_at)')}
       ${branchId ? 'AND st.from_branch_id = $3' : ''}
     GROUP BY city`,
    rangeBranch,
  );

  const transferIn = await rowsOf(
    `SELECT COALESCE(NULLIF(TRIM(st.from_branch_name), ''), st.from_branch_id, '') AS city,
            COALESCE(SUM(COALESCE(NULLIF(sti.received_quantity, 0), sti.quantity, 0) * ${PRODUCT_COST}), 0) AS value
     FROM stock_transfers st
     JOIN stock_transfer_items sti ON sti.transfer_id = st.id
     LEFT JOIN products p ON p.id = sti.product_id
     WHERE LOWER(COALESCE(st.status, '')) = 'received'
       AND ${inRange('COALESCE(st.received_at, st.approved_at, st.created_at)')}
       ${branchId ? 'AND st.to_branch_id = $3' : ''}
     GROUP BY city`,
    rangeBranch,
  );

  const vatSales = round2(salesTax - noteTax + debitTax);
  const netSub = salesSub - noteSub + debitSub;
  const marginRate = salesSub > 0 ? salesTax / salesSub : 0;
  const vatMargin = round2(Math.max(0, (netSub - cogs) * marginRate));
  const profit = round2(netSub - cogs);

  const lines = [
    { key: 'opening', side: 'in', amount: round2(opening) },
    { key: 'purchases', side: 'in', amount: round2(purchases) },
    ...transferIn
      .filter((row) => num(row.value) > 0.004)
      .map((row) => ({
        key: 'transfer-in',
        side: 'in',
        city: String(row.city || ''),
        amount: round2(row.value),
      })),
    { key: 'freight', side: 'in', amount: round2(freight) },
    { key: 'expenses', side: 'in', amount: round2(freightOther + paidExpenses) },
    { key: 'vat-sales', side: 'in', amount: vatSales },
    { key: 'vat-margin', side: 'in', amount: vatMargin },
    { key: 'adjust-in', side: 'in', amount: round2(adjustIn) },
    ...transferOut
      .filter((row) => num(row.value) > 0.004)
      .map((row) => ({
        key: 'transfer-out',
        side: 'out',
        city: String(row.city || ''),
        amount: round2(row.value),
      })),
    { key: 'closing', side: 'out', amount: round2(closing) },
    { key: 'card', side: 'out', amount: round2(card) },
    { key: 'payments', side: 'out', amount: round2(payments) },
    { key: 'cogs', side: 'out', amount: round2(cogs) },
    { key: 'credit-notes', side: 'out', amount: round2(noteTotal) },
    { key: 'profit', side: 'out', amount: profit },
  ];

  if (adjustOut > 0.004) {
    lines.push({ key: 'adjust-out', side: 'out', amount: round2(adjustOut) });
  }

  const totalIn = round2(lines.filter((line) => line.side === 'in').reduce((sum, line) => sum + line.amount, 0));
  const totalOut = round2(lines.filter((line) => line.side === 'out').reduce((sum, line) => sum + line.amount, 0));

  return {
    dateFrom,
    dateTo,
    lines,
    totalIn,
    totalOut,
    balance: round2(totalIn - totalOut),
  };
}

module.exports = { buildMonthControl };
