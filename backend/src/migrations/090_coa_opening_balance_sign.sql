-- opening_balance is typed on the account's normal side (the trial balance already reads it so).
-- current_balance is debit-positive: rebuild it for every account with an opening, so credit-nature
-- openings count negative and openings edited after creation are no longer missing.

UPDATE chart_of_accounts coa
SET current_balance =
      (CASE WHEN coa.account_nature = 'credit'
            THEN -COALESCE(coa.opening_balance, 0)
            ELSE COALESCE(coa.opening_balance, 0) END)
      + COALESCE((
          SELECT SUM(COALESCE(jel.debit_amount, 0) - COALESCE(jel.credit_amount, 0))
          FROM journal_entry_lines jel
          INNER JOIN journal_entries je ON je.id = jel.journal_entry_id
          WHERE je.is_posted IS DISTINCT FROM false
            AND (CAST(jel.account_id AS TEXT) = CAST(coa.id AS TEXT)
                 OR CAST(jel.account_id AS TEXT) = CAST(coa.code AS TEXT))
        ), 0),
    updated_at = CURRENT_TIMESTAMP
WHERE COALESCE(coa.opening_balance, 0) <> 0;
