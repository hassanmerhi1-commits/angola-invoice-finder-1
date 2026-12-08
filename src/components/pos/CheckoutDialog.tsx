import { useEffect, useRef, useState } from 'react';
import { newClientRequestId } from '@/lib/sync/offlineSales';
import { CartItem, Client, Sale } from '@/types/erp';
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group';
import { Separator } from '@/components/ui/separator';
import { Banknote, CreditCard, ArrowRightLeft, Check, Percent, ShieldCheck, Lock, FileText, Loader2, Plus, X, Split } from 'lucide-react';
import { useTranslation } from '@/i18n';
import { resolveSaleInvoiceType, normalizeCustomerNif, fiscalInvoiceTypeLabel, fsMaxAmount } from '@/lib/fiscalInvoiceType';
import { Badge } from '@/components/ui/badge';
import { api } from '@/lib/api/client';
import { toast } from 'sonner';
import { cn } from '@/lib/utils';
import { buildSaleAmounts, roundMoney, resolveSplitPayments, type SplitPaymentFailure } from '@/hooks/useERP';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';

type SplitMethod = 'cash' | 'card' | 'transfer';
type SplitLine = { id: string; method: SplitMethod; amount: string };

const EMPTY_SPLIT_LINES: SplitLine[] = [
  { id: '1', method: 'cash', amount: '' },
  { id: '2', method: 'card', amount: '' },
];

interface CheckoutDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  items: CartItem[];
  total: number;
  taxAmount: number;
  defaultCustomerNif?: string;
  defaultCustomerName?: string;
  /** Registered ERP client — required for on-account (credit) sales */
  registeredClientId?: string;
  /** Full client record for credit-limit pre-check and due-date preview. */
  registeredClient?: Client | null;
  onCompleteSale: (
    paymentMethod: Sale['paymentMethod'],
    amountPaid: number,
    customerNif?: string,
    customerName?: string,
    discountPct?: number,
    clientId?: string,
    clientRequestId?: string,
    payments?: { method: string; amount: number }[],
  ) => void | Promise<void>;
}

