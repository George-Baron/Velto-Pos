-- Velto-POS | 003 Double-entry ledger
-- Flow: create entry (draft) + lines -> app.post_journal() verifies balance -> posted = immutable.
-- Corrections are done with a reversing entry (reversal_of), never an edit.
BEGIN;

CREATE TABLE accounts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id),
  code text NOT NULL, name text NOT NULL,
  account_type text NOT NULL CHECK (account_type IN ('asset','liability','equity','revenue','cogs','expense','other_income')),
  parent_id uuid REFERENCES accounts(id),
  is_postable boolean NOT NULL DEFAULT true,
  UNIQUE (company_id, code), UNIQUE (company_id, id)
);

CREATE TABLE fiscal_periods (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id),
  starts_on date NOT NULL, ends_on date NOT NULL, is_locked boolean NOT NULL DEFAULT false,
  CHECK (ends_on >= starts_on), UNIQUE (company_id, starts_on)
);

CREATE TABLE journal_entries (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id),
  entry_no text NOT NULL, entry_date date NOT NULL,
  branch_id uuid, memo text,
  source_type text NOT NULL, source_id text NOT NULL,   -- e.g. pos_sale / grn / production_order
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','posted')),
  reversal_of uuid REFERENCES journal_entries(id),
  idempotency_key text NOT NULL,
  created_by uuid, posted_by uuid, posted_at timestamptz,
  UNIQUE (company_id, entry_no), UNIQUE (company_id, idempotency_key), UNIQUE (company_id, id)
);

CREATE TABLE journal_lines (
  id bigserial PRIMARY KEY,
  company_id uuid NOT NULL, entry_id uuid NOT NULL, account_id uuid NOT NULL,
  debit numeric(18,2) NOT NULL DEFAULT 0 CHECK (debit >= 0),
  credit numeric(18,2) NOT NULL DEFAULT 0 CHECK (credit >= 0),
  cost_centre text, memo text,
  CHECK ((debit = 0) <> (credit = 0)),                  -- exactly one side per line
  FOREIGN KEY (company_id, entry_id) REFERENCES journal_entries(company_id, id),
  FOREIGN KEY (company_id, account_id) REFERENCES accounts(company_id, id)
);
CREATE INDEX ON journal_lines (company_id, account_id);

CREATE OR REPLACE FUNCTION app.post_journal(p_entry uuid) RETURNS void LANGUAGE plpgsql AS $$
DECLARE e journal_entries%ROWTYPE; d numeric; c numeric; n int;
BEGIN
  SELECT * INTO e FROM journal_entries WHERE id = p_entry FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Journal entry not found'; END IF;
  IF e.status = 'posted' THEN RETURN; END IF;           -- idempotent
  IF EXISTS (SELECT 1 FROM fiscal_periods WHERE company_id = e.company_id AND is_locked
             AND e.entry_date BETWEEN starts_on AND ends_on) THEN
    RAISE EXCEPTION 'Fiscal period is locked for %', e.entry_date;
  END IF;
  SELECT COALESCE(sum(debit),0), COALESCE(sum(credit),0), count(*) INTO d, c, n
    FROM journal_lines WHERE entry_id = p_entry;
  IF n < 2 THEN RAISE EXCEPTION 'Journal needs at least two lines'; END IF;
  IF d <> c THEN RAISE EXCEPTION 'Unbalanced journal: debits % <> credits %', d, c; END IF;
  UPDATE journal_entries SET status='posted', posted_at=now(), posted_by=app.current_user_id() WHERE id = p_entry;
END $$;

CREATE OR REPLACE FUNCTION app.guard_posted_entry() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_TABLE_NAME = 'journal_entries' THEN
    IF OLD.status = 'posted' THEN RAISE EXCEPTION 'Posted journal entries are immutable; post a reversal'; END IF;
    IF TG_OP = 'DELETE' THEN RETURN OLD; END IF; RETURN NEW;
  ELSE -- journal_lines
    IF EXISTS (SELECT 1 FROM journal_entries WHERE id = COALESCE(OLD.entry_id, NEW.entry_id) AND status='posted') THEN
      RAISE EXCEPTION 'Lines of a posted journal entry are immutable'; END IF;
    IF TG_OP = 'DELETE' THEN RETURN OLD; END IF; RETURN NEW;
  END IF;
END $$;
CREATE TRIGGER je_guard BEFORE UPDATE OR DELETE ON journal_entries FOR EACH ROW
  WHEN (OLD.status = 'posted') EXECUTE FUNCTION app.guard_posted_entry();
CREATE TRIGGER jl_guard BEFORE UPDATE OR DELETE ON journal_lines FOR EACH ROW EXECUTE FUNCTION app.guard_posted_entry();
CREATE OR REPLACE FUNCTION app.guard_line_insert() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM journal_entries WHERE id = NEW.entry_id AND status='posted') THEN
    RAISE EXCEPTION 'Cannot add lines to a posted journal entry'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER jl_insert_guard BEFORE INSERT ON journal_lines FOR EACH ROW EXECUTE FUNCTION app.guard_line_insert();

DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['accounts','fiscal_periods','journal_entries','journal_lines']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (company_id = app.current_company()) WITH CHECK (company_id = app.current_company())', t);
  END LOOP;
END $$;
COMMIT;
