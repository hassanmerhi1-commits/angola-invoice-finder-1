import { useState, useMemo, useEffect, useCallback } from 'react';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { Badge } from '@/components/ui/badge';
import { useSuppliers } from '@/hooks/useERP';
import { useSharedReportFilters } from '@/contexts/ReportsPeriodContext';
import { Download, Printer, Truck, Search, Loader2, FileDown } from 'lucide-react';
import { format, parseISO } from 'date-fns';
import { api } from '@/lib/api/client';
import {
  buildAccountStatement,
  statementHasDocuments,
  unwrapList,
  type AccountStatementMovement,
} from '@/lib/accountStatement';
import { useTranslation } from '@/i18n';
import { buildReportHtml, escapeHtml, exportReportExcel, printReport, saveReportPdf } from '@/lib/reportExport';

function typeBadge(type: AccountStatementMovement['type'], t: ReturnType<typeof useTranslation>['t']) {
  switch (type) {
    case 'purchase': return <Badge>{t.supplierStatementUi.purchase}</Badge>;
    case 'payment': return <Badge variant="secondary">{t.supplierStatementUi.payment}</Badge>;
    case 'credit_note': return <Badge variant="outline" className="text-green-600 border-green-600">NC</Badge>;
    case 'debit_note': return <Badge variant="outline" className="text-red-600 border-red-600">ND</Badge>;
    case 'advance': return <Badge variant="outline">{t.supplierStatementUi.advance}</Badge>;
    case 'opening': return <Badge variant="outline">{t.supplierStatementUi.openingBalance ?? 'AB'}</Badge>;
    default: return <Badge variant="outline">{type}</Badge>;
  }
}

function typeLabel(type: AccountStatementMovement['type'], t: ReturnType<typeof useTranslation>['t']) {
  if (type === 'purchase') return t.supplierStatementUi.purchase;
  if (type === 'payment') return t.supplierStatementUi.payment;
  if (type === 'credit_note') return t.supplierStatementUi.creditNoteShort;
  if (type === 'debit_note') return t.supplierStatementUi.debitNoteShort;
  if (type === 'advance') return t.supplierStatementUi.advance;
  if (type === 'opening') return t.supplierStatementUi.openingBalance ?? 'Saldo inicial';
  return type;
}