export function CheckoutDialog({
  open,
  onOpenChange,
  items,
  total,
  taxAmount,
  defaultCustomerNif,
  defaultCustomerName,
  registeredClientId,
  registeredClient,
  onCompleteSale,
}: CheckoutDialogProps) {
  const { t, language } = useTranslation();
  const [paymentMethod, setPaymentMethod] = useState<Sale['paymentMethod']>('cash');
  const [customerNif, setCustomerNif] = useState('');
  const [customerName, setCustomerName] = useState('');
  const locale = language === 'pt' ? 'pt-AO' : 'en-GB';

  // Discount (whole-sale %) gated behind an admin/manager password authorization.
  const [discountInput, setDiscountInput] = useState('');
  const [discountApproved, setDiscountApproved] = useState(false);
  const [approverName, setApproverName] = useState('');
  const [supervisorIdentifier, setSupervisorIdentifier] = useState('');
  const [supervisorPassword, setSupervisorPassword] = useState('');
  const [verifying, setVerifying] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const saleInFlightRef = useRef(false);
  const checkoutRequestIdRef = useRef<string | null>(null);
  const splitSeq = useRef(2);
  const [splitLines, setSplitLines] = useState<SplitLine[]>(EMPTY_SPLIT_LINES);

  const rawPct = parseFloat(discountInput || '0');
  const discountPct = Number.isFinite(rawPct) ? Math.min(Math.max(rawPct, 0), 100) : 0;
  const appliedPct = discountApproved ? discountPct : 0;
  // Same cent rounding as completeSale, so the amount due is what the server stores.
  const priced = buildSaleAmounts(items, appliedPct);
  const grossPriced = buildSaleAmounts(items, 0);
  const effectiveTotal = priced.total;
  const effectiveTax = priced.taxAmount;
  const discountAmount = roundMoney(Math.max(0, grossPriced.total - effectiveTotal));

  const [amountPaid, setAmountPaid] = useState<string>(effectiveTotal.toFixed(2));

  useEffect(() => {
    if (open) {
      checkoutRequestIdRef.current = newClientRequestId();
      saleInFlightRef.current = false;
      setPaymentMethod('cash');
      setAmountPaid(buildSaleAmounts(items, 0).total.toFixed(2));
      setCustomerNif(defaultCustomerNif || '');
      setCustomerName(defaultCustomerName || '');
      setDiscountInput('');
      setDiscountApproved(false);
      setApproverName('');
      setSupervisorPassword('');
      setVerifying(false);
      setSubmitting(false);
      setSubmitError(null);
      splitSeq.current = 2;
      setSplitLines(EMPTY_SPLIT_LINES.map((line) => ({ ...line })));
    }
    // `items` is read for the rounded total. Reset only when the dialog opens or the
    // amount due changes — not on every cart-array identity change mid-payment.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, total, defaultCustomerNif, defaultCustomerName]);

  // Keep the cash amount in sync with the discounted total until the cashier edits it.
  useEffect(() => {
    setAmountPaid(buildSaleAmounts(items, appliedPct).total.toFixed(2));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [appliedPct]);

  const handlePaymentMethodChange = (value: Sale['paymentMethod']) => {
    setPaymentMethod(value);
    if (value === 'card' || value === 'transfer') {
      setAmountPaid(effectiveTotal.toFixed(2));
    } else if (value === 'credit') {
      setAmountPaid('0');
    }
  };

  const handleDiscountChange = (value: string) => {
    setDiscountInput(value);
    // Any change to the percentage invalidates a prior authorization.
    if (discountApproved) {
      setDiscountApproved(false);
      setApproverName('');
    }
  };

  const handleAuthorizeDiscount = async () => {
    if (discountPct <= 0) return;
    if (!supervisorIdentifier.trim()) {
      toast.error(t.checkoutUi.discountUserRequired);
      return;
    }
    if (!supervisorPassword) {
      toast.error(t.checkoutUi.discountPasswordRequired);
      return;
    }
    setVerifying(true);
    try {
      const result = await api.auth.verifyElevated(supervisorPassword, {
        identifier: supervisorIdentifier.trim(),
        reason: t.checkoutUi.discountAuthReason.replace('{pct}', String(discountPct)),
      });
      if (result.data?.ok) {
        setDiscountApproved(true);
        setApproverName(result.data.approver?.name || '');
        setSupervisorPassword('');
        toast.success(t.checkoutUi.discountApproved);
      } else {
        toast.error(result.error || t.checkoutUi.discountAuthFailed);
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t.checkoutUi.discountAuthFailed);
    } finally {
      setVerifying(false);
    }
  };

  const paidAmount =
    paymentMethod === 'cash'
      ? roundMoney(parseFloat(String(amountPaid).replace(',', '.')) || 0)
      : paymentMethod === 'credit'
        ? 0
        : effectiveTotal;
  const change = paymentMethod === 'cash' ? roundMoney(paidAmount - effectiveTotal) : 0;
  const dueCents = Math.round((effectiveTotal + Number.EPSILON) * 100);
  const paidCents = Math.round((paidAmount + Number.EPSILON) * 100);

  const parseTender = (raw: string) => {
    const n = parseFloat(String(raw).replace(/\s/g, '').replace(',', '.'));
    if (!Number.isFinite(n) || n <= 0) return 0;
    return roundMoney(n);
  };
  const splitEntered = splitLines.map((line) => ({
    method: line.method,
    amount: parseTender(line.amount),
  }));
  const splitResolved = paymentMethod === 'mixed'
    ? resolveSplitPayments(splitEntered, effectiveTotal)
    : null;
  const splitSum = roundMoney(splitEntered.reduce((sum, line) => sum + line.amount, 0));
  const splitRemaining = roundMoney(Math.max(0, effectiveTotal - splitSum));
  const splitChange = splitResolved?.ok ? splitResolved.value.change : roundMoney(Math.max(0, splitSum - effectiveTotal));
  const needsAuthorization = discountPct > 0 && !discountApproved;

  // Credit pre-checks (server enforces the same rules; this gives feedback before submit).
  const clientCreditLimit = Number(registeredClient?.creditLimit) || 0;
  const clientBalance = Number(registeredClient?.currentBalance) || 0;
  const creditNoLimit = !!registeredClient && clientCreditLimit <= 0;
  const creditOverLimit =
    !!registeredClient
    && clientCreditLimit > 0
    && clientBalance + effectiveTotal > clientCreditLimit + 0.01;
  const creditTermsDays = Math.trunc(Number(registeredClient?.paymentTermsDays) || 0);
  const creditDueDate = (() => {
    const due = new Date();
    due.setDate(due.getDate() + creditTermsDays);
    return due.toLocaleDateString(locale);
  })();

  const creditBlocked =
    paymentMethod === 'credit' && (!registeredClientId || creditNoLimit || creditOverLimit);
  const isValid =
    !needsAuthorization &&
    !creditBlocked &&
    (paymentMethod === 'cash'
      ? paidCents >= dueCents
      : paymentMethod === 'mixed'
        ? splitResolved?.ok === true
        : paymentMethod === 'credit'
          ? effectiveTotal > 0 && !!registeredClientId
          : effectiveTotal > 0);

  const splitReason: SplitPaymentFailure | null =
    paymentMethod === 'mixed' && splitResolved?.ok === false ? splitResolved.reason : null;
  const splitReasonText = splitReason === 'nonCash'
    ? t.checkoutUi.splitNonCashOver
    : splitReason === 'change'
      ? t.checkoutUi.splitChangeOverCash
      : splitReason === 'short'
        ? t.checkoutUi.splitShort
        : splitReason === 'lines' || splitReason === 'method'
          ? t.checkoutUi.splitNeedLines
          : null;
  const showSplitReason = !!splitReasonText && splitLines.some((line) => line.amount.trim() !== '');

  const normalizedCustomerNif = normalizeCustomerNif(customerNif);
  const previewInvoiceType = resolveSaleInvoiceType({
    customerNif: normalizedCustomerNif || undefined,
    paymentMethod,
    total: effectiveTotal,
  });

  const handleComplete = async () => {
    if (saleInFlightRef.current || submitting) return;
    if (paymentMethod === 'mixed' && !splitResolved?.ok) return;
    saleInFlightRef.current = true;
    setSubmitting(true);
    setSubmitError(null);
    try {
      await onCompleteSale(
        paymentMethod,
        paymentMethod === 'mixed' && splitResolved?.ok ? splitResolved.value.amountPaid : paidAmount,
        normalizedCustomerNif || undefined,
        customerName || undefined,
        appliedPct,
        paymentMethod === 'credit' ? registeredClientId : undefined,
        checkoutRequestIdRef.current || undefined,
        paymentMethod === 'mixed' && splitResolved?.ok ? splitResolved.value.payments : undefined,
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setSubmitError(msg);
      throw err;
    } finally {
      saleInFlightRef.current = false;
      setSubmitting(false);
    }
  };

  const handleOpenChange = (nextOpen: boolean) => {
    if (!nextOpen && (submitting || saleInFlightRef.current)) return;
    onOpenChange(nextOpen);
  };

  const updateSplitLine = (id: string, patch: Partial<SplitLine>) => {
    setSplitLines((prev) => prev.map((line) => (line.id === id ? { ...line, ...patch } : line)));
  };

  const addSplitLine = () => {
    splitSeq.current += 1;
    const used = new Set(splitLines.map((line) => line.method));
    const method: SplitMethod = (['cash', 'card', 'transfer'] as const).find((m) => !used.has(m)) || 'cash';
    setSplitLines((prev) => [...prev, { id: String(splitSeq.current), method, amount: '' }]);
  };

  const fillSplitRest = (id: string) => {
    const others = splitLines.reduce(
      (sum, line) => (line.id === id ? sum : sum + parseTender(line.amount)),
      0,
    );
    const rest = roundMoney(Math.max(0, effectiveTotal - others));
    updateSplitLine(id, { amount: rest.toFixed(2) });
  };

  const quickAmounts = [
    Math.ceil(effectiveTotal / 100) * 100,
    Math.ceil(effectiveTotal / 500) * 500,
    Math.ceil(effectiveTotal / 1000) * 1000,
    Math.ceil(effectiveTotal / 5000) * 5000,
  ].filter((v, i, a) => a.indexOf(v) === i && v + 0.001 >= effectiveTotal).slice(0, 4);

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent className={cn(
        'flex max-h-[min(92dvh,900px)] flex-col gap-0 overflow-hidden p-0',
        paymentMethod === 'mixed' ? 'max-w-lg' : 'max-w-md',
      )}>
        <DialogHeader className="shrink-0 border-b px-6 py-4">
          <DialogTitle>{t.checkoutUi.title}</DialogTitle>
        </DialogHeader>

        <div className="min-h-0 flex-1 space-y-6 overflow-y-auto px-6 py-4">
          {/* Order Summary */}
          <div className="bg-muted/50 rounded-lg p-4 space-y-2">
            <div className="flex justify-between text-sm">
              <span>{t.checkoutUi.itemsCount.replace('{count}', String(items.length))}</span>
              <span>{t.checkoutUi.unitsCount.replace('{count}', String(items.reduce((sum, i) => sum + i.quantity, 0)))}</span>
            </div>
            <div className="flex justify-between text-sm">
              <span>{t.pos.tax}</span>
              <span>{effectiveTax.toLocaleString(locale)} Kz</span>
            </div>
            {appliedPct > 0 && (
              <div className="flex justify-between text-sm text-green-600 font-medium">
                <span>{t.checkoutUi.discountLine.replace('{pct}', String(appliedPct))}</span>
                <span>-{discountAmount.toLocaleString(locale)} Kz</span>
              </div>
            )}
            <Separator />
            <div className="flex justify-between text-xl font-bold">
              <span>{t.common.total}</span>
              <span className="text-primary">{effectiveTotal.toLocaleString(locale)} Kz</span>
            </div>
            <div className="flex items-center justify-between gap-2 pt-1">
              <span className="text-xs text-muted-foreground">{t.checkoutUi.documentType}</span>
              <Badge variant="outline">
                {fiscalInvoiceTypeLabel(previewInvoiceType, t.posUi)}
              </Badge>
            </div>
            <p className="text-[11px] text-muted-foreground leading-snug">
              {t.checkoutUi.documentTypeHint.replace('{max}', fsMaxAmount().toLocaleString(locale))}
            </p>
          </div>

          {/* Payment Method */}
          <div className="space-y-3">
            <Label>{t.checkoutUi.paymentForm}</Label>
            <RadioGroup
              value={paymentMethod}
              onValueChange={(v) => handlePaymentMethodChange(v as Sale['paymentMethod'])}
              className="grid grid-cols-2 gap-2"
            >
              <div>
                <RadioGroupItem value="cash" id="cash" className="peer sr-only" />
                <Label
                  htmlFor="cash"
                  className="flex flex-col items-center justify-center rounded-lg border-2 border-muted bg-popover p-4 hover:bg-accent hover:text-accent-foreground peer-data-[state=checked]:border-primary cursor-pointer"
                >
                  <Banknote className="mb-2 h-6 w-6" />
                  <span className="text-sm">{t.pos.cash}</span>
                </Label>
              </div>
              <div>
                <RadioGroupItem value="card" id="card" className="peer sr-only" />
                <Label
                  htmlFor="card"
                  className="flex flex-col items-center justify-center rounded-lg border-2 border-muted bg-popover p-4 hover:bg-accent hover:text-accent-foreground peer-data-[state=checked]:border-primary cursor-pointer"
                >
                  <CreditCard className="mb-2 h-6 w-6" />
                  <span className="text-sm">{t.pos.card}</span>
                </Label>
              </div>
              <div>
                <RadioGroupItem value="transfer" id="transfer" className="peer sr-only" />
                <Label
                  htmlFor="transfer"
                  className="flex flex-col items-center justify-center rounded-lg border-2 border-muted bg-popover p-4 hover:bg-accent hover:text-accent-foreground peer-data-[state=checked]:border-primary cursor-pointer"
                >
                  <ArrowRightLeft className="mb-2 h-6 w-6" />
                  <span className="text-sm">{t.pos.transfer}</span>
                </Label>
              </div>
              <div>
                <RadioGroupItem
                  value="credit"
                  id="credit"
                  className="peer sr-only"
                  disabled={!registeredClientId}
                />
                <Label
                  htmlFor="credit"
                  className={cn(
                    'flex flex-col items-center justify-center rounded-lg border-2 border-muted bg-popover p-4 hover:bg-accent hover:text-accent-foreground peer-data-[state=checked]:border-primary',
                    registeredClientId ? 'cursor-pointer' : 'cursor-not-allowed opacity-50',
                  )}
                >
                  <FileText className="mb-2 h-6 w-6" />
                  <span className="text-sm text-center">{t.pos.credit}</span>
                </Label>
              </div>
              <div className="col-span-2">
                <RadioGroupItem value="mixed" id="mixed" className="peer sr-only" />
                <Label
                  htmlFor="mixed"
                  className="flex flex-row items-center justify-center gap-2 rounded-lg border-2 border-muted bg-popover p-3 hover:bg-accent hover:text-accent-foreground peer-data-[state=checked]:border-primary cursor-pointer"
                >
                  <Split className="h-5 w-5" />
                  <span className="text-sm">{t.checkoutUi.splitPayment}</span>
                </Label>
              </div>
            </RadioGroup>
            {!registeredClientId && (
              <p className="text-xs text-muted-foreground">{t.checkoutUi.creditRequiresClient}</p>
            )}
            {paymentMethod === 'credit' && registeredClientId && creditNoLimit && (
              <p className="text-xs text-destructive">{t.checkoutUi.creditNoLimit}</p>
            )}
            {paymentMethod === 'credit' && registeredClientId && creditOverLimit && (
              <p className="text-xs text-destructive">
                {t.checkoutUi.creditOverLimit
                  .replace('{balance}', clientBalance.toLocaleString(locale))
                  .replace('{limit}', clientCreditLimit.toLocaleString(locale))}
              </p>
            )}
            {paymentMethod === 'credit' && registeredClientId && !creditNoLimit && !creditOverLimit && (
              <p className="text-xs text-muted-foreground">
                {t.checkoutUi.creditHint}
                {' '}
                {t.checkoutUi.creditDueOn.replace('{date}', creditDueDate)}
              </p>
            )}
          </div>

          {/* Discount (admin authorized) */}
          <div className="space-y-2">
            <Label className="flex items-center gap-1.5">
              <Percent className="w-4 h-4" />
              {t.checkoutUi.discountLabel}
            </Label>
            <div className="flex gap-2 items-center">
              <Input
                type="text"
                inputMode="decimal"
                autoComplete="off"
                value={discountInput}
                onChange={(e) => handleDiscountChange(e.target.value)}
                className="h-10 w-28 text-center"
                placeholder="0"
              />
              <span className="text-sm text-muted-foreground">%</span>
              {discountApproved && appliedPct > 0 && (
                <Badge variant="secondary" className="ml-auto gap-1">
                  <ShieldCheck className="w-3.5 h-3.5 text-green-600" />
                  {approverName
                    ? t.checkoutUi.discountApprovedBy.replace('{name}', approverName)
                    : t.checkoutUi.discountApproved}
                </Badge>
              )}
            </div>
            {needsAuthorization && (
              <div className="rounded-lg border border-amber-500/40 bg-amber-500/5 p-3 space-y-2">
                <p className="text-xs text-muted-foreground flex items-center gap-1.5">
                  <Lock className="w-3.5 h-3.5" />
                  {t.checkoutUi.discountAuthHint}
                </p>
                <Input
                  type="text"
                  autoComplete="username"
                  value={supervisorIdentifier}
                  onChange={(e) => setSupervisorIdentifier(e.target.value)}
                  className="h-10"
                  placeholder={t.checkoutUi.discountUserPlaceholder}
                />
                <div className="flex gap-2">
                  <Input
                    type="password"
                    autoComplete="off"
                    value={supervisorPassword}
                    onChange={(e) => setSupervisorPassword(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        void handleAuthorizeDiscount();
                      }
                    }}
                    className="h-10 flex-1"
                    placeholder={t.checkoutUi.discountPasswordPlaceholder}
                  />
                  <Button
                    type="button"
                    variant="secondary"
                    className="h-10 shrink-0"
                    disabled={verifying || discountPct <= 0}
                    onClick={() => void handleAuthorizeDiscount()}
                  >
                    {verifying ? t.checkoutUi.discountVerifying : t.checkoutUi.discountAuthorize}
                  </Button>
                </div>
              </div>
            )}
          </div>

          {/* Amount Paid (for cash) */}
          {paymentMethod === 'cash' && (
            <div className="space-y-3">
              <Label>{t.checkoutUi.amountReceived}</Label>
              <Input
                type="text"
                inputMode="decimal"
                autoComplete="off"
                value={amountPaid}
                onChange={(e) => setAmountPaid(e.target.value)}
                className="text-xl h-14 text-center font-bold"
                placeholder="0"
              />
              <div className="flex gap-2">
                {quickAmounts.map(amount => (
                  <Button
                    key={amount}
                    variant="outline"
                    size="sm"
                    className="flex-1"
                    onClick={() => setAmountPaid(amount.toString())}
                  >
                    {amount.toLocaleString(locale)}
                  </Button>
                ))}
              </div>
              {change > 0 && (
                <div className="bg-green-500/10 text-green-600 rounded-lg p-3 text-center">
                  <span className="text-sm">{t.checkoutUi.change}: </span>
                  <span className="text-xl font-bold">{change.toLocaleString(locale)} Kz</span>
                </div>
              )}
            </div>
          )}

          {paymentMethod === 'mixed' && (
            <div className="space-y-3">
              <div>
                <Label>{t.checkoutUi.splitPayment}</Label>
                <p className="text-xs text-muted-foreground">{t.checkoutUi.splitPaymentHint}</p>
              </div>
              <div className="space-y-2">
                {splitLines.map((line) => (
                  <div key={line.id} className="flex items-center gap-2">
                    <Select
                      value={line.method}
                      onValueChange={(value) => updateSplitLine(line.id, { method: value as SplitMethod })}
                    >
                      <SelectTrigger className="h-10 w-[8.5rem] shrink-0">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="cash">{t.pos.cash}</SelectItem>
                        <SelectItem value="card">{t.pos.card}</SelectItem>
                        <SelectItem value="transfer">{t.pos.transfer}</SelectItem>
                      </SelectContent>
                    </Select>
                    <Input
                      type="text"
                      inputMode="decimal"
                      autoComplete="off"
                      value={line.amount}
                      onChange={(e) => updateSplitLine(line.id, { amount: e.target.value })}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') {
                          e.preventDefault();
                          e.stopPropagation();
                        }
                      }}
                      className="h-10 text-center font-semibold"
                      placeholder="0"
                    />
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      className="h-10 shrink-0"
                      onClick={() => fillSplitRest(line.id)}
                    >
                      {t.checkoutUi.splitRest}
                    </Button>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      className="h-10 w-10 shrink-0"
                      disabled={splitLines.length <= 2}
                      aria-label={t.checkoutUi.splitRemove}
                      onClick={() => setSplitLines((prev) => prev.filter((row) => row.id !== line.id))}
                    >
                      <X className="h-4 w-4" />
                    </Button>
                  </div>
                ))}
              </div>
              <Button type="button" variant="outline" size="sm" className="w-full" onClick={addSplitLine}>
                <Plus className="mr-2 h-4 w-4" />
                {t.checkoutUi.splitAdd}
              </Button>
              {splitRemaining > 0 ? (
                <div className="rounded-lg bg-amber-500/10 p-3 text-center text-amber-700">
                  <span className="text-sm">{t.checkoutUi.splitRemaining}: </span>
                  <span className="text-xl font-bold">{splitRemaining.toLocaleString(locale)} Kz</span>
                </div>
              ) : splitChange > 0 ? (
                <div className="rounded-lg bg-green-500/10 p-3 text-center text-green-600">
                  <span className="text-sm">{t.checkoutUi.change}: </span>
                  <span className="text-xl font-bold">{splitChange.toLocaleString(locale)} Kz</span>
                </div>
              ) : (
                <div className="rounded-lg bg-green-500/10 p-3 text-center text-sm font-medium text-green-600">
                  {t.checkoutUi.splitCovered}
                </div>
              )}
              {showSplitReason && (
                <p className="text-xs text-destructive">{splitReasonText}</p>
              )}
            </div>
          )}

          {/* Customer Info (optional) */}
          <div className="space-y-3">
            <Label className="text-muted-foreground">{t.checkoutUi.customerInfoOptional}</Label>
            <div className="grid grid-cols-2 gap-2">
              <Input
                placeholder={t.checkoutUi.nif}
                value={customerNif}
                onChange={(e) => setCustomerNif(e.target.value)}
              />
              <Input
                placeholder={t.checkoutUi.name}
                value={customerName}
                onChange={(e) => setCustomerName(e.target.value)}
              />
            </div>
          </div>
        </div>

        <div className="shrink-0 border-t bg-background px-6 py-4 space-y-3">
          {submitError && (
            <div className="rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive">
              {submitError}
            </div>
          )}
          <Button
            type="button"
            className="h-14 w-full text-lg"
            size="lg"
            onClick={() => void handleComplete().catch(() => undefined)}
            disabled={!isValid || submitting}
            aria-busy={submitting}
          >
            {submitting ? (
              <Loader2 className="mr-2 h-5 w-5 animate-spin" />
            ) : (
              <Check className="mr-2 h-5 w-5" />
            )}
            {submitting ? t.checkoutUi.processingPayment : t.checkoutUi.confirmPayment}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
