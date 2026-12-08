import { useState, useCallback, useRef, useMemo, useEffect, useDeferredValue } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { useCart, useSales, useAuth, useClients, isUuid } from '@/hooks/useERP';
import { useCreditNotes } from '@/hooks/useFiscalDocuments';
import { effectiveUnitPrice, clientPricing, normalizePriceLevel } from '@/lib/pricing';
import { userHasPermission } from '@/lib/permissions';
import { getCompanySettings } from '@/lib/companySettings';
import {
  printPosThermalReceipts,
  hydratePrinterConfigFromDisk,
} from '@/lib/thermalPrinter';
import { recordSalePrint } from '@/lib/recordPrintAudit';
import { isOfflineSaleStub, offlineSalePrintWarning } from '@/lib/saleOfflineGuard';
import { isFiscalHashMissingError } from '@/lib/saleFiscalHash';
import { usePosProducts } from '@/hooks/usePosProducts';
import { usePosCaixa } from '@/hooks/usePosCaixa';
import { processSalePayment, getExpenses } from '@/lib/accountingStorage';
import type { Expense } from '@/types/accounting';
import { useBarcodeScanner } from '@/hooks/useBarcodeScanner';
import { useKeyboardShortcuts, KeyboardShortcut } from '@/hooks/useKeyboardShortcuts';
import { Sale, Product } from '@/types/erp';
import { Input } from '@/components/ui/input';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import {
  Command, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList,
} from '@/components/ui/command';
import { Label } from '@/components/ui/label';
import { PosProductSearchList } from '@/components/pos/PosProductSearchList';
import { findPosProductByCode, filterPosProductsBySearch } from '@/lib/posProductSearch';
import { Cart } from '@/components/pos/Cart';
import { CheckoutDialog } from '@/components/pos/CheckoutDialog';
import { ReceiptDialog } from '@/components/pos/ReceiptDialog';
import { PrinterSettingsDialog } from '@/components/pos/PrinterSettingsDialog';
import { BranchSelector } from '@/components/BranchSelector';
import { Search, ScanBarcode, Keyboard, ShoppingCart, FileText, Check, ChevronsUpDown, Wallet } from 'lucide-react';
import { PosEndOfDayReportDialog } from '@/components/pos/PosEndOfDayReportDialog';
import { PosOpenCaixaDialog } from '@/components/pos/PosOpenCaixaDialog';
import { PosPayExpenseDialog } from '@/components/pos/PosPayExpenseDialog';
import { PosShiftInvoicesPanel } from '@/components/pos/PosShiftInvoicesPanel';
import { PosUpdateMenu } from '@/components/pos/PosUpdateMenu';
import { TillCityUiBanner } from '@/components/pos/TillCityUiBanner';
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs';
import {
  selectPosShiftInvoices,
  todayLocalDate,
  recoveredShiftOpenedAt,
  shiftBusinessDate,
  isPriorDayOpenCaixaSession,
  cashKeptFromSale,
  normalizePosPaymentMethod,
} from '@/lib/posShiftSales';
import {
  appendShiftIssue,
  clearSaleIssueKind,
} from '@/lib/posShiftSaleIssues';
import { toast } from 'sonner';
import { useTranslation } from '@/i18n';
import { isCityLedgerOfflineError, isBranchCaixaGlMissingError, branchCaixaGlMissingText } from '@/lib/api/config';
import { readNexorPosNewSaleFlag, NEXOR_POS_NEW_SALE_NAV_STATE } from '@/lib/nexorPosNewSale';
import { CREDIT_NOTES_CHANGED_EVENT } from '@/lib/storage';
import { NEXOR_TOOLBAR } from '@/lib/nexorToolbarEvents';
import { branchIdsEquivalent } from '@/lib/branchAccess';

const POS_QTY_MAX = 100000;

function parsePosQuantity(raw: string): { qty: number } | { error: 'too-large' } {
  const parsedQty = parseFloat(String(raw ?? '').trim().replace(',', '.'));
  if (!Number.isFinite(parsedQty) || parsedQty <= 0) return { qty: 1 };
  const qty = Math.round((parsedQty + Number.EPSILON) * 1000) / 1000;
  if (qty <= 0) return { qty: 1 };
  if (qty > POS_QTY_MAX) return { error: 'too-large' };
  return { qty };
}

