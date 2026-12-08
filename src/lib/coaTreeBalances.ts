import { Account } from '@/types/accounting';

/** Stable map key for COA ids (UUID case / driver string vs object). */
export function coaIdKey(value: unknown): string {
  return String(value || '').trim().toLowerCase();
}

/** 451, 455, 4510, 4552 — not 455 then 451 then 4510. */
export function compareAccountCodes(a: string, b: string): number {
  return String(a || '').localeCompare(String(b || ''), undefined, {
    numeric: true,
    sensitivity: 'base',
  });
}

function sortAccountsByCode(items: Account[]): Account[] {
  return [...items].sort((left, right) => compareAccountCodes(left.code, right.code));
}

/** Direct children by parent_id (O(n) once). */
export function buildChildrenByParentId(accounts: Account[]): Map<string, Account[]> {
  const map = new Map<string, Account[]>();
  for (const a of accounts) {
    const pid = coaIdKey(a.parent_id);
    if (!pid) continue;
    const list = map.get(pid);
    if (list) list.push(a);
    else map.set(pid, [a]);
  }
  return map;
}

/** Closest group by PGC code for a row whose parent_id is missing from the list. */
function closestPrefixGroup(account: Account, accounts: Account[]): Account | null {
  const code = String(account.code || '');
  if (!code) return null;
  let best: Account | null = null;
  for (const cand of accounts) {
    if (coaIdKey(cand.id) === coaIdKey(account.id)) continue;
    const cCode = String(cand.code || '');
    if (!cCode || code.length <= cCode.length || !code.startsWith(cCode)) continue;
    // 4510 is the next cash number after 459, not a child of 451.
    if (!cand.is_header && cCode.length > 2) continue;
    if (!best || String(best.code || '').length < cCode.length) best = cand;
  }
  return best;
}

/**
 * Rolled balances for tree display: own postings + descendants.
 * Every account sits under exactly one parent (its parent_id, or the closest code-prefix group when
 * that link is missing), so a balance is counted once at each level above it.
 * Computed once per accounts list — never per-row on click.
 */
export function buildRolledBalanceById(accounts: Account[]): Map<string, number> {
  const byId = new Map(accounts.map((a) => [coaIdKey(a.id), a]));
  const kidsByParent = new Map<string, Account[]>();
  for (const a of accounts) {
    const pid = coaIdKey(a.parent_id);
    let parentKey = pid && pid !== coaIdKey(a.id) && byId.has(pid) ? pid : '';
    if (!parentKey) {
      const group = closestPrefixGroup(a, accounts);
      parentKey = group ? coaIdKey(group.id) : '';
    }
    if (!parentKey) continue;
    const list = kidsByParent.get(parentKey);
    if (list) list.push(a);
    else kidsByParent.set(parentKey, [a]);
  }

  const memo = new Map<string, number>();
  const visiting = new Set<string>();

  const roll = (key: string): number => {
    if (memo.has(key)) return memo.get(key)!;
    const acc = byId.get(key);
    if (!acc) return 0;
    const own = Number(acc.current_balance) || 0;
    if (visiting.has(key)) return own;
    visiting.add(key);
    let sum = own;
    for (const kid of kidsByParent.get(key) || []) {
      sum += roll(coaIdKey(kid.id));
    }
    visiting.delete(key);
    memo.set(key, sum);
    return sum;
  };

  const rolled = new Map<string, number>();
  for (const a of accounts) {
    const total = roll(coaIdKey(a.id));
    rolled.set(a.id, total);
    rolled.set(coaIdKey(a.id), total);
  }
  return rolled;
}

/**
 * Every filtered account must appear as a root or a child. parent_id mismatches
 * (UUID case/format) used to nest a supplier under 321 and then fail to find
 * the children list — the row existed in the API and never painted.
 */
export function buildVisibleCoaForest(accounts: Account[]): {
  roots: Account[];
  childrenByParent: Map<string, Account[]>;
} {
  const byId = new Map(accounts.map((a) => [coaIdKey(a.id), a]));
  const childrenByParent = new Map<string, Account[]>();
  const placed = new Set<string>();

  const attach = (parentKey: string, child: Account) => {
    const list = childrenByParent.get(parentKey);
    if (list) list.push(child);
    else childrenByParent.set(parentKey, [child]);
    placed.add(coaIdKey(child.id));
  };

  // Only nest under a parent that is actually in this list.
  for (const a of accounts) {
    const pid = coaIdKey(a.parent_id);
    if (pid && pid !== coaIdKey(a.id) && byId.has(pid)) attach(pid, a);
  }

  // A row whose parent is absent — filtered out by a search, or a broken parent_id —
  // still has to appear. Nest it under the closest ancestor by PGC code, else promote
  // it to a root. Registering it under a missing parent dropped it from the tree.
  for (const a of accounts) {
    if (placed.has(coaIdKey(a.id))) continue;
    const code = String(a.code || '');
    if (!code) continue;
    let best: Account | null = null;
    for (const cand of accounts) {
      if (coaIdKey(cand.id) === coaIdKey(a.id)) continue;
      const cCode = String(cand.code || '');
      if (!cCode || code.length <= cCode.length || !code.startsWith(cCode)) continue;
      // 4510 is the next cash number after 459, not a child of 451.
      if (!cand.is_header && cCode.length > 2) continue;
      if (!best || String(best.code || '').length < cCode.length) best = cand;
    }
    if (best) attach(coaIdKey(best.id), a);
  }

  const roots = sortAccountsByCode(accounts.filter((a) => !placed.has(coaIdKey(a.id))));
  for (const [key, kids] of childrenByParent) {
    childrenByParent.set(key, sortAccountsByCode(kids));
  }
  return { roots, childrenByParent };
}

/** Any row that has nested children — including PGC “leaves” like 311/321. */
export function idsOfAccountsWithChildren(
  accounts: Account[],
  childrenByParent: Map<string, Account[]>,
): string[] {
  const ids: string[] = [];
  for (const a of accounts) {
    if ((childrenByParent.get(coaIdKey(a.id))?.length ?? 0) > 0) {
      ids.push(coaIdKey(a.id));
    }
  }
  return ids;
}

/** Walk parent_id so a new leaf (supplier, caixa, bank, …) is not left under a collapsed row. */
export function ancestorIdsOf(account: Account, byId: Map<string, Account>): string[] {
  const ids: string[] = [];
  const seen = new Set<string>();
  let pid = coaIdKey(account.parent_id);
  while (pid && !seen.has(pid)) {
    seen.add(pid);
    ids.push(pid);
    const parent = byId.get(pid);
    if (!parent) break;
    pid = coaIdKey(parent.parent_id);
  }
  return ids;
}
