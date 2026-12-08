import type { Product } from '@/types/erp';

export const PRODUCT_LINE_SUGGESTION_LIMIT = 40;
export const DEFAULT_LINE_ROWS = 12;
export const ROWS_APPEND_BATCH = 6;
export const ROWS_NEAR_END_BUFFER = 2;

export const normalizeSearchText = (value: string) =>
  value.trim().toLowerCase().replace(/\s+/g, '');

const DUP_SKU_SUFFIX_RE = /-dup-[a-f0-9]+$/i;

/** Digits only, leading zeros stripped — matches 1010-00030 / 101000030 / 0101000030. */
export function digitProductCodeForMatch(code: string): string {
  const digits = String(code || '').replace(/\D/g, '');
  if (!digits) return '';
  const trimmed = digits.replace(/^0+/, '');
  return trimmed || '0';
}

/** Normalize SKU for import matching (strip repair suffix, optional leading zeros on numeric codes). */
export function canonicalProductCodeForMatch(code: string): string {
  const raw = normalizeSearchText(code).replace(DUP_SKU_SUFFIX_RE, '');
  if (/^\d+$/.test(raw)) {
    const trimmed = raw.replace(/^0+/, '');
    return trimmed || '0';
  }
  const digitKey = digitProductCodeForMatch(raw);
  if (digitKey && /^\d+$/.test(digitKey) && digitKey !== raw) return digitKey;
  return raw;
}

function productCodeMatchKeys(code: string): string[] {
  const trimmed = String(code || '').trim();
  if (!trimmed) return [];
  const keys = new Set<string>();
  keys.add(normalizeSearchText(trimmed));
  keys.add(canonicalProductCodeForMatch(trimmed));
  const digitKey = digitProductCodeForMatch(trimmed);
  if (digitKey) keys.add(digitKey);
  return Array.from(keys).filter(Boolean);
}

/** Numeric product code (digits / separators only) — use strict exact-SKU when complete. */
export const searchLooksLikeNumericCode = (rawTerm: string) => {
  const term = rawTerm.trim();
  if (!term || /\s/.test(term)) return false;
  return /^[\d.\-/]+$/.test(term);
};

export type ProductSearchTier = 'exact' | 'skuPrefix' | 'name';

export const getProductSearchTier = (product: Product, rawTerm: string): ProductSearchTier | null => {
  const term = rawTerm.trim().toLowerCase();
  if (!term) return null;

  const termCompact = normalizeSearchText(term);
  const skuCompact = normalizeSearchText(product.sku);
  const name = String(product.name || '').toLowerCase();
  const barcode = String(product.barcode || '').toLowerCase();
  const termDigits = digitProductCodeForMatch(term);
  const skuDigits = digitProductCodeForMatch(product.sku);
  const barcodeDigits = digitProductCodeForMatch(product.barcode);

  if (skuCompact === termCompact) return 'exact';
  if (barcode && barcode === term) return 'exact';
  if (termDigits && skuDigits && skuDigits === termDigits) return 'exact';
  if (termDigits && barcodeDigits && barcodeDigits === termDigits) return 'exact';
  if (termCompact.length >= 2 && skuCompact.startsWith(termCompact)) return 'skuPrefix';
  if (termDigits.length >= 4 && skuDigits.startsWith(termDigits)) return 'skuPrefix';
  // One letter/digit matches almost the whole catalog — do not scan names yet.
  if (termCompact.length >= 2 && name.includes(term)) return 'name';
  if (termCompact.length >= 3 && barcode && barcode.includes(term)) return 'name';
  if (termDigits.length >= 6 && barcodeDigits.includes(termDigits)) return 'name';
  if (termDigits.length >= 6 && skuDigits.includes(termDigits)) return 'name';

  return null;
};

const tierPriority: Record<ProductSearchTier, number> = {
  exact: 0,
  skuPrefix: 1,
  name: 2,
};