export default function POS() {
  const location = useLocation();
  const navigate = useNavigate();
  const { products = [], loading: productsLoading, refreshProducts, applySoldQuantities, currentBranch, branchId } = usePosProducts();
  const { user } = useAuth();
  const { t } = useTranslation();
  const cart = useCart();
  const {
    caixa,
    session: caixaSession,
    loading: caixaLoading,
    openSession: openCaixaSessionForBranch,
    closeSession: closeCaixaSessionForBranch,
    recordCashSale,
    recordCashRefund,
    recordCashExpense,
    refresh: refreshCaixa,
    adoptOpenedAt,
  } = usePosCaixa(branchId, currentBranch?.name || branchId);
  const [clockDay, setClockDay] = useState(todayLocalDate);
  const today = clockDay;
  const salesDay = shiftBusinessDate(caixaSession, today);
  const salesDateFrom = salesDay <= today ? salesDay : today;
  const salesDateTo = salesDay <= today ? today : salesDay;
  const { completeSale, sales, refreshSales } = useSales(branchId, {
    deferInitialLoad: true,
    light: true,
    dateFrom: salesDateFrom,
    dateTo: salesDateTo,
    limit: 5000,
  });
  const { creditNotes, refreshCreditNotes } = useCreditNotes(branchId, true);
  const { clients, refreshClients } = useClients(true);

  // Only admins/managers (anyone with `pos_price_change`) may pick the price tier.
  // Cashiers always get the admin-chosen default (or the selected client's level).
  const canChoosePrice = !!user && userHasPermission(user.role, user.permissionOverrides, 'pos_price_change');
  const canPayExpense = !!user && userHasPermission(user.role, user.permissionOverrides, 'expense_create');
  const canApproveExpense = !!user && userHasPermission(user.role, user.permissionOverrides, 'expense_approve');
  const expenseNeedsApproval = !!user && user.role === 'cashier' && !canApproveExpense;

  const [priceLevel, setPriceLevel] = useState(() =>
    normalizePriceLevel(getCompanySettings().posDefaultPriceLevel ?? 1),
  );
  // Set when a manager picks a tier. Cleared on a new sale or a branch change so
  // a later client/branch default can apply. Background refreshes must not clear it.
  const manualPriceLevelRef = useRef(false);
  const seenPosBranchIdRef = useRef<string | null>(null);
  const seenClientIdRef = useRef<string | null>(null);
  const clientPriceAppliedRef = useRef('');
  // Company-wide fallback level, used only for walk-in sales at a branch that has no
  // explicit price level configured. A branch's own level overrides this.
  const [companyDefaultLevel, setCompanyDefaultLevel] = useState(() =>
    normalizePriceLevel(getCompanySettings().posDefaultPriceLevel ?? 1),
  );
  const [selectedClientId, setSelectedClientId] = useState<string>('');
  const [clientPickerOpen, setClientPickerOpen] = useState(false);
  const selectedClient = useMemo(
    () => clients.find((c) => c.id === selectedClientId) ?? null,
    [clients, selectedClientId],
  );
  const adjustmentPct = clientPricing(selectedClient).adjustmentPct;

  // Company-wide default price level is hydrated by AppLayout; listen for updates only.
  useEffect(() => {
    const syncFromCache = () => {
      const level = normalizePriceLevel(getCompanySettings().posDefaultPriceLevel ?? 1);
      setCompanyDefaultLevel(level);
    };
    syncFromCache();
    window.addEventListener('company-settings-updated', syncFromCache);
    return () => window.removeEventListener('company-settings-updated', syncFromCache);
  }, []);

  // Restore thermal printer from Electron userData when this window's localStorage is empty.
  useEffect(() => {
    void hydratePrinterConfigFromDisk();
  }, []);

  // Effective ex-VAT unit price for the active price level + client % adjustment.
  const priceFor = useCallback(
    (product: Product) => effectiveUnitPrice(product, priceLevel, adjustmentPct),
    [priceLevel, adjustmentPct],
  );

  // Cart stores a product clone whose `price` is already the effective selling price.
  const toPricedProduct = useCallback(
    (product: Product): Product => ({ ...product, price: priceFor(product) }),
    [priceFor],
  );

  const searchListProducts = useMemo(
    () => products.map((product) => toPricedProduct(product)),
    [products, toPricedProduct],
  );

  const branchDefaultPriceLevel = useCallback(() => {
    if (currentBranch) {
      return normalizePriceLevel(currentBranch.priceLevel ?? companyDefaultLevel);
    }
    return companyDefaultLevel;
  }, [currentBranch, companyDefaultLevel]);

  const restoreWalkInPricing = useCallback(() => {
    manualPriceLevelRef.current = false;
    setSelectedClientId('');
    setPriceLevel(branchDefaultPriceLevel());
  }, [branchDefaultPriceLevel]);

  // Reprice existing cart lines when the price level or client adjustment changes.
  useEffect(() => {
    for (const item of cart.items) {
      const original = products.find((p) => p.id === item.product.id);
      if (!original) continue;
      const next = priceFor(original);
      if (next !== item.product.price) cart.repriceItem(item.product.id, next);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [priceLevel, adjustmentPct]);

  const [searchTerm, setSearchTerm] = useState('');
  const [pendingQty, setPendingQty] = useState('1');
  const [searchHighlightIndex, setSearchHighlightIndex] = useState(-1);
  const [selectedCartProductId, setSelectedCartProductId] = useState<string | null>(null);
  const [focusCartQtyProductId, setFocusCartQtyProductId] = useState<string | null>(null);
  const [checkoutOpen, setCheckoutOpen] = useState(false);
  const [completingSale, setCompletingSale] = useState(false);
  const completingSaleRef = useRef(false);
  const [receiptOpen, setReceiptOpen] = useState(false);
  const [printerSettingsOpen, setPrinterSettingsOpen] = useState(false);
  const [lastSale, setLastSale] = useState<Sale | null>(null);
  const [lastScannedBarcode, setLastScannedBarcode] = useState<string | null>(null);
  const [endOfDayOpen, setEndOfDayOpen] = useState(false);
  const [payExpenseOpen, setPayExpenseOpen] = useState(false);
  const [posMainTab, setPosMainTab] = useState<'cart' | 'invoices'>('cart');
  const [shiftIssuesVersion, setShiftIssuesVersion] = useState(0);
  const [shiftExpenses, setShiftExpenses] = useState<Expense[]>([]);
  const bumpShiftIssues = useCallback(() => setShiftIssuesVersion((v) => v + 1), []);
  const [openingCaixa, setOpeningCaixa] = useState(false);

  // Drop the previous branch's cart the first time the resolved POS branch id
  // actually changes. The first id we see is the till coming online, not a switch.
  // Price level follows branch id or client select/clear — not a product refresh.
  useEffect(() => {
    const nextBranchId = String(branchId || currentBranch?.id || '').trim();
    const nextClientId = selectedClientId || '';

    if (nextBranchId) {
      const prevBranchId = seenPosBranchIdRef.current;
      const firstBranch = prevBranchId == null;
      const branchChanged = !firstBranch && !branchIdsEquivalent(prevBranchId, nextBranchId);
      if (firstBranch || branchChanged) {
        seenPosBranchIdRef.current = nextBranchId;
        if (branchChanged) {
          seenClientIdRef.current = '';
          clientPriceAppliedRef.current = '';
          manualPriceLevelRef.current = false;
          cart.clearCart();
          setSelectedClientId('');
          setSearchTerm('');
          setSearchHighlightIndex(-1);
          setPendingQty('1');
          setSelectedCartProductId(null);
          setFocusCartQtyProductId(null);
          setCheckoutOpen(false);
          setPriceLevel(branchDefaultPriceLevel());
          return;
        }
        if (!manualPriceLevelRef.current && !nextClientId) {
          setPriceLevel(branchDefaultPriceLevel());
        }
      }
    }

    if (seenClientIdRef.current === null) {
      seenClientIdRef.current = nextClientId;
    }

    if (seenClientIdRef.current !== nextClientId) {
      seenClientIdRef.current = nextClientId;
      clientPriceAppliedRef.current = '';
      if (!nextClientId) {
        manualPriceLevelRef.current = false;
        setPriceLevel(branchDefaultPriceLevel());
        return;
      }
      if (selectedClient) {
        clientPriceAppliedRef.current = nextClientId;
        setPriceLevel(normalizePriceLevel(selectedClient.defaultPriceLevel ?? 1));
      }
      return;
    }

    // Client row arrived after the id was chosen. A manual tier picked in
    // between is left alone; a refresh of the same client must not reapply.
    if (
      nextClientId
      && selectedClient
      && clientPriceAppliedRef.current !== nextClientId
      && !manualPriceLevelRef.current
    ) {
      clientPriceAppliedRef.current = nextClientId;
      setPriceLevel(normalizePriceLevel(selectedClient.defaultPriceLevel ?? 1));
    }
  }, [
    branchId,
    currentBranch?.id,
    selectedClientId,
    selectedClient,
    branchDefaultPriceLevel,
    cart.clearCart,
  ]);
  const shiftInvoiceCount = useMemo(
    () => selectPosShiftInvoices(sales, user, caixaSession, salesDay).rows.length,
    [sales, user, caixaSession, salesDay],
  );

  const recordShiftIssue = useCallback(
    (issue: Parameters<typeof appendShiftIssue>[2]) => {
      if (!currentBranch?.id || !caixaSession?.id) return;
      appendShiftIssue(currentBranch.id, caixaSession.id, issue);
      bumpShiftIssues();
    },
    [currentBranch?.id, caixaSession?.id, bumpShiftIssues],
  );
  const caixaOpen = !!caixaSession;
  const mustClosePriorDay = isPriorDayOpenCaixaSession(caixaSession, today);
  const canSellOnOpenShift = caixaOpen && !mustClosePriorDay;
  const endOfDayForcedOpen = endOfDayOpen || mustClosePriorDay;

  useEffect(() => {
    const tick = () => setClockDay(todayLocalDate());
    const id = window.setInterval(tick, 30_000);
    const onFocus = () => tick();
    window.addEventListener('focus', onFocus);
    document.addEventListener('visibilitychange', onFocus);
    return () => {
      window.clearInterval(id);
      window.removeEventListener('focus', onFocus);
      document.removeEventListener('visibilitychange', onFocus);
    };
  }, []);

  useEffect(() => {
    if (!mustClosePriorDay) return;
    setCheckoutOpen(false);
    setPayExpenseOpen(false);
  }, [mustClosePriorDay]);

  // If the register was re-opened after an update, pull shift start back to the first
  // sale of the day so shift invoices / end-of-day include the morning work.
  useEffect(() => {
    if (!caixaSession || sales.length === 0) return;
    const fromCashier = user
      ? recoveredShiftOpenedAt(sales, user, caixaSession, salesDay)
      : caixaSession.openedAt;
    const fromBranch = recoveredShiftOpenedAt(sales, null, caixaSession, salesDay);
    const recovered =
      fromCashier && fromCashier !== caixaSession.openedAt ? fromCashier : fromBranch;
    if (!recovered || recovered === caixaSession.openedAt) return;
    const recoveredMs = new Date(recovered).getTime();
    const openedMs = new Date(caixaSession.openedAt).getTime();
    if (!Number.isFinite(recoveredMs) || recoveredMs >= openedMs) return;
    adoptOpenedAt(recovered);
  }, [caixaSession, user, sales, salesDay, adoptOpenedAt]);

  // Load today's sales as soon as the till branch is known (not only after caixa opens),
  // so Shift invoices is not empty while the dashboard already has the tickets.
  useEffect(() => {
    if (!branchId) return;
    void refreshSales({ force: true });
    if (!caixaOpen) return;
    void refreshCreditNotes(branchId);
    void refreshClients();
  }, [caixaOpen, branchId, salesDay, refreshSales, refreshCreditNotes, refreshClients]);

  useEffect(() => {
    if (posMainTab !== 'invoices' || !branchId) return;
    void refreshSales({ force: true });
    void import('@/lib/sync/offlineSales').then(async (m) => {
      await m.reconcilePendingSalesWithCity();
      await m.flushOfflineOutbox();
    }).catch(() => {});
  }, [posMainTab, branchId, refreshSales]);

  useEffect(() => {
    if (!clientPickerOpen) return;
    void refreshClients();
  }, [clientPickerOpen, refreshClients]);

  useEffect(() => {
    if (posMainTab !== 'cart' || checkoutOpen || receiptOpen) return;
    const handle = window.setTimeout(() => searchInputRef.current?.focus(), 80);
    return () => window.clearTimeout(handle);
  }, [posMainTab, checkoutOpen, receiptOpen]);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const qtyInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!caixaOpen || !currentBranch?.id) {
      setShiftExpenses([]);
      return;
    }
    let cancelled = false;
    void getExpenses(currentBranch.id).then((rows) => {
      if (!cancelled) setShiftExpenses(rows);
    });
    // When the end-of-day dialog opens, pull the latest sales and credit notes from the
    // server so items created on another PC (e.g. a credit note issued elsewhere) are
    // reflected in this register's close.
    if (endOfDayOpen) {
      void refreshSales({ force: true });
      void refreshCreditNotes(currentBranch.id);
      void getExpenses(currentBranch.id).then((rows) => {
        if (!cancelled) setShiftExpenses(rows);
      });
      // Sync expense totals for the drawer math — do not block the close button.
      void refreshCaixa({ silent: true, syncExpenses: true });
    }
    return () => {
      cancelled = true;
    };
  }, [caixaOpen, currentBranch?.id, endOfDayOpen, shiftIssuesVersion, refreshSales, refreshCreditNotes, refreshCaixa]);

  useEffect(() => {
    const onCreditNotesChanged = (event: Event) => {
      const detail = (event as CustomEvent<{ branchId?: string }>).detail;
      if (detail?.branchId && currentBranch?.id && !branchIdsEquivalent(detail.branchId, currentBranch.id)) {
        return;
      }
      void refreshCreditNotes(currentBranch?.id);
      void refreshCaixa();
    };
    const onCaixaRefund = (event: Event) => {
      const detail = (event as CustomEvent<{ branchId?: string; amount?: number }>).detail;
      if (detail?.branchId && currentBranch?.id && !branchIdsEquivalent(detail.branchId, currentBranch.id)) {
        return;
      }
      if (detail?.amount && detail.amount > 0) recordCashRefund(detail.amount);
      void refreshCaixa();
    };
    const onCaixaExpense = (event: Event) => {
      const detail = (event as CustomEvent<{ branchId?: string; caixaId?: string; amount?: number }>).detail;
      // Same branch is enough (like credit notes) — open register may be "Caixa Principal"
      // while the expense was paid from "Caixa - SOYO XX".
      if (detail?.branchId && currentBranch?.id && !branchIdsEquivalent(detail.branchId, currentBranch.id)) {
        return;
      }
      if (detail?.amount && detail.amount > 0) recordCashExpense(detail.amount);
      void refreshCaixa();
      if (currentBranch?.id) {
        void getExpenses(currentBranch.id).then(setShiftExpenses);
      }
    };
    const onExpensesChanged = () => {
      if (currentBranch?.id) {
        void getExpenses(currentBranch.id).then(setShiftExpenses);
      }
      void refreshCaixa();
    };
    window.addEventListener(CREDIT_NOTES_CHANGED_EVENT, onCreditNotesChanged);
    window.addEventListener('nexor:pos-caixa-refund', onCaixaRefund);
    window.addEventListener('nexor:pos-caixa-expense', onCaixaExpense);
    window.addEventListener('nexor:expenses-changed', onExpensesChanged);
    return () => {
      window.removeEventListener(CREDIT_NOTES_CHANGED_EVENT, onCreditNotesChanged);
      window.removeEventListener('nexor:pos-caixa-refund', onCaixaRefund);
      window.removeEventListener('nexor:pos-caixa-expense', onCaixaExpense);
      window.removeEventListener('nexor:expenses-changed', onExpensesChanged);
    };
  }, [currentBranch?.id, refreshCreditNotes, refreshCaixa, recordCashRefund, recordCashExpense]);

  // Catalog scan stays off the keystroke. Typing updates the box immediately.
  const deferredSearchTerm = useDeferredValue(searchTerm);
  const navigableSearchResults = useMemo(
    () => filterPosProductsBySearch(products, deferredSearchTerm),
    [products, deferredSearchTerm],
  );

  const highlightedProductId = navigableSearchResults[searchHighlightIndex]?.id ?? null;

  useEffect(() => {
    if (!deferredSearchTerm.trim() || navigableSearchResults.length === 0) {
      setSearchHighlightIndex(-1);
      return;
    }
    setSearchHighlightIndex(0);
  }, [deferredSearchTerm, navigableSearchResults.length]);

  const clearSearch = useCallback(() => {
    setSearchTerm('');
    setSearchHighlightIndex(-1);
  }, []);

  const focusQty = useCallback(() => {
    qtyInputRef.current?.focus();
    qtyInputRef.current?.select();
  }, []);

  const focusSearch = useCallback(() => {
    searchInputRef.current?.focus();
    searchInputRef.current?.select();
  }, []);

  const addProductToCart = useCallback(
    (product: Product) => {
      const priced = toPricedProduct(product);
      if (!(Number(priced.price) > 0)) {
        toast.error(t.posUi.zeroPriceBlocked, {
          description: `${product.name} · ${t.posUi.code}: ${product.sku || product.id}`,
        });
        return;
      }
      const parsed = parsePosQuantity(pendingQty);
      if ('error' in parsed) {
        toast.error(t.posUi.quantityTooLarge);
        return;
      }
      cart.addItem(priced, parsed.qty);
      setSelectedCartProductId(product.id);
      toast.success(t.posUi.itemAdded.replace('{name}', product.name));
      setPendingQty('1');
      // Search, not qty: the gun types into the focused field. Qty ate the scan.
      setTimeout(focusSearch, 0);
    },
    [cart, pendingQty, focusSearch, t.posUi, toPricedProduct],
  );

  const handleSearchSubmit = useCallback(() => {
    const term = searchTerm.trim();
    const product = (searchHighlightIndex >= 0 ? navigableSearchResults[searchHighlightIndex] : null)
      ?? (term ? findPosProductByCode(products, term) : null)
      ?? (navigableSearchResults[0] ?? null);

    if (!product) {
      if (term) {
        toast.error(t.posUi.productNotFound, {
          description: `${t.posUi.code}: ${term}`,
        });
      }
      return;
    }

    addProductToCart(product);
    clearSearch();
  }, [products, searchTerm, navigableSearchResults, searchHighlightIndex, addProductToCart, clearSearch, t.posUi]);

  const handleSearchKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLInputElement>) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        handleSearchSubmit();
        return;
      }
      // Tab (forward) loops back to the qty box to start the next product.
      if (e.key === 'Tab' && !e.shiftKey) {
        e.preventDefault();
        focusQty();
        return;
      }
      if (navigableSearchResults.length === 0) {
        // Nothing to navigate — Arrow Down jumps to the qty box.
        if (e.key === 'ArrowDown') {
          e.preventDefault();
          focusQty();
        }
        return;
      }

      if (e.key === 'ArrowDown') {
        e.preventDefault();
        setSearchHighlightIndex((prev) => {
          const start = prev < 0 ? -1 : prev;
          return Math.min(start + 1, navigableSearchResults.length - 1);
        });
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        setSearchHighlightIndex((prev) => {
          const start = prev < 0 ? navigableSearchResults.length : prev;
          return Math.max(start - 1, 0);
        });
      }
    },
    [handleSearchSubmit, navigableSearchResults, focusQty],
  );

  const handleSelectCartLine = useCallback((productId: string) => {
    setSelectedCartProductId(productId);
    setFocusCartQtyProductId(productId);
  }, []);

  const handleBarcodeScan = useCallback(
    (barcode: string, qtyOverride?: number) => {
      const code = String(barcode || '').trim();
      if (!code) return;
      const qtyWasScanTarget = document.activeElement === qtyInputRef.current;
      setSearchTerm('');
      if (qtyWasScanTarget) setPendingQty('1');
      const product = findPosProductByCode(products, code);
      if (product) {
        const priced = toPricedProduct(product);
        if (!(Number(priced.price) > 0)) {
          toast.error(t.posUi.zeroPriceBlocked, {
            description: `${product.name} · ${t.posUi.code}: ${code}`,
          });
          return;
        }
        // A wedge scan into the quantity box is the code itself, not a typed qty.
        const parsed = qtyOverride != null || qtyWasScanTarget
          ? { qty: qtyOverride ?? 1 }
          : parsePosQuantity(pendingQty);
        if ('error' in parsed) {
          toast.error(t.posUi.quantityTooLarge);
          return;
        }
        cart.addItem(priced, parsed.qty);
        setSelectedCartProductId(product.id);
        setFocusCartQtyProductId(product.id);
        setPendingQty('1');
        setLastScannedBarcode(code);
        toast.success(t.posUi.itemAdded.replace('{name}', product.name), {
          description: `${t.posUi.code}: ${code}`,
        });
        setTimeout(() => setLastScannedBarcode(null), 2000);
        setTimeout(focusSearch, 0);
        return;
      }
      const known = products.find((p) => {
        const barcodeValue = String(p.barcode || '').trim().toLowerCase();
        const skuValue = String(p.sku || '').trim().toLowerCase();
        const q = code.toLowerCase();
        return (barcodeValue && barcodeValue === q) || (skuValue && skuValue === q);
      });
      if (known && (Number(known.stock) || 0) <= 0) {
        toast.error(t.inventory.outOfStock, {
          description: `${known.name} · ${t.posUi.code}: ${code}`,
        });
        return;
      }
      toast.error(t.posUi.productNotFound, {
        description: `${t.posUi.code}: ${code}`,
      });
    },
    [products, cart, pendingQty, t.posUi, t.inventory.outOfStock, toPricedProduct, focusSearch],
  );

  useBarcodeScanner({
    onScan: handleBarcodeScan,
    maxDelay: 400,
    enabled: !checkoutOpen && !receiptOpen && !payExpenseOpen && !endOfDayForcedOpen && !clientPickerOpen && posMainTab === 'cart',
  });

  const handleCheckout = useCallback(() => {
    if (completingSaleRef.current || completingSale) return;
    if (!canSellOnOpenShift) {
      toast.error(
        mustClosePriorDay ? t.posUi.caixa.priorDayMustClose : t.posUi.caixa.requiredToSell,
        { description: mustClosePriorDay ? t.posUi.caixa.priorDayMustCloseDesc : t.posUi.caixa.openDesc },
      );
      return;
    }
    if (cart.items.length > 0) {
      const zeroPrice = cart.items.find((item) => !(Number(item.product.price) > 0));
      if (zeroPrice) {
        toast.error(t.posUi.zeroPriceLineBlocked, {
          description: `${zeroPrice.product.name} · ${t.posUi.code}: ${zeroPrice.product.sku || zeroPrice.product.id}`,
        });
        return;
      }
      setCheckoutOpen(true);
    } else {
      toast.info(t.posUi.emptyCart, { description: t.posUi.addProductsToCheckout });
    }
  }, [completingSale, canSellOnOpenShift, mustClosePriorDay, cart.items, t.posUi]);

  const handleClearCart = useCallback(() => {
    if (cart.items.length === 0) return;
    if (!window.confirm(t.posUi.confirmClearCart)) return;
    cart.clearCart();
    setSelectedCartProductId(null);
    setFocusCartQtyProductId(null);
    toast.info(t.posUi.cartCleared);
  }, [cart, t.posUi]);

  const beginNewSaleSession = useCallback(() => {
    cart.clearCart();
    setCheckoutOpen(false);
    setReceiptOpen(false);
    setLastSale(null);
    setSearchTerm('');
    setSearchHighlightIndex(-1);
    setSelectedCartProductId(null);
    setFocusCartQtyProductId(null);
    restoreWalkInPricing();
  }, [cart, restoreWalkInPricing]);

  useEffect(() => {
    if (!readNexorPosNewSaleFlag(location.state)) return;
    beginNewSaleSession();
    navigate(
      { pathname: location.pathname, search: location.search, hash: location.hash },
      { replace: true, state: {} },
    );
  }, [location.state, location.pathname, location.search, location.hash, navigate, beginNewSaleSession]);

  useEffect(() => {
    const onToolbarNewSale = () => beginNewSaleSession();
    const onCheckout = () => handleCheckout();
    const onVoid = () => handleClearCart();
    window.addEventListener('nexor:pos-new-sale', onToolbarNewSale);
    window.addEventListener(NEXOR_TOOLBAR.POS_CHECKOUT, onCheckout);
    window.addEventListener(NEXOR_TOOLBAR.POS_VOID, onVoid);
    return () => {
      window.removeEventListener('nexor:pos-new-sale', onToolbarNewSale);
      window.removeEventListener(NEXOR_TOOLBAR.POS_CHECKOUT, onCheckout);
      window.removeEventListener(NEXOR_TOOLBAR.POS_VOID, onVoid);
    };
  }, [beginNewSaleSession, handleCheckout, handleClearCart]);

  const handleEscape = useCallback(() => {
    if (searchTerm.trim()) clearSearch();
  }, [searchTerm, clearSearch]);

  const shortcuts: KeyboardShortcut[] = useMemo(
    () => [
      { key: 'F12', action: handleCheckout, description: t.posUi.checkoutShortcut },
      { key: 'Escape', action: handleEscape, description: t.posUi.escapeShortcut },
      { key: 'F2', action: focusSearch, description: t.posUi.searchProductShortcut },
      {
        key: '+',
        action: () => {
          const selected = selectedCartProductId
            ? cart.items.find((item) => item.product.id === selectedCartProductId)
            : undefined;
          const item = selected ?? cart.items[cart.items.length - 1];
          if (!item) return;
          cart.updateQuantity(
            item.product.id,
            Math.round((item.quantity + 1 + Number.EPSILON) * 1000) / 1000,
          );
        },
        description: t.posUi.increaseLastItem,
      },
      {
        key: '-',
        action: () => {
          const selected = selectedCartProductId
            ? cart.items.find((item) => item.product.id === selectedCartProductId)
            : undefined;
          const item = selected ?? cart.items[cart.items.length - 1];
          if (!item || item.quantity <= 1) return;
          cart.updateQuantity(
            item.product.id,
            Math.round((item.quantity - 1 + Number.EPSILON) * 1000) / 1000,
          );
        },
        description: t.posUi.decreaseLastItem,
      },
      {
        key: 'Delete',
        action: () => {
          const selected = selectedCartProductId
            ? cart.items.find((item) => item.product.id === selectedCartProductId)
            : undefined;
          const item = selected ?? cart.items[cart.items.length - 1];
          if (!item) return;
          cart.removeItem(item.product.id);
          if (item.product.id === selectedCartProductId) setSelectedCartProductId(null);
          toast.info(t.posUi.itemRemoved.replace('{name}', item.product.name));
        },
        description: t.posUi.removeLastItem,
      },
    ],
    [handleCheckout, handleEscape, focusSearch, cart, selectedCartProductId, t.posUi],
  );

  const posOverlayOpen =
    checkoutOpen
    || receiptOpen
    || completingSale
    || endOfDayForcedOpen
    || clientPickerOpen
    || payExpenseOpen
    || printerSettingsOpen
    || (!!branchId && !caixaLoading && !caixaOpen && !mustClosePriorDay);

  useKeyboardShortcuts({
    shortcuts,
    enabled: !posOverlayOpen,
  });

  const handleCompleteSale = async (
    paymentMethod: Sale['paymentMethod'],
    amountPaid: number,
    customerNif?: string,
    customerName?: string,
    discountPct = 0,
    clientId?: string,
    clientRequestId?: string,
    payments?: { method: string; amount: number }[],
  ) => {
    // Caixa has no branch picker — branch is auto from the user/PC. Prefer the
    // resolved POS branch; fall back to the user's assigned branchId if needed.
    const saleBranch =
      currentBranch
      || (branchId
        ? {
            id: branchId,
            name: branchId,
            code: branchId.slice(0, 8).toUpperCase(),
            address: '',
            phone: '',
            isMain: false,
            priceLevel: 1,
            createdAt: '',
          }
        : null);
    if (!saleBranch || !user) {
      throw new Error(
        !user
          ? t.posUi.checkoutSessionExpired
          : t.posUi.checkoutBranchMissing,
      );
    }
    if (!canSellOnOpenShift) {
      throw new Error(
        mustClosePriorDay ? t.posUi.caixa.priorDayMustClose : t.posUi.caixa.requiredToSell,
      );
    }
    if (completingSaleRef.current) return;
    completingSaleRef.current = true;
    setCompletingSale(true);

    try {
      const soldLines = cart.items.map((item) => ({
        product: item.product,
        quantity: item.quantity,
      }));

      const openSessionId = String(caixaSession?.id || '').trim();
      const openCaixaId = String(caixaSession?.caixaId || '').trim();
      // Local offline shifts use a session_* id until the city assigns a UUID.
      const saleCaixaSessionId = isUuid(openSessionId) ? openSessionId : undefined;
      const saleCaixaId = saleCaixaSessionId && isUuid(openCaixaId) ? openCaixaId : undefined;

      const sale = await completeSale(
        cart.items,
        saleBranch.code,
        saleBranch.id,
        user.id,
        paymentMethod,
        amountPaid,
        customerNif,
        customerName,
        discountPct,
        clientId,
        clientRequestId,
        saleCaixaId,
        saleCaixaSessionId,
        payments,
      );

      applySoldQuantities(soldLines);
      cart.clearCart();
      setSearchTerm('');
      setSelectedCartProductId(null);
      setFocusCartQtyProductId(null);
      restoreWalkInPricing();

      setLastSale(sale);
      setCheckoutOpen(false);
      // Show the receipt immediately — stock was already updated optimistically via
      // applySoldQuantities. Refreshing the product/sales lists is a slow LAN round-trip,
      // so do it in the background instead of blocking the print screen.
      setReceiptOpen(true);
      const offlineWarn = offlineSalePrintWarning(sale as unknown as Record<string, unknown>);
      if (offlineWarn || isOfflineSaleStub(sale as unknown as Record<string, unknown>)) {
        toast.warning(offlineWarn || 'Provisional offline receipt — official number after sync');
      }
      void refreshProducts();
      void refreshSales();

      // Record cash takings against the open shift for end-of-day reconciliation.
      // Tracked in memory so the open-caixa gate stays closed; also persisted to the
      // caixa ledger on a best-effort basis (no-op in SQLite desktop mode, where the
      // accounting store is reserved for the Express backend).
      const drawerCash = paymentMethod === 'cash' ? sale.total : cashKeptFromSale(sale);
      const opensDrawer = paymentMethod === 'cash'
        || (sale.payments || []).some(
          (part) => normalizePosPaymentMethod(part.method) === 'cash' && Number(part.amount) > 0,
        );
      if (paymentMethod === 'cash' || drawerCash > 0) {
        const postedCash = paymentMethod === 'cash' ? sale.total : drawerCash;
        recordCashSale(postedCash);
        void processSalePayment(
          saleBranch.id,
          sale.id,
          sale.invoiceNumber,
          postedCash,
          'cash',
          user.id,
          customerName,
        ).then((caixaResult) => {
          if (
            caixaResult.message
            && /nenhuma caixa|sessão de caixa não encontrada/i.test(caixaResult.message)
          ) {
            recordShiftIssue({
              kind: 'caixa',
              saleId: sale.id,
              invoiceNumber: sale.invoiceNumber,
              message: caixaResult.message,
            });
          } else if (saleBranch.id && caixaSession?.id) {
            clearSaleIssueKind(saleBranch.id, caixaSession.id, sale.id, 'caixa');
            bumpShiftIssues();
          }
        }).catch((caixaErr) => {
          console.warn('[POS] Failed to post sale to caixa:', caixaErr);
          recordShiftIssue({
            kind: 'caixa',
            saleId: sale.id,
            invoiceNumber: sale.invoiceNumber,
            message: caixaErr instanceof Error ? caixaErr.message : String(caixaErr),
          });
        });
      }

      // Print in the background so the receipt screen is not blocked by LAN + spooler.
      void (async () => {
        try {
          const printResult = await printPosThermalReceipts(sale, saleBranch, {
            openDrawer: opensDrawer,
          });
          if (printResult.success) {
            if (saleBranch.id && caixaSession?.id) {
              clearSaleIssueKind(saleBranch.id, caixaSession.id, sale.id, 'print');
              bumpShiftIssues();
            }
            void recordSalePrint(sale, { format: 'thermal', source: 'pos' });
            toast.success(t.receiptUi.autoPrintSuccess);
            return;
          }
          recordShiftIssue({
            kind: 'print',
            saleId: sale.id,
            invoiceNumber: sale.invoiceNumber,
            message: printResult.needsPrinterSetup
              ? t.receiptUi.printerSetupRequired
              : t.receiptUi.autoPrintError,
          });
          if (printResult.needsPrinterSetup) {
            setPrinterSettingsOpen(true);
            toast.error(t.receiptUi.printerSetupRequired, {
              description: t.receiptUi.printerSetupRequiredDesc,
            });
            return;
          }
          toast.error(t.receiptUi.autoPrintError);
        } catch (printError) {
          console.warn('[POS] Auto thermal print failed:', printError);
          const unsigned = isFiscalHashMissingError(printError);
          recordShiftIssue({
            kind: 'print',
            saleId: sale.id,
            invoiceNumber: sale.invoiceNumber,
            message: unsigned
              ? t.receiptUi.unsignedPrintBlocked
              : printError instanceof Error ? printError.message : t.receiptUi.autoPrintError,
          });
          toast.error(unsigned ? t.receiptUi.unsignedPrintBlocked : t.receiptUi.autoPrintError);
        }
      })();

      if (paymentMethod === 'cash') {
        toast.info(t.posUi.saleCompleted, {
          description: t.posUi.cashPaymentRecorded,
        });
      }
    } catch (error) {
      console.error('Failed to complete sale:', error);
      const detail = error instanceof Error ? error.message : String(error);
      const friendly = isBranchCaixaGlMissingError(detail)
        ? branchCaixaGlMissingText(t, currentBranch?.name)
        : /authentication required|não autenticad|unauthorized|401|invalid.*(token|session)|expired.*(token|session)|token.*expired|sess(ã|a)o.*expir/i.test(detail)
        ? t.posUi.checkoutAuthRequired
        : /stock insuficiente|chk_products_stock_nonneg/i.test(detail)
          ? t.documentFormUi.insufficientStockToCompleteSaleInvoice
          : /failed to fetch|timeout|econnrefused|network/i.test(detail)
            ? t.posUi.checkoutNetworkError
            : detail;
      recordShiftIssue({ kind: 'checkout', message: friendly });
      toast.error(t.posUi.completeSaleError, { description: friendly });
    } finally {
      completingSaleRef.current = false;
      setCompletingSale(false);
    }
  };

  const handleNewSale = () => {
    beginNewSaleSession();
  };

  const handleOpenCaixa = async (openingCash: number) => {
    if (!user) return;
    setOpeningCaixa(true);
    try {
      await openCaixaSessionForBranch(openingCash, user.name || user.username || 'POS');
      toast.success(t.posUi.caixa.openedToast, {
        description: `${t.posUi.caixa.openingCashLabel}: ${openingCash.toLocaleString('pt-AO')} Kz`,
      });
    } catch (err) {
      console.error('[POS] Failed to open caixa:', err);
      const detail = (err instanceof Error ? err.message : String(err || '')).trim();
      if (isCityLedgerOfflineError(err)) {
        toast.error(t.common.cityLedgerOffline);
      } else if (detail && err instanceof Error && err.name === 'CaixaOpenRejected') {
        toast.error(detail);
      } else {
        toast.error(t.posUi.caixa.openError, detail ? { description: detail } : undefined);
      }
    } finally {
      setOpeningCaixa(false);
    }
  };

  return (
    <div className="flex h-full min-h-0 flex-1 flex-col overflow-hidden">
      <TillCityUiBanner />
      {/* Top: cart list */}
      <div className="flex-1 min-h-0 flex flex-col bg-card border-b">
        <div className="px-3 py-1.5 border-b shrink-0 flex items-center justify-between gap-2">
          <Tabs
            value={posMainTab}
            onValueChange={(v) => setPosMainTab(v as 'cart' | 'invoices')}
            className="min-w-0"
          >
            <TabsList className="h-8">
              <TabsTrigger value="cart" className="text-xs px-3">
                {t.posUi.shoppingCartTitle}
              </TabsTrigger>
              <TabsTrigger value="invoices" className="text-xs px-3">
                {t.posUi.shiftInvoices.tab}
                {shiftInvoiceCount > 0 ? ` (${shiftInvoiceCount})` : ''}
              </TabsTrigger>
            </TabsList>
          </Tabs>
          {currentBranch?.name && (
            <span className="text-xs text-muted-foreground shrink-0">{currentBranch.name}</span>
          )}
        </div>
        <div className="flex-1 min-h-0 px-3 py-2 overflow-hidden">
          {posMainTab === 'invoices' ? (
            <PosShiftInvoicesPanel
              sales={sales}
              session={caixaSession}
              cashier={user}
              branch={currentBranch}
              issuesVersion={shiftIssuesVersion}
              onRefresh={refreshSales}
              onViewSale={(sale) => {
                setLastSale(sale);
                setReceiptOpen(true);
              }}
            />
          ) : productsLoading && products.length === 0 ? (
            <p className="text-sm text-muted-foreground py-4">{t.common.loading}</p>
          ) : !branchId ? (
            <p className="text-sm text-muted-foreground py-4">{t.posUi.selectBranchFirst}</p>
          ) : (
            <Cart
              layout="dock"
              items={cart.items}
              subtotal={cart.subtotal}
              taxAmount={cart.taxAmount}
              total={cart.total}
              selectedCartProductId={selectedCartProductId}
              focusCartQtyProductId={focusCartQtyProductId}
              onFocusCartQtyHandled={() => setFocusCartQtyProductId(null)}
              onSelectCartLine={handleSelectCartLine}
              onUpdateQuantity={cart.updateQuantity}
              onRemoveItem={(productId) => {
                cart.removeItem(productId);
                if (productId === selectedCartProductId) {
                  setSelectedCartProductId(null);
                }
              }}
              onCheckout={handleCheckout}
              checkoutDisabled={checkoutOpen || completingSale}
            />
          )}
        </div>
      </div>

      {/* Search results when typing */}
      {branchId && (
        <PosProductSearchList
          products={searchListProducts}
          searchTerm={deferredSearchTerm}
          highlightedProductId={highlightedProductId}
          onProductSelect={(product) => {
            const original = products.find((row) => row.id === product.id) ?? product;
            addProductToCart(original);
            clearSearch();
          }}
        />
      )}

      {/* Bottom: search + tools */}
      <div className="shrink-0 p-2 sm:p-3 border-t bg-background space-y-2">
        <div className="flex items-center gap-2">
          <Input
            ref={qtyInputRef}
            type="number"
            min={1}
            step="any"
            inputMode="decimal"
            value={pendingQty}
            onChange={(e) => setPendingQty(e.target.value)}
            onFocus={(e) => e.currentTarget.select()}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                const raw = String(pendingQty || '').trim();
                if (raw.replace(/\D/g, '').length >= 6) {
                  handleBarcodeScan(raw, 1);
                  setPendingQty('1');
                  return;
                }
                focusSearch();
              }
            }}
            className="h-11 w-16 text-center shrink-0"
            title={t.common.quantity}
            aria-label={t.common.quantity}
          />
          <div className="relative flex-1">
            <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-muted-foreground" />
            <Input
              ref={searchInputRef}
              data-pos-search=""
              placeholder={t.posUi.searchAndAdd}
              value={searchTerm}
              onChange={(e) => setSearchTerm(e.target.value)}
              onKeyDown={handleSearchKeyDown}
              className="pl-10 h-11"
              autoComplete="off"
            />
          </div>
        </div>
        <div className="flex items-center gap-2 flex-wrap">
          <BranchSelector compact />
          <div className="flex items-center gap-1.5">
            <Label className="text-[10px] uppercase tracking-wide text-muted-foreground shrink-0">{t.posUi.clientLabel}</Label>
            <Popover open={clientPickerOpen} onOpenChange={setClientPickerOpen}>
              <PopoverTrigger asChild>
                <Button
                  variant="outline"
                  role="combobox"
                  aria-expanded={clientPickerOpen}
                  className="h-9 w-[200px] justify-between text-xs font-normal"
                >
                  <span className="truncate">
                    {selectedClient ? selectedClient.name : t.posUi.walkInCustomer}
                  </span>
                  <ChevronsUpDown className="ml-1 h-3.5 w-3.5 shrink-0 opacity-50" />
                </Button>
              </PopoverTrigger>
              <PopoverContent className="w-[260px] p-0" align="start">
                <Command>
                  <CommandInput placeholder={t.posUi.clientLabel} className="text-xs" />
                  <CommandList>
                    <CommandEmpty>{t.common.noResults}</CommandEmpty>
                    <CommandGroup>
                      <CommandItem
                        value={t.posUi.walkInCustomer}
                        onSelect={() => {
                          setSelectedClientId('');
                          setClientPickerOpen(false);
                        }}
                      >
                        <Check
                          className={`mr-2 h-3.5 w-3.5 ${selectedClientId ? 'opacity-0' : 'opacity-100'}`}
                        />
                        {t.posUi.walkInCustomer}
                      </CommandItem>
                      {clients.map((c) => (
                        <CommandItem
                          key={c.id}
                          value={`${c.name} ${c.nif ?? ''} ${c.phone ?? ''}`}
                          onSelect={() => {
                            setSelectedClientId(c.id);
                            setClientPickerOpen(false);
                          }}
                        >
                          <Check
                            className={`mr-2 h-3.5 w-3.5 ${selectedClientId === c.id ? 'opacity-100' : 'opacity-0'}`}
                          />
                          <span className="flex-1 truncate">{c.name}</span>
                          {c.nif && (
                            <span className="ml-2 text-[10px] text-muted-foreground">{c.nif}</span>
                          )}
                        </CommandItem>
                      ))}
                    </CommandGroup>
                  </CommandList>
                </Command>
              </PopoverContent>
            </Popover>
          </div>
          <div className="flex items-center gap-1.5">
            <Label className="text-[10px] uppercase tracking-wide text-muted-foreground shrink-0">{t.posUi.priceLabel}</Label>
            {canChoosePrice ? (
              <Select value={String(priceLevel)} onValueChange={(v) => {
                manualPriceLevelRef.current = true;
                setPriceLevel(Number(v) as 1 | 2 | 3 | 4);
              }}>
                <SelectTrigger className="h-9 w-[120px] text-xs">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {[1, 2, 3, 4].map((n) => (
                    <SelectItem key={n} value={String(n)}>
                      {t.posUi.priceLevelOption.replace('{n}', String(n))}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            ) : (
              <Badge
                variant="outline"
                className="h-9 px-3 text-xs font-normal shrink-0"
                title={t.posUi.priceLevelLocked}
              >
                {t.posUi.priceLevelOption.replace('{n}', String(priceLevel))}
              </Badge>
            )}
            {adjustmentPct !== 0 && (
              <Badge variant="secondary" className="shrink-0">
                {adjustmentPct > 0 ? '+' : ''}{adjustmentPct}%
              </Badge>
            )}
          </div>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="h-9 text-xs gap-1.5 sm:hidden shrink-0"
            onClick={() =>
              navigate(
                { pathname: location.pathname, search: location.search, hash: location.hash },
                { state: NEXOR_POS_NEW_SALE_NAV_STATE },
              )
            }
          >
            <ShoppingCart className="w-3.5 h-3.5" />
            {t.topNav.toolbar.newSale}
          </Button>
          <Badge variant={lastScannedBarcode ? 'default' : 'outline'} className="flex items-center gap-1.5 py-1.5 px-3">
            <ScanBarcode className="w-4 h-4" />
            {lastScannedBarcode ? lastScannedBarcode : t.posUi.scannerReady}
          </Badge>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="h-9 text-xs gap-1.5 shrink-0"
            onClick={() => setEndOfDayOpen(true)}
          >
            <FileText className="w-3.5 h-3.5" />
            {t.posUi.endOfDayButton}
          </Button>
          {canPayExpense && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="h-9 text-xs gap-1.5 shrink-0"
              onClick={() => {
                if (!canSellOnOpenShift || !caixaSession?.caixaId) {
                  toast.error(
                    mustClosePriorDay
                      ? t.posUi.caixa.priorDayMustClose
                      : t.posUi.payExpenseCaixaRequired,
                  );
                  return;
                }
                setPayExpenseOpen(true);
              }}
            >
              <Wallet className="w-3.5 h-3.5" />
              {expenseNeedsApproval ? t.posUi.requestExpenseButton : t.posUi.payExpenseButton}
            </Button>
          )}
          <PosUpdateMenu />
          <Popover>
            <PopoverTrigger asChild>
              <Button variant="outline" size="icon" className="shrink-0 h-9 w-9">
                <Keyboard className="w-4 h-4" />
              </Button>
            </PopoverTrigger>
            <PopoverContent className="w-72" align="end">
              <div className="space-y-2">
                <h4 className="font-medium text-sm">{t.posUi.keyboardShortcuts}</h4>
                <div className="space-y-1.5 text-sm">
                  {shortcuts.map((s) => (
                    <div key={s.key} className="flex items-center justify-between">
                      <span className="text-muted-foreground">{s.description}</span>
                      <kbd className="px-2 py-0.5 bg-muted rounded text-xs font-mono">{s.key}</kbd>
                    </div>
                  ))}
                </div>
              </div>
            </PopoverContent>
          </Popover>
        </div>
        <p className="text-[10px] text-muted-foreground">{t.posUi.searchEnterHint}</p>
      </div>

      <CheckoutDialog
        open={checkoutOpen}
        onOpenChange={setCheckoutOpen}
        items={cart.items}
        total={cart.total}
        taxAmount={cart.taxAmount}
        defaultCustomerNif={selectedClient?.nif}
        defaultCustomerName={selectedClient?.name}
        registeredClientId={selectedClient?.id}
        registeredClient={selectedClient}
        onCompleteSale={handleCompleteSale}
      />

      <ReceiptDialog
        open={receiptOpen}
        onOpenChange={(open) => {
          setReceiptOpen(open);
          if (!open) restoreWalkInPricing();
        }}
        sale={lastSale}
        branch={currentBranch}
        onNewSale={handleNewSale}
      />

      <PrinterSettingsDialog
        open={printerSettingsOpen}
        onOpenChange={setPrinterSettingsOpen}
      />

      <PosEndOfDayReportDialog
        open={endOfDayForcedOpen}
        required={mustClosePriorDay}
        onOpenChange={(open) => {
          if (!open && mustClosePriorDay) return;
          setEndOfDayOpen(open);
        }}
        sales={sales}
        creditNotes={creditNotes}
        expenses={shiftExpenses}
        cashier={user}
        branch={currentBranch}
        caixaName={caixa?.name}
        session={caixaSession}
        onCloseCaixa={async (countedCash, notes, expectedCash) => {
          if (!user) return;
          await closeCaixaSessionForBranch(
            countedCash,
            user.name || user.username || 'POS',
            notes,
            expectedCash,
          );
        }}
      />

      <PosPayExpenseDialog
        open={payExpenseOpen}
        onOpenChange={setPayExpenseOpen}
        branchId={currentBranch?.id || branchId}
        branchName={currentBranch?.name || branchId}
        branchCode={currentBranch?.code}
        caixaId={caixaSession?.caixaId}
        caixaName={caixa?.name}
        requestedBy={user?.id || user?.name || user?.username || 'POS'}
        requiresApproval={expenseNeedsApproval}
      />

      <PosOpenCaixaDialog
        open={!!branchId && !caixaLoading && !caixaOpen && !mustClosePriorDay}
        branchName={currentBranch?.name || branchId}
        cashierName={user?.name || user?.username}
        submitting={openingCaixa}
        onConfirm={handleOpenCaixa}
      />
    </div>
  );
}
