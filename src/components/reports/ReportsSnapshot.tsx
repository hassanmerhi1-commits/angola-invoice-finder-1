import { lazy, Suspense, useEffect, useState } from 'react';
import { TrendingUp, Clock, Truck, Package, DollarSign, Receipt, Loader2, Archive, ClipboardList } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { useTranslation } from '@/i18n';
import { api } from '@/lib/api/client';
import { useReportsPeriod } from '@/contexts/ReportsPeriodContext';
import { ReportsPeriodBar } from '@/components/reports/ReportsPeriodBar';
import { ReportStatStrip } from '@/components/reports/ReportStatStrip';
import { ReportPicker, type ReportOption } from '@/components/reports/ReportPicker';
import { type NexorTone } from '@/lib/nexorToneStyles';
import { useThemePreset } from '@/themes/colorTheme';
import { cn } from '@/lib/utils';

const FinancialReports = lazy(() => import('@/components/reports/FinancialReports'));
const SalesAnalysisReport = lazy(() => import('@/components/reports/SalesAnalysisReport'));
const AccountsReceivableReport = lazy(() => import('@/components/reports/AccountsReceivableReport'));
const AccountsPayableReport = lazy(() => import('@/components/reports/AccountsPayableReport'));
const InventoryReports = lazy(() => import('@/components/reports/InventoryReports'));
const VatSummaryReport = lazy(() => import('@/components/reports/VatSummaryReport'));
const IncomeStatementReport = lazy(() => import('@/components/reports/IncomeStatementReport'));
const MonthControlReport = lazy(() => import('@/components/reports/MonthControlReport'));

export type SnapshotDoor = 'vendas' | 'receber' | 'pagar' | 'stock' | 'fecho' | 'iva' | 'books' | null;

type HomeCards = {
  salesTotal: number;
  salesCount: number;
  receivable: number;
  receivableCount: number;
  payable: number;
  payableCount: number;
  stockValue: number;
  stockCount: number;
  vatNet: number;
};

const EMPTY_HOME: HomeCards = {
  salesTotal: 0,
  salesCount: 0,
  receivable: 0,
  receivableCount: 0,
  payable: 0,
  payableCount: 0,
  stockValue: 0,
  stockCount: 0,
  vatNet: 0,
};

function kz(value: number, locale: string) {
  return new Intl.NumberFormat(locale, { style: 'currency', currency: 'AOA', minimumFractionDigits: 0 }).format(value);
}

function ReportFallback() {
  return (
    <div className="flex items-center justify-center gap-2 py-16 text-sm text-muted-foreground">
      <Loader2 className="h-5 w-5 animate-spin" />
    </div>
  );
}

