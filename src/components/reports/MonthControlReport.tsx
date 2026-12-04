import { useEffect, useState } from 'react';
import { Download, Loader2, Printer } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { api } from '@/lib/api/client';
import { useTranslation } from '@/i18n';
import { useReportsPeriod } from '@/contexts/ReportsPeriodContext';
import { useReportExportMeta } from '@/hooks/useReportExportMeta';
import { buildReportHtml, exportReportExcel, printReport } from '@/lib/reportExport';

type SheetLine = {
  key: string;
  side: 'in' | 'out';
  amount: number;
  city?: string;
};

type Sheet = {
  lines: SheetLine[];
  totalIn: number;
  totalOut: number;
  balance: number;
};

const EMPTY: Sheet = { lines: [], totalIn: 0, totalOut: 0, balance: 0 };

export default function MonthControlReport() {
  const { t, language } = useTranslation();
  const locale = language === 'pt' ? 'pt-AO' : 'en-GB';
  const { dateFrom, dateTo, apiBranchId } = useReportsPeriod();
  const { preview } = useReportExportMeta();
  const [sheet, setSheet] = useState<Sheet>(EMPTY);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError('');
    (async () => {
      const res = await api.analytics.monthControl({
        dateFrom,
        dateTo,
        branchId: apiBranchId,
      });
      if (cancelled) return;
      if (res.data) {
        setSheet(res.data);
      } else {
        setSheet(EMPTY);
        setError(res.error || t.monthMapUi.loadFailed);
      }
      setLoading(false);
    })();
    return () => {
      cancelled = true;
    };
  }, [dateFrom, dateTo, apiBranchId, t.monthMapUi.loadFailed]);

  const money = (value: number) =>
    new Intl.NumberFormat(locale, { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(value);

  const labelFor = (line: SheetLine) => {
    if (line.key === 'transfer-in') return t.monthMapUi.transferIn.replace('{city}', line.city || '');
    if (line.key === 'transfer-out') return t.monthMapUi.transferOut.replace('{city}', line.city || '');
    const lines = t.monthMapUi.lines as Record<string, string>;
    return lines[line.key] || line.key;
  };

  const rows = sheet.lines.map((line) => ({
    [t.monthMapUi.colLine]: labelFor(line),
    [t.monthMapUi.colIn]: line.side === 'in' ? line.amount : '',
    [t.monthMapUi.colOut]: line.side === 'out' ? line.amount : '',
    [t.monthMapUi.colBalance]: '',
  }));

  const exportRows = [
    ...rows,
    {
      [t.monthMapUi.colLine]: t.monthMapUi.total,
      [t.monthMapUi.colIn]: sheet.totalIn,
      [t.monthMapUi.colOut]: sheet.totalOut,
      [t.monthMapUi.colBalance]: sheet.balance,
    },
  ];

  const meta = preview(t.monthMapUi.title, { subtitle: t.monthMapUi.hint });

  const print = () => {
    const body = exportRows
      .map((row) => {
        const cells = [t.monthMapUi.colLine, t.monthMapUi.colIn, t.monthMapUi.colOut, t.monthMapUi.colBalance]
          .map((key) => `<td class="${key === t.monthMapUi.colLine ? '' : 'r'}">${row[key] ?? ''}</td>`)
          .join('');
        return `<tr>${cells}</tr>`;
      })
      .join('');
    const html = buildReportHtml({
      ...meta,
      bodyHtml: `<table><thead><tr>
        <th>${t.monthMapUi.colLine}</th>
        <th class="r">${t.monthMapUi.colIn}</th>
        <th class="r">${t.monthMapUi.colOut}</th>
        <th class="r">${t.monthMapUi.colBalance}</th>
      </tr></thead><tbody>${body}</tbody></table>
      <p class="muted">${t.monthMapUi.hint}</p>`,
    });
    void printReport(html);
  };

  if (loading) {
    return (
      <div className="flex items-center justify-center gap-2 py-16 text-sm text-muted-foreground">
        <Loader2 className="h-5 w-5 animate-spin" />
        {t.common.loading}
      </div>
    );
  }

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="text-lg font-semibold">{t.monthMapUi.title}</h2>
          <p className="text-sm text-muted-foreground">{t.monthMapUi.hint}</p>
        </div>
        <div className="flex gap-2">
          <Button type="button" variant="outline" size="sm" onClick={print}>
            <Printer className="w-4 h-4 mr-2" />
            {t.reportsUi.print}
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => void exportReportExcel(exportRows, 'mapa-do-mes', meta)}
          >
            <Download className="w-4 h-4 mr-2" />
            {t.reportsUi.exportExcel}
          </Button>
        </div>
      </div>
      {error && <p className="text-sm text-destructive">{error}</p>}
      <div className="rounded-lg border overflow-auto">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>{t.monthMapUi.colLine}</TableHead>
              <TableHead className="text-right">{t.monthMapUi.colIn}</TableHead>
              <TableHead className="text-right">{t.monthMapUi.colOut}</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {sheet.lines.map((line, index) => (
              <TableRow key={`${line.key}-${line.city || index}`}>
                <TableCell>{labelFor(line)}</TableCell>
                <TableCell className="text-right font-mono tabular-nums">
                  {line.side === 'in' ? money(line.amount) : ''}
                </TableCell>
                <TableCell className="text-right font-mono tabular-nums">
                  {line.side === 'out' ? money(line.amount) : ''}
                </TableCell>
              </TableRow>
            ))}
            <TableRow className="font-semibold">
              <TableCell>{t.monthMapUi.total}</TableCell>
              <TableCell className="text-right font-mono tabular-nums">{money(sheet.totalIn)}</TableCell>
              <TableCell className="text-right font-mono tabular-nums">{money(sheet.totalOut)}</TableCell>
            </TableRow>
            <TableRow>
              <TableCell colSpan={2}>{t.monthMapUi.colBalance}</TableCell>
              <TableCell className="text-right font-mono tabular-nums bg-amber-200 text-amber-950">
                {money(sheet.balance)}
              </TableCell>
            </TableRow>
          </TableBody>
        </Table>
      </div>
    </div>
  );
}
