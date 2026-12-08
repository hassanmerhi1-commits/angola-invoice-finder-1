-- Sale till / shift, and unique active product codes when the live data allows it.
-- caixas.id is UUID (030). These columns stay nullable and without a foreign key
-- so a sale can keep the id after a till row is rebuilt.

ALTER TABLE sales ADD COLUMN IF NOT EXISTS caixa_id UUID;
ALTER TABLE sales ADD COLUMN IF NOT EXISTS caixa_session_id UUID;

-- Unique active SKU and barcode per branch. Skip the index when duplicates
-- already exist — a migration must not fail on live data.
DO $$
DECLARE
  active_type text;
  active_sql text;
  sku_dups integer;
  barcode_dups integer;
BEGIN
  SELECT c.data_type INTO active_type
  FROM information_schema.columns c
  WHERE c.table_schema = 'public'
    AND c.table_name = 'products'
    AND c.column_name = 'is_active';

  IF active_type IS NULL THEN
    RAISE NOTICE 'Skipping product code indexes: products.is_active is missing';
    RETURN;
  END IF;

  IF active_type = 'boolean' THEN
    active_sql := 'is_active IS TRUE';
  ELSIF active_type IN ('smallint', 'integer', 'bigint', 'numeric', 'real', 'double precision') THEN
    active_sql := 'COALESCE(is_active, 0) <> 0';
  ELSE
    active_sql := '(LOWER(TRIM(COALESCE(is_active::text, ''''))) IN (''1'', ''t'', ''true''))';
  END IF;

  EXECUTE format($sql$
    SELECT COUNT(*)::int FROM (
      SELECT 1
      FROM products
      WHERE %s
        AND TRIM(COALESCE(sku, '')) <> ''
      GROUP BY LOWER(TRIM(sku)), COALESCE(branch_id::text, '')
      HAVING COUNT(*) > 1
    ) d
  $sql$, active_sql) INTO sku_dups;

  IF COALESCE(sku_dups, 0) > 0 THEN
    RAISE NOTICE 'Skipping unique SKU index: % duplicate active code group(s)', sku_dups;
  ELSE
    EXECUTE format($sql$
      CREATE UNIQUE INDEX IF NOT EXISTS uq_products_active_sku_branch
      ON products (LOWER(TRIM(sku)), COALESCE(branch_id::text, ''))
      WHERE %s AND TRIM(COALESCE(sku, '')) <> ''
    $sql$, active_sql);
  END IF;

  EXECUTE format($sql$
    SELECT COUNT(*)::int FROM (
      SELECT 1
      FROM products
      WHERE %s
        AND TRIM(COALESCE(barcode, '')) <> ''
      GROUP BY LOWER(TRIM(barcode)), COALESCE(branch_id::text, '')
      HAVING COUNT(*) > 1
    ) d
  $sql$, active_sql) INTO barcode_dups;

  IF COALESCE(barcode_dups, 0) > 0 THEN
    RAISE NOTICE 'Skipping unique barcode index: % duplicate active barcode group(s)', barcode_dups;
  ELSE
    EXECUTE format($sql$
      CREATE UNIQUE INDEX IF NOT EXISTS uq_products_active_barcode_branch
      ON products (LOWER(TRIM(barcode)), COALESCE(branch_id::text, ''))
      WHERE %s AND TRIM(COALESCE(barcode, '')) <> ''
    $sql$, active_sql);
  END IF;
END $$;
