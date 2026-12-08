import { useState, useMemo, useEffect, useRef, useCallback, memo, startTransition } from 'react';
import { useNavigate, useLocation } from 'react-router-dom';
import { useTranslation, type TranslationKeys } from '@/i18n';
import { useChartOfAccounts } from '@/hooks/useChartOfAccounts';
import { Account, AccountType, AccountFormData, getDefaultNature } from '@/types/accounting';
import { resolveAccountDisplayName, resolveAccountTypeLabel } from '@/lib/chartOfAccountsDisplay';
import {
  ancestorIdsOf,
  buildRolledBalanceById,
  buildVisibleCoaForest,
  coaIdKey,
  compareAccountCodes,
  idsOfAccountsWithChildren,
} from '@/lib/coaTreeBalances';
import { prefetchAccountLedger } from '@/lib/ledgerPrefetch';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Badge } from '@/components/ui/badge';
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from '@/components/ui/dialog';
import { Label } from '@/components/ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { Checkbox } from '@/components/ui/checkbox';
import { Textarea } from '@/components/ui/textarea';
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { toast } from 'sonner';
import { api, isAuthFailureMessage } from '@/lib/api/client';
import { isCityLedgerOfflineError } from '@/lib/api/config';
import { CLIENTS_CHANGED_EVENT, SUPPLIERS_CHANGED_EVENT } from '@/lib/storage';
import {
  Search, Edit2, Trash2, RefreshCw,
  FileText, Receipt, CreditCard, Banknote,
  ChevronRight, ChevronDown, Printer, Download, Upload, Eye, Plus, X, FolderPlus
} from 'lucide-react';
import { cn } from '@/lib/utils';
import { readFocusId, readNexorSearchFocus, readAppSearchParams, scrollToNexorRow } from '@/lib/searchFocus';
import { NEXOR_TAB_TRIGGER, NEXOR_TOOLBAR_BTN_SM } from '@/lib/nexorToolbarStyles';
import { NEXOR_TOOLBAR } from '@/lib/nexorToolbarEvents';
import AccountLedgerDialog from '@/components/accounting/AccountLedgerDialog';
import { ChartOfAccountsNewMenu } from '@/components/accounting/ChartOfAccountsNewMenu';
import { ClientFormDialog } from '@/components/clients/ClientFormDialog';
import { SupplierFormDialog } from '@/components/suppliers/SupplierFormDialog';
import { chartNewActionTab, type ChartNewAction } from '@/lib/chartOfAccountsNewActions';
import { accountingForTab, COA_DISPLAY_TABS, resolveDisplayTab, type CoaDisplayTab } from '@/lib/coaDisplayTab';
import { useBranchContext } from '@/contexts/BranchContext';
import { useClients, useSuppliers } from '@/hooks/useERP';
import {
  CASH_PARENT_CODE,
  defaultBranchCaixaName,
  isBranchCaixaLeaf,
  isReservedCashCode,
} from '@/lib/chartOfAccountsEngine';
import { isCashCategoryParent, isCompactCategoryParent, isEightDigitAccountCode, nextCompactChildCode, nextEntityAccountCode, postingParentAccount } from '@/lib/entityAccounts';

// Category tabs
// Angola PGC (novo com IVA) — no-dot numbering. Tabs map to PGC class/main codes:
// 31 Clientes, 32 Fornecedores, 45 Caixa, 42/43/44 Depósitos, 36/72 Pessoal,
// class 6 Proveitos (revenue), class 7 Custos (expense), class 5 Capital.
// Class 2 Existências stays an asset on the books; the Custos tab shows it for daily use.
const isExistenciasAccount = (account: Pick<Account, 'code'>) =>
  String(account.code || '').startsWith('2');

type PartyContact = { nif: string; phone: string };

function partyPhone(phone?: string, accountantPhone?: string) {
  const manager = String(phone || '').trim();
  const accountant = String(accountantPhone || '').trim();
  if (manager && accountant && manager !== accountant) return `${manager} · ${accountant}`;
  return manager || accountant;
}

