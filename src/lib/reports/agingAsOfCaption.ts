/** Past report end date: balances are reconstructed. Today and later stay "open now". */
export function isPastAgingAsOf(asOf: string, today: string): boolean {
  return Boolean(asOf) && asOf < today;
}

export function formatAgingAsOfDate(asOf: string, locale: string): string {
  const [y, m, d] = asOf.split('-').map(Number);
  if (!y || !m || !d) return asOf;
  return new Date(y, m - 1, d).toLocaleDateString(locale);
}
