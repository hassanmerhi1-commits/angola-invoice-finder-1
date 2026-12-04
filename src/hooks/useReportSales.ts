import { useSales } from '@/hooks/useERP';
import { useReportsPeriodOptional } from '@/contexts/ReportsPeriodContext';

/** Period-scoped sales for report screens. Falls back to this month if used outside Reports. */
export function useReportSales() {
  const period = useReportsPeriodOptional();
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const lastDay = String(new Date(y, now.getMonth() + 1, 0).getDate()).padStart(2, '0');
  const dateFrom = period?.dateFrom || `${y}-${m}-01`;
  const dateTo = period?.dateTo || `${y}-${m}-${lastDay}`;
  const branchId = period?.apiBranchId;
  const { sales, refreshSales, isLoading, loadError, truncated } = useSales(branchId, {
    light: false,
    dateFrom,
    dateTo,
    complete: true,
  });

  // "Compare with previous period" needs its own range — the current list never contains it.
  const previous = period?.comparePrevious ? period.previousPeriod : null;
  const { sales: previousSales, truncated: previousTruncated } = useSales(branchId, {
    deferInitialLoad: !previous,
    light: false,
    dateFrom: previous?.dateFrom ?? dateFrom,
    dateTo: previous?.dateTo ?? dateTo,
    complete: true,
  });

  return {
    sales,
    previousSales: previous ? previousSales : [],
    refreshSales,
    isLoading,
    loadError,
    truncated: truncated || (previous ? previousTruncated : false),
    dateFrom,
    dateTo,
    branchId,
  };
}
