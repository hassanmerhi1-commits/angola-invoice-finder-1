/**
 * Balancete (Trial Balance) Report — live data from chart of accounts + journal entries.
 */

import { useEffect, useMemo, useRef, useState } from 'react';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Printer, FileSpreadsheet, FileDown, RefreshCw, Loader2 } from 'lucide-react';
import { useTranslation, type TranslationKeys } from '@/i18n';
import { resolveAccountDisplayName } from '@/lib/chartOfAccountsDisplay';
import { useTrialBalance } from '@/hooks/useChartOfAccounts';
import { useSharedReportFilters } from '@/contexts/ReportsPeriodContext';
import { useReportExportMeta } from '@/hooks/useReportExportMeta';
import type { TrialBalanceRow } from '@/types/accounting';
import { buildReportHtml, escapeHtml, exportReportExcel, printReport, saveReportPdf } from '@/lib/reportExport';

interface AccountBalance {
  accountCode: string;
  accountName: string;
  accountType: string;
  filterKey: string;
  openingDebit: number;
  openingCredit: number;
  periodDebit: number;
  periodCredit: number;
  closingDebit: number;
  closingCredit: number;
}

const API_TYPE_TO_FILTER: Record<string, string> = {
  asset: 'Activo',
  liability: 'Passivo',
  equity: 'Capital',
  revenue: 'Rendimento',
  expense: 'Gasto',
};

function balanceToDebitCredit(amount: number, nature: string): { debit: number; credit: number } {
  const n = Number(amount) || 0;
  if (Math.abs(n) < 0.005) return { debit: 0, credit: 0 };
  if (nature === 'credit') {
    return { debit: n < 0 ? Math.abs(n) : 0, credit: n > 0 ? n : 0 };
  }
  return { debit: n > 0 ? n : 0, credit: n < 0 ? Math.abs(n) : 0 };
}

function mapRowToAccountBalance(
  row: TrialBalanceRow,
  typeLabel: string,
  filterKey: string,
  language: 'en' | 'pt',
  t: TranslationKeys,
): AccountBalance {
  const opening = balanceToDebitCredit(Number(row.opening_balance), row.account_nature);
  const closing = balanceToDebitCredit(Number(row.closing_balance), row.account_nature);
  return {
    accountCode: row.code,
    accountName: resolveAccountDisplayName({ code: row.code, name: row.name }, language, t),
    accountType: typeLabel,
    filterKey,
    openingDebit: opening.debit,
    openingCredit: opening.credit,
    periodDebit: Number(row.total_debits) || 0,
    periodCredit: Number(row.total_credits) || 0,
    closingDebit: closing.debit,
    closingCredit: closing.credit,
  };
}

/** API rows hold each account's own lines only (no roll-up), so a header row is listed only for lines posted on it. */
function rowHasActivity(row: TrialBalanceRow): boolean {
  return (
    (Math.abs(Number(row.opening_balance)) > 0.005 ||
      Number(row.total_debits) > 0 ||
      Number(row.total_credits) > 0 ||
      Math.abs(Number(row.closing_balance)) > 0.005)
  );
}

