# Chart of accounts audit — NEXOR ERP

**Date:** 2026-12-08  
**Mode:** The three audit passes were read only. The fixes below were made after approval ("lets fix all"). Live PostgreSQL `kwanza_erp` was not opened at any point.  
**Audit verdict:** **FAIL** (second pass the same day confirmed it and added COA-9 to COA-13; third pass re-ran the probes and added COA-14 to COA-16)  
**After the fixes:** **PASS WITH WARNINGS** on the isolated SQLite harness. The fixes are not committed and are not on the server yet. See "Fixes applied" and "Still open" below.

## Fixes applied (2026-12-08, not committed)

Each finding further down is kept as it was written, as the record of what the audit found.

| Finding | Change |
|---|---|
| COA-1 | `buildRolledBalanceById` gives each account one parent (its `parent_id`, or the closest code group when that link is missing), so a balance counts once at each level. The chart footer sums every row's own balance. |
| COA-2, COA-10 | `opening_balance` stays on the account's normal side. `current_balance` is debit-positive, so a credit-nature opening now counts negative everywhere: create, edit, template import, recompute. Changing the opening moves the stored balance at once. It is refused once any month is closed (use an adjustment journal). Migration `090_coa_opening_balance_sign.sql` rebuilds the stored balance of every account with an opening. |
| COA-3 | `PUT /:id` refuses to make a posted account a group, and refuses to make a group with active children a posting account. |
| COA-4 | A code change rewrites the references that still store the old code (`rewriteMovedCodes`) in the same transaction as the update. |
| COA-5 | Saving a tab still sets the tab on the whole subtree. Type and nature change only on accounts with no journal lines. |
| COA-6 | Template import skips inactive codes and never reactivates them. On posted accounts it only updates the name, the description and the tab. It no longer clears a parent that is missing from the file. The response reports `skippedInactive` and `protectedPosted`. |
| COA-7 | The trial balance and balance sheet need `accounting_view` or `reports_financial`. The ledger and the account balance also accept the client/supplier statement, client, purchase and bank permissions their screens use. The chart list still loads for pickers, but shows amounts only to users with `accounting_view`, `reports_financial` or `bank_manage`. The ledger and the balance now apply the user's branch lock. For a branch-locked user, the list keeps other branches' accounts (transfers pick them) but blanks their balances; shared accounts keep theirs. **Correction:** the trial balance and balance sheet already applied the branch lock; the audit text below was wrong on that point. |
| COA-8 | `parent_id` changes only when the body sends it, and an account cannot be moved under itself or one of its children. The demo engine's balance-only PUT no longer flattens the tree. |
| COA-9 | When the engine names a group (613, 212, 431, 752, 722, …), the line goes to that group's general account (`61300000`, `21200000`, `43100000`, …). This account is created under the group on first use, with the group's type and nature. 311 and 321 keep their existing rule. A manual journal or a journal edit on a group is refused with "Conta X é um grupo". The trial balance, balance sheet, P&L and month-end export now also list lines already posted on groups. |
| COA-11 | The balance sheet's net result is profit for the fiscal year of each column. Earlier years show as a retained earnings line (81). There is still no closing journal; this is presentation only. |
| COA-12 | Type and nature cannot change on an account with journal lines. |
| COA-13 | Journal edits round lines to 2 decimals and require debit = credit within half a cent, the same as create. |
| COA-14 | Balance sheet sections sign each row by its nature: deductible VAT (3451) reduces liabilities, depreciation (18x) reduces assets. Current assets now pick up the class 2–4 accounts (the old pattern only matched header rows). |
| COA-15 | An account with journal lines, or with active children, cannot be deactivated. |
| COA-16 | The HQ mirror writes one journal per transaction: every account is resolved first (a missing branch leaf is created under its group), the totals must balance, and on any error nothing is written and the batch returns an error so the branch resends it. Branch events now carry the account name, type, nature and parent code. |

**Tests:** `backend/test/coaAuditFixes.test.js` (21 tests, added to `scripts/run-backend-tests.mjs`). Five older tests posted to 613 / 431 / 212 as if they were posting accounts; they now use the real leaf, or sum the 212 group. Backend suite 278 / 278, Playwright 13 / 13. `tsc` reports 16 errors, all in files these fixes did not touch.

### Still open

