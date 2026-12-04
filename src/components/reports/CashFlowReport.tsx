import { useEffect, useMemo, useState } from 'react';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { useSharedReportFilters } from '@/contexts/ReportsPeriodContext';
import { useReportExportMeta } from '@/hooks/useReportExportMeta';
import { treasuryMovement, type TbRow } from '@/lib/reports/incomeStatement';
import { Download, Wallet, Loader2, Printer, FileDown } from 'lucide-react';
import { format, eachDayOfInterval, parseISO } from 'date-fns';
import { api } from '@/lib/api/client';
import { loadAllPages } from '@/lib/reports/loadAllPages';
import { useTranslation } from '@/i18n';
import { buildDataTableHtml, exportReportExcel, printReport, saveReportPdf } from '@/lib/reportExport';
import { ReportStatStrip } from '@/components/reports/ReportStatStrip';
import { ReportStockStatus } from '@/components/reports/ReportStockStatus';

type PaymentRow = {
  id?: string;
  payment_type?: string;
  paymentType?: string;
  payment_method?: string;
  paymentMethod?: string;
  amount?: number;
  created_at?: string;
  createdAt?: string;
  branch_id?: string;
  branchId?: string;
};

function isReceipt(p: PaymentRow) {
  const t = String(p.payment_type || p.paymentType || '').toLowerCase();
  return t === 'receipt' || t === 'recibo' || t.startsWith('rec');
}

function isDisbursement(p: PaymentRow) {
  const t = String(p.payment_type || p.paymentType || '').toLowerCase();
  return t === 'payment_out' || t === 'payment' || t === 'pagamento' || t.startsWith('pag');
}

