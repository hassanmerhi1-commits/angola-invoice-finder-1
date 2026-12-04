/**
 * Unit cost stored on the stock movement when the document was posted.
 * A later change to the product average does not rewrite these rows.
 */
async function loadMovementUnitCosts(db, { referenceType, movementType, ids }) {
  const costs = new Map();
  const unique = [...new Set((ids || []).map((id) => String(id || '')).filter(Boolean))];
  const chunkSize = 400;

  for (let offset = 0; offset < unique.length; offset += chunkSize) {
    const chunk = unique.slice(offset, offset + chunkSize);
    const placeholders = chunk.map((_, index) => `$${index + 1}`).join(', ');
    const typeIdx = chunk.length + 1;
    const moveIdx = chunk.length + 2;
    let rows = [];
    try {
      const res = await db.query(
        `SELECT reference_id, product_id,
                CASE WHEN SUM(quantity) = 0 THEN 0
                     ELSE SUM(quantity * COALESCE(unit_cost, 0)) / SUM(quantity)
                END AS unit_cost
         FROM stock_movements
         WHERE reference_id IN (${placeholders})
           AND reference_type = $${typeIdx}
           AND movement_type = $${moveIdx}
         GROUP BY reference_id, product_id`,
        [...chunk, referenceType, movementType],
      );
      rows = res.rows || [];
    } catch (error) {
      console.warn('[sale-line-cost]', error.message);
      return costs;
    }
    for (const row of rows) {
      const unit = Number(row.unit_cost);
      if (unit > 0) costs.set(`${row.reference_id}|${row.product_id}`, unit);
    }
  }

  return costs;
}

function stampMovementUnitCost(items, idField, costs) {
  for (const item of items || []) {
    const unit = costs.get(`${item[idField]}|${item.product_id}`);
    if (unit > 0) item.unit_cost = unit;
  }
}

function timeMs(value) {
  const t = new Date(value).getTime();
  return Number.isFinite(t) ? t : 0;
}

/** Moving average on the books just before this sale. Later purchases do not change it. */
function averageBeforeSale(rows, saleTime, saleId) {
  let qty = 0;
  let avg = 0;
  const until = timeMs(saleTime);
  const sid = String(saleId || '');
  for (const row of rows || []) {
    if (timeMs(row.created_at) > until) break;
    if (sid && String(row.reference_id || '') === sid && String(row.reference_type || '') === 'sale') continue;
    const q = Number(row.quantity) || 0;
    if (q <= 0) continue;
    const type = String(row.movement_type || '').toUpperCase();
    if (type === 'IN') {
      const cost = Number(row.unit_cost) || 0;
      const next = qty + q;
      avg = next > 0 ? ((qty * avg) + (q * (cost > 0 ? cost : avg))) / next : avg;
      qty = next;
    } else if (type === 'OUT') {
      qty = Math.max(0, qty - q);
    }
  }
  return Math.round(avg * 10000) / 10000;
}

/**
 * Sales with no cost on the stock movement get the average that was current that day.
 * A line that already has a cost is left alone. Today's product average is not used.
 */
async function fillMissingHistoricalCosts(db, sales) {
  const pending = [];
  for (const sale of sales || []) {
    for (const item of sale.items || []) {
      if (Number(item.unit_cost) > 0) continue;
      const productId = String(item.product_id || '').trim();
      if (!productId) continue;
      pending.push({ sale, item, productId });
    }
  }
  if (!pending.length) return;

  const ids = [...new Set(pending.map((entry) => entry.productId))];
  const movements = [];
  const chunkSize = 400;
  for (let offset = 0; offset < ids.length; offset += chunkSize) {
    const chunk = ids.slice(offset, offset + chunkSize);
    const placeholders = chunk.map((_, index) => `$${index + 1}`).join(', ');
    try {
      const res = await db.query(
        `SELECT product_id, movement_type, quantity, unit_cost, reference_type, reference_id, created_at
         FROM stock_movements
         WHERE product_id IN (${placeholders})
         ORDER BY created_at, id`,
        chunk,
      );
      movements.push(...(res.rows || []));
    } catch (error) {
      console.warn('[sale-line-cost]', error.message);
      return;
    }
  }

  const byProduct = new Map();
  for (const row of movements) {
    const list = byProduct.get(String(row.product_id)) || [];
    list.push(row);
    byProduct.set(String(row.product_id), list);
  }

  for (const entry of pending) {
    const avg = averageBeforeSale(
      byProduct.get(entry.productId) || [],
      entry.sale.created_at || entry.sale.createdAt,
      entry.sale.id,
    );
    if (avg > 0) entry.item.unit_cost = avg;
  }
}

module.exports = { loadMovementUnitCosts, stampMovementUnitCost, fillMissingHistoricalCosts };