/** Same company if the only difference is a comma, an accent, or LDA / SA. */
function partyNameKey(value: string) {
  return String(value || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[.,]/g, ' ')
    .replace(/\b(lda|ltda|limitada|sa|sarl|llc|inc|co)\b/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

function nifKey(value: string) {
  return String(value || '').replace(/[^0-9a-z]/gi, '').toLowerCase();
}

function labeledNif(value: string) {
  return String(value || '').match(/NIF\s*:?\s*([0-9A-Za-z]+)/i)?.[1]?.trim() || '';
}

function preferContact(current: PartyContact | undefined, next: PartyContact) {
  if (!current) return next;
  const score = (row: PartyContact) => (row.nif ? 2 : 0) + (row.phone ? 1 : 0);
  return score(next) >= score(current) ? next : current;
}

function buildPartyIndex(rows: { name?: string; nif?: string; phone?: string; accountantPhone?: string }[]) {
  const byName = new Map<string, PartyContact>();
  const byNif = new Map<string, PartyContact>();
  for (const row of rows) {
    const contact = {
      nif: String(row.nif || '').trim(),
      phone: partyPhone(row.phone, row.accountantPhone),
    };
    const name = partyNameKey(row.name || '');
    if (name) byName.set(name, preferContact(byName.get(name), contact));
    const nif = nifKey(row.nif || '');
    if (nif) byNif.set(nif, preferContact(byNif.get(nif), contact));
  }
  return { byName, byNif };
}

function contactForAccount(
  account: Account,
  index: { byName: Map<string, PartyContact>; byNif: Map<string, PartyContact> } | null,
): PartyContact | null {
  const code = String(account.code || '');
  if (!index || !/^(31|32)/.test(code) || !isEightDigitAccountCode(code)) return null;
  const writtenNif = labeledNif(account.description || '');
  const nif = nifKey(writtenNif);
  const matched = (nif && index.byNif.get(nif)) || index.byName.get(partyNameKey(account.name)) || null;
  const shownNif = matched?.nif || writtenNif;
  const phone = matched?.phone || '';
  if (!shownNif && !phone) return null;
  return { nif: shownNif, phone };
}

const CATEGORY_TABS = [
  { key: 'clientes', labelKey: 'tabCustomers', filter: (a: Account) => String(a.code || '').startsWith('31') },
  { key: 'fornecedores', labelKey: 'tabSuppliers', filter: (a: Account) => String(a.code || '').startsWith('32') },
  { key: 'caixa', labelKey: 'tabCash', filter: (a: Account) => String(a.code || '').startsWith('45') },
  { key: 'bancos', labelKey: 'tabBanks', filter: (a: Account) => {
    const code = String(a.code || '');
    return code.startsWith('42') || code.startsWith('43') || code.startsWith('44');
  } },
  { key: 'ativos', labelKey: 'tabAssets', filter: (a: Account) => a.account_type === 'asset' && !isExistenciasAccount(a) },
  { key: 'recebimentos', labelKey: 'tabRevenue', filter: (a: Account) => a.account_type === 'revenue' },
  { key: 'custos', labelKey: 'tabExpenses', filter: (a: Account) => a.account_type === 'expense' || isExistenciasAccount(a) },
  { key: 'funcionarios', labelKey: 'tabEmployees', filter: (a: Account) => {
    const code = String(a.code || '');
    return code.startsWith('36') || code.startsWith('72');
  } },
  { key: 'capital', labelKey: 'tabEquity', filter: (a: Account) => a.account_type === 'equity' },
  { key: 'todos', labelKey: 'tabAll', filter: () => true },
] as const;

const inferAccountTab = (
  account: Account,
  allAccounts: Account[],
  preferredTab?: string,
): CoaDisplayTab => {
  const byId = new Map(allAccounts.map((row) => [String(row.id), row]));
  const override = resolveDisplayTab(account, byId);
  if (override) return override;
  if (preferredTab && preferredTab !== 'todos') {
    const preferred = CATEGORY_TABS.find((tab) => tab.key === preferredTab);
    if (preferred && preferred.filter(account)) return preferredTab as CoaDisplayTab;
  }
  for (const tab of CATEGORY_TABS) {
    if (tab.key === 'todos') continue;
    if (tab.filter(account)) return tab.key as CoaDisplayTab;
  }
  return 'ativos';
};

const TAB_ACCOUNT_DEFAULTS: Record<string, { accountType: AccountType; preferredParentCodes: string[] }> = {
  clientes: { accountType: 'asset', preferredParentCodes: ['311', '31'] },
  fornecedores: { accountType: 'liability', preferredParentCodes: ['321', '32'] },
  caixa: { accountType: 'asset', preferredParentCodes: ['45'] },
  bancos: { accountType: 'asset', preferredParentCodes: ['43', '42', '44'] },
  ativos: { accountType: 'asset', preferredParentCodes: ['11'] },
  recebimentos: { accountType: 'revenue', preferredParentCodes: ['61', '62'] },
  custos: { accountType: 'expense', preferredParentCodes: ['71', '75', '21'] },
  funcionarios: { accountType: 'expense', preferredParentCodes: ['72', '36'] },
  capital: { accountType: 'equity', preferredParentCodes: ['51', '55'] },
};

// Customer (31x) and supplier (32x) ledger registries use fixed 8-digit codes for the
// actual customer/supplier entries (e.g. a supplier under 321 becomes 32100001; under a
// deeper sub like 3211 it becomes 32110001). Intermediate grouping sub-accounts (headers)
// keep compact codes (321 -> 3211 -> 32111) so you can nest sub under sub.
const ENTITY_ACCOUNT_CODE_LENGTH = 8;
const isEntityRegistryParent = (code: string) =>
  /^3[12]/.test(code) && code.length >= 3 && code.length < ENTITY_ACCOUNT_CODE_LENGTH;

const isNestableCategoryParent = (account: Pick<Account, 'code' | 'is_header'>) =>
  !!account.is_header || isCompactCategoryParent(account.code);

// No-dot child codes: a child of "31" becomes "311", "312", … (next free numeric suffix).
// Leaf entries under an entity registry are zero-padded to an 8-digit code; headers stay compact.
const buildSuggestedChildCode = (
  parentCode: string,
  siblingCodes: string[],
  isHeader = false,
  allAccounts: Array<{ code?: string | null; is_header?: boolean | null }> = [],
) => {
  const usedCodes = (allAccounts.length ? allAccounts : siblingCodes.map((code) => ({ code }))).map((a) => String(a.code || ''));
  if (isHeader) {
    return nextCompactChildCode(parentCode, usedCodes);
  }
  return nextEntityAccountCode(parentCode, allAccounts.length ? allAccounts : siblingCodes.map((code) => ({ code })));
};

// Next free top-level (root / no-parent) account code. Increments by 1 from the highest
// existing root code so each new parent account gets a unique, sequential number.
const buildSuggestedRootCode = (rootCodes: string[]) => {
  const maxCode = rootCodes.reduce((max, code) => {
    const parsed = Number(code);
    return Number.isFinite(parsed) ? Math.max(max, parsed) : max;
  }, 0);
  return String(maxCode + 1);
};

export default function ChartOfAccounts() {
  const navigate = useNavigate();
  const location = useLocation();
  const { t, language } = useTranslation();
  const uiLocale = language === 'pt' ? 'pt-AO' : 'en-US';
  const { accounts, isLoading, refetch, createAccount, updateAccount, deleteAccount } = useChartOfAccounts();
  const { branches } = useBranchContext();
  const { clients } = useClients();
  const { suppliers } = useSuppliers();

  const [activeTab, setActiveTab] = useState('todos');
  const [searchTerm, setSearchTerm] = useState('');
  const [expandedIds, setExpandedIds] = useState<Set<string>>(new Set());
  const [isDialogOpen, setIsDialogOpen] = useState(false);
  const [editingAccount, setEditingAccount] = useState<Account | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [selectedAccountId, setSelectedAccountId] = useState<string | null>(null);
  // Always-current handlers for the global TopNav toolbar Delete/Edit buttons (avoids stale closures).
  const deleteSelectedRef = useRef<() => void>(() => {});
  const editSelectedRef = useRef<() => void>(() => {});
  const [ledgerAccount, setLedgerAccount] = useState<Account | null>(null);
  const [isLedgerOpen, setIsLedgerOpen] = useState(false);
  const [ledgerDates, setLedgerDates] = useState<{ from: string; to: string } | null>(null);
  const [isClientDialogOpen, setIsClientDialogOpen] = useState(false);
  const [isSupplierDialogOpen, setIsSupplierDialogOpen] = useState(false);
  const [isMoveOpen, setIsMoveOpen] = useState(false);
  const [moveParentCode, setMoveParentCode] = useState('321');
  const [isMoving, setIsMoving] = useState(false);
  // Inline "+" quick-create of a parent/sub header account from inside the account dialog.
  const [isAddingInlineParent, setIsAddingInlineParent] = useState(false);
  const [inlineParentCode, setInlineParentCode] = useState('');
  const [inlineParentName, setInlineParentName] = useState('');
  const [creatingInlineParent, setCreatingInlineParent] = useState(false);
  const treeExpandTab = useRef<string | null>(null);
  const seenCoaIds = useRef(new Set<string>());

  const openNewClientDialog = () => {
    setActiveTab('clientes');
    setIsClientDialogOpen(true);
  };

  const openNewSupplierDialog = () => {
    setActiveTab('fornecedores');
    setIsSupplierDialogOpen(true);
  };

  useEffect(() => {
    const onAll = () => {
      setSelectedAccountId(null);
      setSearchTerm('');
      setIsDialogOpen(false);
      setEditingAccount(null);
      setIsLedgerOpen(false);
      setLedgerAccount(null);
      setIsClientDialogOpen(false);
      setIsSupplierDialogOpen(false);
    };
    window.addEventListener(NEXOR_TOOLBAR.ALL, onAll);
    return () => window.removeEventListener(NEXOR_TOOLBAR.ALL, onAll);
  }, []);

  // Wire the global TopNav toolbar Delete/Edit buttons to the selected account.
  useEffect(() => {
    const onDelete = () => deleteSelectedRef.current?.();
    const onEdit = () => editSelectedRef.current?.();
    window.addEventListener(NEXOR_TOOLBAR.DELETE, onDelete);
    window.addEventListener(NEXOR_TOOLBAR.EDIT, onEdit);
    return () => {
      window.removeEventListener(NEXOR_TOOLBAR.DELETE, onDelete);
      window.removeEventListener(NEXOR_TOOLBAR.EDIT, onEdit);
    };
  }, []);

  const childrenByParentRef = useRef<Map<string, Account[]>>(new Map());
  const filteredAccountsRef = useRef<Account[]>([]);

  const openLedger = useCallback((account: Account, range?: { from: string; to: string } | null) => {
    prefetchAccountLedger(account.id, { days: 7, limit: 50 });
    setLedgerDates(range ?? null);
    setLedgerAccount(account);
    setIsLedgerOpen(true);
  }, []);

  useEffect(() => {
    const st = location.state as {
      openLedgerCode?: string;
      openLedgerDateFrom?: string;
      openLedgerDateTo?: string;
    } | null;
    const code = String(st?.openLedgerCode || '').trim();
    if (!code || accounts.length === 0) return;
    const match =
      accounts.find((a) => a.code === code)
      || accounts.find((a) => a.code.startsWith(code) && !a.is_header)
      || accounts.find((a) => a.code.startsWith(code));
    if (!match) return;
    setExpandedIds((prev) => {
      const next = new Set(prev);
      next.add(coaIdKey(match.id));
      for (const id of ancestorIdsOf(match, new Map(accounts.map((a) => [coaIdKey(a.id), a])))) {
        next.add(id);
      }
      return next;
    });
    const range = st?.openLedgerDateFrom && st?.openLedgerDateTo
      ? { from: st.openLedgerDateFrom, to: st.openLedgerDateTo }
      : null;
    openLedger(match, range);
    navigate('.', { replace: true, state: {} });
  }, [accounts, location.state, navigate, openLedger]);

  const searchFocusKeyRef = useRef('');
  useEffect(() => {
    const accountId = readFocusId(location, 'accountId', 'account', 'accountId');
    const focus = readNexorSearchFocus(location.state);
    const code = readAppSearchParams(location.search).get('code')?.trim()
      || (focus?.kind === 'account' ? focus.code : '')
      || '';
    if (!accountId && !code) return;
    const key = `${accountId}|${code}`;
    if (searchFocusKeyRef.current === key) return;
    if (accounts.length === 0) return;
    const match = (accountId && accounts.find((a) => a.id === accountId))
      || (code && accounts.find((a) => a.code === code))
      || (code && accounts.find((a) => a.code.startsWith(code)));
    if (!match) return;
    searchFocusKeyRef.current = key;
    setActiveTab('todos');
    setSearchTerm(match.code || code);
    setSelectedAccountId(match.id);
    setExpandedIds((prev) => {
      const next = new Set(prev);
      next.add(coaIdKey(match.id));
      for (const id of ancestorIdsOf(match, new Map(accounts.map((a) => [coaIdKey(a.id), a])))) {
        next.add(id);
      }
      return next;
    });
    openLedger(match);
    scrollToNexorRow(match.id);
  }, [accounts, location.search, location.hash, location.state, openLedger]);

  const handleSelectAccount = useCallback((account: Account) => {
    startTransition(() => setSelectedAccountId(account.id));
  }, []);

  const [formData, setFormData] = useState({
    code: '',
    name: '',
    description: '',
    nif: '',
    account_type: 'asset' as AccountType,
    account_nature: 'debit' as 'debit' | 'credit',
    parent_id: '',
    level: 1,
    is_header: false,
    opening_balance: 0,
    branch_id: '',
    display_tab: '',
  });

  // Filter accounts by tab + search
  const currentTabConfig = CATEGORY_TABS.find(t => t.key === activeTab) || CATEGORY_TABS[CATEGORY_TABS.length - 1];
  const showPartyColumns = activeTab === 'clientes' || activeTab === 'fornecedores' || activeTab === 'todos';
  const partyIndex = useMemo(() => {
    if (activeTab === 'clientes') return buildPartyIndex(clients);
    if (activeTab === 'fornecedores') return buildPartyIndex(suppliers);
    if (activeTab === 'todos') return buildPartyIndex([...clients, ...suppliers]);
    return null;
  }, [activeTab, clients, suppliers]);
  
  const searchQuery = searchTerm.trim().toLowerCase();

  const matchesQuery = useCallback((a: Account) => {
    if (!searchQuery) return true;
    return String(a.code || '').toLowerCase().includes(searchQuery)
      || String(a.name || '').toLowerCase().includes(searchQuery)
      // Entity accounts keep the NIF here, so a NIF finds its account.
      || String(a.description || '').toLowerCase().includes(searchQuery)
      || resolveAccountDisplayName(a, language, t).toLowerCase().includes(searchQuery);
  }, [searchQuery, language, t]);

  const accountsById = useMemo(
    () => new Map(accounts.map((account) => [coaIdKey(account.id), account])),
    [accounts],
  );

  const accountBelongsToTab = useCallback((account: Account) => {
    const override = resolveDisplayTab(account, accountsById);
    if (override) return override === activeTab;
    return currentTabConfig.filter(account);
  }, [accountsById, activeTab, currentTabConfig]);

  const filteredAccounts = useMemo(() => {
    const onAll = activeTab === 'todos';
    if (!searchQuery) {
      if (onAll) return accounts;
      // Category tabs list the 8-digit accounts only. Groups stay on All.
      return accounts.filter((account) => isEightDigitAccountCode(account.code) && accountBelongsToTab(account));
    }

    // A search covers the whole chart: scoping it to the open tab meant a supplier
    // could not be found from any other tab. On All, ancestors of each hit come
    // along so the row still renders in its branch. Other tabs stay a list of
    // 8-digit accounts.
    const byId = new Map(accounts.map((a) => [coaIdKey(a.id), a]));
    const keep = new Set<string>();
    for (const a of accounts) {
      if (!matchesQuery(a)) continue;
      if (!onAll && !isEightDigitAccountCode(a.code)) continue;
      keep.add(coaIdKey(a.id));
      if (!onAll) continue;
      for (const pid of ancestorIdsOf(a, byId)) {
        if (byId.has(pid)) keep.add(pid);
      }
    }
    return accounts.filter((a) => keep.has(coaIdKey(a.id)));
  }, [accounts, activeTab, searchQuery, matchesQuery, accountBelongsToTab]);

  const searchHitCount = useMemo(
    () => (searchQuery ? filteredAccounts.filter(matchesQuery).length : 0),
    [searchQuery, filteredAccounts, matchesQuery],
  );

  const displayForest = useMemo(
    () => buildVisibleCoaForest(filteredAccounts),
    [filteredAccounts],
  );
  const childrenByParent = displayForest.childrenByParent;
  childrenByParentRef.current = childrenByParent;
  filteredAccountsRef.current = filteredAccounts;
  const rootAccounts = displayForest.roots;

  const rolledBalanceById = useMemo(
    () => buildRolledBalanceById(filteredAccounts),
    [filteredAccounts],
  );

  const filteredById = useMemo(() => {
    const m = new Map<string, Account>();
    for (const a of filteredAccounts) m.set(coaIdKey(a.id), a);
    return m;
  }, [filteredAccounts]);

  // Summary totals
  const totals = useMemo(() => {
    // current_balance is each row's own lines, so headers holding legacy postings count once too.
    return filteredAccounts.reduce((acc, a) => {
      const bal = Number(a.current_balance) || 0;
      if (bal >= 0) acc.debit += bal;
      else acc.credit += Math.abs(bal);
      acc.balance += bal;
      return acc;
    }, { debit: 0, credit: 0, balance: 0 });
  }, [filteredAccounts]);

  const handleToggle = useCallback((id: string) => {
    const key = coaIdKey(id);
    setExpandedIds(prev => {
      const next = new Set(prev);
      next.has(key) ? next.delete(key) : next.add(key);
      return next;
    });
  }, []);

  const expandAll = () => {
    setExpandedIds(new Set(idsOfAccountsWithChildren(filteredAccounts, childrenByParent)));
  };
  const collapseAll = () => setExpandedIds(new Set());

  // A hit deep in the All tree is useless behind a collapsed parent, so a search opens
  // every branch. Clearing the search returns to collapsed. The first empty query
  // must not wipe a branch another page just opened. Keyed on the term alone: a
  // background refresh must not undo a collapse the user just made.
  const prevSearchQuery = useRef<string | null>(null);
  useEffect(() => {
    const prev = prevSearchQuery.current;
    prevSearchQuery.current = searchQuery;
    if (!searchQuery) {
      if (prev) setExpandedIds(new Set());
      return;
    }
    const rows = filteredAccountsRef.current;
    if (rows.length === 0) return;
    setExpandedIds(new Set(idsOfAccountsWithChildren(rows, childrenByParentRef.current)));
  }, [searchQuery]);

  // All opens collapsed. Other tabs are a flat 8-digit list. A new account still
  // opens its ancestors so a fresh supplier/customer/caixa is not left hidden on All.
  useEffect(() => {
    if (filteredAccounts.length === 0) return;
    const previousTab = treeExpandTab.current;
    const tabChanged = previousTab !== activeTab;
    treeExpandTab.current = activeTab;

    const toExpand = new Set<string>();
    if (tabChanged) {
      for (const a of filteredAccounts) seenCoaIds.current.add(coaIdKey(a.id));
      if (activeTab === 'todos') {
        // First paint is already collapsed. Collapse again only when returning
        // from another tab, so a ledger opened from elsewhere stays visible.
        if (!searchQuery && previousTab !== null) setExpandedIds(new Set());
        return;
      }
      for (const id of idsOfAccountsWithChildren(filteredAccounts, childrenByParent)) {
        toExpand.add(id);
      }
    } else {
      const newcomers = filteredAccounts.filter((a) => !seenCoaIds.current.has(coaIdKey(a.id)));
      if (newcomers.length === 0) return;
      for (const a of newcomers) {
        seenCoaIds.current.add(coaIdKey(a.id));
        for (const id of ancestorIdsOf(a, filteredById)) toExpand.add(id);
      }
    }
    if (toExpand.size === 0) return;
    setExpandedIds((prev) => {
      const next = tabChanged ? new Set<string>() : new Set(prev);
      for (const id of toExpand) next.add(id);
      return next;
    });
  }, [activeTab, filteredAccounts, childrenByParent, filteredById, searchQuery]);

  const openCreateDialog = (tabOverride?: string) => {
    const tabKey = tabOverride ?? activeTab;
    if (tabOverride) {
      setActiveTab(tabOverride);
    }
    setEditingAccount(null);
    setIsAddingInlineParent(false);
    setInlineParentName('');
    setInlineParentCode('');

    const emptyForm = {
      code: '',
      name: '',
      description: '',
      nif: '',
      account_type: 'asset' as AccountType,
      account_nature: 'debit' as 'debit' | 'credit',
      parent_id: '',
      level: 1,
      is_header: false,
      opening_balance: 0,
      branch_id: '',
      display_tab: tabKey !== 'todos' ? tabKey : '',
    };

    let nextForm = { ...emptyForm };

    const applyParentDefaults = (parent: Account) => {
      const children = accounts.filter(a => a.parent_id === parent.id && a.is_active !== false);
      nextForm = {
        ...nextForm,
        parent_id: parent.id,
        level: parent.level + 1,
        code: buildSuggestedChildCode(parent.code, children.map(c => c.code), nextForm.is_header, accounts),
        account_type: parent.account_type,
        account_nature: parent.account_nature,
        display_tab: inferAccountTab(parent, accounts, tabKey),
      };
    };

    const tabConfig = CATEGORY_TABS.find((tab) => tab.key === tabKey) || CATEGORY_TABS[CATEGORY_TABS.length - 1];
    const selectedMatchesCurrentTab = !!(
      selectedAccount
      && tabConfig.filter(selectedAccount)
      && (
        isNestableCategoryParent(selectedAccount)
      )
    );

    if (selectedAccount && selectedMatchesCurrentTab) {
      applyParentDefaults(selectedAccount);
    } else {
      const tabDefault = TAB_ACCOUNT_DEFAULTS[tabKey];
      if (tabDefault) {
        nextForm = {
          ...nextForm,
          account_type: tabDefault.accountType,
          account_nature: getDefaultNature(tabDefault.accountType),
        };

        const tabParent = tabDefault.preferredParentCodes
          .map(code => accounts.find(a => a.code === code && a.is_active !== false))
          .find(Boolean);

        if (tabParent) {
          applyParentDefaults(tabParent);
        }
      }
    }

    if (tabKey === 'caixa' && !nextForm.is_header) {
      const cashParent = accounts.find((a) => a.code === CASH_PARENT_CODE && a.is_active !== false);
      const selectedHeader = selectedAccount && isNestableCategoryParent(selectedAccount) && tabConfig.filter(selectedAccount)
        ? selectedAccount
        : null;
      const selectedCaixa = selectedAccount && isBranchCaixaLeaf(selectedAccount) ? selectedAccount : null;
      const parent = selectedHeader
        || accounts.find((a) => a.id === nextForm.parent_id)
        || cashParent;
      if (parent) {
        if (parent.id !== nextForm.parent_id) applyParentDefaults(parent);
        const extras = selectedCaixa
          ? accounts.filter((a) => a.branch_id && a.branch_id === selectedCaixa.branch_id && isBranchCaixaLeaf(a))
          : [];
        nextForm = {
          ...nextForm,
          code: nextEntityAccountCode(parent.code, accounts),
          branch_id: selectedCaixa?.branch_id || nextForm.branch_id || '',
          name: selectedCaixa?.branch_id
            ? defaultBranchCaixaName(
              branches.find((b) => b.id === selectedCaixa.branch_id)?.name
                || selectedCaixa.name.replace(/^caixa\s*-\s*/i, ''),
              extras.length,
            )
            : nextForm.name,
        };
      }
    }

    // Customer/supplier tabs always create an entity ledger account, which needs a NIF.
    // Make sure we land on the entity-registry parent (e.g. 321/311) so the NIF field shows
    // immediately on open — falling back from a group like 32 to 321 when needed.
    const tabDefaultForEntity = TAB_ACCOUNT_DEFAULTS[tabKey];
    const wantsEntityRegistry = !!tabDefaultForEntity && isEntityRegistryParent(tabDefaultForEntity.preferredParentCodes[0]);
    if (!nextForm.is_header && wantsEntityRegistry) {
      const resolvedParent = accounts.find(a => a.id === nextForm.parent_id);
      if (!resolvedParent || !isEntityRegistryParent(resolvedParent.code)) {
        const entityParent = tabDefaultForEntity.preferredParentCodes
          .map(code => accounts.find(a => a.code === code && a.is_active !== false))
          .find(p => p && isEntityRegistryParent(p.code));
        if (entityParent) applyParentDefaults(entityParent);
      }
    }

    // No parent resolved → this is a new top-level (parent) account. Auto-fill the next
    // sequential root code so the user can create it without a manual code collision.
    if (!nextForm.parent_id && !nextForm.code) {
      const rootCodes = accounts.filter(a => !a.parent_id).map(a => a.code);
      nextForm = { ...nextForm, level: 1, code: buildSuggestedRootCode(rootCodes) };
    }

    setFormData(nextForm);
    setIsDialogOpen(true);
  };

  const openCreateCategoryDialog = (tabKey = activeTab) => {
    const tab = tabKey === 'fornecedores-categoria' ? 'fornecedores' : tabKey;
    if (CATEGORY_TABS.some((item) => item.key === tab)) {
      setActiveTab(tab);
    }
    setEditingAccount(null);
    setIsAddingInlineParent(false);
    setInlineParentName('');
    setInlineParentCode('');
    const selected = accounts.find((a) => a.id === selectedAccountId);
    const tabConfig = CATEGORY_TABS.find((item) => item.key === tab);
    const defaults = TAB_ACCOUNT_DEFAULTS[tab] || { accountType: 'asset' as AccountType, preferredParentCodes: [] };
    const selectedAsParent = selected
      && selected.is_active !== false
      && isNestableCategoryParent(selected)
      && (!tabConfig || tabConfig.filter(selected))
      ? selected
      : null;
    const parent = selectedAsParent
      || defaults.preferredParentCodes
        .map((code) => accounts.find((a) => a.code === code && a.is_active !== false))
        .find(Boolean)
      || (selected?.parent_id
        ? accounts.find((a) => a.id === selected.parent_id && a.is_active !== false)
        : null);
    const children = parent
      ? accounts.filter((a) => a.parent_id === parent.id && a.is_active !== false)
      : [];
    setFormData({
      code: parent
        ? buildSuggestedChildCode(parent.code, children.map((c) => c.code), true, accounts)
        : '',
      name: '',
      description: '',
      nif: '',
      account_type: parent?.account_type || defaults.accountType,
      account_nature: parent ? parent.account_nature : getDefaultNature(defaults.accountType),
      parent_id: parent?.id || '',
      level: (parent?.level ?? 1) + (parent ? 1 : 0),
      is_header: true,
      opening_balance: 0,
      branch_id: '',
      display_tab: tab !== 'todos' ? tab : '',
    });
    setIsDialogOpen(true);
  };

  // Open the dialog to create a brand-new top-level (parent) account: no parent, level 1,
  // header by default, with the next sequential root code auto-filled.
  const openCreateParentDialog = () => {
    setSelectedAccountId(null);
    setEditingAccount(null);
    setIsAddingInlineParent(false);
    setInlineParentName('');
    setInlineParentCode('');
    const rootCodes = accounts.filter(a => !a.parent_id).map(a => a.code);
    setFormData({
      code: buildSuggestedRootCode(rootCodes),
      name: '',
      description: '',
      nif: '',
      account_type: 'asset',
      account_nature: 'debit',
      parent_id: '',
      level: 1,
      is_header: true,
      opening_balance: 0,
      branch_id: '',
      display_tab: activeTab !== 'todos' ? activeTab : '',
    });
    setIsDialogOpen(true);
  };

  useEffect(() => {
    const onChartNew = (event: Event) => {
      const action = (event as CustomEvent<{ action?: ChartNewAction }>).detail?.action;
      if (!action) return;
      // Both "New client" and "New customer account" use the same client interface,
      // which captures contact details, pricing, and payment terms while also creating
      // the client's chart-of-accounts ledger entry.
      if (action === 'client' || action === 'account:clientes') {
        openNewClientDialog();
        return;
      }
      // Both "New supplier" and "New supplier account" use the same supplier interface,
      // which captures email/phone/address and saves the supplier to the supplier list
      // (while also creating its chart-of-accounts ledger entry).
      if (action === 'supplier' || action === 'account:fornecedores') {
        openNewSupplierDialog();
        return;
      }
      if (action === 'account:parent') {
        openCreateParentDialog();
        return;
      }
      if (action === 'account:categoria' || action === 'account:fornecedores-categoria') {
        openCreateCategoryDialog(action === 'account:fornecedores-categoria' ? 'fornecedores' : activeTab);
        return;
      }
      const tab = chartNewActionTab(action);
      if (tab) {
        openCreateDialog(tab);
      }
    };
    window.addEventListener(NEXOR_TOOLBAR.CHART_NEW, onChartNew);
    return () => window.removeEventListener(NEXOR_TOOLBAR.CHART_NEW, onChartNew);
  });

  const openEditDialog = (account: Account) => {
    setEditingAccount(account);
    setIsAddingInlineParent(false);
    setInlineParentName('');
    setInlineParentCode('');
    const nifMatch = (account.description || '').match(/NIF:\s*([^\s]+)/i);
    setFormData({
      code: account.code,
      name: account.name,
      description: account.description || '',
      nif: nifMatch ? nifMatch[1] : '',
      account_type: account.account_type,
      account_nature: account.account_nature,
      parent_id: account.parent_id || '',
      level: account.level,
      is_header: account.is_header,
      opening_balance: Number(account.opening_balance) || 0,
      branch_id: account.branch_id || '',
      display_tab: inferAccountTab(account, accounts, activeTab),
    });
    setIsDialogOpen(true);
  };

  const handleDelete = async (account: Account) => {
    if (!confirm(t.chartOfAccountsUi.deleteConfirm.replace('{name}', resolveAccountDisplayName(account, language, t)))) return;
    try {
      await deleteAccount(account.id);
      const code = String(account.code || '');
      if (code.length >= ENTITY_ACCOUNT_CODE_LENGTH) {
        if (code.startsWith('32')) {
          window.dispatchEvent(new CustomEvent(SUPPLIERS_CHANGED_EVENT, { detail: {} }));
        } else if (code.startsWith('31')) {
          window.dispatchEvent(new CustomEvent(CLIENTS_CHANGED_EVENT, { detail: {} }));
        }
      }
      toast.success(t.chartOfAccountsUi.deleted);
      if (selectedAccountId === account.id) setSelectedAccountId(null);
    } catch (error: any) {
      const raw = String(error?.message || '');
      if (/child accounts/i.test(raw) || /HAS_CHILDREN/.test(raw)) {
        toast.error(t.chartOfAccountsUi.deleteHasChildren);
        return;
      }
      if (/transactions/i.test(raw) || /HAS_TRANSACTIONS/.test(raw)) {
        toast.error(t.chartOfAccountsUi.deleteHasTransactions);
        return;
      }
      toast.error(isAuthFailureMessage(raw) ? t.auth.sessionExpired : isCityLedgerOfflineError(error) ? t.common.cityLedgerOffline : (raw || t.chartOfAccountsUi.deleteError));
    }
  };

  const handleSubmit = async () => {
    if (!formData.code || !formData.name) {
      toast.error(t.chartOfAccountsUi.codeAndNameRequired);
      return;
    }

    const cashLeaf = !formData.is_header
      && String(formData.code || '').startsWith('45')
      && !isReservedCashCode(formData.code);
    if (cashLeaf && !editingAccount && !formData.branch_id) {
      toast.error(t.chartOfAccountsUi.cashBranchRequired);
      return;
    }

    // Customer (31x) / supplier (32x) ledger accounts must carry a NIF (stored in description).
    const submitParent = accounts.find(a => a.id === formData.parent_id);
    const isEntityRegistry = !formData.is_header && !!submitParent && isEntityRegistryParent(submitParent.code);
    if (isEntityRegistry && !formData.nif.trim()) {
      toast.error(t.clientsUi.nifRequired);
      return;
    }

    const { nif, ...rest } = formData;
    const description = isEntityRegistry
      ? `NIF: ${nif.trim()}${rest.description && !/NIF:/i.test(rest.description) ? ` — ${rest.description}` : ''}`
      : rest.description;
    const tabAccounting = accountingForTab(formData.display_tab);
    const payload = {
      ...rest,
      description,
      parent_id: formData.parent_id || null,
      branch_id: formData.branch_id || null,
      ...(tabAccounting
        ? { account_type: tabAccounting.accountType, account_nature: tabAccounting.nature }
        : {}),
    };

    setIsSubmitting(true);
    try {
      if (editingAccount) {
        const oldParent = editingAccount.parent_id || '';
        const newParent = formData.parent_id || '';
        const isLeaf = !editingAccount.is_header
          && String(editingAccount.code || '').trim() !== CASH_PARENT_CODE;
        if (isLeaf && newParent && newParent !== oldParent) {
          const parent = accounts.find((a) => a.id === newParent);
          if (parent) {
            const moved = await api.chartOfAccounts.moveEntityLeaf({
              accountId: editingAccount.id,
              parentCode: parent.code,
            });
            if (moved.error) throw new Error(moved.error);
            if (moved.data?.newCode) payload.code = moved.data.newCode;
          }
        }
        await updateAccount(editingAccount.id, payload);
        const code = String(payload.code || editingAccount.code || '');
        if (code.length >= ENTITY_ACCOUNT_CODE_LENGTH) {
          if (code.startsWith('32')) {
            window.dispatchEvent(new CustomEvent(SUPPLIERS_CHANGED_EVENT, { detail: {} }));
          } else if (code.startsWith('31')) {
            window.dispatchEvent(new CustomEvent(CLIENTS_CHANGED_EVENT, { detail: {} }));
          }
        }
        toast.success(t.chartOfAccountsUi.updated);
        if (formData.display_tab && formData.display_tab !== 'todos') {
          setActiveTab(formData.display_tab);
        }
      } else {
        await createAccount(payload);
        toast.success(t.chartOfAccountsUi.created);
        if (formData.display_tab && formData.display_tab !== 'todos') {
          setActiveTab(formData.display_tab);
        }
      }
      setIsDialogOpen(false);
    } catch (error: any) {
      const raw = String(error?.message || '');
      toast.error(isAuthFailureMessage(raw) ? t.auth.sessionExpired : isCityLedgerOfflineError(error) ? t.common.cityLedgerOffline : (raw || t.chartOfAccountsUi.saveError));
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleTypeChange = (type: AccountType) => {
    setFormData(prev => ({ ...prev, account_type: type, account_nature: getDefaultNature(type) }));
  };

  const applyCashBranch = (branchId: string) => {
    const branch = branches.find((b) => b.id === branchId);
    setFormData((prev) => {
      if (editingAccount) {
        return { ...prev, branch_id: branchId };
      }
      const existing = accounts.filter((a) => isBranchCaixaLeaf(a) && a.branch_id === branchId && a.is_active !== false);
      const selectedParent = accounts.find((a) => a.id === prev.parent_id && a.is_active !== false);
      const cashRoot = accounts.find((a) => a.code === CASH_PARENT_CODE && a.is_active !== false);
      const parent = (selectedParent && isCashCategoryParent(selectedParent.code))
        ? selectedParent
        : cashRoot;
      if (!parent) {
        return {
          ...prev,
          branch_id: branchId,
          name: branch ? defaultBranchCaixaName(branch.name, existing.length) : prev.name,
        };
      }
      return {
        ...prev,
        branch_id: branchId,
        parent_id: parent.id,
        level: (parent.level || 1) + 1,
        code: nextEntityAccountCode(parent.code, accounts),
        name: branch ? defaultBranchCaixaName(branch.name, existing.length) : prev.name,
        account_type: 'asset',
        account_nature: 'debit',
      };
    });
  };

  // Suggested code for a new header created inline under the currently selected parent.
  const inlineParentSuggestedCode = (() => {
    const parent = accounts.find(a => a.id === formData.parent_id);
    if (!parent) return buildSuggestedRootCode(accounts.filter(a => !a.parent_id).map(a => a.code));
    const children = accounts.filter(a => a.parent_id === parent.id && a.is_active !== false);
    return buildSuggestedChildCode(parent.code, children.map(c => c.code), true, accounts);
  })();

  // Open the inline "+" form pre-filled with the suggested compact header code (editable).
  const startInlineParent = () => {
    setInlineParentCode(inlineParentSuggestedCode);
    setInlineParentName('');
    setIsAddingInlineParent(true);
  };

  // Inline "+" : create a new header (sub/parent) account under the currently selected parent
  // using the code + name the user entered, then auto-select it as the parent of the account
  // being created (whose leaf code becomes 8-digit, e.g. 3211 -> 32110001).
  const handleCreateInlineParent = async () => {
    const name = inlineParentName.trim();
    const code = inlineParentCode.trim();
    if (!name || !code) return;
    const parent = accounts.find(a => a.id === formData.parent_id) || null;
    setCreatingInlineParent(true);
    try {
      const created = await createAccount({
        code,
        name,
        account_type: parent ? parent.account_type : formData.account_type,
        account_nature: parent ? parent.account_nature : formData.account_nature,
        parent_id: parent ? parent.id : null,
        level: parent ? parent.level + 1 : 1,
        is_header: true,
        opening_balance: 0,
      });
      setFormData(prev => ({
        ...prev,
        parent_id: created.id,
        level: (created.level ?? 1) + 1,
        code: buildSuggestedChildCode(created.code, [], prev.is_header, [...accounts, created]),
        account_type: created.account_type,
        account_nature: created.account_nature,
      }));
      setInlineParentName('');
      setInlineParentCode('');
      setIsAddingInlineParent(false);
      toast.success(`${code} — ${name}`);
    } catch (error: any) {
      const raw = String(error?.message || '');
      toast.error(isAuthFailureMessage(raw) ? t.auth.sessionExpired : isCityLedgerOfflineError(error) ? t.common.cityLedgerOffline : (raw || t.chartOfAccountsUi.saveError));
    } finally {
      setCreatingInlineParent(false);
    }
  };

  const [templateBusy, setTemplateBusy] = useState(false);
  const templateInputRef = useRef<HTMLInputElement>(null);

  const handleExportTemplate = async () => {
    setTemplateBusy(true);
    try {
      const response = await api.chartOfAccounts.exportTemplate();
      if (response.error || !response.data) throw new Error(response.error || t.chartOfAccountsUi.templateImportError);
      const blob = new Blob([JSON.stringify(response.data, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = 'nexor-plano-de-contas.json';
      link.click();
      URL.revokeObjectURL(url);
      toast.success(t.chartOfAccountsUi.templateExported);
    } catch (error) {
      const raw = error instanceof Error ? error.message : '';
      toast.error(isAuthFailureMessage(raw) ? t.auth.sessionExpired : (raw || t.chartOfAccountsUi.templateImportError));
    } finally {
      setTemplateBusy(false);
    }
  };

  const handleImportTemplateFile = async (file: File) => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(await file.text());
    } catch {
      toast.error(t.chartOfAccountsUi.templateBadFile);
      return;
    }
    const fileKind = parsed && typeof parsed === 'object' ? (parsed as { kind?: string }).kind : '';
    if (fileKind !== 'nexor-coa-template') {
      toast.error(t.chartOfAccountsUi.templateBadFile);
      return;
    }
    if (!window.confirm(t.chartOfAccountsUi.templateImportConfirm)) return;
    setTemplateBusy(true);
    try {
      const response = await api.chartOfAccounts.importTemplate(parsed);
      if (response.error || !response.data) throw new Error(response.error || t.chartOfAccountsUi.templateImportError);
      await refetch({ force: true, liveBalances: true });
      toast.success(
        t.chartOfAccountsUi.templateImported
          .replace('{inserted}', String(response.data.inserted || 0))
          .replace('{updated}', String(response.data.updated || 0)),
      );
    } catch (error) {
      const raw = error instanceof Error ? error.message : '';
      toast.error(isAuthFailureMessage(raw) ? t.auth.sessionExpired : (raw || t.chartOfAccountsUi.templateImportError));
    } finally {
      setTemplateBusy(false);
    }
  };

  const selectedAccount = accounts.find(a => a.id === selectedAccountId);
  const selectedAccountInCurrentTab = selectedAccount && currentTabConfig.filter(selectedAccount) ? selectedAccount : null;
  const selectedMovableLeaf = selectedAccountInCurrentTab
    && !selectedAccountInCurrentTab.is_header
    && String(selectedAccountInCurrentTab.code || '').trim() !== CASH_PARENT_CODE
    ? selectedAccountInCurrentTab
    : null;
  const categoryOptions = useMemo(() => {
    if (!selectedMovableLeaf) return [];
    const tabParents = (TAB_ACCOUNT_DEFAULTS[currentTabConfig.key]?.preferredParentCodes || []);
    return accounts
      .filter((a) => {
        if (a.is_active === false || a.id === selectedMovableLeaf.id) return false;
        if (tabParents.includes(a.code)) return true;
        if (a.code.length >= ENTITY_ACCOUNT_CODE_LENGTH) return false;
        if (!a.is_header && !isCompactCategoryParent(a.code)) return false;
        if (!currentTabConfig.filter(a)) return false;
        return !ancestorIdsOf(a, accountsById).includes(selectedMovableLeaf.id);
      })
      .sort((a, b) => compareAccountCodes(a.code, b.code));
  }, [accounts, accountsById, currentTabConfig, selectedMovableLeaf]);

  const openMoveDialog = () => {
    if (!selectedMovableLeaf) return;
    const currentParent = accounts.find((a) => a.id === selectedMovableLeaf.parent_id);
    setMoveParentCode(currentParent?.code || categoryOptions[0]?.code || '');
    setIsMoveOpen(true);
  };

  const handleMoveToCategory = async () => {
    if (!selectedMovableLeaf || !moveParentCode) return;
    setIsMoving(true);
    try {
      const result = await api.chartOfAccounts.moveEntityLeaf({
        accountId: selectedMovableLeaf.id,
        parentCode: moveParentCode,
      });
      if (result.error) throw new Error(result.error);
      await refetch();
      const movedCode = String(result.data?.newCode || selectedMovableLeaf.code || '');
      if (movedCode.startsWith('32')) {
        window.dispatchEvent(new CustomEvent(SUPPLIERS_CHANGED_EVENT, { detail: {} }));
      } else if (movedCode.startsWith('31')) {
        window.dispatchEvent(new CustomEvent(CLIENTS_CHANGED_EVENT, { detail: {} }));
      }
      toast.success(
        t.chartOfAccountsUi.movedToCategory.replace('{code}', result.data?.newCode || moveParentCode),
      );
      setIsMoveOpen(false);
    } catch (error: any) {
      const raw = String(error?.message || '');
      toast.error(isAuthFailureMessage(raw) ? t.auth.sessionExpired : isCityLedgerOfflineError(error) ? t.common.cityLedgerOffline : (raw || t.chartOfAccountsUi.moveFailed));
    } finally {
      setIsMoving(false);
    }
  };

  // Keep the toolbar refs pointing at the latest selection + handlers.
  deleteSelectedRef.current = () => {
    if (selectedAccountInCurrentTab) void handleDelete(selectedAccountInCurrentTab);
  };
  editSelectedRef.current = () => {
    if (selectedAccountInCurrentTab) openEditDialog(selectedAccountInCurrentTab);
  };

  // Whether the open dialog is creating/editing a customer/supplier ledger account (needs a NIF).
  const dialogParent = accounts.find(a => a.id === formData.parent_id);
  const dialogIsEntityRegistry = !formData.is_header && !!dialogParent && isEntityRegistryParent(dialogParent.code);
  const dialogHasChildren = !!(editingAccount && accounts.some(
    (account) => account.parent_id === editingAccount.id && account.is_active !== false,
  ));
  const showTabPlacement = !dialogIsEntityRegistry && (formData.is_header || dialogHasChildren || !!editingAccount);
  const tabPlacementValue = (formData.display_tab as CoaDisplayTab | '')
    || (editingAccount ? inferAccountTab(editingAccount, accounts, activeTab) : (activeTab !== 'todos' ? activeTab as CoaDisplayTab : 'ativos'));
  const dialogIsCashBox = !formData.is_header
    && (
      String(formData.code || '').startsWith('45')
      || dialogParent?.code === CASH_PARENT_CODE
      || !!(dialogParent && isBranchCaixaLeaf(dialogParent))
    )
    && !isReservedCashCode(formData.code);

  return (
    <div className="flex flex-col h-full bg-background">
      {/* Action Toolbar */}
      <div className="flex items-center gap-1 px-2 py-1 bg-muted/50 border-b flex-wrap">
        <ChartOfAccountsNewMenu buttonClassName={NEXOR_TOOLBAR_BTN_SM} />
        <Button variant="outline" size="sm" className={NEXOR_TOOLBAR_BTN_SM} disabled={!selectedAccountInCurrentTab} onClick={() => selectedAccountInCurrentTab && openEditDialog(selectedAccountInCurrentTab)}>
          <Edit2 className="w-3 h-3" /> {t.common.edit}
        </Button>
        <Button variant="outline" size="sm" className={NEXOR_TOOLBAR_BTN_SM} disabled={!selectedMovableLeaf} onClick={openMoveDialog}>
          <FolderPlus className="w-3 h-3" /> {t.chartOfAccountsUi.moveToCategory}
        </Button>
        <Button variant="outline" size="sm" className={NEXOR_TOOLBAR_BTN_SM} disabled={!selectedAccountInCurrentTab}
          onClick={() => selectedAccountInCurrentTab && handleDelete(selectedAccountInCurrentTab)}>
          <Trash2 className="w-3 h-3" /> {t.common.delete}
        </Button>
        <div className="w-px h-5 bg-border mx-1" />
        {/* Action buttons */}
        <Button variant="outline" size="sm" className={NEXOR_TOOLBAR_BTN_SM} disabled={!selectedAccount}
          onClick={() => { navigate('/invoices'); window.setTimeout(() => window.dispatchEvent(new CustomEvent('nexor:invoices-new', { detail: { tab: 'fatura_venda' } })), 150); }}>
          <FileText className="w-3 h-3" /> {t.chartOfAccountsUi.salesInvoice}
        </Button>
        <Button variant="outline" size="sm" className={NEXOR_TOOLBAR_BTN_SM} disabled={!selectedAccount}
          onClick={() => {
            const entityName = selectedAccount
              ? resolveAccountDisplayName(selectedAccount, language, t)
              : undefined;
            navigate('/payments', { state: { openReceipt: true, entityName } });
          }}>
          <Receipt className="w-3 h-3" /> {t.chartOfAccountsUi.receipt}
        </Button>
        <Button variant="outline" size="sm" className={NEXOR_TOOLBAR_BTN_SM} disabled={!selectedAccount}
          onClick={() => {
            navigate('/expenses', { state: { openExpenseCreate: true } });
          }}>
          <Banknote className="w-3 h-3" /> {t.chartOfAccountsUi.payment}
        </Button>
        <Button variant="outline" size="sm" className={NEXOR_TOOLBAR_BTN_SM} disabled={!selectedAccount}
          onClick={() => navigate('/fiscal-documents')}>
          <CreditCard className="w-3 h-3" /> {t.chartOfAccountsUi.creditNote}
        </Button>
        <Button variant="outline" size="sm" className={NEXOR_TOOLBAR_BTN_SM} disabled={!selectedAccount}
          onClick={() => selectedAccount && openLedger(selectedAccount)}>
          <Eye className="w-3 h-3" /> {t.chartOfAccountsUi.ledger}
        </Button>
        <div className="w-px h-5 bg-border mx-1" />
        <Button variant="outline" size="sm" className={NEXOR_TOOLBAR_BTN_SM} onClick={expandAll}>{t.chartOfAccountsUi.expand}</Button>
        <Button variant="outline" size="sm" className={NEXOR_TOOLBAR_BTN_SM} onClick={collapseAll}>{t.chartOfAccountsUi.collapse}</Button>
        <Button variant="outline" size="sm" className={NEXOR_TOOLBAR_BTN_SM} onClick={() => void handleExportTemplate()} disabled={templateBusy} title={t.chartOfAccountsUi.templateExportTooltip}>
          <Download className="w-3 h-3" /> {t.chartOfAccountsUi.templateExport}
        </Button>
        <Button variant="outline" size="sm" className={NEXOR_TOOLBAR_BTN_SM} onClick={() => templateInputRef.current?.click()} disabled={templateBusy} title={t.chartOfAccountsUi.templateImportTooltip}>
          <Upload className="w-3 h-3" /> {t.chartOfAccountsUi.templateImport}
        </Button>
        <input
          ref={templateInputRef}
          type="file"
          accept="application/json,.json"
          className="hidden"
          onChange={(event) => {
            const file = event.target.files?.[0];
            event.target.value = '';
            if (file) void handleImportTemplateFile(file);
          }}
        />
        <Button
          variant="outline"
          size="icon"
          className="h-7 w-7"
          disabled={isLoading}
          title={t.common.refresh}
          onClick={() => {
            void refetch({ force: true, liveBalances: true }).catch((error: unknown) => {
              const raw = error instanceof Error ? error.message : '';
              toast.error(isAuthFailureMessage(raw) ? t.auth.sessionExpired : (raw || t.common.loadFailed));
            });
          }}
        >
          <RefreshCw className={cn('w-3 h-3', isLoading && 'animate-spin')} />
        </Button>
        <div className="flex-1" />
        <div className="relative">
          <Search className="absolute left-2 top-1/2 -translate-y-1/2 w-3 h-3 text-muted-foreground" />
          <Input placeholder={t.chartOfAccountsUi.searchPlaceholder} value={searchTerm} onChange={e => setSearchTerm(e.target.value)} className={cn('h-7 text-xs pl-7 w-48', searchTerm && 'pr-7')} />
          {searchTerm && (
            <button
              type="button"
              onClick={() => setSearchTerm('')}
              className="absolute right-2 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
            >
              <X className="w-3 h-3" />
            </button>
          )}
        </div>
      </div>

      {/* Category Tabs */}
      <Tabs value={activeTab} onValueChange={(value) => {
        setActiveTab(value);
        setSelectedAccountId(null);
      }}>
        <TabsList className="w-full justify-start rounded-none border-b bg-muted/30 h-auto p-0 overflow-x-auto">
          {CATEGORY_TABS.map(tab => (
            <TabsTrigger key={tab.key} value={tab.key}
              className={cn(NEXOR_TAB_TRIGGER, 'px-4 py-1.5')}>
              {t.chartOfAccountsUi[tab.labelKey as keyof typeof t.chartOfAccountsUi] as string}
            </TabsTrigger>
          ))}
        </TabsList>
      </Tabs>

      {/* Data Grid */}
      <div className="flex-1 overflow-auto relative">
        {isLoading && accounts.length > 0 && (
          <div className="absolute inset-x-0 top-0 z-20 flex items-center justify-center gap-2 border-b bg-background/80 py-1.5 text-xs text-muted-foreground backdrop-blur-sm">
            <RefreshCw className="h-3.5 w-3.5 animate-spin" />
            {t.common.loading}
          </div>
        )}
        {isLoading && accounts.length === 0 ? (
          <div className="flex items-center justify-center py-12">
            <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-primary" />
          </div>
        ) : (
          <table className="w-full text-xs">
            <thead className="bg-muted/60 border-b sticky top-0 z-10">
              <tr>
                <th className="px-3 py-2 text-left font-semibold w-32">{t.chartOfAccountsUi.colAccountNo}</th>
                <th className="px-3 py-2 text-left font-semibold">{t.common.name}</th>
                {showPartyColumns && (
                  <>
                    <th className="px-3 py-2 text-left font-semibold w-36">{t.suppliersUi.colNif}</th>
                    <th className="px-3 py-2 text-left font-semibold w-40">{t.common.phone}</th>
                  </>
                )}
                <th className="px-3 py-2 text-center font-semibold w-16">{t.chartOfAccountsUi.colCurrency}</th>
                <th className="px-3 py-2 text-right font-semibold w-28">{t.chartOfAccountsUi.colDebit}</th>
                <th className="px-3 py-2 text-right font-semibold w-28">{t.chartOfAccountsUi.colCredit}</th>
                <th className="px-3 py-2 text-right font-semibold w-28">{t.chartOfAccountsUi.colBalance}</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border/50">
              {rootAccounts.map(account => (
                <AccountTreeRow
                  key={account.id}
                  account={account}
                  level={0}
                  isExpanded={expandedIds.has(coaIdKey(account.id))}
                  isSelected={selectedAccountId === account.id}
                  onToggle={handleToggle}
                  onSelect={handleSelectAccount}
                  onOpenLedger={openLedger}
                  childrenByParent={childrenByParent}
                  rolledBalanceById={rolledBalanceById}
                  partyIndex={partyIndex}
                  expandedIds={expandedIds}
                  selectedAccountId={selectedAccountId}
                  language={language}
                  t={t}
                />
              ))}
            </tbody>
            {/* Totals footer */}
            <tfoot className="bg-muted/80 border-t-2 border-primary/30">
              <tr className="font-bold text-xs">
                <td className="px-3 py-2" colSpan={showPartyColumns ? 5 : 3}>
                  {t.chartOfAccountsUi.totalAccounts
                    .replace('{count}', String(
                      // While searching, count the hits — not the ancestor rows carried
                      // along to keep each hit inside its branch.
                      searchQuery ? searchHitCount : filteredAccounts.filter(a => !a.is_header).length,
                    ))}
                </td>
                <td className="px-3 py-2 text-right font-mono text-green-600">{totals.debit.toLocaleString(uiLocale)} Kz</td>
                <td className="px-3 py-2 text-right font-mono text-red-600">{totals.credit.toLocaleString(uiLocale)} Kz</td>
                <td className="px-3 py-2 text-right font-mono">{totals.balance.toLocaleString(uiLocale)} Kz</td>
              </tr>
            </tfoot>
          </table>
        )}
        {!isLoading && rootAccounts.length === 0 && (
          <div className="text-center py-12 text-muted-foreground text-sm">{t.chartOfAccountsUi.empty}</div>
        )}
      </div>

      {/* Selected account info bar */}
      {selectedAccount && (() => {
        const footerRaw = Number(selectedAccount.current_balance) || 0;
        const footerFlipped = selectedAccount.account_nature === 'credit' ? -footerRaw : footerRaw;
        const footerBalance = Math.abs(footerFlipped) < 0.005 ? 0 : footerFlipped;
        return (
          <div className="h-6 bg-primary/10 border-t flex items-center px-3 text-[10px] gap-4">
            <span className="font-bold">{selectedAccount.code} - {resolveAccountDisplayName(selectedAccount, language, t)}</span>
            <span>{t.chartOfAccountsUi.typeLabel}: {resolveAccountTypeLabel(selectedAccount.account_type, t)}</span>
            <span>{t.chartOfAccountsUi.balanceLabel}: {footerBalance.toLocaleString(uiLocale)} Kz</span>
          </div>
        );
      })()}

      {/* Create/Edit Dialog */}
      <Dialog open={isDialogOpen} onOpenChange={(open) => { setIsDialogOpen(open); if (!open) { setIsAddingInlineParent(false); setInlineParentName(''); setInlineParentCode(''); } }}>
        <DialogContent className="max-w-lg">
          <DialogHeader>
            <DialogTitle>{editingAccount ? t.chartOfAccountsUi.editTitle : t.chartOfAccountsUi.newTitle}</DialogTitle>
          </DialogHeader>
          <div className="space-y-4">
            <div className={cn('grid gap-4', dialogIsEntityRegistry ? 'grid-cols-1' : 'grid-cols-2')}>
              <div className="space-y-2">
                <Label>{t.chartOfAccountsUi.codeLabel}</Label>
                <Input value={formData.code} onChange={e => setFormData(prev => ({ ...prev, code: e.target.value }))} placeholder={t.chartOfAccountsUi.codePlaceholder} />
              </div>
              {/* Supplier/client ledger accounts always inherit type from their parent (liability/asset),
                  so the type selector is hidden — it's not needed when creating those entities. */}
              {!dialogIsEntityRegistry && (
                <div className="space-y-2">
                  <Label>{t.chartOfAccountsUi.typeRequiredLabel}</Label>
                  <Select value={formData.account_type} onValueChange={v => handleTypeChange(v as AccountType)}>
                    <SelectTrigger><SelectValue /></SelectTrigger>
                    <SelectContent>
                      <SelectItem value="asset">{t.chartOfAccountsUi.typeAsset}</SelectItem>
                      <SelectItem value="liability">{t.chartOfAccountsUi.typeLiability}</SelectItem>
                      <SelectItem value="equity">{t.chartOfAccountsUi.typeEquity}</SelectItem>
                      <SelectItem value="revenue">{t.chartOfAccountsUi.typeRevenue}</SelectItem>
                      <SelectItem value="expense">{t.chartOfAccountsUi.typeExpense}</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
              )}
            </div>
            <div className="space-y-2">
              <Label>{t.chartOfAccountsUi.nameLabel}</Label>
              <Input value={formData.name} onChange={e => setFormData(prev => ({ ...prev, name: e.target.value }))} placeholder={t.chartOfAccountsUi.namePlaceholder} />
            </div>
            {showTabPlacement && (
              <div className="space-y-2">
                <Label>{t.chartOfAccountsUi.tabPlacementLabel}</Label>
                <Select
                  value={tabPlacementValue}
                  onValueChange={(value) => {
                    const accounting = accountingForTab(value);
                    setFormData((prev) => ({
                      ...prev,
                      display_tab: value,
                      ...(accounting
                        ? { account_type: accounting.accountType, account_nature: accounting.nature }
                        : {}),
                    }));
                  }}
                >
                  <SelectTrigger><SelectValue /></SelectTrigger>
                  <SelectContent>
                    {COA_DISPLAY_TABS.map((tabKey) => {
                      const tab = CATEGORY_TABS.find((item) => item.key === tabKey);
                      if (!tab) return null;
                      return (
                        <SelectItem key={tabKey} value={tabKey}>
                          {t.chartOfAccountsUi[tab.labelKey]}
                        </SelectItem>
                      );
                    })}
                  </SelectContent>
                </Select>
                <p className="text-[11px] text-muted-foreground">
                  {dialogHasChildren || formData.is_header
                    ? t.chartOfAccountsUi.tabPlacementHint
                    : t.chartOfAccountsUi.tabPlacementHintLeaf}
                </p>
              </div>
            )}
            {dialogIsCashBox && (
              <div className="space-y-2">
                <Label>{t.chartOfAccountsUi.cashBranchLabel}</Label>
                <Select value={formData.branch_id || undefined} onValueChange={applyCashBranch}>
                  <SelectTrigger>
                    <SelectValue placeholder={t.chartOfAccountsUi.cashBranchPlaceholder} />
                  </SelectTrigger>
                  <SelectContent>
                    {branches.map((branch) => (
                      <SelectItem key={branch.id} value={branch.id}>
                        {branch.name}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <p className="text-[11px] text-muted-foreground">{t.chartOfAccountsUi.cashBranchHint}</p>
              </div>
            )}
            {dialogIsEntityRegistry && (
              <div className="space-y-2">
                <Label>{t.clientsUi.nifLabel}</Label>
                <Input
                  value={formData.nif}
                  onChange={e => setFormData(prev => ({ ...prev, nif: e.target.value }))}
                  placeholder="NIF"
                  required
                />
              </div>
            )}
            <div className="space-y-2">
              <Label>{t.common.description}</Label>
              <Textarea value={formData.description} onChange={e => setFormData(prev => ({ ...prev, description: e.target.value }))} rows={2} />
            </div>
            <div className="space-y-2">
              <Label>{t.chartOfAccountsUi.parentAccountLabel}</Label>
              {isAddingInlineParent ? (
                <div className="space-y-2 rounded-md border p-2">
                  <p className="text-xs text-muted-foreground">{t.chartOfAccountsUi.newParentAccount}</p>
                  <div className="flex items-center gap-2">
                    <Input
                      autoFocus
                      className="w-28 font-mono"
                      value={inlineParentCode}
                      placeholder={t.chartOfAccountsUi.codeLabel}
                      onChange={e => setInlineParentCode(e.target.value)}
                      onKeyDown={e => {
                        if (e.key === 'Enter') { e.preventDefault(); void handleCreateInlineParent(); }
                        if (e.key === 'Escape') { setIsAddingInlineParent(false); }
                      }}
                    />
                    <Input
                      value={inlineParentName}
                      placeholder={t.chartOfAccountsUi.nameLabel}
                      onChange={e => setInlineParentName(e.target.value)}
                      onKeyDown={e => {
                        if (e.key === 'Enter') { e.preventDefault(); void handleCreateInlineParent(); }
                        if (e.key === 'Escape') { setIsAddingInlineParent(false); }
                      }}
                    />
                    <Button type="button" size="sm" onClick={() => void handleCreateInlineParent()} disabled={creatingInlineParent || !inlineParentName.trim() || !inlineParentCode.trim()}>
                      {t.common.save}
                    </Button>
                    <Button type="button" size="sm" variant="outline" onClick={() => setIsAddingInlineParent(false)} disabled={creatingInlineParent}>
                      {t.common.cancel}
                    </Button>
                  </div>
                </div>
              ) : (
                <div className="flex items-center gap-2">
                  <div className="flex-1">
                    <AccountParentPicker
                      value={formData.parent_id}
                      accounts={accounts}
                      excludeId={editingAccount?.id}
                      language={language}
                      t={t}
                      onChange={(parentId) => {
                        const parent = accounts.find(a => a.id === parentId);
                        setFormData(prev => {
                          if (!parent) {
                            const rootCodes = accounts.filter(a => !a.parent_id).map(a => a.code);
                            return {
                              ...prev,
                              parent_id: '',
                              level: 1,
                              code: editingAccount ? prev.code : buildSuggestedRootCode(rootCodes),
                            };
                          }
                          const postingParent = prev.is_header
                            ? parent
                            : (postingParentAccount(parent, accounts) || parent);
                          const children = accounts.filter(a => a.parent_id === postingParent.id && a.is_active !== false);
                          return {
                            ...prev,
                            parent_id: postingParent.id,
                            level: (postingParent.level || 1) + 1,
                            code: editingAccount ? prev.code : buildSuggestedChildCode(postingParent.code, children.map(c => c.code), prev.is_header, accounts),
                            account_type: parent.account_type,
                            account_nature: parent.account_nature,
                          };
                        });
                      }}
                    />
                  </div>
                  {!editingAccount && (
                    <Button type="button" size="icon" variant="outline" className="h-9 w-9 shrink-0" title={t.chartOfAccountsUi.newParentAccount}
                      onClick={startInlineParent}>
                      <Plus className="w-4 h-4" />
                    </Button>
                  )}
                </div>
              )}
            </div>
            <div className="grid grid-cols-2 gap-4">
              <div className="space-y-2">
                <Label>{t.chartOfAccountsUi.openingBalanceLabel}</Label>
                <Input type="number" value={formData.opening_balance} onChange={e => setFormData(prev => ({ ...prev, opening_balance: Number(e.target.value) }))} />
              </div>
              <div className="flex items-center gap-2 pt-8">
                <Checkbox id="is_header" checked={formData.is_header} onCheckedChange={checked => setFormData(prev => {
                  const isHeader = !!checked;
                  const parent = accounts.find(a => a.id === prev.parent_id);
                  if (editingAccount || !parent) {
                    return { ...prev, is_header: isHeader };
                  }
                  const children = accounts.filter(a => a.parent_id === parent.id && a.is_active !== false);
                  return {
                    ...prev,
                    is_header: isHeader,
                    code: buildSuggestedChildCode(parent.code, children.map(c => c.code), isHeader, accounts),
                  };
                })} />
                <Label htmlFor="is_header" className="text-sm">{t.chartOfAccountsUi.headerAccountLabel}</Label>
              </div>
              {formData.is_header && !!formData.parent_id && (
                <p className="col-span-2 text-[11px] text-muted-foreground">{t.chartOfAccountsUi.categoryCreateHint}</p>
              )}
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setIsDialogOpen(false)}>{t.common.cancel}</Button>
            <Button onClick={handleSubmit} disabled={isSubmitting}>{isSubmitting ? t.common.saving : t.common.save}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Account Ledger Dialog */}
      <AccountLedgerDialog
        account={ledgerAccount}
        open={isLedgerOpen}
        onOpenChange={(next) => {
          setIsLedgerOpen(next);
          if (!next) setLedgerDates(null);
        }}
        initialDateFrom={ledgerDates?.from}
        initialDateTo={ledgerDates?.to}
      />
      <ClientFormDialog open={isClientDialogOpen} onOpenChange={setIsClientDialogOpen} onSaved={() => refetch()} />
      <SupplierFormDialog open={isSupplierDialogOpen} onOpenChange={setIsSupplierDialogOpen} onSaved={() => refetch()} />

      <Dialog open={isMoveOpen} onOpenChange={setIsMoveOpen}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>{t.chartOfAccountsUi.moveToCategoryTitle}</DialogTitle>
          </DialogHeader>
          <p className="text-sm text-muted-foreground">{t.chartOfAccountsUi.moveToCategoryHint}</p>
          {selectedMovableLeaf && (
            <p className="text-sm font-medium">
              {selectedMovableLeaf.code} — {resolveAccountDisplayName(selectedMovableLeaf, language, t)}
            </p>
          )}
          <div className="space-y-2">
            <Label>{t.chartOfAccountsUi.categoryLabel}</Label>
            <Select value={moveParentCode} onValueChange={setMoveParentCode}>
              <SelectTrigger>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {categoryOptions.map((acc) => (
                  <SelectItem key={acc.code} value={acc.code}>
                    {acc.code} — {resolveAccountDisplayName(acc, language, t)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setIsMoveOpen(false)}>{t.common.cancel}</Button>
            <Button onClick={() => void handleMoveToCategory()} disabled={isMoving || !moveParentCode}>
              {isMoving ? t.common.saving : t.chartOfAccountsUi.moveToCategory}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

function AccountParentPicker({
  value,
  accounts,
  excludeId,
  language,
  t,
  onChange,
}: {
  value: string;
  accounts: Account[];
  excludeId?: string;
  language: 'en' | 'pt';
  t: TranslationKeys;
  onChange: (parentId: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const selected = accounts.find((a) => a.id === value);
  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return accounts
      .filter((a) => a.is_active !== false && a.id !== excludeId)
      .filter((a) => {
        if (!q) return true;
        return String(a.code || '').toLowerCase().includes(q)
          || resolveAccountDisplayName(a, language, t).toLowerCase().includes(q);
      })
      .sort((a, b) => compareAccountCodes(a.code, b.code))
      .slice(0, 80);
  }, [accounts, excludeId, language, query, t]);

  return (
    <Popover modal={false} open={open} onOpenChange={(next) => {
      setOpen(next);
      if (!next) setQuery('');
    }}>
      <PopoverTrigger asChild>
        <Button type="button" variant="outline" className="h-10 w-full justify-between font-normal">
          <span className="truncate">
            {selected
              ? `${selected.code} — ${resolveAccountDisplayName(selected, language, t)}`
              : t.chartOfAccountsUi.rootOption}
          </span>
          <ChevronDown className="ml-2 h-4 w-4 shrink-0 opacity-50" />
        </Button>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-[var(--radix-popover-trigger-width)] p-2">
        <Input
          autoFocus
          value={query}
          placeholder={t.chartOfAccountsUi.parentSearchPlaceholder}
          onChange={(e) => setQuery(e.target.value)}
          className="h-8 text-xs"
        />
        <div className="mt-2 max-h-56 overflow-auto">
          <button
            type="button"
            className="flex w-full rounded-sm px-2 py-1.5 text-left text-sm hover:bg-accent"
            onClick={() => { onChange(''); setOpen(false); }}
          >
            {t.chartOfAccountsUi.rootOption}
          </button>
          {filtered.map((a) => (
            <button
              key={a.id}
              type="button"
              className={cn(
                'flex w-full rounded-sm px-2 py-1.5 text-left text-sm hover:bg-accent',
                a.id === value && 'bg-accent',
              )}
              onClick={() => { onChange(a.id); setOpen(false); }}
            >
              <span className="mr-2 font-mono text-muted-foreground">{a.code}</span>
              <span className="truncate">{resolveAccountDisplayName(a, language, t)}</span>
            </button>
          ))}
        </div>
      </PopoverContent>
    </Popover>
  );
}

// Tree row component — balances/children are precomputed; row is memoized so
// selecting one leaf does not recompute the whole tree.
interface AccountTreeRowProps {
  account: Account;
  level: number;
  isExpanded: boolean;
  isSelected: boolean;
  onToggle: (id: string) => void;
  onSelect: (account: Account) => void;
  onOpenLedger: (account: Account) => void;
  childrenByParent: Map<string, Account[]>;
  rolledBalanceById: Map<string, number>;
  partyIndex: { byName: Map<string, PartyContact>; byNif: Map<string, PartyContact> } | null;
  expandedIds: Set<string>;
  selectedAccountId: string | null;
  language: 'en' | 'pt';
  t: TranslationKeys;
}

const AccountTreeRow = memo(function AccountTreeRow({
  account,
  level,
  isExpanded,
  isSelected,
  onToggle,
  onSelect,
  onOpenLedger,
  childrenByParent,
  rolledBalanceById,
  partyIndex,
  expandedIds,
  selectedAccountId,
  language,
  t,
}: AccountTreeRowProps) {
  const uiLocale = language === 'pt' ? 'pt-AO' : 'en-US';
  const displayName = resolveAccountDisplayName(account, language, t);
  const children = childrenByParent.get(coaIdKey(account.id)) || [];
  const hasChildren = children.length > 0;

  const rawBalance = hasChildren || account.is_header || String(account.code || '').length <= 3
    ? (rolledBalanceById.get(account.id) ?? rolledBalanceById.get(coaIdKey(account.id)) ?? (Number(account.current_balance) || 0))
    : (Number(account.current_balance) || 0);
  const ownBalance = Number(account.current_balance) || 0;
  const isCreditNature = account.account_nature === 'credit';
  const flipped = isCreditNature ? -rawBalance : rawBalance;
  const displayBalance = Math.abs(flipped) < 0.005 ? 0 : flipped;
  const ownFlipped = isCreditNature ? -ownBalance : ownBalance;
  const ownDisplay = Math.abs(ownFlipped) < 0.005 ? 0 : ownFlipped;
  const showOwnResidual =
    (String(account.code) === '321' || String(account.code) === '311')
    && hasChildren
    && Math.abs(ownDisplay) >= 0.005;
  const debitCol = !isCreditNature && displayBalance > 0
    ? displayBalance
    : (isCreditNature && displayBalance < 0 ? Math.abs(displayBalance) : 0);
  const creditCol = isCreditNature && displayBalance > 0
    ? displayBalance
    : (!isCreditNature && displayBalance < 0 ? Math.abs(displayBalance) : 0);
  const contact = contactForAccount(account, partyIndex);

  return (
    <>
      <tr
        data-nexor-id={account.id}
        className={cn(
          "cursor-pointer transition-colors hover:bg-accent/50",
          isSelected && "nexor-row-selected",
          account.is_header && "bg-muted/40 font-semibold"
        )}
        onClick={() => onSelect(account)}
        onDoubleClick={(e) => {
          e.preventDefault();
          if (hasChildren || account.is_header) {
            onToggle(account.id);
            return;
          }
          onOpenLedger(account);
        }}
      >
        <td className="px-3 py-1.5">
          <div className="flex items-center gap-1" style={{ paddingLeft: `${level * 16}px` }}>
            {hasChildren ? (
              <button onClick={e => { e.stopPropagation(); onToggle(account.id); }} className="p-0.5 hover:bg-muted rounded">
                {isExpanded ? <ChevronDown className="w-3 h-3" /> : <ChevronRight className="w-3 h-3" />}
              </button>
            ) : <span className="w-4" />}
            <span className="font-mono text-muted-foreground">{account.code}</span>
          </div>
        </td>
        <td className="px-3 py-1.5">
          {displayName}
          {showOwnResidual && (
            <span className="ml-2 text-[10px] text-amber-700 dark:text-amber-400 font-normal">
              ({t.chartOfAccountsUi.ownResidual.replace('{amount}', ownDisplay.toLocaleString(uiLocale))})
            </span>
          )}
        </td>
        {partyIndex && (
          <>
            <td className="px-3 py-1.5 font-mono text-muted-foreground">{contact?.nif || ''}</td>
            <td className="px-3 py-1.5">{contact?.phone || ''}</td>
          </>
        )}
        <td className="px-3 py-1.5 text-center text-muted-foreground">AOA</td>
        <td className="px-3 py-1.5 text-right font-mono">
          {debitCol > 0 ? `${debitCol.toLocaleString(uiLocale)}` : ''}
        </td>
        <td className="px-3 py-1.5 text-right font-mono">
          {creditCol > 0 ? `${creditCol.toLocaleString(uiLocale)}` : ''}
        </td>
        <td className={cn("px-3 py-1.5 text-right font-mono font-medium", displayBalance >= 0 ? "text-foreground" : "text-destructive")}>
          {`${displayBalance.toLocaleString(uiLocale)}`}
        </td>
      </tr>
      {isExpanded && children.map(child => (
        <AccountTreeRow
          key={child.id}
          account={child}
          level={level + 1}
          isExpanded={expandedIds.has(coaIdKey(child.id))}
          isSelected={selectedAccountId === child.id}
          onToggle={onToggle}
          onSelect={onSelect}
          onOpenLedger={onOpenLedger}
          childrenByParent={childrenByParent}
          rolledBalanceById={rolledBalanceById}
          partyIndex={partyIndex}
          expandedIds={expandedIds}
          selectedAccountId={selectedAccountId}
          language={language}
          t={t}
        />
      ))}
    </>
  );
});
