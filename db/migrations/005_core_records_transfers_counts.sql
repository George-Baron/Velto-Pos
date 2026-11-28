-- Velto-POS | 005 Suppliers, customers, stock transfers, stock counts + tenant-safe FK hardening
BEGIN;

-- Hardening: FKs that referenced only (id) let a tenant link to ANOTHER tenant's row (RI checks bypass RLS).
ALTER TABLE categories DROP CONSTRAINT IF EXISTS categories_parent_id_fkey;
ALTER TABLE categories ADD FOREIGN KEY (company_id, parent_id) REFERENCES categories(company_id, id);
ALTER TABLE products DROP CONSTRAINT IF EXISTS products_category_id_fkey;
ALTER TABLE products ADD FOREIGN KEY (company_id, category_id) REFERENCES categories(company_id, id);
ALTER TABLE accounts DROP CONSTRAINT IF EXISTS accounts_parent_id_fkey;
ALTER TABLE accounts ADD FOREIGN KEY (company_id, parent_id) REFERENCES accounts(company_id, id);
ALTER TABLE journal_entries DROP CONSTRAINT IF EXISTS journal_entries_reversal_of_fkey;
ALTER TABLE journal_entries ADD FOREIGN KEY (company_id, reversal_of) REFERENCES journal_entries(company_id, id);
ALTER TABLE stock_movements ADD CONSTRAINT stock_movements_company_id_id_key UNIQUE (company_id, id);
ALTER TABLE stock_movements DROP CONSTRAINT IF EXISTS stock_movements_reversal_of_fkey;
ALTER TABLE stock_movements ADD FOREIGN KEY (company_id, reversal_of) REFERENCES stock_movements(company_id, id);

CREATE TABLE suppliers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id),
  code text NOT NULL, name text NOT NULL, email text, phone text, address text, tax_id text,
  payment_terms_days int NOT NULL DEFAULT 0 CHECK (payment_terms_days >= 0),
  credit_limit numeric(18,2) NOT NULL DEFAULT 0 CHECK (credit_limit >= 0),
  is_active boolean NOT NULL DEFAULT true,
  UNIQUE (company_id, code), UNIQUE (company_id, id)
);
CREATE TABLE customers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id),
  code text NOT NULL, name text NOT NULL, email text, phone text, address text, tax_id text,
  payment_terms_days int NOT NULL DEFAULT 0 CHECK (payment_terms_days >= 0),
  credit_limit numeric(18,2) NOT NULL DEFAULT 0 CHECK (credit_limit >= 0),
  is_active boolean NOT NULL DEFAULT true,
  UNIQUE (company_id, code), UNIQUE (company_id, id)
);

CREATE TABLE stock_transfers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id),
  transfer_no text NOT NULL, from_warehouse_id uuid NOT NULL, to_warehouse_id uuid NOT NULL,
  memo text, idempotency_key text NOT NULL, created_by uuid, created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (from_warehouse_id <> to_warehouse_id),
  UNIQUE (company_id, transfer_no), UNIQUE (company_id, idempotency_key), UNIQUE (company_id, id),
  FOREIGN KEY (company_id, from_warehouse_id) REFERENCES warehouses(company_id, id),
  FOREIGN KEY (company_id, to_warehouse_id) REFERENCES warehouses(company_id, id)
);
CREATE TABLE stock_transfer_lines (
  company_id uuid NOT NULL, transfer_id uuid NOT NULL, line_no int NOT NULL, product_id uuid NOT NULL,
  quantity numeric(18,6) NOT NULL CHECK (quantity > 0),   -- base unit
  unit_cost numeric(18,6) NOT NULL CHECK (unit_cost >= 0),
  PRIMARY KEY (transfer_id, line_no),
  FOREIGN KEY (company_id, transfer_id) REFERENCES stock_transfers(company_id, id),
  FOREIGN KEY (company_id, product_id) REFERENCES products(company_id, id)
);
CREATE TRIGGER stock_transfers_immutable BEFORE UPDATE OR DELETE ON stock_transfers FOR EACH ROW EXECUTE FUNCTION app.forbid_mutation();
CREATE TRIGGER stock_transfer_lines_immutable BEFORE UPDATE OR DELETE ON stock_transfer_lines FOR EACH ROW EXECUTE FUNCTION app.forbid_mutation();

CREATE TABLE stock_counts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id),
  count_no text NOT NULL, warehouse_id uuid NOT NULL, memo text,
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','posted')),
  created_by uuid, created_at timestamptz NOT NULL DEFAULT now(), posted_by uuid, posted_at timestamptz,
  UNIQUE (company_id, count_no), UNIQUE (company_id, id),
  FOREIGN KEY (company_id, warehouse_id) REFERENCES warehouses(company_id, id)
);
CREATE TABLE stock_count_lines (
  company_id uuid NOT NULL, count_id uuid NOT NULL, product_id uuid NOT NULL,
  system_qty numeric(18,6) NOT NULL,                 -- snapshot when the count sheet was created
  counted_qty numeric(18,6) NOT NULL CHECK (counted_qty >= 0),   -- base unit
  variance_posted numeric(18,6), unit_cost_used numeric(18,6),   -- filled at posting (vs CURRENT stock)
  PRIMARY KEY (count_id, product_id),
  FOREIGN KEY (company_id, count_id) REFERENCES stock_counts(company_id, id),
  FOREIGN KEY (company_id, product_id) REFERENCES products(company_id, id)
);
CREATE OR REPLACE FUNCTION app.guard_posted_count() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE cid uuid;
BEGIN
  cid := CASE WHEN TG_OP = 'DELETE' THEN OLD.count_id ELSE NEW.count_id END;
  IF EXISTS (SELECT 1 FROM stock_counts WHERE id = cid AND status = 'posted') THEN
    RAISE EXCEPTION 'Lines of a posted stock count are immutable'; END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF; RETURN NEW;
END $$;
CREATE TRIGGER stock_count_lines_guard BEFORE INSERT OR UPDATE OR DELETE ON stock_count_lines FOR EACH ROW EXECUTE FUNCTION app.guard_posted_count();
CREATE OR REPLACE FUNCTION app.guard_count_header() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.status = 'posted' THEN RAISE EXCEPTION 'A posted stock count is immutable'; END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF; RETURN NEW;
END $$;
CREATE TRIGGER stock_counts_guard BEFORE UPDATE OR DELETE ON stock_counts FOR EACH ROW EXECUTE FUNCTION app.guard_count_header();

DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['suppliers','customers','stock_transfers','stock_transfer_lines','stock_counts','stock_count_lines']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (company_id = app.current_company()) WITH CHECK (company_id = app.current_company())', t);
  END LOOP;
END $$;

DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'velto_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO velto_app;
    GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO velto_app;
    GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA app TO velto_app;
    ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO velto_app;
    ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO velto_app;
  END IF;
END $$;
COMMIT;