export const sortProductSearchResults = (
  a: Product,
  b: Product,
  search: string,
  branchId: string,
): number => {
  const tierA = getProductSearchTier(a, search);
  const tierB = getProductSearchTier(b, search);
  if (tierA && tierB && tierPriority[tierA] !== tierPriority[tierB]) {
    return tierPriority[tierA] - tierPriority[tierB];
  }
  if (branchId) {
    const aBranch = a.branchId === branchId ? 1 : 0;
    const bBranch = b.branchId === branchId ? 1 : 0;
    if (bBranch !== aBranch) return bBranch - aBranch;
  }
  const aStock = (a.stock ?? 0) > 0 ? 1 : 0;
  const bStock = (b.stock ?? 0) > 0 ? 1 : 0;
  if (bStock !== aStock) return bStock - aStock;
  const term = search.trim().toLowerCase();
  const aSku = (a.sku || '').toLowerCase();
  const bSku = (b.sku || '').toLowerCase();
  if (aSku === term && bSku !== term) return -1;
  if (bSku === term && aSku !== term) return 1;
  const aLen = aSku.length;
  const bLen = bSku.length;
  if (aLen !== bLen) return aLen - bLen;
  return aSku.localeCompare(bSku);
};

/** Keep the user's clicked row if it still matches; otherwise pick the closest code. */
export function pickBestProductSearchHit(
  products: Product[],
  term: string,
  current?: Product | null,
  branchId = '',
): Product | null {
  if (current && products.some((p) => p.id === current.id)) return current;
  if (products.length === 0) return null;
  const ranked = [...products].sort((a, b) => sortProductSearchResults(a, b, term, branchId));
  return ranked[0] || null;
}

export const scoreProductForBranch = (product: Product, branchId: string) => {
  let score = 0;
  if (branchId && product.branchId === branchId) score += 4;
  if ((product.stock ?? 0) > 0) score += 2;
  return score;
};

/** One row per SKU — prefer selected branch and stock > 0. */
export const dedupeProductsBySku = (items: Product[], branchId: string): Product[] => {
  const bySku = new Map<string, Product>();
  for (const p of items) {
    const key = normalizeSearchText(p.sku) || p.id;
    const prev = bySku.get(key);
    if (!prev || scoreProductForBranch(p, branchId) > scoreProductForBranch(prev, branchId)) {
      bySku.set(key, p);
    }
  }
  return Array.from(bySku.values());
};

export const filterProductsForSearch = (
  products: Product[],
  search: string,
  usedElsewhere: Set<string>,
  branchId: string,
  limit = 0,
): Product[] => {
  const term = search.trim();
  if (!term) return [];

  const termCompact = normalizeSearchText(term);
  const maxHits = limit > 0 ? Math.max(limit * 3, 80) : 0;
  const candidates: { product: Product; tier: ProductSearchTier }[] = [];

  for (const p of products) {
    if (usedElsewhere.has(p.id)) continue;
    const tier = getProductSearchTier(p, term);
    if (!tier) continue;
    candidates.push({ product: p, tier });
    if (maxHits && candidates.length >= maxHits) break;
  }

  if (candidates.length === 0) return [];

  if (searchLooksLikeNumericCode(term)) {
    const termDigits = digitProductCodeForMatch(term);
    const exactSku = candidates.filter((c) => {
      if (c.tier !== 'exact') return false;
      if (normalizeSearchText(c.product.sku) === termCompact) return true;
      if (termDigits && digitProductCodeForMatch(c.product.sku) === termDigits) return true;
      if (termDigits && digitProductCodeForMatch(c.product.barcode) === termDigits) return true;
      return false;
    });
    if (exactSku.length > 0) {
      return dedupeProductsBySku(
        exactSku.map((c) => c.product),
        branchId,
      );
    }
  }

  return dedupeProductsBySku(
    candidates.map((c) => c.product),
    branchId,
  );
};

export const newLineRowId = () => `row_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`;

/** Limit search/picker to the branch selected in the dialog header.
 *  Shared catalog rows (no branch) stay visible — qty may be 0 until purchase/transfer.
 *  Inventory grid rewrites shared company SKUs to the active branch_id so they pass this filter. */
export function filterProductsForBranch(products: Product[], branchId: string): Product[] {
  if (!branchId) return products;
  return products.filter((p) => !p.branchId || p.branchId === branchId || p.branchId === 'all');
}

/** Resolve the product row for a branch + SKU (same code, different branch ids).
 *  Prefer the selected branch; otherwise any company row so Adjust In can pick
 *  shared SKUs that exist only on Sede / another filial (server clones on post). */
