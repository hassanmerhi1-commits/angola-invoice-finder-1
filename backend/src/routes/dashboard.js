// Dashboard KPIs API Route
const express = require('express');
const db = require('../db');
const { attachUserBranchScope, resolveListBranchId } = require('../middleware/branchScope');

function num(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

module.exports = function () {
  const router = express.Router();
  router.use(attachUserBranchScope);

  router.get('/', async (req, res) => {
    try {
      const scopedBranchId = resolveListBranchId(req, req.query.branchId);
      if (scopedBranchId === undefined) {
        return res.json({
          todaySales: { count: 0, total: 0 },
          monthSales: { count: 0, total: 0 },
          openAR: { count: 0, total: 0 },
          openAP: { count: 0, total: 0 },
          lowStockCount: 0,
          pendingApprovals: 0,
          recentMovements: [],
          monthExpenses: 0,
          suppliers: 0,
          categories: 0,
          purchaseOrders: 0,
        });
      }
      const branchId = scopedBranchId || '';
      const today = new Date().toISOString().split('T')[0];
      const monthStart = `${today.slice(0, 7)}-01`;

      // The four cards only. A stock-ledger scan and catalog counts are not on
      // this screen, and waiting for them held the click for seconds.
      const emptyCount = () => ({ rows: [{ count: 0, total: 0 }] });
      const [
        todaySales,
        monthSales,
        arResult,
        apResult,
      ] = await Promise.all([
        db.query(
          branchId
            ? `SELECT COUNT(*) AS count, COALESCE(SUM(total), 0) AS total
               FROM sales
               WHERE created_at >= $1 AND status = 'completed' AND branch_id = $2`
            : `SELECT COUNT(*) AS count, COALESCE(SUM(total), 0) AS total
               FROM sales
               WHERE created_at >= $1 AND status = 'completed'`,
          branchId ? [today, branchId] : [today]
        ).catch(emptyCount),
        db.query(
          branchId
            ? `SELECT COUNT(*) AS count, COALESCE(SUM(total), 0) AS total
               FROM sales
               WHERE created_at >= $1 AND status = 'completed' AND branch_id = $2`
            : `SELECT COUNT(*) AS count, COALESCE(SUM(total), 0) AS total
               FROM sales
               WHERE created_at >= $1 AND status = 'completed'`,
          branchId ? [monthStart, branchId] : [monthStart]
        ).catch(emptyCount),
        db.query(
          // Open items are written with entity_type='customer' (never 'client').
          branchId
            ? `SELECT COUNT(*) AS count,
                      COALESCE(SUM(CASE WHEN is_debit = 1 OR is_debit = TRUE THEN remaining_amount ELSE -remaining_amount END), 0) AS total
               FROM open_items
               WHERE entity_type = 'customer' AND status != 'cleared' AND remaining_amount > 0.01 AND branch_id = $1`
            : `SELECT COUNT(*) AS count,
                      COALESCE(SUM(CASE WHEN is_debit = 1 OR is_debit = TRUE THEN remaining_amount ELSE -remaining_amount END), 0) AS total
               FROM open_items
               WHERE entity_type = 'customer' AND status != 'cleared' AND remaining_amount > 0.01`,
          branchId ? [branchId] : []
        ).catch(emptyCount),
        db.query(
          branchId
            ? `SELECT COUNT(*) AS count,
                      COALESCE(SUM(CASE WHEN is_debit = 1 OR is_debit = TRUE THEN remaining_amount ELSE -remaining_amount END), 0) AS total
               FROM open_items
               WHERE entity_type = 'supplier' AND status != 'cleared' AND remaining_amount > 0.01 AND branch_id = $1`
            : `SELECT COUNT(*) AS count,
                      COALESCE(SUM(CASE WHEN is_debit = 1 OR is_debit = TRUE THEN remaining_amount ELSE -remaining_amount END), 0) AS total
               FROM open_items
               WHERE entity_type = 'supplier' AND status != 'cleared' AND remaining_amount > 0.01`,
          branchId ? [branchId] : []
        ).catch(emptyCount),
      ]);

      const openAR = {
        count: num(arResult.rows[0]?.count),
        total: num(arResult.rows[0]?.total),
      };
      const openAP = {
        count: num(apResult.rows[0]?.count),
        total: num(apResult.rows[0]?.total),
      };
      res.set('Cache-Control', 'private, max-age=30');
      res.json({
        todaySales: {
          count: num(todaySales.rows[0]?.count),
          total: num(todaySales.rows[0]?.total),
        },
        monthSales: {
          count: num(monthSales.rows[0]?.count),
          total: num(monthSales.rows[0]?.total),
        },
        openAR,
        openAP,
        lowStockCount: 0,
        pendingApprovals: 0,
        recentMovements: [],
        monthExpenses: 0,
        suppliers: 0,
        categories: 0,
        purchaseOrders: 0,
      });
    } catch (error) {
      console.error('[DASHBOARD ERROR]', error);
      res.status(500).json({ error: error.message || 'Failed to fetch dashboard KPIs' });
    }
  });

  return router;
};
