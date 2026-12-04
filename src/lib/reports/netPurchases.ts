import type { SupplierReturn } from '@/lib/supplierReturns';

export type PurchaseReportRange = {
  dateFrom: string;
  dateTo: string;
  branchId?: string | null;
};

function dayOf(raw?: string): string {
  return raw ? String(raw).slice(0, 10) : '';
}

export function supplierReturnCounts(status?: string): boolean {
  const value = String(status || '').toLowerCase();
  return value !== 'cancelled' && value !== 'canceled';
}

/** Posted supplier returns in the period, as negative purchase invoices. */
export function supplierReturnsAsPurchases(returns: SupplierReturn[], range: PurchaseReportRange) {
  const from = String(range.dateFrom || '').slice(0, 10);
  const to = String(range.dateTo || '').slice(0, 10);
  const branch = range.branchId && range.branchId !== 'all' ? String(range.branchId) : '';

  return (returns || [])
    .filter((row) => {
      if (!supplierReturnCounts(row.status)) return false;
      if (branch && String(row.branchId || '') !== branch) return false;
      const day = dayOf(row.createdAt);
      if (!day) return false;
      if (from && day < from) return false;
      if (to && day > to) return false;
      return true;
    })
    .map((row) => ({
      id: `sr:${row.id}`,
      supplierId: row.supplierId,
      supplierName: row.supplierName,
      date: dayOf(row.createdAt),
      status: 'confirmed',
      subtotal: -Math.abs(Number(row.subtotal) || 0),
      ivaTotal: -Math.abs(Number(row.taxAmount) || 0),
      total: -Math.abs(Number(row.total) || 0),
      lines: (row.items || []).map((item) => {
        const amount = Math.abs(Number(item.subtotal) || 0) + Math.abs(Number(item.taxAmount) || 0);
        const qty = Math.abs(Number(item.quantity) || 0);
        return {
          productId: item.productId,
          productName: item.productName,
          productCode: item.sku,
          sku: item.sku,
          quantity: -qty,
          totalQty: -qty,
          total: -amount,
          totalWithIva: -amount,
        };
      }),
    }));
}

export function withSupplierReturns(invoices: any[], returns: SupplierReturn[], range: PurchaseReportRange) {
  return [...(invoices || []), ...supplierReturnsAsPurchases(returns, range)];
}
