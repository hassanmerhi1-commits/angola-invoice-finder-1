import { useCallback, useEffect, useState } from 'react';
import { api } from '@/lib/api/client';
import { loadAllPages } from '@/lib/reports/loadAllPages';
import type { CreditNote, DebitNote } from '@/types/erp';

/**
 * Credit notes and debit notes for report netting — every page in the period.
 */
export function useReportCreditNotes(
  branchId?: string,
  opts?: { dateFrom?: string; dateTo?: string },
) {
  const [creditNotes, setCreditNotes] = useState<CreditNote[]>([]);
  const [debitNotes, setDebitNotes] = useState<DebitNote[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [truncated, setTruncated] = useState(false);

  const dateFrom = opts?.dateFrom;
  const dateTo = opts?.dateTo;

  const refresh = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [credits, debits] = await Promise.all([
        loadAllPages<CreditNote>((offset, limit) =>
          api.fiscalDocuments.listCreditNotes(branchId || undefined, {
            dateFrom: dateFrom || undefined,
            dateTo: dateTo || undefined,
            limit,
            offset,
          }).then((res) => {
            if (res.error) throw new Error(res.error);
            return (res.data || []) as CreditNote[];
          }),
        ),
        loadAllPages<DebitNote>((offset, limit) =>
          api.fiscalDocuments.listDebitNotes(branchId || undefined, {
            dateFrom: dateFrom || undefined,
            dateTo: dateTo || undefined,
            limit,
            offset,
          }).then((res) => {
            if (res.error) throw new Error(res.error);
            return (res.data || []) as DebitNote[];
          }),
        ),
      ]);
      setCreditNotes(credits.rows);
      setDebitNotes(debits.rows);
      setTruncated(credits.truncated || debits.truncated);
    } catch (e) {
      console.warn('[useReportCreditNotes] list failed:', e);
      setCreditNotes([]);
      setDebitNotes([]);
      setTruncated(false);
      setError(e instanceof Error ? e.message : 'Failed to load credit notes');
    } finally {
      setLoading(false);
    }
  }, [branchId, dateFrom, dateTo]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  return { creditNotes, debitNotes, loading, error, truncated, refresh };
}
