# Journals and invoices audit — NEXOR ERP

**Date:** 2026-12-10  
**Mode:** The audit was read only. The fixes below were made after approval. Live PostgreSQL `kwanza_erp` was not opened.  
**Audit verdict:** **FAIL**  
**After the fixes:** **PASS WITH WARNINGS** on the isolated SQLite harness. The fixes are not committed and are not on the server yet.

## Fixes applied (2026-12-10, not committed)

| Finding | Change |
|---|---|
| JRN-1 | A journal line on `311` or `321` is refused. The line has to name the customer or supplier account under that group. A normal group such as `212` still goes to its general leaf. |
| INV-1 | Once a purchase invoice has stock, a payable, or a journal, a save that changes the supplier, quantity, price, tax, freight, or total is refused. A note or reference can still be saved. |
| INV-2, INV-3 | Not changed. The cashier cannot open those screens. The API gap is low. |

**Tests:** `backend/test/journalInvoiceAuditFixes.test.js` (2 tests, added to `scripts/run-backend-tests.mjs`).

Same method as the chart-of-accounts and suppliers audits: read the screen, the API, and the posting, then prove the claims on the isolated SQLite harness. No production data was queried.

Journals are `src/pages/Journals.tsx` and `backend/src/routes/journalEntries.js`. A new journal is an adjustment posted by `createJournalEntry`. Purchase invoices are `src/pages/PurchaseInvoices.tsx` and `backend/src/routes/purchaseInvoices.js`, posted by `postPurchaseInvoiceAccountingPhased`. Sales invoices are `src/pages/Invoices.tsx` and `backend/src/routes/sales.js`.

A previous accounting audit (`ACCOUNTING_AUDIT_REPORT.md`, 2026-10-09) already covered void cost, credit-note reversal, sale CMV, and payment dates. Those items are not repeated here.

## Findings

### JRN-1 — A manual journal can post to the supplier or customer group account

**Severity:** High

**Where:** `resolvePostingAccount` in `backend/src/accounting.js`. A group such as 212 is sent to its general leaf (`21200000`). The codes `311` and `321` are returned as the group itself, even when the caller asked to reject groups.

**Proved** on the isolated harness. An adjustment journal crediting `321` and debiting `212`:

- The debit lands on leaf `21200000`.
- The credit of 250 lands on `321`, and that row is a header (`is_header = 1`). Entry `AJ-2026-00001`.

**Business impact:** That 250 is not on any supplier's payable account. The supplier statement, the suppliers tab, and a leaf trial balance do not show it. The chart group still carries it. The same hole exists for customer account `311`.

**Fix:** Refuse `311` and `321` on a manual journal, the same way other groups are refused. The line must name the supplier or customer leaf.

---

### INV-1 — Editing a posted purchase invoice changes the document and leaves the books on the old amount

**Severity:** High

**Where:** `postPurchaseInvoiceAccountingPhased` in `backend/src/lib/purchaseInvoicePosting.js`. If stock movements, an open item, or a journal already exist, the second save does not touch them. Stock is posted only when there are no movements. The payable is created only when there is no open item. The journal is built only when there is no journal yet.

An administrator may edit a confirmed purchase invoice for 24 hours (`resolvePurchaseInvoiceWrite`). The screen saves through the same post path.

**Proved:**

1. Post a confirmed invoice for 10 units, total 1 000. Stock is 10, the open item is 1 000, the journal credits 1 000 (`CP-2026-00002`).
2. Save it again as 25 units, total 2 500, through the same posting function.
3. The invoice row now says 2 500. Stock is still 10. The open item is still 1 000. The journal is still the original 1 000. No second journal was created.

**Business impact:** The purchase invoice screen shows a debt and a quantity the ledger, the stock, and the suppliers tab do not have. Paying the supplier clears 1 000, not the 2 500 written on the document.

**Fix:** Once stock, a payable, or a journal exists, refuse a save that changes quantity, cost, tax, or total. A text change (notes, reference) can still go through. Reversing and reposting all three together is the alternative, and it has to be one transaction.

---

### INV-2 — The purchase-invoice API does not check a permission

**Severity:** Low

**Where:** `GET /api/purchase-invoices` has no `requirePermission`. The branch lock is applied. The screen does: `/purchase-invoices` requires `purchase_create`, which a cashier does not have, so the menu and the route guard never open it.

**Proved:** the list, called with a cashier token of `branch-main`, returns 200.

**Business impact:** None inside the app. A cashier only sees POS and expenses. Reading the rows would mean calling the API with that login from outside the app.

**Fix:** Require `purchase_create` or `accounting_view` on the list, so the API matches the screen. Not urgent.

---

### INV-3 — The sales-invoice API does not check a permission

**Severity:** Low

**Where:** `GET /api/sales` has no `requirePermission`. The branch lock is applied. The invoices screen requires `invoice_view`, which a cashier does not have.

**Proved:** a cashier token of `branch-main` gets 200.

On the till this is expected. POS loads that cashier's own shift and opens one sale with `GET /api/sales/:id` to reprint it. The cashier cannot open the invoices page.

**Fix:** Require `pos_access`, `invoice_view`, `invoice_create`, or `accounting_view`, so the API matches the screens. The till already has `pos_access`. Not urgent.

---

## Checked and holding

- The journal list, the single journal, and the summary require `accounting_view`, `accounting_create`, or `accounting_journal`, and they apply the branch lock.
- Editing a journal whose type is `purchase_invoice`, `sale`, or another system type is refused. Reversal posts a new entry and does not delete the original.
- A manual journal to an ordinary group (`212`) lands on the general leaf `21200000`, not on the group.
- An issued sales invoice accepts only a due-date change. Any other field is refused.
- Deleting a purchase invoice that has stock, an open item, or a journal is refused.
- A second purchase invoice with the same supplier and the same supplier invoice number is refused (409).

## What this pass did not do

- No click-through on the live server. The figures above were executed on the isolated harness.
- No query against production PostgreSQL. These read-only counts show whether it is already happening:

```sql
SELECT coa.code, COUNT(*) AS lines, SUM(jel.credit_amount) AS credit
FROM journal_entry_lines jel
JOIN chart_of_accounts coa ON coa.id = jel.account_id
WHERE coa.code IN ('311', '321')
GROUP BY coa.code;

SELECT pi.invoice_number, pi.total AS invoice_total, oi.original_amount AS payable
FROM purchase_invoices pi
JOIN open_items oi ON oi.document_id::text = pi.id::text AND oi.entity_type = 'supplier'
WHERE pi.status = 'confirmed'
  AND ABS(pi.total - oi.original_amount) > 0.01;
```

- Void, credit notes, and sale cost were left to the October accounting audit.
- No code change. Fixes wait for approval.

## Verdict

**FAIL.** A manual journal posts onto the supplier group `321` (JRN-1). Saving a posted purchase invoice again changes the document to 2 500 and leaves stock, the payable, and the journal at 1 000 (INV-1). INV-2 and INV-3 are the API only: a cashier cannot open those screens.