- Lines already posted on group accounts are not moved. They now show in the statements under the group code. To move them, run the read-only count in "What this pass did not do" on the server, then post one correcting journal per group to its general account.
- The HQ mirror does not check closed months on purpose: the branch already accepted the entry.
- There is no closing journal or "close the year" step (decided to build later). For 2026 the accountant can post the closing by hand on 31 December: the year's revenue and expense accounts against 881–889, then 889 against 811/812. The balance sheet does not count it twice, because revenue and expense through 31 December then net to zero.
- `recomputeCoaCurrentBalances(client, ids)` (the id-filtered form) only runs on Postgres. Nothing calls it with ids today. This was the case before the fixes.
- Postgres was not exercised. The SQL was written for both engines and runs on SQLite. Migration 090 must run on the server (`npm run migrate`).

A previous accounting audit (`ACCOUNTING_AUDIT_REPORT.md`, 2026-10-09) already covered P&L class mapping, trial-balance date filters, sale CMV branch, void cost, purchase freight, and payment dates. Those items are not repeated here. This pass is the chart of accounts itself: the screen, the API, posting into accounts, balances, and the rules that keep the chart consistent with the journals.

## Second pass (same day) — what changed

A second, independent pass re-checked every finding below against the code and ran three probes. All probes used temp files outside the repo and the isolated SQLite harness (`backend/test/helpers/sqliteHarness.js`, temp DB, refuses `C:\nexor\erp.db` and `DATABASE_URL`).

| Probe | Result |
|---|---|
| Real `buildRolledBalanceById` from `src/lib/coaTreeBalances.ts`, compiled in memory | Leaf 1 000 → `321` 1 000, `32` 2 000, `3` 4 000. COA-1 confirmed on the real function, not a re-implementation. |
| Fresh harness DB, seed flags | `613`, `212`, `431`, `752` are created as **headers**. `711`, `261`, `3452`, `451` are leaves. |
| Fresh harness DB, `processSale` card sale 100 + IVA 14, branch with no sales account and no bank row | Lines: `431` HEADER D 114 · `613` HEADER C 100 · `3452` C 14 · `711` D 40 · `261` C 40. Journal 154 / 154. Non-header lines only: **D 40 / C 54**. |

Outcome:

- COA-1 to COA-7 stand as written.
- COA-8 is downgraded to **Low**. Its only callers are `updateCoABalancesFromJournal`, which runs from `processTransactionLocal` only in demo mode (`src/lib/transactionEngine.ts` line 139), and `tryApiUpdateBalance`, which nothing calls.
- The first pass listed "a journal that does not balance is rejected" as holding. That needs a qualifier (COA-13).
- COA-9 to COA-13 are new. COA-9 is the most serious finding in this audit.

---

### COA-9 — The engine's default accounts are header rows, so sales, bank, purchases, freight and expenses disappear from the trial balance and balance sheet

**Severity:** Critical

**Where the engine posts:**

| Posting | Code | Source |
|---|---|---|
| Sales revenue, when the branch has no valid `sales_account_code` | `613` | `backend/src/lib/branchPostingAccounts.js` lines 5, 89–93 |
| Purchases, when the branch has no valid `purchase_account_code` | `212` | same file lines 6, 95–99; `db.js` line 1704 default |
| Card / transfer / cheque, when the branch has no `bank_accounts` row ("pooled 431") | `431` | `backend/src/lib/bankGlAccounts.js` lines 213–244 |
| Purchase freight | `752` | `backend/src/transactionEngine.js` line 76, `transactionProcessor.js` 40–56 |
| Till / expense-screen costs: transport, utilities, materials, maintenance → `752`; staff → `722` | `752`, `722` | `backend/src/lib/caixaGlPosting.js` lines 9–16 (allow-listed at line 87), `backend/src/routes/expenses.js` lines 76–80 |

**Where those codes are headers:**

- The seed chart `backend/src/lib/pgcChartOfAccounts.js` marks 613, 212, 431, 722 and 752 as `is_header: true`, each with children (6131/6132, 2121/2122, 4311, 7221–7223, 7521 + 75200001…).
- `ensureAccount75Detail` (`backend/src/lib/ensureAccount75Detail.js` lines 32–37), run from `ensurePhaseSchema` (lines 1602, 1690), sets `752` to `is_header = true` every time it runs, even though freight and four expense categories post there.
- `createJournalEntry` never checks the header flag. `findAccountByCode` (`accounting.js` lines 256–262) selects by code and `is_active` only.

**Where the reports drop them:**

