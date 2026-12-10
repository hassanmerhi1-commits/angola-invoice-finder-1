# Suppliers tab audit — NEXOR ERP

**Date:** 2026-12-10  
**Mode:** The audit was read only. The fixes below were made after approval. Live PostgreSQL `kwanza_erp` was not opened.  
**Audit verdict:** **FAIL**  
**After the fixes:** **PASS WITH WARNINGS** on the isolated SQLite harness. The fixes are not committed and are not on the server yet.

## Fixes applied (2026-12-10, not committed)

Each finding further down is kept as it was written.

| Finding | Change |
|---|---|
| SUP-1 | Renaming a supplier renames its 321 leaf (name and NIF) in the same write, found by the old name or by a NIF that belongs to exactly one leaf. The startup repair that creates leaves from posted orders now uses the supplier's current name, so it cannot rename the leaf back to an old typed name. |
| SUP-2 | Delete deactivates the supplier. The row stays on the list as inactive, with its balance, and can be reactivated. The leaf is hidden only when the supplier has no open items, purchase invoices, or payments. |
| SUP-3 | A branch-locked user sees that branch's open items, plus items with no branch. Head office keeps the company total. For a branch-locked user the payment screen only offers bills of their own branch; head office still sees all. |
| SUP-4 | The supplier list requires `purchase_create`, `accounting_view`, `accounting_payment`, `reports_supplier_statement`, or `inventory_view`. A cashier has none of these by default. |
| SUP-5 | A payment with no bill selected is an advance: the payment engine clears nothing. A branch-locked user's payment (decided from their token, not the request body) clears only bills of their own branch, or bills with no branch. Head office can still pay any branch's bill it selects. See "Still open" for the repair job. |
| SUP-6 | A supplier statement matches purchase invoices by supplier id. The name is used only when the invoice has no supplier id. |
| SUP-7 | An update writes a column only when the body sends it. An empty name is rejected. An empty NIF is rejected when it would wipe an existing NIF; a legacy supplier that never had a NIF can still be edited and reactivated. |

**Tests:** `backend/test/supplierAuditFixes.test.js` (9 tests, added to `scripts/run-backend-tests.mjs`). Backend suite 288 / 288. `tsc` reports 16 errors, all in files these fixes did not touch.

**Review pass (same day):** a second look at the fixes found and corrected three faults in them: the startup repair renamed the leaf back to the old name; the branch limit on payments also stopped head office paying another branch's bill; reactivating a supplier saved without a NIF failed with 400.

### Still open

- **An advance is still applied by the repair job.** `runSupplierBalanceRepair` (`repairUnallocatedSupplierPayments`, `netSupplierOpenItems`) runs at startup, from the reconcile button, and from the payments screen right after every supplier payment. It applies any unallocated supplier payment to that supplier's oldest open bills in every branch. Verified on the harness: an advance posted with nothing ticked was applied to the older bill of another branch after the repair ran. The payment engine no longer picks bills, but the end result for an unticked payment is the same until that job is changed. It is a design choice (the supplier balance nets everything), so it is left as it is.

- A supplier that already has two 321 leaves is not merged. New renames stay on one leaf. The read-only counts in "What this pass did not do" show whether the live data has splits or orphaned bills.
- Postgres was not exercised. The SQL was written for both engines and runs on SQLite.

Same method as the chart-of-accounts audit: read the screen, the API, and the posting that keeps a supplier in line with the ledger, then prove the claims on the isolated SQLite harness. No production data was queried.

The suppliers screen is `src/pages/Suppliers.tsx`. The API is `backend/src/routes/suppliers.js`. A supplier's payable account is an 8-digit leaf under 321, created by `ensureSupplierSubAccount`. The balance on the list is the sum of open items, not the stored `suppliers.balance` column.

## Findings

### SUP-1 — Renaming a supplier opens a second payable account and leaves the old one in use

**Severity:** High

**Where:** `PUT /api/suppliers/:id` does not rename the 321 leaf. The next purchase or payment calls `resolveEntityAccountCode`, which looks the leaf up by the new name.

**Proved** on the isolated harness:

1. Create "Alfa Comercial", NIF 50009991. The leaf is `32100001`, named Alfa Comercial.
2. Rename the supplier to "Beta Distribuidora", same NIF. `32100001` stays named Alfa Comercial.
3. Resolve the account for the renamed supplier. A second leaf is created: `32100002` Beta Distribuidora.

`findEntityLeafCode` only trusts the NIF when the account name is still close to the supplier name (`namesRelated` allows a length difference of 3). "Alfa Comercial" and "Beta Distribuidora" are not close, so the NIF does not keep them on one account.

**Confirmed end to end** (second pass): a real purchase order receive for "Alfa Comercial" credits `32100001` with 1000. Rename through `PUT`, then a real supplier payment of 1000. The payment debits `32100002` "Beta Distribuidora". The ledger ends with `32100001` credit 1000 (still owed) and `32100002` debit 1000 (looks like an advance). `repairParentEntityCoaPostings`, which runs at startup, moves nothing.

