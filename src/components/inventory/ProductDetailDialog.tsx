import { useState, useEffect, useMemo, useRef, useCallback } from 'react';
import { Product } from '@/types/erp';
import { useBranches, useCategories, useSuppliers } from '@/hooks/useERP';
import { api } from '@/lib/api/client';
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { NumericInput } from '@/components/ui/numeric-input';
import { toast } from 'sonner';
import { Label } from '@/components/ui/label';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Switch } from '@/components/ui/switch';
import { Check, X, Plus } from 'lucide-react';
import { useTranslation } from '@/i18n';
import { cn } from '@/lib/utils';
import { useBranchContext } from '@/contexts/BranchContext';
import { ALLOWED_VAT_RATES, parseTaxRateOrNull } from '@/lib/taxUtils';
import {
  resolveProductCategoryName,
  defaultProductCategoryName,
} from '@/lib/inventoryFoodCategories';
import { ProductCategoryField } from '@/components/inventory/ProductCategoryField';

import {
  enrichProductSupplier,
  resolveSupplierIdForProduct,
  mapApiProductRow,
  legacySupplierSelectValue,
  isLegacySupplierSelectValue,
  legacySupplierNameFromSelectValue,
  supplierIdsMatch,
} from '@/lib/productSupplierResolve';
import { buildSellingPriceBySku, withSellingPriceFromMap } from '@/lib/productDedupe';
import { readSellingPriceHintsSession } from '@/lib/sellingPriceHints';
import { firstProductBarcode, persistProductBarcode } from '@/lib/persistProductBarcode';
import {
  filterProductsForSearch,
  normalizeSearchText,
  PRODUCT_LINE_SUGGESTION_LIMIT,
  sortProductSearchResults,
} from '@/components/inventory/productLineSearch';

interface ProductDetailDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  product?: Product | null;
  /** Full catalog for resolving supplier from sibling branch rows (same SKU). */
  catalogProducts?: Product[];
  onSave: (product: Product) => void | Promise<void>;
  /** Called when a fresh API product row is loaded — keep the inventory grid in sync. */
  onProductLoaded?: (product: Product) => void;
  /** Pre-select supplier when creating from purchase invoice flow. */
  defaultSupplierName?: string;
  /** Inventory branch scope (overrides global top-nav branch when creating). */
  scopeBranchId?: string | null;
  /** Catalog used by “Copy from existing” on a blank create form. */
  copyCatalog?: Product[];
  /** Prefill the create form from this product (save creates a new id). */
  copySource?: Product | null;
  /** Open an existing catalog row for in-place edit (same SKU / same id). */
  onEditExisting?: (product: Product) => void;
}

function suggestCopySku(sku: string, usedNormalized: Set<string>): string {
  const base = String(sku || '').trim().toUpperCase();
  if (!base) return '';
  for (let n = 2; n < 50; n++) {
    const candidate = `${base}-${n}`;
    if (!usedNormalized.has(normalizeSearchText(candidate))) return candidate;
  }
  return `${base}-NEW`;
}

const UNITS = [
  { value: 'un', labelKey: 'un' },
  { value: 'kg', labelKey: 'kg' },
  { value: 'g', labelKey: 'g' },
  { value: 'l', labelKey: 'l' },
  { value: 'ml', labelKey: 'ml' },
  { value: 'cx', labelKey: 'cx' },
  { value: 'emb', labelKey: 'emb' },
  { value: 'pct', labelKey: 'pct' },
] as const;

function Field({
  label,
  children,
  className,
}: {
  label: string;
  children: React.ReactNode;
  className?: string;
}) {
  return (
    <div className={cn('min-w-0 space-y-1.5', className)}>
      <Label className="text-[11px] font-medium text-muted-foreground leading-none">{label}</Label>
      {children}
    </div>
  );
}

function Section({
  title,
  children,
  className,
}: {
  title: string;
  children: React.ReactNode;
  className?: string;
}) {
  return (
    <section className={cn('overflow-visible rounded-lg border bg-card p-3', className)}>
      <h3 className="mb-2.5 text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
        {title}
      </h3>
      {children}
    </section>
  );
}

function StatBox({
  label,
  value,
  hint,
}: {
  label: string;
  value: string;
  hint?: string;
}) {
  return (
    <div className="min-w-0 rounded-md border border-border bg-muted/60 px-2.5 py-2">
      <p className="text-[10px] leading-tight text-muted-foreground">{label}</p>
      <p className="mt-0.5 truncate text-sm font-semibold tabular-nums text-foreground">{value}</p>
      {hint ? <p className="text-[10px] text-muted-foreground tabular-nums">{hint}</p> : null}
    </div>
  );
}

const fieldControl =
  'h-9 min-h-9 w-full px-2.5 py-0 leading-8 text-sm bg-muted/60 border-border text-foreground placeholder:text-muted-foreground';

function resolveProductSupplierId(
  product: Product | null | undefined,
  suppliers: { id: string; name: string }[],
  defaultSupplierName = '',
): string {
  const resolved = resolveSupplierIdForProduct(product, suppliers, defaultSupplierName);
  if (resolved) {
    const matched = suppliers.find((s) => supplierIdsMatch(s.id, resolved));
    if (matched) return matched.id;
  }
  const name = String(product?.supplierName ?? defaultSupplierName ?? '').trim();
  if (name) {
    const byName = suppliers.find(
      (s) => s.name.trim().toLowerCase() === name.toLowerCase(),
    );
    if (byName) return byName.id;
    return legacySupplierSelectValue(name);
  }
  return '';
}