- Trial balance screen: `rowHasActivity` (`src/components/reports/TrialBalanceReport.tsx` lines 87–94) removes every header row. The table and the "balanced / difference" check (lines 186–205) are both built from that filtered list.
- Balance sheet: `hasBalance`, `sumType`, current assets (`BalanceSheetReport.tsx` lines 26–37, 151–153). Net result for the year (lines 80–81) uses `sumType`, so revenue on 613 is excluded there too.
- Journals summary: `src/pages/Journals.tsx` line 262.
- The P&L does **not** drop them. `sumByPrefix` (`src/lib/reports/incomeStatement.ts` lines 60–69) has no header filter.

**Evidence:** The harness sale above. The journal balances (154 / 154). The trial balance screen would show 40 debit against 54 credit and report a difference of 14. The 114 owed by the card processor and the 100 of revenue are not listed anywhere on it. The balance sheet would omit the 114 asset and the 100 of profit, while the P&L shows the 100.

**Business impact:**

- On any branch without a sales leaf or a bank row, turnover and card or transfer receipts are missing from the trial balance and balance sheet.
- Freight, transport, utilities, materials, maintenance and staff costs posted via the till or expense screen are missing on every install, because 752 and 722 are headers regardless of branch setup.
- The trial balance reports "not balanced" with no faulty journal to find. The P&L profit and the balance-sheet net result disagree.
- Not checked against the live PostgreSQL. How much is affected depends on which branches have `sales_account_code` / `purchase_account_code` set and a bank row. The 752 / 722 part does not depend on configuration.

**Fix (needs approval):**

- `createJournalEntry` / `updateJournalEntry` refuse a header account (one shared check after `findAccountByCode`).
- Default codes resolve to a real leaf: 6131 (or the branch leaf), 2121, a bank leaf created on demand, 75200001-style detail, and a 722 leaf.
- Do not force 752 to header while code posts to it.
- A one-off, journal-based reclass from header to leaf for existing lines, dated in an open period. Alternatively the reports could show header rows that have their own lines, but that hides the cause.

---

### COA-10 — The chart and the trial balance use opposite signs for the opening balance of credit-nature accounts

**Severity:** High

**Where:**

- Stored balance: `current_balance += debit − credit` on every post (`backend/src/accounting.js` lines 398–405, 494–505, 562–570). Every recompute sets `current_balance = opening_balance + Σ(debit − credit)` (lines 667, 702, 743, 788), whatever the nature.
- Chart display: credit-nature rows show `−current_balance` (`src/pages/ChartOfAccounts.tsx` lines 1727–1741).
- Trial balance / balance sheet: `opening_balance + (credit − debit)` for credit nature (`backend/src/lib/journalPeriodSums.js` lines 19–24).

**Evidence:** Take supplier leaf 32100001 (credit nature) with an opening of 1 000 typed in and no journals.

- Chart: `current_balance` = 1 000, displayed as −1 000, which lands in the **debit** column (line 1737).
- Trial balance: closing = 1 000, credit nature, so **credit** 1 000.
- After a purchase that credits it 500: the chart shows `−(1 000 − 500)` = −500, still debit. The trial balance shows credit 1 500.

Journal movements agree on both screens. Only the opening part flips. The opening is also one-sided (no contra account), so the trial balance's opening and closing columns do not balance by exactly the sum of typed openings. An edit to the opening also rewrites every past period, including closed ones, because `assertPeriodOpenForJournal` is never involved (extends COA-2).

**Business impact:** Opening debts typed for suppliers, customers with credit balances, equity, or VAT show on the wrong side on the chart and are double-wrong after movements. The trial balance can't be tied to the chart.

**Fix:** Replace the opening field with a balanced opening journal (`reference_type = 'opening_balance'`, prefix `AB` already exists at `accounting.js` line 318) against an equity leaf, as `postBankOpeningBalanceJournal` already does for banks (`bankGlAccounts.js` lines 258–281). Then drop `opening_balance` from both formulas.

---

### COA-11 — No year-end close; the balance sheet's "net result for the year" is lifetime profit

**Severity:** Medium

**Where:** `accountBalancesAsOf` (`backend/src/routes/chartOfAccounts.js` lines 252–292) sums all posted lines up to `as_of`, with no start date. `BalanceSheetReport.tsx` lines 80–81 and 117 add revenue minus expense to equity as the net result. Nothing in `backend/src` posts to class 88 (Resultado líquido) or moves profit to retained earnings. A search for a year-end routine finds only the seed rows in migration 045.