export default function TrialBalanceReport({
  highlightAccountCode,
  defaultDateFrom,
  defaultDateTo,
}: {
  highlightAccountCode?: string;
  defaultDateFrom?: string;
  defaultDateTo?: string;
} = {}) {
  const { t, language } = useTranslation();
  const locale = language === 'pt' ? 'pt-AO' : 'en-GB';
  const highlightRef = useRef<HTMLTableRowElement | null>(null);
  const filters = useSharedReportFilters(
    defaultDateFrom && defaultDateTo
      ? { dateFrom: defaultDateFrom, dateTo: defaultDateTo }
      : undefined,
  );
  const {
    dateFrom: startDate,
    dateTo: endDate,
    setDateFrom: setStartDate,
    setDateTo: setEndDate,
    branchFilter,
    apiBranchId,
    shared,
  } = filters;
  const { branches, currentBranch, canPickBranch, selectedBranch, setSelectedBranch } = branchFilter;
  const { preview } = useReportExportMeta();

  const [accountType, setAccountType] = useState('all');
  const [query, setQuery] = useState(highlightAccountCode ?? '');
  const branchId = apiBranchId;
  const { data, isLoading, error, refetch } = useTrialBalance(startDate, endDate, branchId);

  const typeLabels = useMemo(
    () => ({
      Activo: t.trialBalanceUi.typeAssets,
      Passivo: t.trialBalanceUi.typeLiabilities,
      Capital: t.trialBalanceUi.typeEquity,
      Rendimento: t.trialBalanceUi.typeIncome,
      Gasto: t.trialBalanceUi.typeExpense,
    }),
    [t],
  );

  const accounts = useMemo(() => {
    let rows = data.filter(rowHasActivity).map((row) => {
      const filterKey = API_TYPE_TO_FILTER[row.account_type] || row.account_type;
      const typeLabel = typeLabels[filterKey as keyof typeof typeLabels] || row.account_type;
      return mapRowToAccountBalance(row, typeLabel, filterKey, language, t);
    });

    if (accountType !== 'all') {
      rows = rows.filter((a) => a.filterKey === accountType);
    }
    const q = query.trim().toLowerCase();
    if (q) {
      rows = rows.filter(
        (a) => a.accountCode.toLowerCase().includes(q) || a.accountName.toLowerCase().includes(q),
      );
    }
    return rows;
  }, [data, accountType, query, typeLabels, language, t]);

  useEffect(() => {
    if (!highlightAccountCode) return;
    highlightRef.current?.scrollIntoView({ block: 'center', behavior: 'smooth' });
  }, [highlightAccountCode, accounts]);

  const emptyTotals = {
    openingDebit: 0,
    openingCredit: 0,
    periodDebit: 0,
    periodCredit: 0,
    closingDebit: 0,
    closingCredit: 0,
  };
  const totals = accounts.reduce(
    (acc, account) => ({
      openingDebit: acc.openingDebit + account.openingDebit,
      openingCredit: acc.openingCredit + account.openingCredit,
      periodDebit: acc.periodDebit + account.periodDebit,
      periodCredit: acc.periodCredit + account.periodCredit,
      closingDebit: acc.closingDebit + account.closingDebit,
      closingCredit: acc.closingCredit + account.closingCredit,
    }),
    { ...emptyTotals },
  );
  // Balance OK/diff must use the full GL, not search/type-filtered rows.
  const balanceCheckTotals = useMemo(() => {
    return data
      .filter(rowHasActivity)
      .map((row) => {
        const filterKey = API_TYPE_TO_FILTER[row.account_type] || row.account_type;
        const typeLabel = typeLabels[filterKey as keyof typeof typeLabels] || row.account_type;
        return mapRowToAccountBalance(row, typeLabel, filterKey, language, t);
      })
      .reduce(
        (acc, account) => ({
          openingDebit: acc.openingDebit + account.openingDebit,
          openingCredit: acc.openingCredit + account.openingCredit,
          periodDebit: acc.periodDebit + account.periodDebit,
          periodCredit: acc.periodCredit + account.periodCredit,
          closingDebit: acc.closingDebit + account.closingDebit,
          closingCredit: acc.closingCredit + account.closingCredit,
        }),
        { ...emptyTotals },
      );
  }, [data, typeLabels, language, t]);
  const filtersActive = accountType !== 'all' || query.trim().length > 0;

  const formatMoney = (value: number) => value.toLocaleString(locale, { minimumFractionDigits: 2 });
  const dash = t.common.dash;

  const excelData = useMemo(
    () =>
      accounts.map((a) => ({
        [t.trialBalanceUi.colCode]: a.accountCode,
        [t.trialBalanceUi.colAccount]: a.accountName,
        [t.trialBalanceUi.colType]: a.accountType,
        [t.trialBalanceUi.openingDebit]: a.openingDebit,
        [t.trialBalanceUi.openingCredit]: a.openingCredit,
        [t.trialBalanceUi.periodDebit]: a.periodDebit,
        [t.trialBalanceUi.periodCredit]: a.periodCredit,
        [t.trialBalanceUi.closingDebit]: a.closingDebit,
        [t.trialBalanceUi.closingCredit]: a.closingCredit,
      })),
    [accounts, t],
  );

  const buildPrintHtml = () => {
    const body = accounts
      .map(
        (a) => `<tr>
          <td>${escapeHtml(a.accountCode)}</td>
          <td>${escapeHtml(a.accountName)}</td>
          <td>${escapeHtml(a.accountType)}</td>
          <td class="r">${formatMoney(a.openingDebit)}</td>
          <td class="r">${formatMoney(a.openingCredit)}</td>
          <td class="r">${formatMoney(a.periodDebit)}</td>
          <td class="r">${formatMoney(a.periodCredit)}</td>
          <td class="r">${formatMoney(a.closingDebit)}</td>
          <td class="r">${formatMoney(a.closingCredit)}</td>
        </tr>`,
      )
      .join('');
    return buildReportHtml({
      ...preview(t.trialBalanceUi.title, {
        subtitle: `${t.reportsUi.dateFrom}: ${startDate} — ${t.reportsUi.dateTo}: ${endDate}`,
        landscape: true,
      }),
      bodyHtml: `<table>
        <thead>
          <tr>
            <th rowspan="2">${escapeHtml(t.trialBalanceUi.colCode)}</th>
            <th rowspan="2">${escapeHtml(t.trialBalanceUi.colAccount)}</th>
            <th rowspan="2">${escapeHtml(t.trialBalanceUi.colType)}</th>
            <th colspan="2" class="c">${escapeHtml(t.trialBalanceUi.openingBalance)}</th>
            <th colspan="2" class="c">${escapeHtml(t.trialBalanceUi.periodMovement)}</th>
            <th colspan="2" class="c">${escapeHtml(t.trialBalanceUi.closingBalance)}</th>
          </tr>
          <tr>
            <th class="r">${escapeHtml(t.trialBalanceUi.debit)}</th>
            <th class="r">${escapeHtml(t.trialBalanceUi.credit)}</th>
            <th class="r">${escapeHtml(t.trialBalanceUi.debit)}</th>
            <th class="r">${escapeHtml(t.trialBalanceUi.credit)}</th>
            <th class="r">${escapeHtml(t.trialBalanceUi.debit)}</th>
            <th class="r">${escapeHtml(t.trialBalanceUi.credit)}</th>
          </tr>
        </thead>
        <tbody>${body}</tbody>
        <tfoot>
          <tr class="tot">
            <td colspan="3">${escapeHtml(t.common.total)}</td>
            <td class="r">${formatMoney(totals.openingDebit)}</td>
            <td class="r">${formatMoney(totals.openingCredit)}</td>
            <td class="r">${formatMoney(totals.periodDebit)}</td>
            <td class="r">${formatMoney(totals.periodCredit)}</td>
            <td class="r">${formatMoney(totals.closingDebit)}</td>
            <td class="r">${formatMoney(totals.closingCredit)}</td>
          </tr>
        </tfoot>
      </table>`,
    });
  };

  const handlePrint = async () => {
    if (accounts.length === 0) return;
    try {
      await printReport(buildPrintHtml());
    } catch (e) {
      console.error('[TrialBalanceReport] print failed:', e);
    }
  };

  const handleSavePdf = async () => {
    if (accounts.length === 0) return;
    try {
      await saveReportPdf(buildPrintHtml(), `balancete_${startDate}_${endDate}`, { landscape: true });
    } catch (e) {
      console.error('[TrialBalanceReport] save pdf failed:', e);
    }
  };

  const handleExportExcel = async () => {
    try {
      await exportReportExcel(excelData, `balancete_${startDate}_${endDate}`, {
        ...preview(t.trialBalanceUi.title, {
          subtitle: `${t.reportsUi.dateFrom}: ${startDate} — ${t.reportsUi.dateTo}: ${endDate}`,
          landscape: true,
        }),
      });
    } catch (e) {
      console.error('[TrialBalanceReport] excel export failed:', e);
    }
  };

  return (
    <div className="space-y-4">
      <Card>
        <CardHeader className="py-3">
          <CardTitle className="text-lg">{t.trialBalanceUi.title}</CardTitle>
        </CardHeader>
        <CardContent>
          <div className="flex flex-wrap gap-4 items-end">
              {!shared && (
                <>
              <div className="space-y-1">
              <Label className="text-xs">{t.reportsUi.dateFrom}</Label>
              <Input
                type="date"
                value={startDate}
                onChange={(e) => setStartDate(e.target.value)}
                className="h-8 w-40"
              />
            </div>
            <div className="space-y-1">
              <Label className="text-xs">{t.reportsUi.dateTo}</Label>
              <Input
                type="date"
                value={endDate}
                onChange={(e) => setEndDate(e.target.value)}
                className="h-8 w-40"
              />
            </div>
            <div className="space-y-1">
              <Label className="text-xs">{t.salesAnalysisUi.branch}</Label>
              <Select value={selectedBranch} onValueChange={setSelectedBranch} disabled={!canPickBranch}>
                <SelectTrigger className="h-8 w-40">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {canPickBranch && <SelectItem value="all">{t.salesAnalysisUi.allBranches}</SelectItem>}
                  {(canPickBranch ? branches : currentBranch ? [currentBranch] : []).map((branch) => (
                    <SelectItem key={branch.id} value={branch.id}>
                      {branch.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
              </>
            )}
            <div className="space-y-1">
              <Label className="text-xs">{t.common.search}</Label>
              <Input
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder={t.trialBalanceUi.colCode}
                className="h-8 w-40"
              />
            </div>
            <div className="space-y-1">
              <Label className="text-xs">{t.trialBalanceUi.accountType}</Label>
              <Select value={accountType} onValueChange={setAccountType}>
                <SelectTrigger className="h-8 w-40">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">{t.common.all}</SelectItem>
                  <SelectItem value="Activo">{t.trialBalanceUi.typeAssets}</SelectItem>
                  <SelectItem value="Passivo">{t.trialBalanceUi.typeLiabilities}</SelectItem>
                  <SelectItem value="Capital">{t.trialBalanceUi.typeEquity}</SelectItem>
                  <SelectItem value="Rendimento">{t.trialBalanceUi.typeIncome}</SelectItem>
                  <SelectItem value="Gasto">{t.trialBalanceUi.typeExpense}</SelectItem>
                </SelectContent>
              </Select>
            </div>
            <div className="flex gap-2 ml-auto">
              <Button variant="outline" size="sm" onClick={() => refetch()} disabled={isLoading}>
                {isLoading ? <Loader2 className="w-4 h-4 animate-spin" /> : <RefreshCw className="w-4 h-4 mr-2" />}
                {t.common.refresh}
              </Button>
              <Button variant="outline" size="sm" onClick={() => void handlePrint()} disabled={accounts.length === 0}>
                <Printer className="w-4 h-4 mr-2" />
                {t.reportsUi.print}
              </Button>
              <Button variant="outline" size="sm" onClick={() => void handleSavePdf()} disabled={accounts.length === 0}>
                <FileDown className="w-4 h-4 mr-2" />
                {t.reportsUi.savePdf}
              </Button>
              <Button variant="outline" size="sm" onClick={() => void handleExportExcel()} disabled={accounts.length === 0}>
                <FileSpreadsheet className="w-4 h-4 mr-2" />
                Excel
              </Button>
            </div>
          </div>
          {error && <p className="text-sm text-destructive mt-3">{error}</p>}
        </CardContent>
      </Card>

      <Card>
        <CardContent className="p-0">
          {isLoading ? (
            <div className="flex justify-center py-16">
              <Loader2 className="w-8 h-8 animate-spin text-muted-foreground" />
            </div>
          ) : accounts.length === 0 ? (
            <p className="text-center py-16 text-muted-foreground text-sm">{t.journalsUi.noEntriesFound}</p>
          ) : (
            <div className="overflow-x-auto">
              <Table>
                <TableHeader>
                  <TableRow className="bg-muted/50">
                    <TableHead className="font-bold" rowSpan={2}>{t.trialBalanceUi.colCode}</TableHead>
                    <TableHead className="font-bold" rowSpan={2}>{t.trialBalanceUi.colAccount}</TableHead>
                    <TableHead className="font-bold" rowSpan={2}>{t.trialBalanceUi.colType}</TableHead>
                    <TableHead className="text-center font-bold" colSpan={2}>{t.trialBalanceUi.openingBalance}</TableHead>
                    <TableHead className="text-center font-bold" colSpan={2}>{t.trialBalanceUi.periodMovement}</TableHead>
                    <TableHead className="text-center font-bold" colSpan={2}>{t.trialBalanceUi.closingBalance}</TableHead>
                  </TableRow>
                  <TableRow className="bg-muted/30">
                    <TableHead className="text-right text-xs">{t.trialBalanceUi.debit}</TableHead>
                    <TableHead className="text-right text-xs">{t.trialBalanceUi.credit}</TableHead>
                    <TableHead className="text-right text-xs">{t.trialBalanceUi.debit}</TableHead>
                    <TableHead className="text-right text-xs">{t.trialBalanceUi.credit}</TableHead>
                    <TableHead className="text-right text-xs">{t.trialBalanceUi.debit}</TableHead>
                    <TableHead className="text-right text-xs">{t.trialBalanceUi.credit}</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {accounts.map((account) => (
                    <TableRow
                      key={account.accountCode}
                      ref={account.accountCode === highlightAccountCode ? highlightRef : undefined}
                      className={account.accountCode === highlightAccountCode ? 'bg-indigo-50 dark:bg-indigo-950/40' : undefined}
                    >
                      <TableCell className="font-mono text-sm">{account.accountCode}</TableCell>
                      <TableCell>{account.accountName}</TableCell>
                      <TableCell className="text-xs text-muted-foreground">{account.accountType}</TableCell>
                      <TableCell className="text-right font-mono text-sm">
                        {account.openingDebit > 0 ? formatMoney(account.openingDebit) : dash}
                      </TableCell>
                      <TableCell className="text-right font-mono text-sm">
                        {account.openingCredit > 0 ? formatMoney(account.openingCredit) : dash}
                      </TableCell>
                      <TableCell className="text-right font-mono text-sm">
                        {account.periodDebit > 0 ? formatMoney(account.periodDebit) : dash}
                      </TableCell>
                      <TableCell className="text-right font-mono text-sm">
                        {account.periodCredit > 0 ? formatMoney(account.periodCredit) : dash}
                      </TableCell>
                      <TableCell className="text-right font-mono text-sm font-medium">
                        {account.closingDebit > 0 ? formatMoney(account.closingDebit) : dash}
                      </TableCell>
                      <TableCell className="text-right font-mono text-sm font-medium">
                        {account.closingCredit > 0 ? formatMoney(account.closingCredit) : dash}
                      </TableCell>
                    </TableRow>
                  ))}
                  <TableRow className="bg-primary/10 font-bold">
                    <TableCell colSpan={3} className="text-right">{t.stockValuationUi.totals}</TableCell>
                    <TableCell className="text-right font-mono">{formatMoney(totals.openingDebit)}</TableCell>
                    <TableCell className="text-right font-mono">{formatMoney(totals.openingCredit)}</TableCell>
                    <TableCell className="text-right font-mono">{formatMoney(totals.periodDebit)}</TableCell>
                    <TableCell className="text-right font-mono">{formatMoney(totals.periodCredit)}</TableCell>
                    <TableCell className="text-right font-mono">{formatMoney(totals.closingDebit)}</TableCell>
                    <TableCell className="text-right font-mono">{formatMoney(totals.closingCredit)}</TableCell>
                  </TableRow>
                </TableBody>
              </Table>
            </div>
          )}
        </CardContent>
      </Card>

      {!isLoading && (accounts.length > 0 || balanceCheckTotals.closingDebit > 0 || balanceCheckTotals.closingCredit > 0) && (
        <div className="flex flex-wrap gap-4 text-sm">
          <div
            className={`px-4 py-2 rounded ${
              Math.abs(balanceCheckTotals.closingDebit - balanceCheckTotals.closingCredit) < 0.01
                ? 'bg-green-100 text-green-800 dark:bg-green-950 dark:text-green-200'
                : 'bg-red-100 text-red-800 dark:bg-red-950 dark:text-red-200'
            }`}
          >
            {Math.abs(balanceCheckTotals.closingDebit - balanceCheckTotals.closingCredit) < 0.01
              ? t.trialBalanceUi.balanceOk
              : t.trialBalanceUi.balanceDiff.replace(
                  '{amount}',
                  formatMoney(Math.abs(balanceCheckTotals.closingDebit - balanceCheckTotals.closingCredit)),
                )}
          </div>
          {filtersActive && (
            <div className="px-4 py-2 rounded bg-muted text-muted-foreground">
              {t.trialBalanceUi.balanceCheckFiltered}
            </div>
          )}
        </div>
      )}
    </div>
  );
}