export function ProductDetailDialog({
  open,
  onOpenChange,
  product,
  catalogProducts = [],
  onSave,
  onProductLoaded,
  defaultSupplierName = '',
  scopeBranchId = null,
  copyCatalog = [],
  copySource = null,
  onEditExisting,
}: ProductDetailDialogProps) {
  const { branches } = useBranches();
  const { categories } = useCategories();
  const { suppliers, refreshSuppliers } = useSuppliers();
  const { currentBranch } = useBranchContext();
  const { t, language } = useTranslation();

  const [loadedProduct, setLoadedProduct] = useState<Product | null>(null);

  const effectiveProduct = useMemo(() => {
    const base = loadedProduct ?? product;
    if (!base) return null;
    const enriched = enrichProductSupplier(base, catalogProducts.length > 0 ? catalogProducts : [base]);
    // The fresh API row is the source of truth, and the server already applies the same blank
    // price fill the inventory grid uses — so show it verbatim. Guessing a price here on top of
    // that is what made the dialog disagree with the row it was opened from.
    if (loadedProduct) return enriched;
    const ownPrice = Number(enriched.price) || 0;
    if (ownPrice > 0) return enriched;
    const hints = readSellingPriceHintsSession();
    const priceBySku = buildSellingPriceBySku(
      catalogProducts.length > 0 ? catalogProducts : [enriched],
      hints,
    );
    return withSellingPriceFromMap(enriched, priceBySku);
  }, [loadedProduct, product, catalogProducts]);

  const activeCategories = useMemo(() => categories.filter(c => c.isActive), [categories]);
  const supplierSelectOptions = useMemo(() => {
    const base = suppliers.filter((s) => s.isActive);
    const linkedId = String(effectiveProduct?.supplierId ?? '').trim();
    if (linkedId && !base.some((s) => supplierIdsMatch(s.id, linkedId))) {
      const linked = suppliers.find((s) => supplierIdsMatch(s.id, linkedId));
      if (linked) base.push(linked);
    }
    const resolvedId = resolveSupplierIdForProduct(effectiveProduct, base);
    if (resolvedId && !base.some((s) => s.id === resolvedId)) {
      const linked = suppliers.find((s) => s.id === resolvedId);
      if (linked) base.push(linked);
    }
    const legacyName = String(effectiveProduct?.supplierName ?? '').trim();
    if (
      legacyName
      && !base.some((s) => s.name.trim().toLowerCase() === legacyName.toLowerCase())
      && !resolvedId
    ) {
      base.push({
        id: legacySupplierSelectValue(legacyName),
        name: legacyName,
        isActive: true,
      } as (typeof base)[number]);
    }
    return base;
  }, [suppliers, effectiveProduct]);
  useEffect(() => {
    if (!open) {
      setLoadedProduct(null);
      forceCloseRef.current = false;
      return;
    }
    const supplierTimer = window.setTimeout(() => { void refreshSuppliers(); }, 0);
    if (!product?.id) {
      setLoadedProduct(null);
      return () => window.clearTimeout(supplierTimer);
    }
    let cancelled = false;
    (async () => {
      try {
        const res = await api.products.get(product.id);
        if (!cancelled && !forceCloseRef.current && res.data) {
          const mapped = mapApiProductRow(res.data as Record<string, unknown>);
          // Stock on screen follows the warehouse being viewed. The row's branchId stays put
          // so a name edit cannot move a catalog or sibling product into this branch.
          if (scopeBranchId && product.stock != null) {
            mapped.stock = Number(product.stock) || 0;
          }
          setLoadedProduct(mapped);
          onProductLoaded?.(mapped);
        }
      } catch {
        if (!cancelled) setLoadedProduct(null);
      }
    })();
    return () => {
      cancelled = true;
      window.clearTimeout(supplierTimer);
    };
  }, [open, product?.id, product?.stock, scopeBranchId, refreshSuppliers, onProductLoaded]);

  // Fetch latest USD→AOA exchange rate for dual-currency cost display
  const [usdRate, setUsdRate] = useState<number>(0);
  useEffect(() => {
    if (!open) return;
    api.exchangeRates.latest()
      .then(res => {
        const rates = res.data as any[];
        const usd = rates?.find((r: any) => (r.from_currency || r.fromCurrency) === 'USD' && (r.to_currency || r.toCurrency) === 'AOA');
        if (usd) setUsdRate(parseFloat(usd.rate));
      })
      .catch(() => {});
  }, [open]);

  const formSnapshotRef = useRef('');
  /** Avoid re-filling the form when api.products.get returns after the user already edited. */
  const formInitKeyRef = useRef('');
  const apiHydratedIdRef = useRef<string | null>(null);
  const forceCloseRef = useRef(false);
  /** Mirrors the latest committed formData so effects can read it without re-running on every keystroke. */
  const formDataRef = useRef<Record<string, any> | null>(null);
  const [discardCloseOpen, setDiscardCloseOpen] = useState(false);
  /**
   * Per-tier percentage over Price 1, used as a UI helper: Price N = Price 1 x (1 + pct/100).
   * Only set while the user drives a tier from its % field; cleared when they type an exact
   * price into the box. Not persisted — on reopen the % is derived from the stored prices.
   */
  const [tierPct, setTierPct] = useState<{ 2?: number; 3?: number; 4?: number }>({});

  const [formData, setFormData] = useState({
    id: '',
    sku: '',
    name: '',
    category: '',
    unit: 'un',
    iva: null as number | null,
    vatOverride: false,
    tipo: 'INVENTARIO',
    fornecedorName: '',
    supplierId: '',
    embalagem: 1,
    qtdMinima: 0,
    qtdMaxima: 0,
    // Prices
    price: 0,
    price2: 0,
    price3: 0,
    price4: 0,
    priceIVA: 0,
    // Costs
    cost: 0,
    avgCost: 0,
    lastCost: 0,
    // Stock
    stock: 0,
    branchId: 'all',
    isActive: true,
    barcode: '',
    // Barcodes table
    barcodes: [
      { barPrice: '', embalagem: 1, priceLC: 0, plu: '', ultimoCusto: 0 },
    ],
  });

  const buildFormFromProduct = useCallback(
    (src: Product) => {
      const supplierId = resolveProductSupplierId(src, supplierSelectOptions);
      return {
        id: src.id,
        sku: src.sku,
        name: src.name,
        category: resolveProductCategoryName(src.category, activeCategories, language),
        unit: src.unit,
        iva: parseTaxRateOrNull(src.taxRate),
        vatOverride: !!src.vatOverride,
        tipo: 'INVENTARIO',
        fornecedorName:
          src.supplierName ||
          supplierSelectOptions.find((s) => s.id === supplierId)?.name ||
          '',
        supplierId,
        embalagem: 1,
        qtdMinima: 0,
        qtdMaxima: 0,
        price: src.price,
        price2: src.price2 || 0,
        price3: src.price3 || 0,
        price4: src.price4 || 0,
        priceIVA: +(src.price * (1 + src.taxRate / 100)).toFixed(2),
        cost: src.cost,
        avgCost: src.avgCost || src.cost,
        lastCost: src.lastCost || src.cost,
        stock: src.stock,
        branchId: src.branchId || '',
        isActive: src.isActive,
        barcode: src.barcode || '',
        barcodes: src.barcode
          ? [
              {
                barPrice: src.barcode,
                embalagem: 1,
                priceLC: src.price,
                plu: '',
                ultimoCusto: src.lastCost || src.cost,
              },
            ]
          : [{ barPrice: '', embalagem: 1, priceLC: 0, plu: '', ultimoCusto: 0 }],
      };
    },
    [activeCategories, supplierSelectOptions, scopeBranchId, language],
  );

  const [saveAsNew, setSaveAsNew] = useState(false);
  const [copiedFrom, setCopiedFrom] = useState<Product | null>(null);
  const [copySearch, setCopySearch] = useState('');

  const copyPool = useMemo(() => {
    if (!open || copySearch.trim().length < 2) return [];
    const pool = copyCatalog.length > 0 ? copyCatalog : catalogProducts;
    return pool.filter((p) => p.isActive !== false);
  }, [open, copySearch, copyCatalog, catalogProducts]);

  const collectUsedSkuKeys = useCallback(() => {
    const pool = copyCatalog.length > 0 ? copyCatalog : catalogProducts;
    const keys = new Set<string>();
    for (const p of pool) keys.add(normalizeSearchText(p.sku));
    return keys;
  }, [copyCatalog, catalogProducts]);

  useEffect(() => {
    if (!open) {
      formSnapshotRef.current = '';
      formInitKeyRef.current = '';
      apiHydratedIdRef.current = null;
      setSaveAsNew(false);
      setCopiedFrom(null);
      setCopySearch('');
      return;
    }
    // Copy / Save as new already replaced the form — do not wipe it when the catalog refreshes.
    // If the parent switched this dialog into edit mode, allow re-init.
    if (formInitKeyRef.current.startsWith('copy:') && !effectiveProduct?.id) return;
    const initKey = effectiveProduct?.id
      || (copySource?.id ? `copy:${copySource.id}` : 'new');
    if (formInitKeyRef.current === initKey) return;
    formInitKeyRef.current = initKey;
    setFormDirty(false);
    setTierPct({});

    if (effectiveProduct) {
      const next = buildFormFromProduct(effectiveProduct);
      formSnapshotRef.current = JSON.stringify(next);
      setFormData(next);
      setSaveAsNew(false);
      setCopiedFrom(null);
    } else if (copySource) {
      const next = {
        ...buildFormFromProduct(copySource),
        id: '',
        sku: suggestCopySku(copySource.sku, collectUsedSkuKeys()),
        barcode: '',
        stock: 0,
        barcodes: [
          {
            barPrice: '',
            embalagem: 1,
            priceLC: copySource.price || 0,
            plu: '',
            ultimoCusto: copySource.lastCost || copySource.cost || 0,
          },
        ],
      };
      formSnapshotRef.current = JSON.stringify(next);
      setFormData(next);
      setSaveAsNew(true);
      setCopiedFrom(copySource);
    } else {
      const supplierId = resolveProductSupplierId(null, supplierSelectOptions, defaultSupplierName);
      const next = {
        id: '',
        sku: '',
        name: '',
        category: defaultProductCategoryName(activeCategories, language),
        unit: 'un',
        iva: null,
        vatOverride: false,
        tipo: 'INVENTARIO',
        fornecedorName: defaultSupplierName.trim() || supplierSelectOptions.find((s) => s.id === supplierId)?.name || '',
        supplierId,
        embalagem: 1,
        qtdMinima: 0,
        qtdMaxima: 0,
        price: 0,
        price2: 0,
        price3: 0,
        price4: 0,
        priceIVA: 0,
        cost: 0,
        avgCost: 0,
        lastCost: 0,
        stock: 0,
        branchId:
          scopeBranchId ||
          (currentBranch && !currentBranch.isMain ? currentBranch.id : 'all'),
        isActive: true,
        barcode: '',
        barcodes: [{ barPrice: '', embalagem: 1, priceLC: 0, plu: '', ultimoCusto: 0 }],
      };
      formSnapshotRef.current = JSON.stringify(next);
      setFormData(next);
      setSaveAsNew(false);
      setCopiedFrom(null);
    }
  }, [
    effectiveProduct?.id,
    copySource?.id,
    open,
    buildFormFromProduct,
    defaultSupplierName,
    scopeBranchId,
    collectUsedSkuKeys,
    activeCategories,
    language,
  ]);

  // Keep a ref mirror of the latest committed form so the hydration effect can read it without
  // re-running on every keystroke. Defined before the hydration effect so it flushes first.
  useEffect(() => {
    formDataRef.current = formData;
  }, [formData]);

  // Apply API row once per open (before user edits) — do not re-run when suppliers list loads.
  // Side effects (ref mutations) are kept OUT of the setState updater so this stays correct under
  // React StrictMode, which double-invokes state updater functions in development.
  useEffect(() => {
    if (!open || !loadedProduct?.id) return;
    if (formInitKeyRef.current !== loadedProduct.id) return;
    if (apiHydratedIdRef.current === loadedProduct.id) return;
    // Only overwrite the form if the user hasn't edited it since it was initialized.
    const current = formDataRef.current;
    if (current != null && formSnapshotRef.current !== JSON.stringify(current)) return;
    const next = buildFormFromProduct(loadedProduct);
    apiHydratedIdRef.current = loadedProduct.id;
    formSnapshotRef.current = JSON.stringify(next);
    formDataRef.current = next;
    setTierPct({});
    setFormDirty(false);
    setFormData(next);
  }, [loadedProduct, open, buildFormFromProduct]);

  const [formDirty, setFormDirty] = useState(false);
  const isBlankCreate = !formData.id
    && !String(formData.sku || '').trim()
    && !String(formData.name || '').trim()
    && !String(formData.barcode || '').trim();
  const set = (field: string, value: any) => {
    setFormDirty(true);
    setFormData(prev => ({ ...prev, [field]: value }));
  };

  const setInvBarcode = (idx: number, value: string) => {
    setFormDirty(true);
    setFormData((prev) => {
      const barcodes = prev.barcodes.map((bc, i) => (i === idx ? { ...bc, barPrice: value } : bc));
      return idx === 0 ? { ...prev, barcode: value, barcodes } : { ...prev, barcodes };
    });
  };

  const setIdentityBarcode = (value: string) => {
    setFormDirty(true);
    setFormData((prev) => ({
      ...prev,
      barcode: value,
      barcodes: prev.barcodes.map((bc, i) => (i === 0 ? { ...bc, barPrice: value } : bc)),
    }));
  };

  const isFormDirty = formDirty;

  const closeDialog = useCallback(() => {
    setDiscardCloseOpen(false);
    formSnapshotRef.current = '';
    formInitKeyRef.current = '';
    apiHydratedIdRef.current = null;
    forceCloseRef.current = false;
    setFormDirty(false);
    if (typeof document !== 'undefined' && document.body.style.pointerEvents === 'none') {
      document.body.style.pointerEvents = '';
    }
    onOpenChange(false);
  }, [onOpenChange]);

  const requestClose = useCallback(() => {
    if (forceCloseRef.current || isBlankCreate || !isFormDirty) {
      closeDialog();
      return;
    }
    setDiscardCloseOpen(true);
  }, [isBlankCreate, isFormDirty, closeDialog]);

  const handleDialogOpenChange = useCallback(
    (next: boolean) => {
      if (next) {
        onOpenChange(true);
        return;
      }
      requestClose();
    },
    [onOpenChange, requestClose],
  );

  // Changing Price 1 re-derives any tier that is currently driven by a % over Price 1.
  const updatePrice = (newPrice: number) => {
    setFormDirty(true);
    setFormData((prev) => {
      const next: typeof prev = {
        ...prev,
        price: newPrice,
        priceIVA: +(newPrice * (1 + (prev.iva ?? 0) / 100)).toFixed(2),
      };
      ([2, 3, 4] as const).forEach((lvl) => {
        const pct = tierPct[lvl];
        if (pct != null) {
          (next as any)[`price${lvl}`] = +(newPrice * (1 + pct / 100)).toFixed(2);
        }
      });
      return next;
    });
  };

  const updatePriceFromIVA = (newPriceIVA: number) => {
    setFormDirty(true);
    setFormData((prev) => {
      const price = +(newPriceIVA / (1 + (prev.iva ?? 0) / 100)).toFixed(2);
      const next: typeof prev = { ...prev, priceIVA: newPriceIVA, price };
      ([2, 3, 4] as const).forEach((lvl) => {
        const pct = tierPct[lvl];
        if (pct != null) {
          (next as any)[`price${lvl}`] = +(price * (1 + pct / 100)).toFixed(2);
        }
      });
      return next;
    });
  };

  const updateIVA = (newIVA: number) => {
    setFormDirty(true);
    setFormData((prev) => ({
      ...prev,
      iva: newIVA,
      // Changing IVA on a branch product should stick (server also locks vat_override).
      vatOverride: prev.vatOverride || newIVA !== prev.iva,
      priceIVA: +(prev.price * (1 + newIVA / 100)).toFixed(2),
    }));
  };

  const margin = formData.price > 0 && formData.cost > 0
    ? (((formData.price - formData.cost) / formData.cost) * 100).toFixed(2)
    : '0.00';

  // Price 1 markup is over cost (base margin). Tiers 2/3/4 are a % over Price 1.
  const markupOverCost = (priceVal: number) =>
    formData.cost > 0 && priceVal > 0
      ? +(((priceVal - formData.cost) / formData.cost) * 100).toFixed(2)
      : 0;
  const pctOverPrice1 = (priceVal: number) =>
    formData.price > 0 && priceVal > 0
      ? +(((priceVal - formData.price) / formData.price) * 100).toFixed(2)
      : 0;

  // Value shown in each "%" field.
  const markupForLevel = (level: 1 | 2 | 3 | 4) => {
    if (level === 1) return markupOverCost(formData.price);
    const stored = tierPct[level];
    if (stored != null) return stored;
    const priceVal = (formData as any)[`price${level}`] as number;
    return pctOverPrice1(priceVal);
  };

  // Editing a "%" field: level 1 derives Price 1 from cost; tiers derive from Price 1.
  const updateMarkupForLevel = (level: 1 | 2 | 3 | 4, markupPct: number) => {
    setFormDirty(true);
    if (level === 1) {
      const newPrice = +(formData.cost * (1 + (markupPct || 0) / 100)).toFixed(2);
      setFormData((prev) => ({
        ...prev,
        price: newPrice,
        priceIVA: +(newPrice * (1 + (prev.iva ?? 0) / 100)).toFixed(2),
      }));
      return;
    }
    const newPrice = +(formData.price * (1 + (markupPct || 0) / 100)).toFixed(2);
    setTierPct((prev) => ({ ...prev, [level]: markupPct }));
    const key = `price${level}` as 'price2' | 'price3' | 'price4';
    setFormData((prev) => ({ ...prev, [key]: newPrice }));
  };

  // Typing an exact value into a tier price box overrides its %.
  const setTierPrice = (level: 2 | 3 | 4, value: number) => {
    setFormDirty(true);
    setTierPct((prev) => {
      const nextPct = { ...prev };
      delete nextPct[level];
      return nextPct;
    });
    const key = `price${level}` as 'price2' | 'price3' | 'price4';
    setFormData((prev) => ({ ...prev, [key]: value }));
  };

  const [saving, setSaving] = useState(false);

  const copyHits = useMemo(() => {
    const term = copySearch.trim();
    if (!term) return [];
    return filterProductsForSearch(copyPool, term, new Set(), scopeBranchId || '', PRODUCT_LINE_SUGGESTION_LIMIT)
      .sort((a, b) => sortProductSearchResults(a, b, term, scopeBranchId || ''))
      .slice(0, PRODUCT_LINE_SUGGESTION_LIMIT);
  }, [copyPool, copySearch, scopeBranchId]);

  const applyCopyFromProduct = useCallback(
    (src: Product) => {
      const next = {
        ...buildFormFromProduct(src),
        id: '',
        sku: suggestCopySku(src.sku, collectUsedSkuKeys()),
        barcode: '',
        stock: 0,
        barcodes: [
          { barPrice: '', embalagem: 1, priceLC: src.price || 0, plu: '', ultimoCusto: src.lastCost || src.cost || 0 },
        ],
      };
      setCopiedFrom(src);
      setSaveAsNew(true);
      setCopySearch('');
      formInitKeyRef.current = `copy:${src.id}`;
      apiHydratedIdRef.current = null;
      formSnapshotRef.current = JSON.stringify(next);
      setFormData(next);
    },
    [buildFormFromProduct, collectUsedSkuKeys],
  );

  const handleSave = async (asNew = false) => {
    if (saving) return;
    const skuTrim = String(formData.sku || '').trim();
    if (!skuTrim || !String(formData.name || '').trim()) {
      toast.error(t.productFormUi.nameSkuRequired);
      return;
    }
    if (formData.iva === null || formData.iva === undefined) {
      toast.error(t.productFormUi.ivaRequired);
      return;
    }

    const willCreate = asNew || saveAsNew || !product?.id;
    const resolvedBranchId = (() => {
      if (willCreate) {
        if (scopeBranchId) return scopeBranchId;
        if (currentBranch && !currentBranch.isMain) return currentBranch.id;
        if (formData.branchId && formData.branchId !== 'all') return formData.branchId;
        const main = branches.find((b) => b.isMain) ?? branches[0];
        return main?.id || scopeBranchId || '';
      }
      const real = loadedProduct?.branchId || effectiveProduct?.branchId || product?.branchId || '';
      return real && real !== 'all' ? real : '';
    })();

    const rawSupplierId = formData.supplierId;
    const selectedSupplier = isLegacySupplierSelectValue(rawSupplierId)
      ? undefined
      : supplierSelectOptions.find((s) => s.id === rawSupplierId);
    const resolvedSupplierName = isLegacySupplierSelectValue(rawSupplierId)
      ? legacySupplierNameFromSelectValue(rawSupplierId)
      : selectedSupplier?.name || formData.fornecedorName || undefined;
    const resolvedSupplierId = isLegacySupplierSelectValue(rawSupplierId)
      ? undefined
      : rawSupplierId || undefined;

    const sourceSku = String(copiedFrom?.sku || product?.sku || effectiveProduct?.sku || '').trim();
    if (willCreate && sourceSku && skuTrim.toUpperCase() === sourceSku.toUpperCase()) {
      const suggested = suggestCopySku(sourceSku, collectUsedSkuKeys());
      set('sku', suggested);
      toast.error(t.productFormUi.skuMustChange.replace('{sku}', sourceSku));
      return;
    }

    const isEdit = !willCreate && Boolean(effectiveProduct?.id || product?.id);
    const stockFromDb =
      loadedProduct?.stock ??
      effectiveProduct?.stock ??
      product?.stock ??
      formData.stock;

    const savedProduct: Product & { preserveStock?: boolean } = {
      id: willCreate
        ? `prod_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`
        : (formData.id || `prod_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`),
      name: formData.name,
      sku: skuTrim,
      barcode: firstProductBarcode(
        formData.barcode,
        ...(formData.barcodes || []).map((bc) => bc.barPrice),
      ) || undefined,
      category: resolveProductCategoryName(formData.category, activeCategories, language),
      price: formData.price,
      price2: Number(formData.price2) || 0,
      price3: Number(formData.price3) || 0,
      price4: Number(formData.price4) || 0,
      cost: formData.cost,
      firstCost: willCreate ? formData.cost : (effectiveProduct?.firstCost || product?.firstCost || formData.cost),
      lastCost: willCreate ? formData.cost : Number((loadedProduct || effectiveProduct)?.lastCost ?? formData.lastCost),
      avgCost: willCreate ? formData.cost : Number((loadedProduct || effectiveProduct)?.avgCost ?? formData.avgCost),
      stock: isEdit ? stockFromDb : formData.stock,
      preserveStock: isEdit,
      unit: formData.unit,
      taxRate: formData.iva,
      vatOverride: formData.vatOverride,
      // Only force when the user actually changed IVA in this session (incl. to 5%).
      forceVatChange:
        !willCreate
        && !!effectiveProduct?.id
        && formData.iva != null
        && Number(formData.iva) !== Number(effectiveProduct?.taxRate),
      branchId: resolvedBranchId,
      supplierId: resolvedSupplierId,
      supplierName: resolvedSupplierName,
      isActive: formData.isActive,
      createdAt: willCreate ? new Date().toISOString() : (effectiveProduct?.createdAt || product?.createdAt || new Date().toISOString()),
      updatedAt: new Date().toISOString(),
    };
    const baselineCost = Number((loadedProduct || effectiveProduct || product)?.cost);
    const costChanged = willCreate
      || !Number.isFinite(baselineCost)
      || Math.abs(Number(formData.cost) - baselineCost) > 0.0001;
    if (!costChanged) {
      delete (savedProduct as { cost?: number }).cost;
      delete (savedProduct as { lastCost?: number }).lastCost;
      delete (savedProduct as { avgCost?: number }).avgCost;
    }
    if (savedProduct.barcode && savedProduct.id) {
      void persistProductBarcode(savedProduct.id, savedProduct.barcode);
    }
    formSnapshotRef.current = JSON.stringify(formData);
    forceCloseRef.current = true;
    setDiscardCloseOpen(false);
    onOpenChange(false);

    setSaving(true);
    try {
      await onSave(savedProduct);
    } catch (err: unknown) {
      const message =
        err instanceof Error && err.message.trim()
          ? err.message
          : t.productFormUi.productSaveFailed;
      toast.error(message);
      forceCloseRef.current = false;
      onOpenChange(true);
    } finally {
      setSaving(false);
    }
  };

  const isCreate = !product?.id || saveAsNew;
  const netMarginPct = formData.price > 0
    ? (((formData.price - formData.cost) / formData.price) * 100).toFixed(2)
    : '0.00';
  const incVat = (ex: number) => (ex * (1 + (formData.iva ?? 0) / 100)).toFixed(2);
  const usdHint = usdRate > 0
    ? t.productDetailUi.usdAtRate.replace('{rate}', usdRate.toFixed(2))
    : undefined;

  return (
    <>
    <Dialog open={open} onOpenChange={handleDialogOpenChange}>
      <DialogContent
        className="z-[60] flex max-h-[92dvh] w-[min(96vw,72rem)] max-w-6xl flex-col gap-0 overflow-hidden p-0 [&>button[data-dialog-close]]:hidden"
        overlayClassName="z-[60]"
        onOpenAutoFocus={e => e.preventDefault()}
        onEscapeKeyDown={(e) => {
          e.preventDefault();
          requestClose();
        }}
        onPointerDownOutside={(e) => {
          e.preventDefault();
          requestClose();
        }}
      >
        <DialogHeader className="flex flex-row items-start justify-between gap-3 space-y-0 border-b px-5 py-3 pr-5">
          <div className="min-w-0">
            <DialogTitle className="text-base font-semibold">
              {!product?.id || saveAsNew
                ? (copiedFrom
                  ? t.productFormUi.newFromCopyTitle.replace('{name}', copiedFrom.name)
                  : t.productFormUi.newTitle)
                : t.productDetailUi.title}
            </DialogTitle>
            <p className="mt-0.5 truncate text-xs text-muted-foreground">
              {formData.sku || formData.name
                ? `${formData.sku || '—'} — ${formData.name || '—'}`
                : t.productFormUi.description}
            </p>
          </div>
          <div className="flex shrink-0 items-center gap-3">
            <div className="flex items-center gap-2">
              <Switch
                id="product-active"
                checked={formData.isActive}
                onCheckedChange={(v) => set('isActive', v)}
              />
              <Label htmlFor="product-active" className="text-xs whitespace-nowrap">
                {t.productDetailUi.activeProduct}
              </Label>
            </div>
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className="h-8 w-8 shrink-0"
              onClick={requestClose}
              aria-label={t.common.close}
            >
              <X className="h-4 w-4" />
            </Button>
          </div>
        </DialogHeader>

        {isCreate && (
          <div className="relative space-y-1 border-b px-5 py-2.5">
            {!product?.id && (
              <>
                <p className="text-[11px] font-medium text-muted-foreground">{t.productFormUi.copyFromLabel}</p>
                <Input
                  value={copySearch}
                  onChange={(e) => setCopySearch(e.target.value)}
                  placeholder={t.productFormUi.copyFromPlaceholder}
                  className={fieldControl}
                  autoComplete="off"
                />
              </>
            )}
            {copiedFrom && (
              <p className="text-[11px] text-muted-foreground">
                {t.productFormUi.copiedFrom
                  .replace('{sku}', copiedFrom.sku)
                  .replace('{name}', copiedFrom.name)}
                {' '}
                {t.productFormUi.copyFromHint}
              </p>
            )}
            {!product?.id && copyHits.length > 0 && (
              <div className="absolute left-4 right-4 top-full z-[70] max-h-48 overflow-auto rounded-md border bg-popover text-popover-foreground shadow-md">
                {copyHits.map((p) => (
                  <div
                    key={p.id}
                    className="flex items-center gap-1 border-b px-2 py-1 last:border-b-0 hover:bg-muted"
                  >
                    <button
                      type="button"
                      className="min-w-0 flex-1 text-left text-[11px]"
                      onMouseDown={(e) => {
                        e.preventDefault();
                        applyCopyFromProduct(p);
                      }}
                    >
                      <span className="font-mono">{p.sku}</span>
                      <span className="mx-0.5">—</span>
                      {p.name}
                    </button>
                    {onEditExisting ? (
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        className="h-6 shrink-0 px-1.5 text-[11px]"
                        onMouseDown={(e) => {
                          e.preventDefault();
                          onEditExisting(p);
                        }}
                      >
                        {t.productFormUi.editThis}
                      </Button>
                    ) : null}
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4" onWheel={(e) => e.stopPropagation()}>
          <div className="grid grid-cols-1 gap-3 min-[1120px]:grid-cols-[minmax(18rem,22rem)_minmax(22rem,1fr)_minmax(16rem,20rem)]">
            <Section title={t.productDetailUi.sectionIdentity}>
              <div className="grid grid-cols-2 gap-2.5">
                <Field label={`${t.productDetailUi.code} *`}>
                  <Input value={formData.sku} onChange={(e) => set('sku', e.target.value)} className={fieldControl} />
                </Field>
                <Field label={t.productFormUi.barcodeLabel}>
                  <Input
                    value={formData.barcode}
                    onChange={(e) => setIdentityBarcode(e.target.value)}
                    onBlur={() => {
                      void persistProductBarcode(formData.id || product?.id, formData.barcode);
                    }}
                    className={fieldControl}
                  />
                </Field>
                <Field label={`${t.common.description} *`} className="col-span-2">
                  <Input value={formData.name} onChange={(e) => set('name', e.target.value)} className={fieldControl} />
                </Field>
                <Field label={t.inventory.category} className="col-span-2">
                  <ProductCategoryField
                    value={formData.category}
                    onChange={(v) => set('category', v)}
                    triggerClassName={fieldControl}
                    contentClassName="z-[80] bg-popover border shadow-lg"
                  />
                </Field>
                <Field label={t.productFormUi.supplierLabel}>
                  <Select
                    value={formData.supplierId || '__none__'}
                    onValueChange={(v) => {
                      const id = v === '__none__' ? '' : v;
                      const supplier = supplierSelectOptions.find((s) => s.id === id);
                      setFormData((prev) => ({
                        ...prev,
                        supplierId: id,
                        fornecedorName: supplier?.name || (isLegacySupplierSelectValue(id) ? legacySupplierNameFromSelectValue(id) : ''),
                      }));
                    }}
                  >
                    <SelectTrigger className={fieldControl}><SelectValue placeholder={t.productDetailUi.select} /></SelectTrigger>
                    <SelectContent className="z-[80] bg-popover border shadow-lg">
                      <SelectItem value="__none__">—</SelectItem>
                      {supplierSelectOptions.map((s) => (
                        <SelectItem key={s.id} value={s.id}>{s.name}</SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </Field>
                <Field label={t.inventory.unit}>
                  <Select value={formData.unit} onValueChange={(v) => set('unit', v)}>
                    <SelectTrigger className={fieldControl}><SelectValue /></SelectTrigger>
                    <SelectContent className="z-[80] bg-popover border shadow-lg">
                      {UNITS.map((u) => (
                        <SelectItem key={u.value} value={u.value}>
                          {t.productDetailUi.units[u.labelKey as keyof typeof t.productDetailUi.units] as string}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </Field>
                <Field label={`${t.productDetailUi.vat} *`}>
                  <Select
                    value={formData.iva === null || formData.iva === undefined ? undefined : String(formData.iva)}
                    onValueChange={(v) => updateIVA(parseInt(v, 10))}
                  >
                    <SelectTrigger className={fieldControl}>
                      <SelectValue placeholder={t.productFormUi.ivaPlaceholder} />
                    </SelectTrigger>
                    <SelectContent className="z-[80] bg-popover border shadow-lg">
                      {ALLOWED_VAT_RATES.map((r) => (
                        <SelectItem key={r} value={String(r)}>{r}%</SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </Field>
                <Field label={t.productDetailUi.type}>
                  <Select value={formData.tipo} onValueChange={(v) => set('tipo', v)}>
                    <SelectTrigger className={fieldControl}><SelectValue /></SelectTrigger>
                    <SelectContent className="z-[80] bg-popover border shadow-lg">
                      <SelectItem value="INVENTARIO">{t.productDetailUi.inventoryType}</SelectItem>
                      <SelectItem value="SERVICO">{t.productDetailUi.serviceType}</SelectItem>
                      <SelectItem value="CONSUMIVEL">{t.productDetailUi.consumableType}</SelectItem>
                    </SelectContent>
                  </Select>
                </Field>
                <Field label={t.productDetailUi.packaging}>
                  <Input type="number" value={formData.embalagem} onChange={(e) => set('embalagem', parseInt(e.target.value, 10) || 1)} className={fieldControl} />
                </Field>
                <div className="col-span-2 flex items-start gap-2 rounded-md border bg-muted/30 px-2.5 py-2">
                  <Switch
                    id="product-vat-lock"
                    checked={!!formData.vatOverride}
                    onCheckedChange={(v) => set('vatOverride', v)}
                  />
                  <div>
                    <Label htmlFor="product-vat-lock" className="text-xs font-medium">{t.productDetailUi.vatLock}</Label>
                    <p className="text-[11px] text-muted-foreground leading-tight">{t.productDetailUi.vatLockHint}</p>
                  </div>
                </div>
              </div>
            </Section>

            <Section title={t.productDetailUi.sectionPrices}>
              <table data-plain-table="true" className="w-full min-w-[22rem] text-sm">
                <thead>
                  <tr className="text-[11px] text-muted-foreground">
                    <th className="w-8 pb-2 pr-2 text-left font-medium">{t.productDetailUi.priceLevel}</th>
                    <th className="min-w-[5.5rem] pb-2 px-1 text-right font-medium">{t.productDetailUi.exVatShort}</th>
                    <th className="min-w-[5.5rem] pb-2 px-1 text-right font-medium">{t.productDetailUi.incVatShort}</th>
                    <th className="min-w-[5.5rem] pb-2 pl-1 text-right font-medium">
                      {t.productDetailUi.pctOverPrice1}
                    </th>
                  </tr>
                </thead>
                <tbody>
                  <tr>
                    <td className="py-1.5 pr-2 text-xs font-medium whitespace-nowrap">P1</td>
                    <td className="py-1.5 px-1"><NumericInput value={formData.price} onValueChange={updatePrice} className={fieldControl} /></td>
                    <td className="py-1.5 px-1"><NumericInput value={formData.priceIVA} onValueChange={updatePriceFromIVA} className={cn(fieldControl, 'font-medium')} /></td>
                    <td className="py-1.5 pl-1">
                      <NumericInput value={markupForLevel(1)} onValueChange={(v) => updateMarkupForLevel(1, v)} className={fieldControl} />
                      <p className="mt-0.5 text-[10px] text-muted-foreground text-right">{t.productDetailUi.markupOnCost}</p>
                    </td>
                  </tr>
                  {([2, 3, 4] as const).map((lvl) => {
                    const key = `price${lvl}` as 'price2' | 'price3' | 'price4';
                    return (
                      <tr key={lvl}>
                        <td className="py-1.5 pr-2 text-xs font-medium">P{lvl}</td>
                        <td className="py-1.5 px-1">
                          <NumericInput value={formData[key]} onValueChange={(v) => setTierPrice(lvl, v)} className={fieldControl} />
                        </td>
                        <td className="py-1.5 px-1">
                          <div className={cn(fieldControl, 'flex items-center justify-end rounded-md border font-mono text-xs tabular-nums')}>
                            {incVat(formData[key])}
                          </div>
                        </td>
                        <td className="py-1.5 pl-1">
                          <NumericInput value={markupForLevel(lvl)} onValueChange={(v) => updateMarkupForLevel(lvl, v)} className={fieldControl} />
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </Section>

            <div className="space-y-3">
              <Section title={t.productDetailUi.sectionCost}>
                <Field label={t.productDetailUi.currentCost}>
                  <NumericInput value={formData.cost} onValueChange={(v) => set('cost', v)} className={fieldControl} />
                </Field>
                <div className="mt-2.5 grid grid-cols-3 gap-2">
                  <StatBox
                    label={t.productDetailUi.initialCost}
                    value={(product?.firstCost || formData.cost).toFixed(2)}
                    hint={usdRate > 0 ? ((product?.firstCost || formData.cost) / usdRate).toFixed(4) : usdHint}
                  />
                  <StatBox
                    label={t.productDetailUi.avgCost}
                    value={formData.avgCost.toFixed(2)}
                    hint={usdRate > 0 ? (formData.avgCost / usdRate).toFixed(4) : undefined}
                  />
                  <StatBox
                    label={t.productDetailUi.lastCost}
                    value={formData.lastCost.toFixed(2)}
                    hint={usdRate > 0 ? (formData.lastCost / usdRate).toFixed(4) : undefined}
                  />
                </div>
              </Section>

              <Section title={t.productDetailUi.sectionStock}>
                <div className="grid grid-cols-2 gap-2.5">
                  <Field label={t.inventory.stock}>
                    <div className={cn(fieldControl, 'flex items-center rounded-md border bg-muted/50 px-2 font-mono text-sm tabular-nums')}>
                      {isCreate ? 0 : formData.stock}
                    </div>
                  </Field>
                  <Field label={t.productDetailUi.branch}>
                    <Select value={formData.branchId} onValueChange={(v) => set('branchId', v)}>
                      <SelectTrigger className={fieldControl}><SelectValue /></SelectTrigger>
                      <SelectContent className="z-[80] bg-popover border shadow-lg">
                        <SelectItem value="all">{t.productDetailUi.all}</SelectItem>
                        {branches.map((b) => <SelectItem key={b.id} value={b.id}>{b.name}</SelectItem>)}
                      </SelectContent>
                    </Select>
                  </Field>
                  <Field label={t.productDetailUi.minQty}>
                    <Input type="number" value={formData.qtdMinima} onChange={(e) => set('qtdMinima', parseInt(e.target.value, 10) || 0)} className={fieldControl} />
                  </Field>
                  <Field label={t.productDetailUi.maxQty}>
                    <Input type="number" value={formData.qtdMaxima} onChange={(e) => set('qtdMaxima', parseInt(e.target.value, 10) || 0)} className={fieldControl} />
                  </Field>
                </div>
                <div className="mt-2.5 grid grid-cols-3 gap-2">
                  <StatBox label={t.productDetailUi.markupOnCost} value={`${margin}%`} />
                  <StatBox label={t.productDetailUi.netMargin} value={`${netMarginPct}%`} />
                  <StatBox
                    label={t.productDetailUi.packagingCost}
                    value={(formData.cost * (formData.embalagem || 1)).toFixed(2)}
                    hint={usdRate > 0 ? ((formData.cost * (formData.embalagem || 1)) / usdRate).toFixed(4) : undefined}
                  />
                </div>
              </Section>
            </div>
          </div>

          <Section title={t.productDetailUi.sectionBarcodes} className="mt-3">
            <table data-plain-table="true" className="w-full text-sm">
              <thead>
                <tr className="text-[11px] text-muted-foreground">
                  <th className="pb-2 pr-2 text-left font-medium">{t.productDetailUi.invBarcode}</th>
                  <th className="w-24 pb-2 px-1 text-left font-medium">{t.productDetailUi.packaging}</th>
                  <th className="w-28 pb-2 px-1 text-left font-medium">{t.productDetailUi.priceLc}</th>
                  <th className="w-24 pb-2 px-1 text-left font-medium">PLU</th>
                  <th className="w-28 pb-2 pl-1 text-left font-medium">{t.productDetailUi.lastCostCol}</th>
                </tr>
              </thead>
              <tbody>
                {formData.barcodes.map((bc, idx) => (
                  <tr key={idx}>
                    <td className="py-1 pr-2">
                      <Input
                        value={bc.barPrice}
                        onChange={(e) => setInvBarcode(idx, e.target.value)}
                        onBlur={() => {
                          if (idx === 0) {
                            void persistProductBarcode(formData.id || product?.id, bc.barPrice);
                          }
                        }}
                        className={fieldControl}
                      />
                    </td>
                    <td className="py-1 px-1">
                      <Input type="number" value={bc.embalagem} onChange={(e) => {
                        const b = [...formData.barcodes]; b[idx] = { ...bc, embalagem: parseInt(e.target.value, 10) || 1 };
                        set('barcodes', b);
                      }} className={fieldControl} />
                    </td>
                    <td className="py-1 px-1">
                      <Input type="number" value={bc.priceLC} onChange={(e) => {
                        const b = [...formData.barcodes]; b[idx] = { ...bc, priceLC: parseFloat(e.target.value) || 0 };
                        set('barcodes', b);
                      }} className={fieldControl} />
                    </td>
                    <td className="py-1 px-1">
                      <Input value={bc.plu} onChange={(e) => {
                        const b = [...formData.barcodes]; b[idx] = { ...bc, plu: e.target.value };
                        set('barcodes', b);
                      }} className={fieldControl} />
                    </td>
                    <td className="py-1 pl-1">
                      <Input type="number" value={bc.ultimoCusto} onChange={(e) => {
                        const b = [...formData.barcodes]; b[idx] = { ...bc, ultimoCusto: parseFloat(e.target.value) || 0 };
                        set('barcodes', b);
                      }} className={fieldControl} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            <Button
              variant="outline"
              size="sm"
              className="mt-2 h-8"
              onClick={() => set('barcodes', [...formData.barcodes, { barPrice: '', embalagem: 1, priceLC: 0, plu: '', ultimoCusto: 0 }])}
            >
              <Plus className="mr-1 h-3 w-3" /> {t.productDetailUi.addBarcode}
            </Button>
          </Section>
        </div>

        <div className="flex items-center justify-end gap-2 border-t px-5 py-3">
          {product?.id && !saveAsNew && (
            <Button
              variant="outline"
              size="sm"
              className="h-8 gap-1"
              disabled={saving}
              onClick={() => {
                if (effectiveProduct) applyCopyFromProduct(effectiveProduct);
              }}
            >
              {t.productFormUi.saveAsNew}
            </Button>
          )}
          <Button variant="outline" onClick={() => void handleSave(false)} size="sm" className="h-8 gap-1 text-foreground border-foreground hover:bg-muted" disabled={saving}>
            <Check className="w-4 h-4" /> {saving ? t.common.saving : t.common.save}
          </Button>
          <Button variant="outline" size="sm" className="h-8 gap-1" onClick={requestClose}>
            <X className="w-4 h-4" /> {t.common.cancel}
          </Button>
        </div>
      </DialogContent>
    </Dialog>

    <AlertDialog open={discardCloseOpen} onOpenChange={setDiscardCloseOpen}>
      <AlertDialogContent className="z-[80]" overlayClassName="z-[80]">
        <AlertDialogHeader>
          <AlertDialogTitle>{t.common.confirmDiscardTitle}</AlertDialogTitle>
          <AlertDialogDescription>{t.common.confirmDiscardDescription}</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>{t.common.keepEditing}</AlertDialogCancel>
          <AlertDialogAction onClick={closeDialog}>{t.common.discardAndClose}</AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
    </>
  );
}