/** Treasury-style cash movement from the payments ledger (REC / PAG). */
export default function CashFlowReport({
  defaultDateFrom,
  defaultDateTo,
}: {
  defaultDateFrom?: string;
  defaultDateTo?: string;
} = {}) {
  const { t, language } = useTranslation();
  const locale = language === 'pt' ? 'pt-AO' : 'en-GB';
  const filters = useSharedReportFilters(
    defaultDateFrom && defaultDateTo
      ? { dateFrom: defaultDateFrom, dateTo: defaultDateTo }
      : undefined,
  );
  const { dateFrom, dateTo, setDateFrom, setDateTo, apiBranchId, shared } = filters;
  const { preview } = useReportExportMeta();

  const [payments, setPayments] = useState<PaymentRow[]>([]);
  const [glRows, setGlRows] = useState<TbRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [reloadKey, setReloadKey] = useState(0);

  useEffect(() => {
    let cancelled = false;
    const errorOf = (e: unknown) => (e instanceof Error ? e.message : String(e));
    (async () => {
      setLoading(true);
      const errors: string[] = [];
      const [payRes, tbRes] = await Promise.all([
        loadAllPages<PaymentRow>((offset, limit) =>
          api.payments
            .list({ branchId: apiBranchId || undefined, limit, offset, dateFrom, dateTo })
            .then((res) => {
              if (!Array.isArray(res.data)) throw new Error(res.error || t.common.loadFailed);
              return res.data as PaymentRow[];
            }),
        ).then((page) => ({ data: page.rows, error: undefined as string | undefined }))
          .catch((e: unknown) => ({ data: undefined, error: errorOf(e) })),
        api.chartOfAccounts
          .getTrialBalance(dateFrom, dateTo, apiBranchId || undefined)
          .catch((e: unknown) => ({ data: undefined, error: errorOf(e) })),
      ]);
      if (cancelled) return;
      if (Array.isArray(payRes.data)) setPayments(payRes.data);
      else {
        setPayments([]);
        errors.push(payRes.error || t.common.loadFailed);
      }
      if (Array.isArray(tbRes.data)) setGlRows(tbRes.data);
      else {
        setGlRows([]);
        errors.push(tbRes.error || t.common.loadFailed);
      }
      setLoadError(errors.length ? errors.join(' · ') : null);
      setLoading(false);
    })();
    return () => {
      cancelled = true;
    };
  }, [apiBranchId, dateFrom, dateTo, reloadKey]);

  const localDate = (raw?: string) => (raw ? String(raw).slice(0, 10) : '');
  const inRange = (raw?: string) => {
    const d = localDate(raw);
    return !!d && d >= dateFrom && d <= dateTo;
  };

  const inPeriod = useMemo(
    () => payments.filter((p) => inRange(p.created_at || p.createdAt)),
    [payments, dateFrom, dateTo],
  );

  const inflowByMethod = useMemo(() => {
    const acc = { cash: 0, card: 0, transfer: 0, mixed: 0, total: 0 };
    inPeriod.filter(isReceipt).forEach((p) => {
      const v = Number(p.amount || 0);
      const m = String(p.payment_method || p.paymentMethod || 'cash').toLowerCase() as keyof typeof acc;
      if (m in acc && m !== 'total') acc[m] += v;
      else acc.cash += v;
      acc.total += v;
    });
    return acc;
  }, [inPeriod]);

  const outflowTotal = useMemo(
    () => inPeriod.filter(isDisbursement).reduce((sum, p) => sum + Number(p.amount || 0), 0),
    [inPeriod],
  );

  const netFlow = inflowByMethod.total - outflowTotal;
  const glTreasury = useMemo(() => treasuryMovement(glRows), [glRows]);

  const daily = useMemo(() => {
    let days: Date[] = [];
    try {
      days = eachDayOfInterval({ start: parseISO(dateFrom), end: parseISO(dateTo) });
    } catch {
      days = [];
    }
    const limited = days.length > 92 ? days.slice(days.length - 92) : days;
    return limited.map((d) => {
      const key = format(d, 'yyyy-MM-dd');
      const dayRows = inPeriod.filter((p) => localDate(p.created_at || p.createdAt) === key);
      const inflow = dayRows.filter(isReceipt).reduce((sum, p) => sum + Number(p.amount || 0), 0);
      const outflow = dayRows.filter(isDisbursement).reduce((sum, p) => sum + Number(p.amount || 0), 0);
      return { label: format(d, 'dd/MM'), inflow, outflow, net: inflow - outflow };
    });
  }, [inPeriod, dateFrom, dateTo]);

  const formatCurrency = (value: number) =>
    new Intl.NumberFormat(locale, { style: 'currency', currency: 'AOA', minimumFractionDigits: 0 }).format(value);

  const excelData = useMemo(
    () =>
      daily.map((d) => ({
        [t.cashFlowUi.day]: d.label,
        [t.cashFlowUi.inflow]: d.inflow,
        [t.cashFlowUi.outflow]: d.outflow,
        [t.cashFlowUi.net]: d.net,
      })),
    [daily, t],
  );

  const previewMeta = preview(t.cashFlowUi.title, {
    subtitle: `${t.reportsUi.dateFrom}: ${dateFrom} — ${t.reportsUi.dateTo}: ${dateTo}`,
  });

  const handleExport = async () => {
    try {
      await exportReportExcel(excelData, `CashFlow_${dateFrom}_${dateTo}`, previewMeta);
    } catch (e) {
      console.error('[CashFlowReport] excel export failed:', e);
    }
  };

  const handlePrint = async () => {
    if (excelData.length === 0) return;
    try {
      await printReport(buildDataTableHtml(excelData, previewMeta));
    } catch (e) {
      console.error('[CashFlowReport] print failed:', e);
    }
  };

  const handleSavePdf = async () => {
    if (excelData.length === 0) return;
    try {
      await saveReportPdf(buildDataTableHtml(excelData, previewMeta), `CashFlow_${dateFrom}_${dateTo}`);
    } catch (e) {
      console.error('[CashFlowReport] save pdf failed:', e);
    }
  };

  return (
    <div className="space-y-3">
      <Card>
        <CardHeader>
          <div className="flex flex-col sm:flex-row sm:justify-between sm:items-center gap-3">
            <div>
              <CardTitle className="flex items-center gap-2">
                <Wallet className="w-5 h-5" />
                {t.cashFlowUi.title}
              </CardTitle>
              <CardDescription>
                {t.cashFlowUi.description}
                <span className="block mt-1 text-xs">{t.cashFlowUi.operationalHint}</span>
              </CardDescription>
            </div>
            <div className="flex flex-wrap gap-2">
              <Button variant="outline" onClick={() => void handlePrint()} disabled={excelData.length === 0}>
                <Printer className="w-4 h-4 mr-2" />
                {t.reportsUi.print}
              </Button>
              <Button variant="outline" onClick={() => void handleSavePdf()} disabled={excelData.length === 0}>
                <FileDown className="w-4 h-4 mr-2" />
                {t.reportsUi.savePdf}
              </Button>
              <Button variant="outline" onClick={() => void handleExport()} disabled={excelData.length === 0}>
                <Download className="w-4 h-4 mr-2" />
                {t.reportsUi.exportExcel}
              </Button>
            </div>
          </div>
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
          <ReportStockStatus
            loading={false}
            error={loadError}
            empty={false}
            errorMessage={t.reportsCenterUi.serverLoadFailed}
            onRetry={() => setReloadKey((k) => k + 1)}
          />
          <ReportStatStrip
            columns="xl:grid-cols-8"
            items={[
              { label: t.cashFlowUi.inflow, value: formatCurrency(inflowByMethod.total), className: 'text-green-600' },
              { label: t.cashFlowUi.outflow, value: formatCurrency(outflowTotal), className: 'text-red-600' },
              { label: t.cashFlowUi.net, value: formatCurrency(netFlow), className: netFlow >= 0 ? 'text-green-600' : 'text-red-600' },
              { label: t.reportsCenterUi.glCash, value: formatCurrency(glTreasury.cash), hint: t.reportsCenterUi.glTreasuryHint },
              { label: t.reportsCenterUi.glBanks, value: formatCurrency(glTreasury.banks) },
              { label: t.chartsUi.methodCash, value: formatCurrency(inflowByMethod.cash) },
              { label: t.chartsUi.methodCard, value: formatCurrency(inflowByMethod.card) },
              { label: t.chartsUi.methodTransfer, value: formatCurrency(inflowByMethod.transfer) },
            ]}
          />

          <Card>
            <CardHeader className="py-3">
              <CardTitle className="text-base">{t.cashFlowUi.dailyTitle}</CardTitle>
            </CardHeader>
            <CardContent className="p-0">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>{t.cashFlowUi.day}</TableHead>
                    <TableHead className="text-right">{t.cashFlowUi.inflow}</TableHead>
                    <TableHead className="text-right">{t.cashFlowUi.outflow}</TableHead>
                    <TableHead className="text-right">{t.cashFlowUi.net}</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {daily.filter((d) => d.inflow !== 0 || d.outflow !== 0).length === 0 ? (
                    <TableRow>
                      <TableCell colSpan={4} className="text-center py-8 text-muted-foreground">
                        {t.common.noResults}
                      </TableCell>
                    </TableRow>
                  ) : (
                    daily
                      .filter((d) => d.inflow !== 0 || d.outflow !== 0)
                      .map((d) => (
                        <TableRow key={d.label}>
                          <TableCell>{d.label}</TableCell>
                          <TableCell className="text-right">{formatCurrency(d.inflow)}</TableCell>
                          <TableCell className="text-right">{formatCurrency(d.outflow)}</TableCell>
                          <TableCell className={`text-right font-medium ${d.net >= 0 ? 'text-green-600' : 'text-red-600'}`}>
                            {formatCurrency(d.net)}
                          </TableCell>
                        </TableRow>
                      ))
                  )}
                </TableBody>
              </Table>
            </CardContent>
          </Card>
        </>
      )}
    </div>
  );
}
