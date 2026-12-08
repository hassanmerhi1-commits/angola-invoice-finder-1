-- Supplier returns (devoluções a fornecedor).
-- Ids stay TEXT: purchase_order_id holds purchase_invoices or purchase_orders ids and is compared with TRIM().

CREATE TABLE IF NOT EXISTS supplier_returns (
  id TEXT PRIMARY KEY,
  return_number TEXT NOT NULL,
  branch_id TEXT,
  branch_name TEXT DEFAULT '',
  purchase_order_id TEXT,
  purchase_order_number TEXT DEFAULT '',
  supplier_id TEXT DEFAULT '',
  supplier_name TEXT DEFAULT '',
  reason TEXT DEFAULT 'other',
  reason_description TEXT DEFAULT '',
  items_json TEXT DEFAULT '[]',
  subtotal DECIMAL(15, 2) NOT NULL DEFAULT 0,
  tax_amount DECIMAL(15, 2) NOT NULL DEFAULT 0,
  total DECIMAL(15, 2) NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'pending',
  created_by TEXT DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  approved_by TEXT DEFAULT '',
  approved_at TIMESTAMPTZ,
  shipped_at TIMESTAMPTZ,
  completed_at TIMESTAMPTZ,
  notes TEXT DEFAULT ''
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_supplier_returns_return_number
  ON supplier_returns(return_number);

CREATE INDEX IF NOT EXISTS idx_supplier_returns_purchase_order_id
  ON supplier_returns(purchase_order_id);

CREATE INDEX IF NOT EXISTS idx_supplier_returns_branch_id
  ON supplier_returns(branch_id);