export function ReportsSnapshot({
  door,
  onDoor,
  onMonthEndPack,
  monthEndExporting,
}: {
  door: SnapshotDoor;
  onDoor: (door: SnapshotDoor) => void;
  onMonthEndPack: () => void;
  monthEndExporting: boolean;
}) {
  const { t, language } = useTranslation();
  const statCardTone = useThemePreset().statCardTone;
  const locale = language === 'pt' ? 'pt-AO' : 'en-GB';
  const { apiBranchId, dateFrom, dateTo } = useReportsPeriod();
  const [home, setHome] = useState<HomeCards>(EMPTY_HOME);
  const [cardsLoading, setCardsLoading] = useState(true);
  const [cardsFailed, setCardsFailed] = useState(false);
  const [fechoView, setFechoView] = useState('map');

  useEffect(() => {
    let cancelled = false;
    setCardsLoading(true);
    (async () => {
      const res = await api.analytics.home({ dateFrom, dateTo, branchId: apiBranchId });
      if (cancelled) return;
      if (res.data) {
        setHome(res.data);
        setCardsFailed(false);
      } else {
        setCardsFailed(true);
      }
      setCardsLoading(false);
    })();
    return () => {
      cancelled = true;
    };
  }, [apiBranchId, dateFrom, dateTo]);

  const cardHint = (ready: string) =>
    cardsFailed ? t.reportsCenterUi.snapshotLoadFailed : cardsLoading ? t.common.loading : ready;
  const salesTotal = home.salesTotal;
  const arTotal = home.receivable;
  const apTotal = home.payable;

  const cards = [
    {
      id: 'vendas' as const,
      title: t.reportsCenterUi.doorVendas,
      hint: cardHint(t.reportsCenterUi.snapshotSalesCount.replace('{count}', String(home.salesCount))),
      amount: salesTotal,
      tone: 'sky' as NexorTone,
      icon: TrendingUp,
    },
    {
      id: 'receber' as const,
      title: t.reportsCenterUi.doorReceivable,
      hint: cardHint(
        `${t.reportsCenterUi.snapshotOpenNow} · ${t.reportsCenterUi.snapshotPeopleCount.replace('{count}', String(home.receivableCount))}`,
      ),
      amount: arTotal,
      tone: 'amber' as NexorTone,
      icon: Clock,
    },
    {
      id: 'pagar' as const,
      title: t.reportsCenterUi.doorPayable,
      hint: cardHint(
        `${t.reportsCenterUi.snapshotOpenNow} · ${t.reportsCenterUi.snapshotPeopleCount.replace('{count}', String(home.payableCount))}`,
      ),
      amount: apTotal,
      tone: 'rose' as NexorTone,
      icon: Truck,
    },
    {
      id: 'stock' as const,
      title: t.reportsCenterUi.doorStock,
      hint: cardHint(t.reportsCenterUi.snapshotProductsCount.replace('{count}', String(home.stockCount))),
      amount: home.stockValue,
      tone: 'emerald' as NexorTone,
      icon: Package,
    },
    {
      id: 'fecho' as const,
      title: t.reportsCenterUi.doorMonthEnd,
      hint: t.reportsCenterUi.doorMonthEndHint,
      amount: salesTotal,
      tone: 'indigo' as NexorTone,
      icon: DollarSign,
    },
    {
      id: 'iva' as const,
      title: t.reportsCenterUi.doorVat,
      hint: cardHint(t.reportsCenterUi.snapshotVatPay),
      amount: home.vatNet,
      tone: 'slate' as NexorTone,
      icon: Receipt,
    },
  ];

  const selected = door;

  const directory: { id: SnapshotDoor; title: string; hint: string }[] = [
    { id: 'vendas', title: t.reportsCenterUi.doorVendas, hint: t.reportsCenterUi.listVendas },
    { id: 'receber', title: t.reportsCenterUi.doorReceivable, hint: t.reportsCenterUi.listReceivable },
    { id: 'pagar', title: t.reportsCenterUi.doorPayable, hint: t.reportsCenterUi.listPayable },
    { id: 'stock', title: t.reportsCenterUi.doorStock, hint: t.reportsCenterUi.listStock },
    { id: 'fecho', title: t.reportsCenterUi.doorMonthEnd, hint: t.reportsCenterUi.listMonthEnd },
    { id: 'iva', title: t.reportsCenterUi.doorVat, hint: t.reportsCenterUi.listVat },
    { id: 'books', title: t.reportsCenterUi.accountantLink, hint: t.reportsCenterUi.listBooks },
  ];

  const fechoOptions: ReportOption[] = [
    { value: 'map', label: t.monthMapUi.title, icon: ClipboardList },
    { value: 'income', label: t.reportsCenterUi.tabIncomeStatement, icon: DollarSign },
  ];

  return (
    <div className="flex-1 flex flex-col h-full overflow-auto">
      <div className="flex flex-col gap-3 p-6">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">{t.reportsCenterUi.title}</h1>
          <p className="text-muted-foreground">{t.reportsCenterUi.homeHint}</p>
        </div>
        <ReportsPeriodBar compact />
        <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-2">
          {cards.map((card) => {
            const Icon = card.icon;
            const active = selected === card.id;
            return (
              <button
                key={card.id}
                type="button"
                onClick={() => onDoor(card.id)}
                className={cn(
                  'text-left rounded-lg border px-3 py-2.5 transition-shadow hover:shadow-sm',
                  statCardTone[card.tone],
                  active && 'ring-2 ring-primary ring-offset-1',
                )}
              >
                <div className="flex items-center justify-between gap-2">
                  <p className="text-[11px] font-medium opacity-80 truncate">{card.title}</p>
                  <Icon className="w-3.5 h-3.5 shrink-0 opacity-70" />
                </div>
                <p className="text-sm font-semibold tabular-nums mt-1">{kz(card.amount, locale)}</p>
                <p className="text-[11px] text-muted-foreground truncate">{card.hint}</p>
              </button>
            );
          })}
        </div>
        {!door && (
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2">
            {directory.map((item) => (
              <button
                key={String(item.id)}
                type="button"
                onClick={() => onDoor(item.id)}
                className="text-left rounded-lg border px-3 py-2 hover:bg-muted/40"
              >
                <p className="text-sm font-medium">{item.title}</p>
                <p className="text-xs text-muted-foreground">{item.hint}</p>
              </button>
            ))}
          </div>
        )}
        {door && (
          <button
            type="button"
            className="text-xs text-muted-foreground hover:text-foreground w-fit underline-offset-2 hover:underline"
            onClick={() => onDoor(null)}
          >
            {t.reportsCenterUi.backHome}
          </button>
        )}
        {selected === 'vendas' && (
          <Suspense fallback={<ReportFallback />}>
            <SalesAnalysisReport />
          </Suspense>
        )}
        {selected === 'receber' && (
          <Suspense fallback={<ReportFallback />}>
            <AccountsReceivableReport />
          </Suspense>
        )}
        {selected === 'pagar' && (
          <Suspense fallback={<ReportFallback />}>
            <AccountsPayableReport />
          </Suspense>
        )}
        {selected === 'stock' && (
          <Suspense fallback={<ReportFallback />}>
            <InventoryReports />
          </Suspense>
        )}
        {selected === 'fecho' && (
          <div className="space-y-3">
            <ReportStatStrip
              columns="xl:grid-cols-3"
              items={[
                { label: t.reportsCenterUi.doorVendas, value: kz(salesTotal, locale) },
                { label: t.reportsCenterUi.doorReceivable, value: kz(arTotal, locale) },
                { label: t.reportsCenterUi.doorPayable, value: kz(apTotal, locale) },
              ]}
            />
            <div className="flex flex-wrap items-center gap-3">
              <Button type="button" onClick={onMonthEndPack} disabled={monthEndExporting}>
                {monthEndExporting ? <Loader2 className="w-4 h-4 mr-2 animate-spin" /> : <Archive className="w-4 h-4 mr-2" />}
                {t.reportsCenterUi.monthEndPack}
              </Button>
              <p className="text-sm text-muted-foreground">{t.reportsCenterUi.monthEndPackDesc}</p>
            </div>
            <ReportPicker options={fechoOptions} value={fechoView} onChange={setFechoView} />
            <Suspense fallback={<ReportFallback />}>
              {fechoView === 'income' ? <IncomeStatementReport /> : <MonthControlReport />}
            </Suspense>
          </div>
        )}
        {selected === 'iva' && (
          <Suspense fallback={<ReportFallback />}>
            <VatSummaryReport />
          </Suspense>
        )}
        {door === 'books' && (
          <Suspense fallback={<ReportFallback />}>
            <FinancialReports />
          </Suspense>
        )}
      </div>
    </div>
  );
}
