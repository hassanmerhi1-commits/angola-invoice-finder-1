import { useState, useMemo, useEffect, useCallback } from 'react';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { Badge } from '@/components/ui/badge';
import { useClients } from '@/hooks/useERP';
import { useSharedReportFilters } from '@/contexts/ReportsPeriodContext';
import { Download, Printer, FileText, Search, FileDown } from 'lucide-react';
import { format, parseISO } from 'date-fns';
import { useTranslation } from '@/i18n';
import { ReportStatStrip } from '@/components/reports/ReportStatStrip';
import { api } from '@/lib/api/client';
import {
  buildAccountStatement,
  statementHasDocuments,
  unwrapList,
  type AccountStatementMovement,
} from '@/lib/accountStatement';
import { buildReportHtml, escapeHtml, exportReportExcel, printReport, saveReportPdf } from '@/lib/reportExport';

function typeBadge(type: AccountStatementMovement['type']): string {
  if (type === 'invoice') return 'FT';
  if (type === 'receipt' || type === 'payment') return 'REC';
  if (type === 'credit_note') return 'NC';
  if (type === 'debit_note') return 'ND';
  if (type === 'opening') return 'AB';
  return '—';
}

function typeLabel(
  type: AccountStatementMovement['type'],
  t: ReturnType<typeof useTranslation>['t'],
): string {
  if (type === 'invoice') return t.reportsUi.invoice;
  if (type === 'receipt' || type === 'payment') return t.reportsUi.payment;
  if (type === 'credit_note') return t.reportsUi.creditNote;
  if (type === 'debit_note') return t.reportsUi.debitNote;
  if (type === 'opening') return t.reportsUi.openingBalance ?? 'Saldo inicial';
  return type;
}