**Business impact:** From the second year on, the balance sheet still balances, but its "Resultado líquido do exercício" line is all-years profit and retained earnings stay 0. The P&L for the year and the balance sheet result no longer match.

**Fix:** A year-end closing entry (classes 6 / 7 → 88 → 81 Resultados transitados), or compute the BS result from the fiscal-year start and show prior years as retained earnings.

---

### COA-12 — Changing the nature or type of a posted account rewrites its whole history

**Severity:** High (same root as COA-5 / COA-6, listed separately because the plain edit form triggers it too)

**Where:** The edit form always sends `account_type` / `account_nature` (`ChartOfAccounts.tsx` lines 850–858, which force the tab's nature). `PUT /:id` writes them (`chartOfAccounts.js` lines 867–868) with no journal check. Trial-balance and balance-sheet closing read the *current* `account_nature` for all history (`journalPeriodSums.js` lines 19–24).

**Impact / fix:** As COA-5. Lock type and nature once an account has lines.

---

### COA-13 — The balance check accepts a 1-cent difference, and journal edits are not rounded

**Severity:** Low

**Where:** `accounting.js` line 327 (`> 0.01`) after rounding totals to 2 decimals. An exact 0.01 difference passes whenever float subtraction lands at or below 0.01. `updateJournalEntry` (lines 476–479 and 523–525) checks and stores raw `Number(line.debit)`, with no `roundMoney`.

**Impact:** A manual journal edit can store sub-cent amounts or a 1-cent imbalance. The trial balance then misses by cents with no entry to blame.

**Fix:** Round lines in `updateJournalEntry` as `createJournalEntry` does, and require `Math.abs(diff) < 0.005`.

---

## Third pass (same day)

The roll-up probe and the harness card sale were run again from scratch and gave the same numbers as above (3 → 4 000, 32 → 2 000; sale lines on `431` / `613` headers, 154 / 154 journal, 40 / 54 without headers). COA-1 to COA-13 stand. Three new findings, and one consequence added to COA-4.

**Addition to COA-4:** a branch's `sales_account_code` / `purchase_account_code` that goes stale after a code edit is not an error. `storedLeafOrEmpty` (`backend/src/lib/branchPostingAccounts.js` lines 79–87) swallows the "not in the chart" error and returns `''`, so `resolveBranchSalesAccountCode` (lines 89–93) silently falls back to header `613` and the branch's sales start vanishing from the trial balance (COA-9) with no warning.

### COA-14 — The balance sheet adds contra accounts on the wrong side: deductible VAT is shown as a debt

**Severity:** High

**Where:**

- Closing balance is nature-signed: debit nature → D − C, credit nature → C − D (`backend/src/lib/journalPeriodSums.js` lines 19–24, used by `accountBalancesAsOf`, `chartOfAccounts.js` lines 252–292).
- The balance sheet sums that number by `account_type` with no sign correction (`src/components/reports/BalanceSheetReport.tsx` `sumType` lines 33–37, `appendAccounts` lines 50–65, totals lines 86, 134).
- Seed: **3451 IVA dedutível** is `liability` / `debit`. Nineteen asset rows are `asset` / `credit`: 181–183 (amortizações acumuladas), 191–192, 292–296, 381–384, 389 (provisões) (`backend/src/lib/pgcChartOfAccounts.js`).

**Evidence:** Every purchase invoice with VAT debits 3451 (`backend/src/lib/purchaseInvoicePosting.js` lines 733–739). Purchase 100 + IVA 14 on a branch with a goods leaf: 3451 closing = +14 (debit nature). The balance sheet lists it under liabilities as +14 and adds it to total liabilities. Supplier 114 + 3451 14 = 128 liabilities against 100 of goods. Correct is 114 − 14 = 100. The balance sheet is out by twice the deductible VAT. The same happens in reverse for depreciation or provisions: they would be added to assets instead of reducing them.

**Business impact:** Liabilities on the balance sheet are overstated by twice the deductible VAT sitting on 3451, and the statement does not balance. Any depreciation or bad-debt provision posted later inflates assets.

**Fix:** Convert each row to the side of its section before summing: `value = closing × (nature matches the section's normal side ? 1 : −1)`. For example, a debit-nature row in liabilities counts negative, and a credit-nature row in assets counts negative. Alternatively, present 3451 under assets ("Estado — IVA a recuperar") and net it with 3452 in the VAT line.

### COA-15 — `PUT /:id` can deactivate an account that has postings, which deletes its history from the trial balance

**Severity:** Medium

**Where:** `DELETE /:id` refuses an account with journal lines or active children (`backend/src/routes/chartOfAccounts.js` lines 947–974). `PUT /:id` writes `is_active = COALESCE($9, is_active)` (line 872) with neither check. The trial balance query reads `WHERE coa.is_active = true` (line 420) and the balance-sheet query does the same, so every line on a deactivated account drops out of both. `findAccountByCode` also requires `is_active`, so the next document that posts to that code fails.

The chart screen never sends `is_active: false`, so this needs a direct API call with `accounting_create`. A later template import (COA-6) re-activates it.

**Business impact:** One request removes a posted account, and its lines, from the trial balance and balance sheet, skipping the guard that delete enforces.

**Fix:** Apply the delete guards when `is_active` goes from true to false, or reject `is_active` in `PUT` and leave deactivation to `DELETE`.

### COA-16 — The HQ sync mirror stores journals that do not balance when an account code is missing at HQ

**Severity:** Medium (only where branches push to an HQ through `hqIngestMirror`)

**Where:** `mirrorJournalPostedEvent`, `backend/src/sync/hqIngestMirror.js` lines 235–352.

- The header row is inserted with the branch's full `total_debit` / `total_credit` (lines 264–286).
- Each line whose code is not found by `findAccountByCode` is skipped and counted (`skippedLines`, lines 297–301). The remaining lines are inserted and `current_balance` is bumped.
- The idempotency receipt is written regardless (lines 336–343). A retry is then a "duplicate" (lines 240–255), so the missing lines never arrive.
- It runs on `db.query`, not one transaction. A crash mid-loop leaves a partial entry that the duplicate check then protects forever.
- No balance check and no closed-period check (`assertPeriodOpenForJournal` is not called).

**Evidence:** Code path above. Any branch-created leaf (a new supplier 321xxxxx, a branch caixa 451xxxxx, a bank 431xxxx) that has not reached HQ's chart yet hits it.

**Business impact:** HQ's trial balance can be unbalanced by one side of a branch document, with no error and no retry. HQ's `current_balance` for the other side is already bumped.

**Fix:** Run the whole mirror in one transaction. If any line's account is missing, create it from the payload, or fail without writing the receipt so the event retries. Assert debits = credits on what was actually inserted.

---

## What was traced

| Surface | Path |
|---|---|
| Chart screen | `src/pages/ChartOfAccounts.tsx` |
| Tree totals | `src/lib/coaTreeBalances.ts` |
| Trial balance / balance sheet UI | `src/components/reports/TrialBalanceReport.tsx`, `BalanceSheetReport.tsx` |
| API | `backend/src/routes/chartOfAccounts.js` |
| Journals | `backend/src/accounting.js` (`createJournalEntry`, `updateJournalEntry`, recompute) |
| Period maths | `backend/src/lib/journalPeriodSums.js` |
| Leaf codes, moves, delete-gap | `backend/src/lib/entityCoaAccounts.js` |
| Ledger | `backend/src/lib/coaLedgerQuery.js` |
| Template | `backend/src/routes/chartOfAccounts.js` `POST /template` |
| Auth gate | `backend/src/server.js` (JWT required; route permissions are per handler) |

Posting of a normal sale, purchase, or payment still goes through `createJournalEntry`. That function refuses an unbalanced journal (tolerance 0.01), refuses a zero journal, blocks a closed period, and refuses an operational post to parent **311** or **321**. New lines store the account UUID. That part holds.

## Findings

### COA-1 — Group rows on the chart count the same balance more than once

**Severity:** High

**Where:** `src/lib/coaTreeBalances.ts` lines 42–81, used by `src/pages/ChartOfAccounts.tsx` lines 448–450 and 1724–1726.

**Evidence:** A header total is its own `current_balance`, plus each child (walked by `parent_id`), plus every other account whose code starts with the header code and whose `parent_id` is not that header. A grandchild is therefore added twice: once inside the child, and again as a prefix match.

Executed against the same function’s rules, with balances only on the leaf:

| Account | Parent | Own balance | Shown group total |
|---|---|---:|---:|
| 32100001 | 321 | 1 000 | 1 000 |
| 321 | 32 | 0 | 1 000 |
| 32 | 3 | 0 | 2 000 |
| 3 | — | 0 | 4 000 |

The real figure is 1 000. Account 32 shows double. Class 3 shows four times. The Angola chart is built this way (`32` parent of `321`, `321` parent of `321xxxxx`) in `backend/src/lib/pgcChartOfAccounts.js`.

The footer on the same screen sums leaves only (`ChartOfAccounts.tsx` lines 460–467), so the footer and the group row disagree.

**Business impact:** Cash, customers, suppliers, and class totals on the chart are overstated. An accountant reading “32 Fornecedores” does not see what the company owes.

**Fix:** Roll only by `parent_id`. Use the code prefix only for a row that has no `parent_id` link, and do not add a row that is already inside a child.

---

### COA-2 — Opening balance is typed in, but it is not a journal and it does not update the stored balance

**Severity:** High

**Where:**

- Field: `src/pages/ChartOfAccounts.tsx` lines 1518–1520 (editable on create and edit; edit loads the current value at line 788).
- Save: `backend/src/routes/chartOfAccounts.js` lines 862–878. `opening_balance` is written. `current_balance` is not.
- Create sets both to the same number (line 799–801). Edit does not.
- Trial balance and balance sheet closing add `coa.opening_balance` on top of journal lines: `backend/src/lib/journalPeriodSums.js` lines 19–24.
- The ledger (`backend/src/lib/coaLedgerQuery.js`) lists journal lines only. There is no opening line.

**Evidence:** After a sale, account 451 might have `opening_balance = 0` and `current_balance = 50 000` (the journal). Changing the opening field to 10 000 stores 10 000 and leaves `current_balance` at 50 000. The chart (default list, no `?liveBalances=1`) still shows 50 000. The trial balance closing becomes 60 000. The ledger still shows only the 50 000 of journals. Nothing in `createJournalEntry` posts the difference.

**Business impact:** The chart, the trial balance, and the account ledger are three different numbers for one account. The difference cannot be drilled into. A later “recompute balances” (`POST /recompute-balances`) rewrites `current_balance` from opening plus journals, so the chart then jumps without a new document.

**Fix:** Do not treat the field as a silent balance. Either post a balanced opening journal (and keep `opening_balance` as the source of that journal only), or, on edit, adjust `current_balance` by the delta and show that delta as an opening line on the ledger. Block a second opening if an opening journal already exists.

---

### COA-3 — Turning a posted account into a header removes it from the trial balance and the balance sheet

**Severity:** High

**Where:**

- Checkbox: `src/pages/ChartOfAccounts.tsx` lines 1522–1527. It stays enabled while editing.
- Save: `backend/src/routes/chartOfAccounts.js` line 871 writes `is_header` with no look at `journal_entry_lines`.
- Reports drop headers: `src/components/reports/TrialBalanceReport.tsx` lines 87–94; `src/components/reports/BalanceSheetReport.tsx` lines 28 and 35.

**Evidence:** `createJournalEntry` will post to any active code except an operational post to exactly `311` or `321` (`backend/src/accounting.js` lines 256–260 and 362–373). Manual journals may post to those two parents on purpose. Those parents are headers in the PGC seed. The trial balance then skips every `is_header` row, so that amount is in `journal_entry_lines` and in `current_balance`, and it is absent from the trial balance and the balance sheet.

The same hole opens if someone ticks “header” on a leaf that already has sales or supplier postings. The journals stay. The reports stop listing the account. The chart then rolls the amount into the parent (and, with COA-1, may count it extra times).

**Business impact:** The books still contain the entry. The statutory reports do not. Totals can look balanced on the trial balance while a header account is holding one side, or they can drop a real balance with no warning.

**Fix:** Refuse `is_header = true` when the account has journal lines. Keep header postings visible in the trial balance (or move them to a leaf before they can be saved). Do not allow a manual journal onto a header.

---

### COA-4 — Changing an account code does not move the references that still store the old code

**Severity:** High

**Where:** Code box is editable on edit: `src/pages/ChartOfAccounts.tsx` line 1344.  
`PUT /:id` updates `code` after a duplicate check (`chartOfAccounts.js` lines 843–865) and does not call `rewriteStoredSupplierAccountCode`.

That rewrite exists only for a category move and for the delete-gap renumber (`backend/src/lib/entityCoaAccounts.js` lines 717–777, called at 1292 and 1419). It updates `purchase_invoices.supplier_account_code`, `bank_accounts.gl_account_code`, `expenses.gl_account_code`, `caixas.gl_account_code`, and the branch sales / purchase / return codes. A manual code edit skips it.

Journal lines stored as UUID keep pointing at the same row, so the ledger of that id still works. The next document that looks up the old code does not.

**Business impact:** A caixa, a bank, or a branch can keep posting to a code that no longer exists (`findAccountByCode` then throws “Conta contabilística não encontrada”) or, after the number is reused, to a different account. Supplier invoices keep the old leaf code.

**Fix:** If the account has journals or any of those code columns, either lock the code or run the same rewrite inside the update, in one transaction. Do not change `code` and `parent_id` in separate steps (the edit screen can move the leaf and then PUT the old code back; see `handleSubmit` in `ChartOfAccounts.tsx` lines 862–878).

---

### COA-5 — Saving a tab overwrites the type and the nature of every account under it

**Severity:** High

**Where:** `cascadeDisplayTab` in `backend/src/routes/chartOfAccounts.js` lines 79–104, called from `PUT /:id` lines 885–893 whenever `display_tab` is present.  
The edit dialog sends a tab for every existing account that is not a customer/supplier leaf (`ChartOfAccounts.tsx` lines 1125 and 1368–1382).  
`accountingForTab` (lines 57–76) maps the tab to one type and one nature. Example: `fornecedores` becomes liability / credit, `custos` becomes expense / debit, `recebimentos` becomes revenue / credit.

**Evidence:** The update is not limited to `display_tab`. It sets `account_type` and `account_nature` on the account and every descendant. There is no check for journal lines. Trial-balance closing uses `account_nature` (`journalPeriodSums.js` lines 19–24): debit nature is debits minus credits, credit nature is the opposite. Flipping the nature flips the sign of the whole history in the trial balance and the balance sheet. It does not flip `current_balance`, which is always debits minus credits (`accounting.js` lines 398–406).

**Business impact:** Moving a group from “Fornecedores” to “Custos”, or any similar tab change, turns supplier balances into expenses and reverses their sign on the reports. IVA **3451** is a debit-nature account under a liability group; a tab rewrite can make it credit-nature and show input VAT on the wrong side.

**Fix:** Cascading may set `display_tab` only. Do not rewrite `account_type` or `account_nature` on an account that has lines, and do not rewrite them on descendants unless the user confirms each one.

---

### COA-6 — Importing a chart template rewrites posted accounts

**Severity:** High

**Where:** `POST /chart-of-accounts/template`, `backend/src/routes/chartOfAccounts.js` lines 553–619. The button is on the chart screen (`ChartOfAccounts.tsx` lines 1022–1045). Permission is `admin_settings` only.

**Evidence:** For every code in the file the handler overwrites `name`, `description`, `account_type`, `account_nature`, `level`, `is_header`, and `display_tab`, and sets `is_active = true`. It then sets `parent_id` from `parent_code`, or to null when the parent code is not in the database (lines 604–609). Balances are not in the file (the export at lines 535–545 omits them), but nature, header flag, and parent are. There is no “this account has journals” guard. A missing parent detaches the account. A header flag trips COA-3. A nature change trips the sign flip in COA-5. Reactivating a deleted code brings the row back, including one whose number was retired by the delete-gap.

**Business impact:** One JSON import can reclassify posted history, hide it from the trial balance, or pull a retired code back into use. The confirm text does not say that.

**Fix:** Import may insert missing codes and update names. Refuse changes to nature, header, parent, or active flag when `journal_entry_lines` exist for that id or code. Refuse a parent that is not in the file.

---

### COA-7 — Reading the chart, the ledger, and the two statements does not check an accounting permission

**Severity:** Medium

**Where:** `backend/src/routes/chartOfAccounts.js`

- `GET /` line 167
- `GET /reports/balance-sheet` line 295
- `GET /reports/trial-balance` line 337
- `GET /:id/ledger` line 1009
- `GET /:id/balance` line 1077

Create, update, delete, recompute, and template import do check permissions. These reads do not. The global gate in `backend/src/server.js` (around line 447 and the mount at line 470) only requires a valid user JWT. The screen route is limited to `accounting_view` in `src/lib/routePermissions.ts`, so the menu hides it. The API does not.

`attachUserBranchScope` runs, and the list, ledger, trial balance, and balance sheet handlers do not apply it. (Corrected after the fixes: the trial balance and balance sheet did apply it. The list and the ledger did not.) A city-locked user who can call the API can read every account and every branch’s lines on an account.

**Business impact:** Any logged-in user (a cashier token is enough) can read customer balances, supplier balances, cash, and the ledger. Branch locks on other screens do not apply here.

**Fix:** Require `accounting_view` on every read. Apply the same branch filter the ledger’s journal query already knows how to build, at least for accounts that carry `branch_id`.

---

### COA-8 — A partial update clears the parent

**Severity:** Low (second pass: reachable only from demo mode and dead code)

**Where:** `PUT /:id`, `backend/src/routes/chartOfAccounts.js` lines 840 and 869.

```javascript
const parentId = parent_id === '' || parent_id === undefined ? null : parent_id;
// ...
parent_id = $6,
```

`opening_balance`, `name`, and `code` use `COALESCE` and survive when omitted. `parent_id` does not.

The chart save dialog always sends `parent_id` (`ChartOfAccounts.tsx` line 853), so a normal edit does not hit this. `src/lib/chartOfAccountsEngine.ts` lines 497–500 and 520–522 call the same PUT with only `current_balance`. That field is not even a column in the UPDATE, so the call does not change the balance. It does set `parent_id` to null. Those calls run from the demo / local journal path (`processTransactionLocal` and `createLocalJournalEntry`), not from the server sale path.

**Business impact:** On the server tills this is latent. In demo mode, or if any other client sends a partial body, every account touched loses its parent and the tree flattens. Combined with COA-1, prefix matching then rolls those orphans again.

**Fix:** Update `parent_id` only when the body contains the field. Reject unknown fields such as `current_balance` instead of ignoring them. Stop the client engine from posting balances; the server journal already updates `current_balance`.

---

## Checked and holding

- A journal that does not balance by more than 0.01 is rejected (`accounting.js` lines 324–333). Lines are rounded to 2 decimals before that test on create, not on edit (COA-13).
- A closed accounting period blocks the post (`assertPeriodOpenForJournal`).
- Operational documents cannot post to parent 311 or 321. The journal picker on `src/pages/Journals.tsx` only offers non-header accounts.
- New lines store the account id, not the code (`accounting.js` line 383).
- Delete is soft, blocked when active children exist, and blocked when any journal line uses the id or the code (`chartOfAccounts.js` lines 947–974).
- Deleting an 8-digit leaf renumbers later siblings and rewrites caixa, bank, expense, invoice, and branch codes (`closeDeletedLeafCodeGap`). UUID journal lines stay on the same row.
- New leaves must be 8 digits. A group must be shorter (`chartOfAccounts.js` lines 758–765).
- Template export does not include balances or journals.
- `POST /recompute-balances` rebuilds `current_balance` from opening plus posted lines and is permissioned. The list itself does not recompute on every GET.

## Not repeated from the October 2026 accounting audit

Still true, already written up there, not counted again:

- Purchases hit **212** and sale cost hits **711 / 261**. Stock value and account 261 will differ until a period-end inventory entry is posted.
- The account ledger defaults to 7 or 30 days and returns at most 50 lines (`coaLedgerQuery.js` lines 40–47 and 65).
- `current_balance` can drift from the journals until recompute. COA-2 is the new case where an edit causes that drift on purpose.

## What this pass did not do

- No click-through in a browser. The group-total figure was executed on the real roll-up function, not by opening the screen.
- No query against production PostgreSQL. COA-9's size on the live books (how many lines sit on 613 / 431 / 212 / 752 / 722) is unknown. A read-only count on the server would settle it:
  `SELECT coa.code, COUNT(*), SUM(jel.debit_amount), SUM(jel.credit_amount) FROM journal_entry_lines jel JOIN chart_of_accounts coa ON coa.id = jel.account_id WHERE coa.is_header = true GROUP BY coa.code ORDER BY coa.code;`
- No code change. Fixes wait for approval.

## Verdict

**FAIL** (confirmed on the second pass). The engine posts revenue, bank receipts, purchases, freight and expenses to header accounts that the trial balance and balance sheet do not list (COA-9). On a test sale, a balanced 154 / 154 journal shows as 40 / 54 on the trial balance screen. Opening balances flip sign between the chart and the trial balance (COA-10). The balance sheet adds deductible VAT to liabilities instead of netting it, so it is out by twice the VAT on 3451 (COA-14). The journal writer still refuses an unbalanced entry. The chart screen and the account master data do not. Group totals multiply real balances, an opening figure never becomes a document, and a header flag, a code edit, a tab change, or a template import can move or hide posted history without a reversing entry.
