-- Decimal physical quantities (KG and other fractional units) plus
-- idempotency keys for stock adjustments and a single void marker per document.
-- stock_movements.quantity is already DECIMAL(15,3) in 005; convert it only
-- when an older database still has an integer column. v_current_stock selects
-- that column, so it has to be dropped and recreated around the type change.

DO $$
DECLARE
  rec record;
BEGIN
  FOR rec IN
    SELECT *
    FROM (VALUES
      ('sale_items', 'quantity'),
      ('stock_transfer_items', 'quantity'),
      ('stock_transfer_items', 'received_quantity'),
      ('purchase_order_items', 'quantity'),
      ('purchase_order_items', 'received_quantity'),
      ('products', 'stock')
    ) AS cols(table_name, column_name)
  LOOP
    IF EXISTS (
      SELECT 1
      FROM information_schema.columns c
      WHERE c.table_schema = 'public'
        AND c.table_name = rec.table_name
        AND c.column_name = rec.column_name
        AND c.data_type IN ('smallint', 'integer', 'bigint')
    ) THEN
      EXECUTE format(
        'ALTER TABLE %I ALTER COLUMN %I TYPE DECIMAL(15,3) USING %I::DECIMAL(15,3)',
        rec.table_name, rec.column_name, rec.column_name
      );
    END IF;
  END LOOP;

  IF EXISTS (
    SELECT 1
    FROM information_schema.columns c
    WHERE c.table_schema = 'public'
      AND c.table_name = 'products'
      AND c.column_name = 'stock'
  ) THEN
    EXECUTE 'ALTER TABLE products ALTER COLUMN stock SET DEFAULT 0';
  END IF;
END $$;

DO $$
DECLARE
  qty_type text;
BEGIN
  SELECT c.data_type INTO qty_type
  FROM information_schema.columns c
  WHERE c.table_schema = 'public'
    AND c.table_name = 'stock_movements'
    AND c.column_name = 'quantity';

  IF qty_type IN ('smallint', 'integer', 'bigint') THEN
    EXECUTE 'DROP VIEW IF EXISTS v_current_stock';
    EXECUTE 'ALTER TABLE stock_movements ALTER COLUMN quantity TYPE DECIMAL(15,3) USING quantity::DECIMAL(15,3)';
    EXECUTE $view$
      CREATE OR REPLACE VIEW v_current_stock AS
      SELECT
        product_id,
        warehouse_id,
        COALESCE(SUM(CASE WHEN movement_type = 'IN' THEN quantity ELSE 0 END), 0) AS total_in,
        COALESCE(SUM(CASE WHEN movement_type = 'OUT' THEN quantity ELSE 0 END), 0) AS total_out,
        COALESCE(SUM(CASE WHEN movement_type = 'IN' THEN quantity ELSE -quantity END), 0) AS current_stock,
        MAX(created_at) AS last_movement_at
      FROM stock_movements
      GROUP BY product_id, warehouse_id
    $view$;
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS stock_adjustment_requests (
  client_request_id TEXT PRIMARY KEY,
  document_id TEXT NOT NULL,
  created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

-- One row per voided adjustment document. The void itself writes one
-- stock_movements row per line, so a unique index on those rows would reject
-- a multi-line void.
CREATE TABLE IF NOT EXISTS adjustment_voids (
  document_id TEXT PRIMARY KEY,
  created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);
