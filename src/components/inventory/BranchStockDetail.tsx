import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { Product, Branch } from '@/types/erp';
import { Card, CardContent } from '@/components/ui/card';
import {
  Table,
  TableBody,
  TableCell,
  TableFooter,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { formatBranchDisplayName } from '@/lib/branchDisplay';
import { useTranslation } from '@/i18n';
import { api } from '@/lib/api/client';

interface BranchStockDetailProps {
  selectedProduct: Product | null;
  /** Kept for call-site compatibility; qty now loads via stock-by-sku. */
  allBranchProducts?: Record<string, Product[]>;
  branchList: Branch[];
}

type BranchStockRow = {
  branchId: string;
  branchName: string;
  isMain: boolean;
  stock: number;
};

type ApiStockRow = {
  branchId: string;
  branchName: string;
  branchCode?: string;
  isMain?: boolean;
  stock: number;
};

const STOCK_BY_SKU_TTL_MS = 60_000;
const stockBySkuCache = new Map<string, { at: number; rows: ApiStockRow[] }>();
const stockBySkuInflight = new Map<string, Promise<ApiStockRow[]>>();

function stockBySkuCacheKey(sku: string, productId?: string) {
  return `${sku.trim()}|${String(productId || '').trim()}`;
}

function branchIdKey(id: string): string {
  return String(id || '').trim().toLowerCase().replace(/-/g, '');
}

export function mergeBranchStockRows(
  apiRows: ApiStockRow[],
  branchList: Branch[],
): BranchStockRow[] {
  const byId = new Map<string, ApiStockRow>();
  for (const row of apiRows) {
    const key = branchIdKey(row.branchId);
    if (!key) continue;
    const prev = byId.get(key);
    byId.set(key, prev
      ? { ...row, stock: (Number(prev.stock) || 0) + (Number(row.stock) || 0) }
      : row);
  }

  const used = new Set<string>();
  const merged: BranchStockRow[] = (branchList.length > 0 ? branchList : []).map((branch) => {
    const key = branchIdKey(branch.id);
    used.add(key);
    const hit = byId.get(key);
    return {
      branchId: branch.id,
      branchName: formatBranchDisplayName(branch),
      isMain: Boolean(branch.isMain),
      stock: Number(hit?.stock ?? 0),
    };
  });

  if (merged.length === 0) {
    for (const row of apiRows) {
      merged.push({
        branchId: String(row.branchId),
        branchName: String(row.branchName || row.branchCode || row.branchId),
        isMain: Boolean(row.isMain),
        stock: Number(row.stock) || 0,
      });
    }
    return merged;
  }

  for (const [key, row] of byId) {
    if (used.has(key)) continue;
    if (!(Number(row.stock) > 0.0001)) continue;
    merged.push({
      branchId: String(row.branchId),
      branchName: String(row.branchName || row.branchCode || row.branchId),
      isMain: Boolean(row.isMain),
      stock: Number(row.stock) || 0,
    });
  }
  return merged;
}

async function loadStockBySkuCached(sku: string, productId?: string): Promise<ApiStockRow[]> {
  const key = stockBySkuCacheKey(sku, productId);
  const hit = stockBySkuCache.get(key);
  if (hit && Date.now() - hit.at < STOCK_BY_SKU_TTL_MS) return hit.rows;
  const pending = stockBySkuInflight.get(key);
  if (pending) return pending;
  const request = (async () => {
    const result = await api.products.stockBySku(sku, productId);
    if (result.error) throw new Error(result.error);
    const rows = Array.isArray(result.data?.rows) ? result.data.rows : [];
    stockBySkuCache.set(key, { at: Date.now(), rows });
    return rows;
  })();
  stockBySkuInflight.set(key, request);
  try {
    return await request;
  } finally {
    stockBySkuInflight.delete(key);
  }
}

/** Warm Qtd detalhada before the tab is opened. */
export function prefetchStockBySku(sku: string, productId?: string) {
  const trimmed = String(sku || '').trim();
  if (!trimmed) return;
  void loadStockBySkuCached(trimmed, productId).catch(() => undefined);
}

export function BranchStockDetail({
  selectedProduct,
  branchList,
}: BranchStockDetailProps) {
  const { t, language } = useTranslation();
  const uiLocale = language === 'pt' ? 'pt-AO' : 'en-US';
  const ui = t.inventoryPageUi.branchStockDetail;
  const [rows, setRows] = useState<BranchStockRow[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const sku = String(selectedProduct?.sku || '').trim();
  const branchIdsKey = useMemo(
    () => branchList.map((b) => b.id).join(','),
    [branchList],
  );

  useEffect(() => {
    if (!selectedProduct || !sku) {
      setRows([]);
      setLoading(false);
      setError(null);
      return;
    }

    let cancelled = false;
    const cached = stockBySkuCache.get(stockBySkuCacheKey(sku, selectedProduct.id));
    const cacheFresh = Boolean(cached && Date.now() - cached.at < STOCK_BY_SKU_TTL_MS);
    if (!cacheFresh) setLoading(true);
    setError(null);

    void (async () => {
      try {
        const apiRows = await loadStockBySkuCached(sku, selectedProduct.id);
        if (cancelled) return;
        const merged = mergeBranchStockRows(apiRows, branchList);

        merged.sort((a, b) => {
          if (a.isMain && !b.isMain) return -1;
          if (!a.isMain && b.isMain) return 1;
          return a.branchName.localeCompare(b.branchName, uiLocale);
        });
        setRows(merged);
      } catch (e) {
        if (cancelled) return;
        setRows([]);
        setError(e instanceof Error ? e.message : String(e));
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [selectedProduct?.id, sku, branchIdsKey, uiLocale, branchList]);

  const totalStock = useMemo(
    () => rows.reduce((sum, b) => sum + b.stock, 0),
    [rows],
  );
  const unit = selectedProduct?.unit || 'UN';

  if (!selectedProduct) {
    return (
      <Card>
        <CardContent className="py-12 text-center text-muted-foreground">{ui.selectProduct}</CardContent>
      </Card>
    );
  }

  if (loading && rows.length === 0) {
    return (
      <Card>
        <CardContent className="py-12 text-center text-muted-foreground">{t.common.loading}</CardContent>
      </Card>
    );
  }

  if (error && rows.length === 0) {
    return (
      <Card>
        <CardContent className="py-12 text-center text-destructive">{error}</CardContent>
      </Card>
    );
  }

  return (
    <div className="max-w-lg">
      <Table>
        <TableHeader>
          <TableRow className="hover:bg-transparent">
            <TableHead>{ui.colBranch}</TableHead>
            <TableHead className="text-right w-[120px]">{ui.colQuantity}</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {rows.length === 0 ? (
            <TableRow className="hover:bg-transparent">
              <TableCell colSpan={2} className="text-center py-8 text-muted-foreground">
                {ui.noBranches}
              </TableCell>
            </TableRow>
          ) : (
            rows.map((row) => (
              <TableRow key={row.branchId}>
                <TableCell className="font-medium">{row.branchName}</TableCell>
                <TableCell className="text-right font-mono tabular-nums">{row.stock}</TableCell>
              </TableRow>
            ))
          )}
        </TableBody>
        {rows.length > 0 && (
          <TableFooter>
            <TableRow className="hover:bg-transparent">
              <TableCell className="font-semibold">{ui.footerTotal}</TableCell>
              <TableCell className="text-right font-bold font-mono tabular-nums">
                {totalStock} {unit}
              </TableCell>
            </TableRow>
          </TableFooter>
        )}
      </Table>
    </div>
  );
}

/** Compact branch qty list for product pickers (purchase + sales invoice). */
export function BranchQtyPeek({
  sku,
  productId,
  className,
}: {
  sku?: string;
  productId?: string;
  className?: string;
}) {
  const { t, language } = useTranslation();
  const ui = t.inventoryPageUi.branchStockDetail;
  const uiLocale = language === 'pt' ? 'pt-AO' : 'en-US';
  const [rows, setRows] = useState<BranchStockRow[]>([]);
  const [loading, setLoading] = useState(false);
  const code = String(sku || '').trim();

  useEffect(() => {
    if (!code) {
      setRows([]);
      setLoading(false);
      return;
    }
    let cancelled = false;
    setLoading(true);
    void (async () => {
      try {
        const apiRows = await loadStockBySkuCached(code, productId);
        if (cancelled) return;
        const merged = mergeBranchStockRows(apiRows, []);
        merged.sort((a, b) => a.branchName.localeCompare(b.branchName, uiLocale));
        setRows(merged);
      } catch {
        if (!cancelled) setRows([]);
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [code, productId, uiLocale]);

  const total = rows.reduce((sum, row) => sum + row.stock, 0);

  let body: ReactNode;
  if (!code) {
    body = <p className="px-2 py-3 text-[11px] text-muted-foreground">{ui.selectProduct}</p>;
  } else if (loading && rows.length === 0) {
    body = <p className="px-2 py-3 text-[11px] text-muted-foreground">{t.common.loading}</p>;
  } else if (rows.length === 0) {
    body = <p className="px-2 py-3 text-[11px] text-muted-foreground">{ui.noBranches}</p>;
  } else {
    body = (
      <ul className="max-h-52 overflow-auto">
        {rows.map((row) => (
          <li key={row.branchId} className="flex items-center justify-between gap-2 px-2 py-0.5 text-[11px]">
            <span className="truncate" title={row.branchName}>{row.branchName}</span>
            <span className="shrink-0 font-mono tabular-nums">{row.stock}</span>
          </li>
        ))}
      </ul>
    );
  }

  return (
    <div className={className}>
      <div className="flex items-center justify-between border-b bg-muted/50 px-2 py-1 text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">
        <span>{ui.colBranch}</span>
        <span>{ui.colQuantity}</span>
      </div>
      {body}
      {rows.length > 0 && (
        <div className="flex items-center justify-between border-t px-2 py-1 text-[11px] font-semibold">
          <span>{ui.footerTotal}</span>
          <span className="font-mono tabular-nums">{total}</span>
        </div>
      )}
    </div>
  );
}