export function findProductForBranchSku(
  products: Product[],
  sku: string,
  branchId: string,
): Product | undefined {
  const skuNorm = normalizeSearchText(sku);
  if (!skuNorm) return undefined;
  if (branchId) {
    const local = products.find(
      (p) => normalizeSearchText(p.sku) === skuNorm && (p.branchId || '') === branchId,
    );
    if (local) return local;
  }
  const matches = products.filter((p) => normalizeSearchText(p.sku) === skuNorm);
  if (matches.length === 0) return undefined;
  return dedupeProductsBySku(matches, branchId || '')[0];
}

/** Stock quantity for a SKU at the target branch (0 if no local row exists yet). */
export function getProductStockAtBranch(
  products: Product[],
  sku: string,
  branchId: string,
): number {
  const row = findProductForBranchSku(products, sku, branchId);
  return row?.stock ?? 0;
}

function exactImportCode(value: string): string {
  return String(value || '').trim().toLowerCase();
}

/** Leading zeros stripped only when the whole code is digits. Letters are never removed. */
function digitsOnlyImportKey(value: string): string | null {
  const raw = String(value || '').trim();
  if (!/^\d+$/.test(raw)) return null;
  return raw.replace(/^0+/, '') || '0';
}

/** One SKU across branches is one product. Two different SKUs at a fallback tier is a conflict. */
function oneImportProduct(matches: Product[], branchId: string): Product | undefined {
  if (matches.length === 0) return undefined;
  const skus = new Set(matches.map((p) => exactImportCode(p.sku)));
  if (skus.size > 1) return undefined;
  return dedupeProductsBySku(matches, branchId)[0];
}

/** Match product by SKU or barcode (prefers selected branch when duplicates exist). */
export function findProductByCodeOrBarcode(
  products: Product[],
  code: string,
  branchId: string,
): Product | undefined {
  const want = exactImportCode(code);
  if (!want) return undefined;

  const skuExact = products.filter((p) => exactImportCode(p.sku) === want);
  if (skuExact.length > 0) return oneImportProduct(skuExact, branchId);

  const barcodeExact = products.filter((p) => p.barcode && exactImportCode(p.barcode) === want);
  if (barcodeExact.length > 0) return oneImportProduct(barcodeExact, branchId);

  const wantDigits = digitsOnlyImportKey(code);
  if (!wantDigits) return undefined;

  const skuDigits = products.filter((p) => digitsOnlyImportKey(p.sku) === wantDigits);
  if (skuDigits.length > 0) return oneImportProduct(skuDigits, branchId);

  const barcodeDigits = products.filter((p) => digitsOnlyImportKey(p.barcode || '') === wantDigits);
  if (barcodeDigits.length > 0) return oneImportProduct(barcodeDigits, branchId);

  return undefined;
}

/** Resolve product for stock-entry import. Code and barcode only — no name fallback. */
export function findProductForStockEntryImport(
  products: Product[],
  codigo: string,
  branchId: string,
  _descricao?: string,
): Product | undefined {
  const code = String(codigo || '').trim();
  if (!code) return undefined;
  return findProductByCodeOrBarcode(products, code, branchId);
}

export function remapLineProductIdsForBranch<
  T extends { rowId: string; productId: string | null; search: string },
>(
  lines: T[],
  productsById: Map<string, Product>,
  allProducts: Product[],
  branchId: string,
): T[] {
  if (!branchId) return lines;
  return lines.map((line) => {
    if (!line.productId) return line;
    const product = productsById.get(line.productId);
    if (!product) return { ...line, productId: null };
    if (product.branchId === branchId) return line;
    const match = findProductForBranchSku(allProducts, product.sku, branchId);
    return {
      ...line,
      productId: match?.id ?? product.id,
      search: match ? '' : line.search || product.sku,
    };
  });
}

export const ensureRowsForIndex = <T>(lines: T[], targetRowIndex: number, createRow: () => T): T[] => {
  const minLength = targetRowIndex + ROWS_NEAR_END_BUFFER + 1;
  if (lines.length >= minLength) return lines;
  const toAdd = Math.max(ROWS_APPEND_BATCH, minLength - lines.length);
  return [...lines, ...Array.from({ length: toAdd }, () => createRow())];
};
