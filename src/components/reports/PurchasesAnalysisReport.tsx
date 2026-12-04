import { useEffect, useMemo, useState, useCallback } from 'react';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { useReportBranchId, useReportProducts } from '@/hooks/useReportProducts';
import { isPurchaseInvoiceUnposted } from '@/lib/purchaseInvoiceDraft';
import { ShoppingCart, Loader2, Truck, Package, Tags, Calendar } from 'lucide-react';
import { useSharedReportFilters } from '@/contexts/ReportsPeriodContext';
import { api } from '@/lib/api/client';
import { unwrapListPayload } from '@/lib/listCache';
import { loadAllPages } from '@/lib/reports/loadAllPages';
import { withSupplierReturns } from '@/lib/reports/netPurchases';
import { getSupplierReturns } from '@/lib/supplierReturns';
import { useTranslation } from '@/i18n';
import { buildPurchasesPivot, type PurchasesPivotContext } from '@/lib/reports/purchasesPivot';
import PurchasesPivotView from '@/components/reports/PurchasesPivotView';
import { ReportPicker, type ReportOption } from '@/components/reports/ReportPicker';
import { ReportStatStrip } from '@/components/reports/ReportStatStrip';

export default function PurchasesAnalysisReport({
  view,
  onViewChange,
}: {
  view?: string;
  onViewChange?: (value: string) => void;
} = {}) {
  const { t, language } = useTranslation();
  const locale = language === 'pt' ? 'pt-AO' : 'en-GB';
  const apiBranchId = useReportBranchId();
  const { lookup } = useReportProducts(apiBranchId);
  const { dateFrom, dateTo, setDateFrom, setDateTo, shared } = useSharedReportFilters();
  const [purchases, setPurchases] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const [internalViewTab, setInternalViewTab] = useState('summary');
  const viewTab = view ?? internalViewTab;
  const setViewTab = onViewChange ?? setInternalViewTab;

  useEffect(() => {
    let cancelled = false;
    (async () => {
      setLoading(true);
      try {
        const [page, returns] = await Promise.all([
          loadAllPages((offset, limit) =>
            api.purchaseInvoices.list({
              branchId: apiBranchId,
              dateFrom,
              dateTo,
              limit,
              offset,
              lines: true,
            }).then((res) => unwrapListPayload(res.data).items),
          ),
          getSupplierReturns(apiBranchId).catch(() => []),
        ]);
        if (!cancelled) {
          setPurchases(withSupplierReturns(page.rows, returns, { dateFrom, dateTo, branchId: apiBranchId }));
        }
      } catch {
        if (!cancelled) setPurchases([]);
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [apiBranchId, dateFrom, dateTo]);

  const filtered = useMemo(() => {
    const inRange = (raw?: string) => {
      const d = raw ? String(raw).slice(0, 10) : '';
      return !!d && d >= dateFrom && d <= dateTo;
    };
    return purchases.filter((p) => {
      if (isPurchaseInvoiceUnposted(p.status) || String(p.status || '') === 'cancelled') return false;
      if (p.isPending === true || p.is_pending === true || p.is_pending === 1 || p.is_pending === '1') return false;
      return inRange(p.date || p.createdAt);
    });
  }, [purchases, dateFrom, dateTo]);

  const totals = useMemo(() => {
    return filtered.reduce(
      (acc, p) => ({
        base: acc.base + Number(p.subtotal || 0),
        iva: acc.iva + Number(p.ivaTotal || 0),
        total: acc.total + Number(p.total || 0),
        count: acc.count + (String(p.id || '').startsWith('sr:') ? 0 : 1),
      }),
      { base: 0, iva: 0, total: 0, count: 0 },
    );
  }, [filtered]);

  const categoryOf = useCallback(
    (productId: string | undefined, fallback: string, sku?: string) =>
      lookup(productId, sku)?.category || fallback,
    [lookup],
  );

  const pivotCtx = useMemo<PurchasesPivotContext>(
    () => ({
      productCategory: categoryOf,
      labels: { unknown: t.common.unknown, noCategory: t.salesAnalysisUi.noCategory },
    }),
    [categoryOf, t.common.unknown, t.salesAnalysisUi.noCategory],
  );

  const pivotSource = useMemo(
    () => filtered.map((p) => (String(p.id || '').startsWith('sr:') ? { ...p, id: '' } : p)),
    [filtered],
  );
  const supplierPivot = useMemo(() => buildPurchasesPivot(pivotSource, 'supplier', pivotCtx), [pivotSource, pivotCtx]);
  const productPivot = useMemo(() => buildPurchasesPivot(pivotSource, 'product', pivotCtx), [pivotSource, pivotCtx]);
  const categoryPivot = useMemo(() => buildPurchasesPivot(pivotSource, 'category', pivotCtx), [pivotSource, pivotCtx]);
  const monthPivot = useMemo(() => buildPurchasesPivot(pivotSource, 'month', pivotCtx), [pivotSource, pivotCtx]);

  const formatCurrency = (value: number) =>
    new Intl.NumberFormat(locale, { style: 'currency', currency: 'AOA', minimumFractionDigits: 0 }).format(value);

  const periodSuffix = `${dateFrom}_${dateTo}`;
  const periodLabel = `${t.reportsUi.dateFrom}: ${dateFrom} — ${t.reportsUi.dateTo}: ${dateTo}`;

  const viewOptions: ReportOption[] = [
    { value: 'summary', label: t.purchasesReportUi.tabSummary, icon: Calendar },
    { value: 'suppliers', label: t.purchasesReportUi.bySupplier, icon: Truck },
    { value: 'products', label: t.purchasesReportUi.byProduct, icon: Package },
    { value: 'categories', label: t.purchasesReportUi.byCategory, icon: Tags },
    { value: 'months', label: t.purchasesReportUi.byMonth, icon: Calendar },
  ];

  return (
    <div className="space-y-3">
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <ShoppingCart className="w-5 h-5" />
            {t.purchasesReportUi.title}
          </CardTitle>
          <CardDescription>{t.purchasesReportUi.description}</CardDescription>
        </CardHeader>
        <CardContent>
          {!shared && (
          <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-4 gap-4">
            <div>
              <Label>{t.reportsUi.dateFrom}</Label>
              <Input type="date" value={dateFrom} onChange={(e) => setDateFrom(e.target.value)} />
            </div>
            <div>
              <Label>{t.reportsUi.dateTo}</Label>
              <Input type="date" value={dateTo} onChange={(e) => setDateTo(e.target.value)} />
            </div>
          </div>
          )}
        </CardContent>
      </Card>

      {loading ? (
        <div className="flex items-center justify-center py-16 text-muted-foreground gap-2">
          <Loader2 className="h-5 w-5 animate-spin" />
          <span>{t.common.loading}</span>
        </div>
      ) : (
        <>
          <ReportStatStrip
            columns="xl:grid-cols-4"
            items={[
              { label: t.purchasesReportUi.totalSpend, value: formatCurrency(totals.total) },
              { label: t.purchasesReportUi.netBase, value: formatCurrency(totals.base) },
              { label: t.vatReportUi.inputVat, value: formatCurrency(totals.iva) },
              { label: t.purchasesReportUi.invoices, value: String(totals.count) },
            ]}
          />

          <ReportPicker options={viewOptions} value={viewTab} onChange={setViewTab} />

          <div>
            {viewTab === 'summary' && (
              <PurchasesPivotView
                dimensionLabel={t.purchasesReportUi.month}
                rows={monthPivot.rows}
                totals={monthPivot.totals}
                totalInvoices={totals.count}
                fileName={`Compras_Resumo_${periodSuffix}`}
                subtitle={periodLabel}
              />
            )}

            {viewTab === 'suppliers' && (
              <PurchasesPivotView
                dimensionLabel={t.purchasesReportUi.supplier}
                rows={supplierPivot.rows}
                totals={supplierPivot.totals}
                totalInvoices={totals.count}
                fileName={`Compras_Fornecedor_${periodSuffix}`}
                subtitle={periodLabel}
              />
            )}

            {viewTab === 'products' && (
              <PurchasesPivotView
                dimensionLabel={t.purchasesReportUi.product}
                rows={productPivot.rows}
                totals={productPivot.totals}
                totalInvoices={totals.count}
                fileName={`Compras_Produto_${periodSuffix}`}
                subtitle={periodLabel}
              />
            )}

            {viewTab === 'categories' && (
              <PurchasesPivotView
                dimensionLabel={t.purchasesReportUi.category}
                rows={categoryPivot.rows}
                totals={categoryPivot.totals}
                totalInvoices={totals.count}
                fileName={`Compras_Categoria_${periodSuffix}`}
                subtitle={periodLabel}
              />
            )}

            {viewTab === 'months' && (
              <PurchasesPivotView
                dimensionLabel={t.purchasesReportUi.month}
                rows={monthPivot.rows}
                totals={monthPivot.totals}
                totalInvoices={totals.count}
                fileName={`Compras_Mes_${periodSuffix}`}
                showChart={false}
                subtitle={periodLabel}
              />
            )}
          </div>
        </>
      )}
    </div>
  );
}
