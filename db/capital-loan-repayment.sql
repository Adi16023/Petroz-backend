-- Allow recording loan repayments on capital / transactions ledgers.
DO $$
DECLARE
  cons text;
BEGIN
  FOR cons IN
    SELECT con.conname
    FROM pg_constraint con
    JOIN pg_class rel ON rel.oid = con.conrelid
    JOIN pg_namespace nsp ON nsp.oid = rel.relnamespace
    WHERE nsp.nspname = 'public'
      AND rel.relname = 'capital'
      AND con.contype = 'c'
      AND pg_get_constraintdef(con.oid) ILIKE '%investment%withdrawal%loan%'
      AND pg_get_constraintdef(con.oid) NOT ILIKE '%loan_repayment%'
  LOOP
    EXECUTE format('ALTER TABLE capital DROP CONSTRAINT %I', cons);
  END LOOP;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint con
    JOIN pg_class rel ON rel.oid = con.conrelid
    JOIN pg_namespace nsp ON nsp.oid = rel.relnamespace
    WHERE nsp.nspname = 'public'
      AND rel.relname = 'capital'
      AND con.contype = 'c'
      AND pg_get_constraintdef(con.oid) ILIKE '%loan_repayment%'
  ) THEN
    ALTER TABLE capital
      ADD CONSTRAINT capital_kind_check
      CHECK (kind IN ('investment', 'withdrawal', 'loan', 'loan_repayment'));
  END IF;

  FOR cons IN
    SELECT con.conname
    FROM pg_constraint con
    JOIN pg_class rel ON rel.oid = con.conrelid
    JOIN pg_namespace nsp ON nsp.oid = rel.relnamespace
    WHERE nsp.nspname = 'public'
      AND rel.relname = 'transactions'
      AND con.contype = 'c'
      AND pg_get_constraintdef(con.oid) ILIKE '%investment%withdrawal%loan%'
      AND pg_get_constraintdef(con.oid) NOT ILIKE '%loan_repayment%'
  LOOP
    EXECUTE format('ALTER TABLE transactions DROP CONSTRAINT %I', cons);
  END LOOP;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint con
    JOIN pg_class rel ON rel.oid = con.conrelid
    JOIN pg_namespace nsp ON nsp.oid = rel.relnamespace
    WHERE nsp.nspname = 'public'
      AND rel.relname = 'transactions'
      AND con.contype = 'c'
      AND pg_get_constraintdef(con.oid) ILIKE '%loan_repayment%'
  ) THEN
    ALTER TABLE transactions
      ADD CONSTRAINT transactions_kind_check
      CHECK (kind IN ('investment', 'withdrawal', 'loan', 'loan_repayment'));
  END IF;
END $$;
