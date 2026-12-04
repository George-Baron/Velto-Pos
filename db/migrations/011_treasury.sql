-- Velto-POS | 011 Expenses, budgets, bank reconciliation
BEGIN;
-- A bank statement line may only be matched to a journal line of the SAME company.
ALTER TABLE journal_lines ADD CONSTRAINT journal_lines_company_id_id_key UNIQUE (company_id, id);

CREATE TABLE expense_categories (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), company_id uuid NOT NULL REFERENCES companies(id),
  name text NOT NULL, account_id uuid NOT NULL, is_active boolean NOT NULL DEFAULT true,
  UNIQUE (company_id, name), UNIQUE (company_id, id), FOREIGN KEY (company_id, account_id) REFERENCES accounts(company_id, id)
);
CREATE TABLE expenses (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), company_id uuid NOT NULL REFERENCES companies(id),
  expense_no text NOT NULL, category_id uuid NOT NULL, description text NOT NULL, payee text, expense_date date NOT NULL,
  amount numeric(18,2) NOT NULL CHECK (amount > 0), method text NOT NULL CHECK (method IN ('cash','bank')), reference text,
  status text NOT NULL DEFAULT 'submitted' CHECK (status IN ('submitted','approved','rejected')),
  idempotency_key text NOT NULL, submitted_by uuid, submitted_at timestamptz NOT NULL DEFAULT now(),
  decided_by uuid, decided_at timestamptz, decision_note text,
  UNIQUE (company_id, expense_no), UNIQUE (company_id, idempotency_key), UNIQUE (company_id, id),
  FOREIGN KEY (company_id, category_id) REFERENCES expense_categories(company_id, id)
);
-- Only the decision may change, and only once.
CREATE OR REPLACE FUNCTION app.guard_expense() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.status <> 'submitted' THEN RAISE EXCEPTION 'A decided expense is immutable'; END IF;
  IF NEW.amount <> OLD.amount OR NEW.category_id <> OLD.category_id OR NEW.method <> OLD.method OR NEW.expense_date <> OLD.expense_date THEN
    RAISE EXCEPTION 'Expense amount, category, method and date cannot be changed'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER expenses_guard BEFORE UPDATE ON expenses FOR EACH ROW EXECUTE FUNCTION app.guard_expense();
CREATE TRIGGER expenses_nodelete BEFORE DELETE ON expenses FOR EACH ROW EXECUTE FUNCTION app.forbid_mutation();

CREATE TABLE budgets (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), company_id uuid NOT NULL REFERENCES companies(id),
  name text NOT NULL, period_start date NOT NULL, period_end date NOT NULL, created_by uuid, created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (period_end >= period_start), UNIQUE (company_id, name), UNIQUE (company_id, id)
);
CREATE TABLE budget_lines (
  company_id uuid NOT NULL, budget_id uuid NOT NULL, account_id uuid NOT NULL, amount numeric(18,2) NOT NULL CHECK (amount >= 0),
  PRIMARY KEY (budget_id, account_id),
  FOREIGN KEY (company_id, budget_id) REFERENCES budgets(company_id, id), FOREIGN KEY (company_id, account_id) REFERENCES accounts(company_id, id)
);
CREATE TRIGGER budgets_immutable BEFORE UPDATE OR DELETE ON budgets FOR EACH ROW EXECUTE FUNCTION app.forbid_mutation();
CREATE TRIGGER budget_lines_immutable BEFORE UPDATE OR DELETE ON budget_lines FOR EACH ROW EXECUTE FUNCTION app.forbid_mutation();

CREATE TABLE bank_statement_lines (
  id bigserial PRIMARY KEY, company_id uuid NOT NULL REFERENCES companies(id),
  account_id uuid NOT NULL, batch_key text NOT NULL, line_no int NOT NULL, line_date date NOT NULL, description text, reference text,
  amount numeric(18,2) NOT NULL CHECK (amount <> 0),                 -- money in is positive (a debit to the ledger account)
  matched_journal_line_id bigint, matched_at timestamptz, matched_by uuid, created_by uuid, created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id, batch_key, line_no),
  FOREIGN KEY (company_id, account_id) REFERENCES accounts(company_id, id),
  FOREIGN KEY (company_id, matched_journal_line_id) REFERENCES journal_lines(company_id, id)
);
CREATE UNIQUE INDEX bank_line_matched_once ON bank_statement_lines (matched_journal_line_id) WHERE matched_journal_line_id IS NOT NULL;
CREATE TRIGGER bank_lines_nodelete BEFORE DELETE ON bank_statement_lines FOR EACH ROW EXECUTE FUNCTION app.forbid_mutation();

DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['expense_categories','expenses','budgets','budget_lines','bank_statement_lines'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (company_id = app.current_company()) WITH CHECK (company_id = app.current_company())', t);
  END LOOP;
END $$;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'velto_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO velto_app;
    GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO velto_app;
  END IF;
END $$;
COMMIT;
