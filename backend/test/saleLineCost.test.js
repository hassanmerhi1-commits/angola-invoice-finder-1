/**
 * Sale line cost comes from the movement saved at posting, not today's average.
 */
require('./helpers/pinIsolatedSqliteEnv');

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const { createSqliteHarness, BACKEND_SRC } = require('./helpers/sqliteHarness');

describe('sale line cost', { concurrency: 1 }, () => {
  let harness;
  let loadMovementUnitCosts;
  let fillMissingHistoricalCosts;

  before(async () => {
    harness = createSqliteHarness();
    ({ loadMovementUnitCosts, fillMissingHistoricalCosts } = require(path.join(BACKEND_SRC, 'lib/saleLineCost')));
    const db = harness.db;
    await db.query(
      `INSERT INTO stock_movements
         (id, product_id, movement_type, quantity, unit_cost, reference_type, reference_id, created_at)
       VALUES
         ('m1', 'p1', 'OUT', 2, 100, 'sale', 's1', '2026-11-03 10:00:00'),
         ('m2', 'p1', 'OUT', 4, 150, 'sale', 's2', '2026-11-20 10:00:00'),
         ('m3', 'p1', 'OUT', 1, 80, 'sale', 's1', '2026-11-03 10:00:00')`,
    );
  });

  after(() => harness?.dispose());

  it('keeps each sale on the cost saved that day', async () => {
    const costs = await loadMovementUnitCosts(harness.db, {
      referenceType: 'sale',
      movementType: 'OUT',
      ids: ['s1', 's2'],
    });
    assert.equal(costs.get('s2|p1'), 150);
    assert.equal(Math.round(costs.get('s1|p1') * 100) / 100, Math.round(((2 * 100 + 1 * 80) / 3) * 100) / 100);
  });

  it('rebuilds the average from movements before the sale when none was saved', async () => {
    await harness.db.query(
      `INSERT INTO stock_movements
         (id, product_id, movement_type, quantity, unit_cost, reference_type, reference_id, created_at)
       VALUES
         ('in-a', 'p9', 'IN', 10, 40, 'purchase', 'pi-a', '2026-11-01 09:00:00'),
         ('out-mid', 'p9', 'OUT', 4, 40, 'sale', 's-mid', '2026-11-10 09:00:00'),
         ('in-b', 'p9', 'IN', 10, 80, 'purchase', 'pi-b', '2026-11-15 09:00:00')`,
    );
    const sales = [
      { id: 's-early', created_at: '2026-11-05 12:00:00', items: [{ product_id: 'p9', unit_cost: 0 }] },
      { id: 's-late', created_at: '2026-11-20 12:00:00', items: [{ product_id: 'p9', unit_cost: 0 }] },
      { id: 's2', created_at: '2026-11-20 12:00:00', items: [{ product_id: 'p1', unit_cost: 150 }] },
    ];
    await fillMissingHistoricalCosts(harness.db, sales);
    assert.equal(sales[0].items[0].unit_cost, 40);
    assert.equal(sales[1].items[0].unit_cost, 65);
    assert.equal(sales[2].items[0].unit_cost, 150);
  });
});