**Business impact:** Bills already posted stay on `32100001`. Bills and payments after the rename post to `32100002`. The chart shows the old account as still owed and the new one as prepaid, for a supplier who is actually square. Open items are by supplier id, so the suppliers tab balance is not affected; the ledger, balance sheet and trial balance are.

**Fix:** On rename, update that supplier's leaf name (and the NIF in its description) in the same write. Do not allocate a new code when the NIF already has a leaf.

---

### SUP-2 — Deleting a supplier hides what you still owe, and the debt does not come back

**Severity:** High

**Where:** `DELETE /api/suppliers/:id` runs `DELETE FROM suppliers`. It does not look at open items or purchase invoices. The screen text says the purchases stay in the history (`suppliersUi.deleteDialogDescription`).

**Proved:**

1. Two open bills, 1000 and 400. The list shows a balance of 1400.
2. Delete returns 200. The supplier is gone from the list, so the 1400 disappears with the row.
3. Both open items are still in `open_items`, still totalling 1400, still pointing at the deleted id.
4. Create the supplier again with the same NIF. The new row gets a new id and reuses `32100002`. The old open items stay on the deleted id. The new row's balance is 0.

The leaf for the name at the moment of delete is deactivated when it has no journals. The leaf from the old name (`32100001`) is left active, with nobody attached to it.

**Business impact:** The suppliers tab no longer shows the debt. A payment to the recreated supplier does not clear the old bills, because they belong to an id that no longer exists. Purchase invoices keep a `supplier_id` that points nowhere; the document still has the typed name, which is what the confirmation text is describing.

**Correction for the server** (second pass): on PostgreSQL, `purchase_orders.supplier_id`, `import_orders.supplier_id` and `products.supplier_id` are foreign keys to `suppliers` (`001`, `044`, `015`). `purchase_invoices.supplier_id` is plain text (`018`). So on the server:

- A supplier with any purchase order, import order, or linked product cannot be deleted. The route returns 500 "Failed to delete supplier", with no reason given.
- A supplier whose bills came only from purchase invoices (no order, no linked product) is deleted, and the behaviour above applies: the debt leaves the tab and the open items are orphaned.

The isolated SQLite file has no such foreign keys, which is why the probe deleted freely.

**Fix:** Refuse the delete when the supplier has open items, purchase invoices, payments, or journal lines on its leaf. Deactivate the row instead (`is_active = false`), which the screen already knows how to show and reactivate.

---

### SUP-3 — The balance on the suppliers tab adds every branch together

**Severity:** Low (lowered from Medium in the second pass)

**Where:** `GET /api/suppliers` sums open items by supplier and never reads the branch.

**Second pass:** the payment dialog also loads the supplier's open bills from every branch (`GET /payments/open-items/supplier/:id` has no branch filter). The debt to a supplier is a company debt, so a company total is defensible. This is only a problem for a user who should see one branch, which makes it a scoping choice rather than a wrong number.

**Proved:** one supplier, 1000 open in `branch-a` and 400 open in `branch-b`. The list returns 1400.

The payables report can be limited to one branch (`supplierPayablesList.js`). This screen cannot. A user locked to Soyo sees Luanda's debt inside the same number.

**Business impact:** The figure in the Balance column is the whole company, on every till. A branch payment decision based on that column uses another branch's bills.

**Fix:** For a branch-locked user, sum only that branch's open items (and items with no branch). Head office keeps the company total.

---

### SUP-4 — Anyone who can log in can read every supplier balance

**Severity:** Medium

**Where:** `GET /api/suppliers` has no `requirePermission`. Create, edit, and delete do.

**Proved:** the same list, called with a cashier user, returns 200 and the rows, including `balance`.

The menu can hide the screen. The API does not. This is the same shape as COA-7 before that fix.

**Business impact:** A cashier token is enough to read every supplier, every NIF, and how much the company owes each of them.

**Fix:** Require `purchase_create`, `accounting_view`, or `reports_supplier_statement` on the list. Keep a name-and-id lookup for pickers if a purchase screen needs it, without the balance.

---

### SUP-5 — A supplier payment with no invoice selected clears the oldest bills in every branch

**Severity:** Medium

**Where:** `processPayment` in `backend/src/transactionEngine.js`. When `invoiceIds` is empty, it loads every open debit item for that supplier, with no branch filter, oldest first, and clears them up to the amount.

The payments screen sends `selected.map(...)`. Unticking every bill sends an empty list, which the engine reads as "choose for me". The screen also pre-selects every open bill it loaded.

**Confirmed** (second pass): a bill of 1000 in `branch-main` dated 2026-06-01 and a bill of 400 in `branch-b` dated 2026-05-01. A cash payment of 400 from `branch-main` with `invoiceIds: []` posts and clears `branch-b`'s bill; `branch-main`'s bill stays open at 1000.

**Business impact:** A payment meant as an advance, or a payment after the user cleared the ticks, is applied to the oldest bills, including another branch's bills. The cash or bank movement is real; the bills that close may not be the ones that were intended.

**Fix:** An empty selection is an advance: post the payment open item and do not clear invoices. When a branch is set, only clear items of that branch.

---

### SUP-6 — A supplier statement includes every purchase that carries the same name