export default function SupplierStatementReport() {
  const { t, language } = useTranslation();
  const locale = language === 'pt' ? 'pt-AO' : 'en-GB';
  const { suppliers } = useSuppliers();
  const { dateFrom, dateTo, setDateFrom, setDateTo, shared } = useSharedReportFilters();

  const [selectedSupplier, setSelectedSupplier] = useState('');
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
    purchase: t.supplierStatementUi.purchase,
    receipt: t.reportsUi.payment,
    payment: t.supplierStatementUi.payment,
    creditNote: t.supplierStatementUi.creditNote,
    debitNote: t.supplierStatementUi.debitNote,
    advance: t.supplierStatementUi.advance,
    openingBalance: t.supplierStatementUi.openingBalance ?? 'Saldo inicial',
    paymentWithMethod: t.supplierStatementUi.paymentWithMethod,
    methodCash: t.chartsUi.methodCash,
    methodCard: t.chartsUi.methodCard,
    methodTransfer: t.chartsUi.methodTransfer,
    methodCheque: t.supplierStatementUi.methodCheque,
  }), [t]);

  const selectedSupplierData = useMemo(() => {
    return suppliers.find((s) => s.id === selectedSupplier)
      || activeParties.find((s) => s.id === selectedSupplier);
  }, [suppliers, activeParties, selectedSupplier]);

  useEffect(() => {
    let cancelled = false;
    void api.payments.statementParties('supplier').then((res) => {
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

  const loadStatement = useCallback(async (supplierId: string) => {
    setLoading(true);
    try {
      const res = await api.payments.statement('supplier', supplierId, dateFrom, dateTo);
      let payload = res.data;
      if (!statementHasDocuments(payload)) {
        const [oiRes, payRes] = await Promise.all([
          api.payments.openItems('supplier', supplierId),
          api.payments.list({ entityType: 'supplier', entityId: supplierId, limit: 5000 }),
        ]);
        payload = {
          ...(payload && typeof payload === 'object' ? payload : {}),
          openItems: unwrapList(oiRes.data),
          payments: unwrapList(payRes.data),
        };
      }
      const built = buildAccountStatement({
        party: 'supplier',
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
      console.error('[SupplierStatementReport] load failed:', e);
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
    if (!selectedSupplier) {
      setLines([]);
      setOpeningBalance(0);
      setPeriodDebit(0);
      setPeriodCredit(0);
      setClosingBalance(0);
      return;
    }
    void loadStatement(selectedSupplier);
  }, [selectedSupplier, loadStatement]);

  const filteredSuppliers = useMemo(() => {
    const source = activeParties.length > 0 ? activeParties : suppliers;
    if (!searchTerm) return source;
    const term = searchTerm.toLowerCase();
    return source.filter((s) =>
      s.name.toLowerCase().includes(term) || (s.nif || '').toLowerCase().includes(term),
    );
  }, [activeParties, suppliers, searchTerm]);

  const formatCurrency = (value: number) =>
    new Intl.NumberFormat(locale, { style: 'currency', currency: 'AOA', minimumFractionDigits: 2 }).format(value);

  const safeDate = (raw: string) => {
    try {
      return format(parseISO(String(raw).slice(0, 10)), 'dd/MM/yyyy');
    } catch {
      return raw || '—';
    }
  };

  const excelData = useMemo(() => {
    if (!selectedSupplierData) return [];
    return lines.map((entry) => ({
      [t.common.date]: safeDate(entry.date),
      [t.reportsUi.type]: typeLabel(entry.type, t),
      [t.reportsUi.reference]: entry.reference,
      [t.common.description]: entry.description,
      [t.reportsUi.debit]: entry.debit,
      [t.reportsUi.credit]: entry.credit,
      [t.reportsUi.balance]: entry.balance,
    }));
  }, [lines, selectedSupplierData, t]);

  const buildPrintHtml = () => {
    if (!selectedSupplierData || lines.length === 0) return '';
    const rows = lines.map((entry) => `
      <tr>
        <td>${escapeHtml(safeDate(entry.date))}</td>
        <td>${escapeHtml(typeLabel(entry.type, t))}</td>
        <td>${escapeHtml(entry.reference)}</td>
        <td>${escapeHtml(entry.description)}</td>
        <td class="r">${entry.debit > 0 ? escapeHtml(formatCurrency(entry.debit)) : '-'}</td>
        <td class="r">${entry.credit > 0 ? escapeHtml(formatCurrency(entry.credit)) : '-'}</td>
        <td class="r b">${escapeHtml(formatCurrency(entry.balance))}</td>
      </tr>
    `).join('');
    return buildReportHtml({
      title: t.supplierStatementUi.title,
      subtitle: `${selectedSupplierData.name} — ${dateFrom} — ${dateTo}`,
      bodyHtml: `
        <p><strong>${escapeHtml(t.supplierStatementUi.supplier)}:</strong> ${escapeHtml(selectedSupplierData.name)}
        &nbsp;|&nbsp; <strong>${escapeHtml(t.reportsUi.nif)}:</strong> ${escapeHtml(selectedSupplierData.nif || '')}
        &nbsp;|&nbsp; <strong>${escapeHtml(t.reportsUi.balance)}:</strong> ${escapeHtml(formatCurrency(closingBalance))}</p>
        <table>
          <thead>
            <tr>
              <th>${escapeHtml(t.common.date)}</th>
              <th>${escapeHtml(t.reportsUi.type)}</th>
              <th>${escapeHtml(t.reportsUi.reference)}</th>
              <th>${escapeHtml(t.common.description)}</th>
              <th class="r">${escapeHtml(t.reportsUi.debit)}</th>
              <th class="r">${escapeHtml(t.reportsUi.credit)}</th>
              <th class="r">${escapeHtml(t.reportsUi.balance)}</th>
            </tr>
          </thead>
          <tbody>${rows}</tbody>
          <tfoot>
            <tr class="tot">
              <td colspan="4">${escapeHtml(t.common.total)}</td>
              <td class="r">${escapeHtml(formatCurrency(periodDebit))}</td>
              <td class="r">${escapeHtml(formatCurrency(periodCredit))}</td>
              <td class="r">${escapeHtml(formatCurrency(closingBalance))}</td>
            </tr>
          </tfoot>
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
                <Truck className="w-5 h-5" />
                {t.supplierStatementUi.title}
              </CardTitle>
              <CardDescription>{t.supplierStatementUi.description}</CardDescription>
            </div>
            <div className="flex flex-wrap gap-2">
              <Button variant="outline" onClick={() => void printReport(buildPrintHtml())} disabled={!selectedSupplier || loading}>
                <Printer className="w-4 h-4 mr-2" />
                {t.reportsUi.print}
              </Button>
              <Button
                variant="outline"
                onClick={() => void saveReportPdf(buildPrintHtml(), `ContaCorrente_${selectedSupplierData?.name || 'fornecedor'}_${format(new Date(), 'yyyyMMdd')}`)}
                disabled={!selectedSupplier || loading}
              >
                <FileDown className="w-4 h-4 mr-2" />
                {t.reportsUi.savePdf}
              </Button>
              <Button
                variant="outline"
                onClick={() => void exportReportExcel(excelData, `ContaCorrente_${selectedSupplierData?.name || 'fornecedor'}_${format(new Date(), 'yyyyMMdd')}`, {
                  title: t.supplierStatementUi.title,
                  subtitle: `${selectedSupplierData?.name || ''} — ${dateFrom} — ${dateTo}`,
                })}
                disabled={!selectedSupplier || loading || excelData.length === 0}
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
              <Label>{t.supplierStatementUi.supplier}</Label>
              <div className="flex gap-2">
                <div className="relative flex-1">
                  <Search className="absolute left-2 top-2.5 h-4 w-4 text-muted-foreground" />
                  <Input
                    className="pl-8"
                    placeholder={t.supplierStatementUi.searchSupplier}
                    value={searchTerm}
                    onChange={(e) => setSearchTerm(e.target.value)}
                  />
                </div>
                <Select value={selectedSupplier} onValueChange={setSelectedSupplier}>
                  <SelectTrigger className="w-[220px]">
                    <SelectValue placeholder={t.supplierStatementUi.selectSupplier} />
                  </SelectTrigger>
                  <SelectContent>
                    {filteredSuppliers.map((s) => (
                      <SelectItem key={s.id} value={s.id}>
                        {s.name}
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

      {selectedSupplierData && (
        <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
          <Card><CardContent className="pt-4"><p className="text-xs text-muted-foreground">{labels.openingBalance}</p><p className="text-lg font-semibold">{formatCurrency(openingBalance)}</p></CardContent></Card>
          <Card><CardContent className="pt-4"><p className="text-xs text-muted-foreground">{t.reportsUi.debit}</p><p className="text-lg font-semibold text-red-600">{formatCurrency(periodDebit)}</p></CardContent></Card>
          <Card><CardContent className="pt-4"><p className="text-xs text-muted-foreground">{t.reportsUi.credit}</p><p className="text-lg font-semibold text-green-600">{formatCurrency(periodCredit)}</p></CardContent></Card>
          <Card><CardContent className="pt-4"><p className="text-xs text-muted-foreground">{t.reportsUi.balance}</p><p className="text-lg font-semibold">{formatCurrency(closingBalance)}</p></CardContent></Card>
        </div>
      )}

      <Card>
        <CardContent className="pt-6">
          {loading ? (
            <div className="flex items-center justify-center py-12 text-muted-foreground gap-2">
              <Loader2 className="h-5 w-5 animate-spin" />
              {t.common.loading}
            </div>
          ) : (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>{t.common.date}</TableHead>
                  <TableHead>{t.reportsUi.type}</TableHead>
                  <TableHead>{t.reportsUi.reference}</TableHead>
                  <TableHead>{t.common.description}</TableHead>
                  <TableHead className="text-right">{t.reportsUi.debit}</TableHead>
                  <TableHead className="text-right">{t.reportsUi.credit}</TableHead>
                  <TableHead className="text-right">{t.reportsUi.balance}</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {!selectedSupplier ? (
                  <TableRow>
                    <TableCell colSpan={7} className="text-center py-8 text-muted-foreground">
                      {t.supplierStatementUi.selectSupplier}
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
                      <TableCell>{typeBadge(entry.type, t)}</TableCell>
                      <TableCell className="font-mono text-sm">{entry.reference}</TableCell>
                      <TableCell>{entry.description}</TableCell>
                      <TableCell className="text-right">{entry.debit > 0 ? formatCurrency(entry.debit) : '-'}</TableCell>
                      <TableCell className="text-right">{entry.credit > 0 ? formatCurrency(entry.credit) : '-'}</TableCell>
                      <TableCell className="text-right font-medium">{formatCurrency(entry.balance)}</TableCell>
                    </TableRow>
                  ))
                )}
              </TableBody>
            </Table>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