export default function ClientStatementReport() {
  const { t, language } = useTranslation();
  const locale = language === 'pt' ? 'pt-AO' : 'en-GB';
  const { clients } = useClients();
  const { dateFrom, dateTo, setDateFrom, setDateTo, shared } = useSharedReportFilters();

  const [selectedClient, setSelectedClient] = useState('');
  const [searchTerm, setSearchTerm] = useState('');
  const [activeParties, setActiveParties] = useState<Array<{ id: string; name: string; nif: string }>>([]);
  const [lines, setLines] = useState<AccountStatementMovement[]>([]);
  const [openingBalance, setOpeningBalance] = useState(0);
  const [periodDebit, setPeriodDebit] = useState(0);
  const [periodCredit, setPeriodCredit] = useState(0);
  const [closingBalance, setClosingBalance] = useState(0);
  const [loading, setLoading] = useState(false);

  const labels = useMemo(() => ({
    invoice: t.reportsUi.invoice,
    purchase: t.reportsUi.purchaseInvoice ?? 'FC',
    receipt: t.reportsUi.payment,
    payment: t.reportsUi.payment,
    creditNote: t.reportsUi.creditNote,
    debitNote: t.reportsUi.debitNote,
    advance: t.reportsUi.advance ?? 'Adiantamento',
    openingBalance: t.reportsUi.openingBalance ?? 'Saldo inicial',
    paymentWithMethod: t.supplierStatementUi?.paymentWithMethod ?? '{method}',
    methodCash: t.chartsUi?.methodCash ?? 'Cash',
    methodCard: t.chartsUi?.methodCard ?? 'Card',
    methodTransfer: t.chartsUi?.methodTransfer ?? 'Transfer',
    methodCheque: t.supplierStatementUi?.methodCheque ?? 'Cheque',
  }), [t]);

  const selectedClientData = useMemo(() => {
    return clients.find((c) => c.id === selectedClient)
      || activeParties.find((c) => c.id === selectedClient);
  }, [clients, activeParties, selectedClient]);

  useEffect(() => {
    let cancelled = false;
    void api.payments.statementParties('customer').then((res) => {
      if (cancelled) return;
      const rows = Array.isArray(res.data) ? res.data : res.data?.items;
      setActiveParties(
        (Array.isArray(rows) ? rows : []).map((row) => ({
          id: String(row.id || ''),
          name: String(row.name || ''),
          nif: String(row.nif || ''),
        })).filter((row) => row.id),
      );
    });
    return () => {
      cancelled = true;
    };
  }, []);

  const loadStatement = useCallback(async (clientId: string) => {
    setLoading(true);
    try {
      const res = await api.payments.statement('customer', clientId);
      let payload = res.data;
      if (!statementHasDocuments(payload)) {
        const [oiRes, payRes] = await Promise.all([
          api.payments.openItems('customer', clientId),
          api.payments.list({ entityType: 'customer', entityId: clientId, limit: 5000 }),
        ]);
        payload = {
          ...(payload && typeof payload === 'object' ? payload : {}),
          openItems: unwrapList(oiRes.data),
          payments: unwrapList(payRes.data),
        };
      }
      const built = buildAccountStatement({
        party: 'customer',
        dateFrom,
        dateTo,
        payload,
        labels,
      });
      setLines(built.lines);
      setOpeningBalance(built.openingBalance);
      setPeriodDebit(built.periodDebit);
      setPeriodCredit(built.periodCredit);
      setClosingBalance(built.closingBalance);
    } catch (e) {
      console.error('[ClientStatementReport] load failed:', e);
      setLines([]);
      setOpeningBalance(0);
      setPeriodDebit(0);
      setPeriodCredit(0);
      setClosingBalance(0);
    } finally {
      setLoading(false);
    }
  }, [dateFrom, dateTo, labels]);

  useEffect(() => {
    if (!selectedClient) {
      setLines([]);
      setOpeningBalance(0);
      setPeriodDebit(0);
      setPeriodCredit(0);
      setClosingBalance(0);
      return;
    }
    void loadStatement(selectedClient);
  }, [selectedClient, loadStatement]);

  const filteredClients = useMemo(() => {
    const source = activeParties.length > 0 ? activeParties : clients;
    if (!searchTerm) return source;
    const term = searchTerm.toLowerCase();
    return source.filter(
      (c) => c.name.toLowerCase().includes(term) || (c.nif || '').toLowerCase().includes(term),
    );
  }, [activeParties, clients, searchTerm]);

  const formatCurrency = (value: number) =>
    new Intl.NumberFormat(locale, { style: 'currency', currency: 'AOA', minimumFractionDigits: 2 }).format(value);

  const safeDate = (raw: string) => {
    try {
      return format(parseISO(raw.slice(0, 10)), 'dd/MM/yyyy');
    } catch {
      return raw || '—';
    }
  };

  const excelData = useMemo(() => {
    if (!selectedClientData) return [];
    return lines.map((entry) => ({
      [t.reportsUi.date]: safeDate(entry.date),
      [t.reportsUi.type]: typeLabel(entry.type, t),
      [t.reportsUi.reference]: entry.reference,
      [t.reportsUi.description]: entry.description,
      [t.reportsUi.debit]: entry.debit,
      [t.reportsUi.credit]: entry.credit,
      [t.reportsUi.balance]: entry.balance,
    }));
  }, [lines, selectedClientData, t]);

  const buildPrintHtml = () => {
    if (!selectedClientData) return '';
    const rows = lines
      .map(
        (entry) => `<tr>
          <td>${escapeHtml(safeDate(entry.date))}</td>
          <td>${escapeHtml(typeLabel(entry.type, t))}</td>
          <td>${escapeHtml(entry.reference)}</td>
          <td>${escapeHtml(entry.description)}</td>
          <td class="r">${entry.debit > 0 ? escapeHtml(formatCurrency(entry.debit)) : '-'}</td>
          <td class="r">${entry.credit > 0 ? escapeHtml(formatCurrency(entry.credit)) : '-'}</td>
          <td class="r b">${escapeHtml(formatCurrency(entry.balance))}</td>
        </tr>`,
      )
      .join('');
    return buildReportHtml({
      title: t.reportsUi.statementTitle,
      subtitle: `${selectedClientData.name} (${selectedClientData.nif}) — ${dateFrom} — ${dateTo}`,
      bodyHtml: `<table>
        <thead><tr>
          <th>${escapeHtml(t.reportsUi.date)}</th>
          <th>${escapeHtml(t.reportsUi.type)}</th>
          <th>${escapeHtml(t.reportsUi.reference)}</th>
          <th>${escapeHtml(t.reportsUi.description)}</th>
          <th class="r">${escapeHtml(t.reportsUi.debit)}</th>
          <th class="r">${escapeHtml(t.reportsUi.credit)}</th>
          <th class="r">${escapeHtml(t.reportsUi.balance)}</th>
        </tr></thead>
        <tbody>${rows}</tbody>
        <tfoot><tr class="tot">
          <td colspan="4">${escapeHtml(t.common.total)}</td>
          <td class="r">${escapeHtml(formatCurrency(periodDebit))}</td>
          <td class="r">${escapeHtml(formatCurrency(periodCredit))}</td>
          <td class="r">${escapeHtml(formatCurrency(closingBalance))}</td>
        </tr></tfoot>
      </table>`,
    });
  };

  return (
    <div className="space-y-6">
      <Card>
        <CardHeader>
          <div className="flex flex-col sm:flex-row sm:justify-between sm:items-center gap-3">
            <div>
              <CardTitle className="flex items-center gap-2">
                <FileText className="w-5 h-5" />
                {t.reportsUi.statementTitle}
              </CardTitle>
              <CardDescription>{t.reportsUi.statementDesc}</CardDescription>
            </div>
            <div className="flex flex-wrap gap-2">
              <Button variant="outline" onClick={() => void printReport(buildPrintHtml())} disabled={!selectedClient || loading}>
                <Printer className="w-4 h-4 mr-2" />
                {t.reportsUi.print}
              </Button>
              <Button
                variant="outline"
                onClick={() => void saveReportPdf(buildPrintHtml(), `Extracto_${selectedClientData?.name || 'cliente'}_${format(new Date(), 'yyyyMMdd')}`)}
                disabled={!selectedClient || loading}
              >
                <FileDown className="w-4 h-4 mr-2" />
                {t.reportsUi.savePdf}
              </Button>
              <Button
                variant="outline"
                onClick={() => void exportReportExcel(excelData, `Extracto_${selectedClientData?.name || 'cliente'}_${format(new Date(), 'yyyyMMdd')}`, {
                  title: t.reportsUi.statementTitle,
                  subtitle: `${selectedClientData?.name || ''} — ${dateFrom} — ${dateTo}`,
                })}
                disabled={!selectedClient || loading || excelData.length === 0}
              >
                <Download className="w-4 h-4 mr-2" />
                {t.reportsUi.exportExcel}
              </Button>
            </div>
          </div>
        </CardHeader>
        <CardContent>
          <div className="grid grid-cols-1 md:grid-cols-4 gap-4">
            <div className="md:col-span-2">
              <Label>{t.reportsUi.client}</Label>
              <div className="flex gap-2">
                <div className="relative flex-1">
                  <Search className="absolute left-2 top-2.5 h-4 w-4 text-muted-foreground" />
                  <Input
                    className="pl-8"
                    placeholder={t.reportsUi.searchClient}
                    value={searchTerm}
                    onChange={(e) => setSearchTerm(e.target.value)}
                  />
                </div>
                <Select value={selectedClient} onValueChange={setSelectedClient}>
                  <SelectTrigger className="w-[220px]">
                    <SelectValue placeholder={t.reportsUi.selectClient} />
                  </SelectTrigger>
                  <SelectContent>
                    {filteredClients.map((c) => (
                      <SelectItem key={c.id} value={c.id}>
                        {c.name}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            </div>
            {!shared && (
              <>
                <div>
                  <Label>{t.reportsUi.dateFrom}</Label>
                  <Input type="date" value={dateFrom} onChange={(e) => setDateFrom(e.target.value)} />
                </div>
                <div>
                  <Label>{t.reportsUi.dateTo}</Label>
                  <Input type="date" value={dateTo} onChange={(e) => setDateTo(e.target.value)} />
                </div>
              </>
            )}
          </div>
        </CardContent>
      </Card>

      {selectedClientData && (
        <ReportStatStrip
          columns="xl:grid-cols-4"
          items={[
            { label: labels.openingBalance, value: formatCurrency(openingBalance) },
            { label: t.reportsUi.debit, value: formatCurrency(periodDebit), className: 'text-red-600' },
            { label: t.reportsUi.credit, value: formatCurrency(periodCredit), className: 'text-green-600' },
            { label: t.reportsUi.balance, value: formatCurrency(closingBalance), hint: selectedClientData.name },
          ]}
        />
      )}

      <Card>
        <CardContent className="pt-6">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>{t.reportsUi.date}</TableHead>
                <TableHead>{t.reportsUi.type}</TableHead>
                <TableHead>{t.reportsUi.reference}</TableHead>
                <TableHead>{t.reportsUi.description}</TableHead>
                <TableHead className="text-right">{t.reportsUi.debit}</TableHead>
                <TableHead className="text-right">{t.reportsUi.credit}</TableHead>
                <TableHead className="text-right">{t.reportsUi.balance}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {!selectedClient ? (
                <TableRow>
                  <TableCell colSpan={7} className="text-center py-8 text-muted-foreground">
                    {t.reportsUi.selectClient}
                  </TableCell>
                </TableRow>
              ) : loading ? (
                <TableRow>
                  <TableCell colSpan={7} className="text-center py-8 text-muted-foreground">
                    {t.common.loading}
                  </TableCell>
                </TableRow>
              ) : lines.length === 0 ? (
                <TableRow>
                  <TableCell colSpan={7} className="text-center py-8 text-muted-foreground">
                    {t.common.noResults}
                  </TableCell>
                </TableRow>
              ) : (
                lines.map((entry) => (
                  <TableRow key={`${entry.type}-${entry.id}`}>
                    <TableCell>{safeDate(entry.date)}</TableCell>
                    <TableCell>
                      <Badge variant="outline">{typeBadge(entry.type)}</Badge>
                    </TableCell>
                    <TableCell className="font-mono text-sm">{entry.reference}</TableCell>
                    <TableCell>{entry.description}</TableCell>
                    <TableCell className="text-right">
                      {entry.debit > 0 ? formatCurrency(entry.debit) : '-'}
                    </TableCell>
                    <TableCell className="text-right">
                      {entry.credit > 0 ? formatCurrency(entry.credit) : '-'}
                    </TableCell>
                    <TableCell className="text-right font-medium">{formatCurrency(entry.balance)}</TableCell>
                  </TableRow>
                ))
              )}
            </TableBody>
          </Table>
        </CardContent>
      </Card>
    </div>
  );
}
