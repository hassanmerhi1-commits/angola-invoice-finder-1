import type { AccountType, BalanceSheetAccountRow } from '@/types/accounting';

const NORMAL_NATURE: Record<AccountType, 'debit' | 'credit'> = {
  asset: 'debit',
  expense: 'debit',
  liability: 'credit',
  equity: 'credit',
  revenue: 'credit',
};

export type BalanceSheetField =
  | 'current_balance'
  | 'previous_balance'
  | 'year_open_balance'
  | 'previous_year_open_balance';

/**
 * API closings are signed by the account's own nature. A contra account (IVA dedutível 3451
 * under liabilities, amortizações 18x under assets) has the opposite nature and counts against
 * its section.
 */
export function sectionValue(row: BalanceSheetAccountRow, field: BalanceSheetField): number {
  const value = Number(row[field]) || 0;
  const normal = NORMAL_NATURE[row.account_type];
  if (!normal || !row.account_nature) return value;
  return row.account_nature === normal ? value : -value;
}

export function sumSection(
  rows: BalanceSheetAccountRow[],
  type: AccountType,
  field: BalanceSheetField,
): number {
  return rows
    .filter((row) => row.account_type === type)
    .reduce((sum, row) => sum + sectionValue(row, field), 0);
}

function profitThrough(rows: BalanceSheetAccountRow[], field: BalanceSheetField): number {
  return sumSection(rows, 'revenue', field) - sumSection(rows, 'expense', field);
}

/** Profit of the fiscal year of each column, and all earlier years as retained earnings. */
export function balanceSheetResults(rows: BalanceSheetAccountRow[]) {
  const lifetimeCurrent = profitThrough(rows, 'current_balance');
  const lifetimePrevious = profitThrough(rows, 'previous_balance');
  const serverSplitsYears = rows.some((row) => row.year_open_balance !== undefined);
  if (!serverSplitsYears) {
    return {
      netCurrent: lifetimeCurrent,
      netPrevious: lifetimePrevious,
      retainedCurrent: 0,
      retainedPrevious: 0,
    };
  }
  const retainedCurrent = profitThrough(rows, 'year_open_balance');
  const retainedPrevious = profitThrough(rows, 'previous_year_open_balance');
  return {
    netCurrent: lifetimeCurrent - retainedCurrent,
    netPrevious: lifetimePrevious - retainedPrevious,
    retainedCurrent,
    retainedPrevious,
  };
}
