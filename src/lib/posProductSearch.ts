import { resolveProductCategoryName, inventoryFoodCategoryLabel, type InventoryUiLanguage } from '@/lib/inventoryFoodCategories';
import type { Category, Product } from '@/types/erp';

/** Leading zeros dropped. Null unless the whole code is digits — letter prefixes stay distinct (CX-100123 ≠ UN-100123). */
function allDigitKey(value: string | null | undefined): string | null {
  const trimmed = String(value || '').trim();
  if (!/^\d+$/.test(trimmed)) return null;
  return trimmed.replace(/^0+/, '') || '0';
}

function posCodeMatches(product: Product, rawTerm: string): boolean {
  const q = rawTerm.trim();
  if (!q) return false;
  const lower = q.toLowerCase();
  if (product.name.toLowerCase().includes(lower)) return true;
  if (product.sku.toLowerCase().includes(lower)) return true;
  if (product.barcode && product.barcode.toLowerCase().includes(lower)) return true;
  const qDigits = allDigitKey(q);
  if (!qDigits || qDigits.length < 6) return false;
  const skuDigits = allDigitKey(product.sku);
  const barcodeDigits = allDigitKey(product.barcode);
  return skuDigits === qDigits
    || barcodeDigits === qDigits
    || (!!skuDigits && skuDigits.includes(qDigits))
    || (!!barcodeDigits && barcodeDigits.includes(qDigits));
}

/** Short queries can match thousands of rows; the list is not virtualized. */
export const POS_SEARCH_MAX_RESULTS = 50;

/** Products in stock matching code or name (for POS browse filter). */
export function filterPosProductsBySearch(products: Product[], term: string): Product[] {
  const q = term.trim();
  if (!q) return [];

  const lower = q.toLowerCase();
  const available = products.filter((p) => p.isActive && (Number(p.stock) || 0) > 0);

  return available
    .filter((p) => posCodeMatches(p, q))
    .sort((a, b) => {
      const qDigits = allDigitKey(q);
      const aSku = a.sku.toLowerCase() === lower
        || String(a.barcode || '').trim().toLowerCase() === lower
        || (qDigits != null && (
          allDigitKey(a.sku) === qDigits
          || allDigitKey(a.barcode) === qDigits
        ));
      const bSku = b.sku.toLowerCase() === lower
        || String(b.barcode || '').trim().toLowerCase() === lower
        || (qDigits != null && (
          allDigitKey(b.sku) === qDigits
          || allDigitKey(b.barcode) === qDigits
        ));
      if (aSku && !bSku) return -1;
      if (!aSku && bSku) return 1;
      const aName = a.name.toLowerCase().startsWith(lower);
      const bName = b.name.toLowerCase().startsWith(lower);
      if (aName && !bName) return -1;
      if (!aName && bName) return 1;
      return a.name.localeCompare(b.name);
    })
    .slice(0, POS_SEARCH_MAX_RESULTS);
}

export function getPosNavigableSearchResults(
  products: Product[],
  searchTerm: string,
  selectedCategory: string | null,
  categories: Category[],
  language: InventoryUiLanguage = 'pt',
): Product[] {
  const term = searchTerm.trim();
  if (!term) return [];

  if (!selectedCategory) {
    return filterPosProductsBySearch(products, term);
  }

  const bucket = buildPosCategoryBuckets(products, categories, language).find((b) => b.name === selectedCategory);
  if (!bucket) return filterPosProductsBySearch(products, term);

  return bucket.products
    .filter((p) => posCodeMatches(p, term))
    .slice(0, POS_SEARCH_MAX_RESULTS);
}

function distinctProducts(products: Product[]): Product[] {
  const seen = new Set<string>();
  const out: Product[] = [];
  for (const product of products) {
    const id = String(product.id || '');
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(product);
  }
  return out;
}

/** Rows sharing one SKU are the same article (catalog + branch copies), not an ambiguity. */
function soleProduct(products: Product[]): Product | null {
  const distinct = distinctProducts(products);
  const skus = new Set(distinct.map((p) => String(p.sku || '').trim().toLowerCase()));
  if (distinct.length === 0 || skus.size !== 1) return null;
  return distinct[0];
}

/** Find a single product by barcode, SKU, or unique name match (POS quick-add). */
export function findPosProductByCode(products: Product[], term: string): Product | null {
  const q = term.trim();
  if (!q) return null;

  const lower = q.toLowerCase();
  const available = products.filter((p) => p.isActive && (Number(p.stock) || 0) > 0);

  const skuHits = available.filter((p) => String(p.sku || '').trim().toLowerCase() === lower);
  if (skuHits.length > 0) return skuHits[0];

  const barcodeHits = available.filter((p) => {
    const barcode = String(p.barcode || '').trim();
    return barcode !== '' && barcode.toLowerCase() === lower;
  });
  if (barcodeHits.length > 0) return soleProduct(barcodeHits);

  // Fallback: leading zeros only, and only when both the typed code and the
  // SKU/barcode are entirely digits. More than one product is ambiguous.
  const qDigits = allDigitKey(q);
  if (qDigits) {
    const digitHits = available.filter((p) => {
      const skuKey = allDigitKey(p.sku);
      const barcodeKey = allDigitKey(p.barcode);
      return skuKey === qDigits || barcodeKey === qDigits;
    });
    if (digitHits.length > 0) return soleProduct(digitHits);
  }

  const nameHits = available.filter((p) => p.name.toLowerCase() === lower);
  if (nameHits.length > 0) return soleProduct(nameHits);

  const partial = available.filter((p) => posCodeMatches(p, q));
  if (partial.length > 0) return soleProduct(partial);
  return null;
}

export type PosCategoryBucket = {
  name: string;
  color?: string;
  products: Product[];
};

export function buildPosCategoryBuckets(
  products: Product[],
  categories: Category[],
  language: InventoryUiLanguage = 'pt',
): PosCategoryBucket[] {
  const inStock = products.filter((p) => p.isActive && (Number(p.stock) || 0) > 0);
  const map = new Map<string, PosCategoryBucket>();

  for (const product of inStock) {
    const resolved = resolveProductCategoryName(product.category, categories, language);
    const name = inventoryFoodCategoryLabel(resolved, language);
    if (!map.has(name)) {
      const cat = categories.find((c) => c.name === resolved || c.name === name);
      map.set(name, { name, color: cat?.color, products: [] });
    }
    map.get(name)!.products.push(product);
  }

  return [...map.values()]
    .map((bucket) => ({
      ...bucket,
      products: [...bucket.products].sort((a, b) => a.name.localeCompare(b.name)),
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
}