**Severity:** Medium

**Where:** `querySupplierPurchases` in `backend/src/lib/accountStatement.js`. For a name of 4 characters or more it adds `OR LOWER(TRIM(supplier_name)) = $name` on top of the supplier id.

Names are not unique. NIF is.

**Confirmed** (second pass): two suppliers "Delta Comercio" with NIFs 50003333 and 50004444 (the second create returns 201). One purchase invoice for the first. `loadAccountStatement` returns `FC-DELTA-A` on both statements.

**Business impact:** Two suppliers with the same name each see the other's invoices on the statement. An invoice that was typed with the name and a different supplier id is counted twice, once on each statement. After SUP-1, invoices stored under the old name and matched by name also land on whoever now carries that name.

**Fix:** Match a purchase by `supplier_id`. Use the name only when `supplier_id` is empty.

---

### SUP-7 — An update that omits fields clears them on the server

**Severity:** Low

**Where:** `PUT /api/suppliers/:id` writes `name`, `nif`, and `is_active` straight from the body. Omitted fields become NULL.

On the isolated SQLite file `is_active` is NOT NULL, so that update fails with 500 and the row stays as it was. On the server, `is_active` is a Postgres boolean with a default and no NOT NULL (`001_initial_schema.sql`), so the same body sets `is_active` to NULL and `nif` to NULL. The screen treats a NULL active flag as active (`mapSupplier`).

The edit dialog always sends the name, the NIF, and the flag, so a normal save does not hit this.

**Correction** (second pass): `suppliers.name` is NOT NULL on Postgres too, so a body without `name` fails there as well. The wipe needs a body that has `name` but leaves out `nif` or `isActive`. This is read from the schema; it was not executed against Postgres.

**Business impact:** Any other caller that sends a partial body wipes the NIF. The supplier then fails the "NIF is required" rule that create enforces, and SUP-1's NIF match has nothing to match.

**Fix:** Update a column only when the body contains it. Reject an empty name or an empty NIF.

---

## Checked and holding

- Create with a name and a NIF returns 201 and creates one 321 leaf (`32100001` on the probe).
- Create without a name or without a NIF is rejected before the insert.
- A second supplier with the same NIF is rejected (409, unique NIF).
- A debit open item (the purchase bill) increases the list balance. 1000 + 400 showed as 1400, which is "we owe the supplier".
- The list balance is computed from open items (`status != 'cleared'`), so a stale `suppliers.balance` column is not what the tab shows.
- The payments screen does send the ticked bills. SUP-5 is the empty-selection path, not the normal ticked path.
- Purchase invoices have a unique index on supplier plus supplier invoice number, so the same supplier invoice cannot be posted twice.

## What this pass did not do

- No click-through on the live server. The figures above were executed on the isolated harness.
- No query against production PostgreSQL. How many suppliers have two 321 leaves, and how many open items point at a missing supplier, is unknown. These two read-only counts would settle it:

```sql
SELECT s.id, s.name, s.nif, COUNT(c.code) AS leaves
FROM suppliers s
JOIN chart_of_accounts c
  ON c.description LIKE '%' || s.nif || '%'
 AND c.code LIKE '321%' AND c.is_header IS NOT TRUE
WHERE COALESCE(s.nif, '') <> ''
GROUP BY s.id, s.name, s.nif
HAVING COUNT(c.code) > 1;

SELECT oi.entity_id, COUNT(*) AS bills, SUM(oi.remaining_amount) AS remaining
FROM open_items oi
LEFT JOIN suppliers s ON s.id::text = oi.entity_id::text
WHERE oi.entity_type = 'supplier' AND oi.status <> 'cleared' AND s.id IS NULL
GROUP BY oi.entity_id;
```

## Verdict

**FAIL** at the time of the audit. The fixes are in "Fixes applied" at the top. Renaming a supplier splits the payable account in two in the ledger (SUP-1). Deleting a supplier whose bills came from purchase invoices removes the debt from the list while the open bills remain; on the server, a supplier with purchase orders cannot be deleted at all and the error gives no reason (SUP-2). A payment with no bill ticked can close another branch's bill (SUP-5). Same-name suppliers share statements (SUP-6). A cashier can read every balance (SUP-4).

## Second pass — confirmation

Every finding was re-checked. Where the first pass relied on reading code, the second pass executed it on the isolated SQLite harness through the real engine functions (purchase order receive, `processPayment`, `loadAccountStatement`, `repairParentEntityCoaPostings`).

| Finding | Result |
|---|---|
| SUP-1 | Confirmed end to end, including the payment and the startup repair |
| SUP-2 | Confirmed on SQLite; corrected for the server (foreign keys block some deletes) |
| SUP-3 | Confirmed; lowered to Low |
| SUP-4 | Confirmed |
| SUP-5 | Confirmed with a committed payment |
| SUP-6 | Confirmed |
| SUP-7 | Not executed on Postgres; corrected (`name` is NOT NULL there) |

The purchase order receive credits the supplier leaf without creating a payable open item. That is by design (`transactionEngine.js`: the open item comes from the purchase invoice), not a finding.
