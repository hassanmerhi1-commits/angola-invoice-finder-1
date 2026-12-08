-- Mixed POS tenders (one row per method) and the origin cost frozen when a transfer ships.

CREATE TABLE IF NOT EXISTS sale_payments (
  id UUID PRIMARY KEY,
  sale_id UUID NOT NULL REFERENCES sales(id) ON DELETE CASCADE,
  method VARCHAR(32) NOT NULL,
  amount DECIMAL(15, 2) NOT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_sale_payments_sale_id ON sale_payments(sale_id);

ALTER TABLE stock_transfer_items
  ADD COLUMN IF NOT EXISTS unit_cost DECIMAL(15, 4);
