import { test, expect } from '@playwright/test';
import { loginAsAdmin, primeBrowserStorage, dismissBlockingDialogs } from '../helpers/auth';
import { openChartNewAccountDialog } from '../helpers/chartOfAccounts';
import {
  fetchChartOfAccounts,
  fetchJournalEntries,
  loginApi,
  syncChartOfAccountsToPage,
} from '../helpers/api';

test.describe('Chart of accounts + journal E2E', () => {
  test.beforeEach(async ({ page }) => {
    await primeBrowserStorage(page);
  });

  test('create account and post balanced manual journal entry', async ({ page, request }) => {
    test.setTimeout(120_000);
    const auth = await loginApi(request);
    const typedCode = `79${Date.now().toString().slice(-6)}`;
    const accountName = `E2E Expense ${typedCode}`;
    const journalDescription = `E2E journal ${Date.now().toString(36).slice(-6)}`;
    const amount = 2500;

    await loginAsAdmin(page);
    await syncChartOfAccountsToPage(page, request, auth);

    await page.goto('/chart-of-accounts');
    await dismissBlockingDialogs(page);

    await openChartNewAccountDialog(page);
    const coaDialog = page.getByRole('dialog', { name: /new account|nova conta/i });
    await expect(coaDialog).toBeVisible();
    await coaDialog.getByPlaceholder(/451/).fill(typedCode);
    await coaDialog.getByPlaceholder(/caixa/i).fill(accountName);
    await coaDialog.getByRole('combobox').filter({ hasText: /asset|ativo/i }).click();
    await page.getByRole('option', { name: /^(expense|despesa)$/i }).click();
    await coaDialog.getByRole('button', { name: /^(save|guardar)$/i }).click();
    await expect(page.getByText(/account created|conta criada/i)).toBeVisible({ timeout: 15_000 });

    // The server may give the leaf the next free number under its group.
    const accounts = await fetchChartOfAccounts(request, auth);
    const created = accounts.find((a: { name?: string; code?: string }) => a.name === accountName);
    expect(created?.code).toBeTruthy();
    const accountCode = String(created?.code);

    await syncChartOfAccountsToPage(page, request, auth);
    await page.goto('/journals');
    await dismissBlockingDialogs(page);

    await page.getByRole('button', { name: /new entry|novo lan/i }).click();
    const journalDialog = page.getByRole('dialog', { name: /new manual entry|novo lan/i });
    await expect(journalDialog).toBeVisible();

    await journalDialog
      .getByPlaceholder(/entry (title|description)|título|descri/i)
      .first()
      .fill(journalDescription);

    const accountInputs = journalDialog.getByPlaceholder(/e\.g\., 451|ex:\s*451/i);
    await accountInputs.nth(0).fill(accountCode);
    await expect(page.getByRole('button', { name: new RegExp(`^${accountCode}\\s`) })).toBeVisible({
      timeout: 15_000,
    });
    await accountInputs.nth(0).press('Enter');

    const amountInputs = journalDialog.locator('input[placeholder="0.00"]');
    await amountInputs.nth(0).fill(String(amount));

    await accountInputs.nth(1).fill('451');
    // Account picker is portaled to document.body — do not scope to the dialog.
    // Confirm with Enter so the overlay cannot intercept the pointer click.
    await expect(page.getByRole('button', { name: /^451\s/ })).toBeVisible({ timeout: 15_000 });
    await accountInputs.nth(1).press('Enter');

    // Re-assert title after account picks (some flows rewrite line text).
    await journalDialog
      .getByPlaceholder(/entry (title|description)|título|descri/i)
      .first()
      .fill(journalDescription);

    // Focus is on the description box. Escape would close the whole dialog.
    // Debit on line 1 fills the last line's credit; do not type into that credit box.
    await journalDialog.locator('input[placeholder="0.00"]').first().fill(String(amount));
    const postButton = journalDialog.getByRole('button', { name: /^(post|lançar)$/i });
    await journalDialog.getByRole('button', { name: /auto balance|balancear auto/i }).click({ force: true });
    await expect(postButton).toBeEnabled({ timeout: 15_000 });
    await postButton.click({ force: true });
    await expect(journalDialog).toBeHidden({ timeout: 30_000 });

    await expect
      .poll(async () => {
        const entries = await fetchJournalEntries(request, auth, { description: journalDescription });
        return entries.length;
      }, { timeout: 45_000 })
      .toBeGreaterThan(0);

    const entries = await fetchJournalEntries(request, auth, { description: journalDescription });
    const entry = entries[0];
    expect(Number(entry.total_debit ?? entry.totalDebit)).toBe(amount);
    expect(Number(entry.total_credit ?? entry.totalCredit)).toBe(amount);

    // Lines are optional on list payloads — only assert when present.
    const lines = entry.lines ?? [];
    if (lines.length > 0) {
      const debitLine = lines.find((l: { account_code?: string; accountCode?: string }) =>
        (l.account_code ?? l.accountCode) === accountCode,
      );
      const creditLine = lines.find((l: { account_code?: string; accountCode?: string }) =>
        (l.account_code ?? l.accountCode) === '451',
      );
      expect(debitLine).toBeTruthy();
      expect(creditLine).toBeTruthy();
    }
  });
});
