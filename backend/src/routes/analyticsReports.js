// Analytics / report aggregate endpoints (SQL-side summaries)
const express = require('express');
const db = require('../db');
const { attachUserBranchScope, resolveListBranchId } = require('../middleware/branchScope');
const { buildMonthControl } = require('../lib/monthControl');

function num(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

module.exports = function () {
  const router = express.Router();
  router.use(attachUserBranchScope);

  /**
   * GET /sales-summary?dateFrom&dateTo&branchId
   * → { revenue, tax, transactions, byPaymentMethod, byDay:[{date,revenue,transactions}] }
   */
  router.get('/sales-summary', async (req, res) => {
    try {
      const dateFrom = String(req.query.dateFrom || '').trim().slice(0, 10);
      const dateTo = String(req.query.dateTo || '').trim().slice(0, 10);
      const scopedBranchId = resolveListBranchId(req, req.query.branchId);
      if (scopedBranchId === undefined) {
        return res.json({
          revenue: 0,
          tax: 0,
          transactions: 0,
          creditNotes: 0,
          creditNoteTotal: 0,
          byPaymentMethod: { cash: 0, card: 0, transfer: 0, mixed: 0, credit: 0 },
          byDay: [],
          netOfCreditNotes: true,
        });
      }
      const branchId = scopedBranchId || null;

      if (!dateFrom || !dateTo) {
        return res.status(400).json({ error: 'dateFrom and dateTo are required' });
      }

      const params = [`${dateFrom}T00:00:00`, dateTo];
      let branchClause = '';
      if (branchId) {
        params.push(branchId);
        branchClause = ` AND branch_id = $${params.length}`;
      }

      const endExclusive =
        db.engine === 'postgres'
          ? `created_at < ($2::date + INTERVAL '1 day')`
          : `date(created_at) <= date($2)`;

      const baseWhere = `status = 'completed' AND created_at >= $1 AND ${endExclusive}${branchClause}`;

      const [totalsRes, methodsRes, byDayRes, cnTotalsRes] = await Promise.all([
        db.query(
          `SELECT
             COALESCE(SUM(total), 0) AS revenue,
             COALESCE(SUM(tax_amount), 0) AS tax,
             COUNT(*) AS transactions
           FROM sales
           WHERE ${baseWhere}`,
          params,
        ),
        db.query(
          `SELECT payment_method, COALESCE(SUM(total), 0) AS total
           FROM sales
           WHERE ${baseWhere}
           GROUP BY payment_method`,
          params,
        ),
        db.query(
          db.engine === 'postgres'
            ? `SELECT to_char(created_at::date, 'YYYY-MM-DD') AS date,
                      COALESCE(SUM(total), 0) AS revenue,
                      COUNT(*) AS transactions
               FROM sales
               WHERE ${baseWhere}
               GROUP BY created_at::date
               ORDER BY created_at::date`
            : `SELECT date(created_at) AS date,
                      COALESCE(SUM(total), 0) AS revenue,
                      COUNT(*) AS transactions
               FROM sales
               WHERE ${baseWhere}
               GROUP BY date(created_at)
               ORDER BY date(created_at)`,
          params,
        ),
        // Net credit notes (issued) against sales totals for the same period.
        (async () => {
          try {
            const cnParams = [`${dateFrom}T00:00:00`, dateTo];
            let cnBranch = '';
            if (branchId) {
              cnParams.push(branchId);
              cnBranch = ` AND branch_id = $${cnParams.length}`;
            }
            const cnEnd =
              db.engine === 'postgres'
                ? `COALESCE(issued_at, created_at) < ($2::date + INTERVAL '1 day')`
                : `date(COALESCE(issued_at, created_at)) <= date($2)`;
            return db.query(
              `SELECT
                 COALESCE(SUM(total), 0) AS revenue,
                 COALESCE(SUM(tax_amount), 0) AS tax,
                 COUNT(*) AS notes
               FROM credit_notes
               WHERE status IN ('issued', 'transmitted')
                 AND COALESCE(issued_at, created_at) >= $1
                 AND ${cnEnd}${cnBranch}`,
              cnParams,
            );
          } catch (_) {
            return { rows: [{ revenue: 0, tax: 0, notes: 0 }] };
          }
        })(),
      ]);

      const byPaymentMethod = { cash: 0, card: 0, transfer: 0, mixed: 0, credit: 0 };
      for (const row of methodsRes.rows || []) {
        const key = String(row.payment_method || 'cash');
        if (key in byPaymentMethod) byPaymentMethod[key] = num(row.total);
        else byPaymentMethod.cash += num(row.total);
      }

      const cnRevenue = num(cnTotalsRes.rows?.[0]?.revenue);
      const cnTax = num(cnTotalsRes.rows?.[0]?.tax);
      const cnNotes = num(cnTotalsRes.rows?.[0]?.notes);

      res.set('Cache-Control', 'private, max-age=30');
      res.json({
        revenue: num(totalsRes.rows[0]?.revenue) - cnRevenue,
        tax: num(totalsRes.rows[0]?.tax) - cnTax,
        transactions: num(totalsRes.rows[0]?.transactions),
        creditNotes: cnNotes,
        creditNoteTotal: cnRevenue,
        byPaymentMethod,
        byDay: (byDayRes.rows || []).map((r) => ({
          date: String(r.date).slice(0, 10),
          revenue: num(r.revenue),
          transactions: num(r.transactions),
        })),
        netOfCreditNotes: true,
      });
    } catch (error) {
      console.error('[ANALYTICS sales-summary]', error);
      res.status(500).json({ error: error.message || 'Failed to fetch sales summary' });
    }
  });

  /**
   * Card totals for the reports home. One round of sums — no sale lines, no product list.
   * GET /home?dateFrom&dateTo&branchId
   */
  router.get('/home', async (req, res) => {
    try {
      const dateFrom = String(req.query.dateFrom || '').trim().slice(0, 10);
      const dateTo = String(req.query.dateTo || '').trim().slice(0, 10);
      const scopedBranchId = resolveListBranchId(req, req.query.branchId);
      const empty = {
        salesTotal: 0,
        salesCount: 0,
        receivable: 0,
        receivableCount: 0,
        payable: 0,
        payableCount: 0,
        stockValue: 0,
        stockCount: 0,
        vatNet: 0,
      };
      if (scopedBranchId === undefined || !dateFrom || !dateTo) return res.json(empty);
      const branchId = scopedBranchId || null;
      const params = [`${dateFrom}T00:00:00`, dateTo];
      let branchSql = '';
      if (branchId) {
        params.push(branchId);
        branchSql = ` AND branch_id = $${params.length}`;
      }
      const endExclusive = db.engine === 'postgres'
        ? `created_at < ($2::date + INTERVAL '1 day')`
        : `date(created_at) <= date($2)`;
      const productBranch = branchId ? ` AND branch_id = $1` : '';
      const openBranch = branchId ? ` AND branch_id = $1` : '';

      const issuedEnd = db.engine === 'postgres'
        ? `COALESCE(issued_at, created_at) < ($2::date + INTERVAL '1 day')`
        : `date(COALESCE(issued_at, created_at)) <= date($2)`;
      const [salesRes, arRes, apRes, stockRes, purchaseVatRes, noteRes, debitRes, returnVatRes] = await Promise.all([
        db.query(
          `SELECT COALESCE(SUM(total), 0) AS total,
                  COUNT(*) AS count,
                  COALESCE(SUM(tax_amount), 0) AS tax
           FROM sales
           WHERE status = 'completed' AND created_at >= $1 AND ${endExclusive}${branchSql}`,
          params,
        ).catch(() => ({ rows: [{ total: 0, count: 0, tax: 0 }] })),
        db.query(
          `SELECT COUNT(*) AS count,
                  COALESCE(SUM(CASE WHEN is_debit = 1 OR is_debit = TRUE THEN remaining_amount ELSE -remaining_amount END), 0) AS total
           FROM open_items
           WHERE entity_type = 'customer' AND status != 'cleared' AND remaining_amount > 0.01${openBranch}`,
          branchId ? [branchId] : [],
        ).catch(() => ({ rows: [{ count: 0, total: 0 }] })),
        db.query(
          `SELECT COUNT(*) AS count,
                  COALESCE(SUM(CASE WHEN is_debit = 1 OR is_debit = TRUE THEN remaining_amount ELSE -remaining_amount END), 0) AS total
           FROM open_items
           WHERE entity_type = 'supplier' AND status != 'cleared' AND remaining_amount > 0.01${openBranch}`,
          branchId ? [branchId] : [],
        ).catch(() => ({ rows: [{ count: 0, total: 0 }] })),
        db.query(
          `SELECT COALESCE(SUM(CASE WHEN COALESCE(stock, 0) > 0
                  THEN stock * COALESCE(NULLIF(avg_cost, 0), NULLIF(cost, 0), 0) ELSE 0 END), 0) AS value,
                  COALESCE(SUM(CASE WHEN COALESCE(stock, 0) > 0 THEN 1 ELSE 0 END), 0) AS count
           FROM products
           WHERE COALESCE(is_active, 1) != 0${productBranch}`,
          branchId ? [branchId] : [],
        ).catch(() => ({ rows: [{ value: 0, count: 0 }] })),
        db.query(
          `SELECT COALESCE(SUM(iva_total), 0) AS value
           FROM purchase_invoices
           WHERE "date" >= $1 AND "date" <= $2
             AND LOWER(COALESCE(status, 'confirmed')) NOT IN ('draft', 'pending', 'cancelled', 'canceled', 'void', 'voided')
             ${branchId ? 'AND branch_id = $3' : ''}`,
          branchId ? [dateFrom, dateTo, branchId] : [dateFrom, dateTo],
        ).catch(() => ({ rows: [{ value: 0 }] })),
        db.query(
          `SELECT COALESCE(SUM(total), 0) AS total, COALESCE(SUM(tax_amount), 0) AS tax
           FROM credit_notes
           WHERE status IN ('issued', 'transmitted')
             AND COALESCE(issued_at, created_at) >= $1
             AND ${db.engine === 'postgres'
               ? `COALESCE(issued_at, created_at) < ($2::date + INTERVAL '1 day')`
               : `date(COALESCE(issued_at, created_at)) <= date($2)`}
             ${branchSql}`,
          params,
        ).catch(() => ({ rows: [{ total: 0, tax: 0 }] })),
        db.query(
          `SELECT COALESCE(SUM(total), 0) AS total, COALESCE(SUM(tax_amount), 0) AS tax
           FROM debit_notes
           WHERE status IN ('issued', 'transmitted')
             AND COALESCE(issued_at, created_at) >= $1
             AND ${issuedEnd}
             ${branchSql}`,
          params,
        ).catch(() => ({ rows: [{ total: 0, tax: 0 }] })),
        db.query(
          `SELECT COALESCE(SUM(tax_amount), 0) AS value
           FROM supplier_returns
           WHERE LOWER(COALESCE(status, '')) NOT IN ('cancelled', 'canceled')
             AND created_at >= $1
             AND ${endExclusive}
             ${branchSql}`,
          params,
        ).catch(() => ({ rows: [{ value: 0 }] })),
      ]);

      const salesTotal = num(salesRes.rows[0]?.total) - num(noteRes.rows[0]?.total) + num(debitRes.rows[0]?.total);
      const vatNet = num(salesRes.rows[0]?.tax) - num(noteRes.rows[0]?.tax) + num(debitRes.rows[0]?.tax)
        - (num(purchaseVatRes.rows[0]?.value) - num(returnVatRes.rows[0]?.value));
      res.set('Cache-Control', 'private, max-age=30');
      res.json({
        salesTotal,
        salesCount: num(salesRes.rows[0]?.count),
        receivable: num(arRes.rows[0]?.total),
        receivableCount: num(arRes.rows[0]?.count),
        payable: num(apRes.rows[0]?.total),
        payableCount: num(apRes.rows[0]?.count),
        stockValue: num(stockRes.rows[0]?.value),
        stockCount: num(stockRes.rows[0]?.count),
        vatNet,
      });
    } catch (error) {
      console.error('[ANALYTICS home]', error);
      res.status(500).json({ error: error.message || 'Failed to fetch report home' });
    }
  });

  /**
   * Month control sheet. GET /month-control?dateFrom&dateTo&branchId
   */
  router.get('/month-control', async (req, res) => {
    try {
      const dateFrom = String(req.query.dateFrom || '').trim().slice(0, 10);
      const dateTo = String(req.query.dateTo || '').trim().slice(0, 10);
      if (!dateFrom || !dateTo) {
        return res.status(400).json({ error: 'dateFrom and dateTo are required' });
      }
      const scopedBranchId = resolveListBranchId(req, req.query.branchId);
      if (scopedBranchId === undefined) {
        return res.json({ dateFrom, dateTo, lines: [], totalIn: 0, totalOut: 0, balance: 0 });
      }
      const sheet = await buildMonthControl({
        dateFrom,
        dateTo,
        branchId: scopedBranchId || null,
      });
      res.set('Cache-Control', 'private, max-age=15');
      res.json(sheet);
    } catch (error) {
      console.error('[ANALYTICS month-control]', error);
      res.status(500).json({ error: error.message || 'Failed to build month control' });
    }
  });

  return router;
};
