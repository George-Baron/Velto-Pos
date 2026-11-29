-- Velto-POS | 008 Sales / POS: shifts, sales, payments, returns, customer receipts
BEGIN;

CREATE TABLE pos_shifts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id),
  shift_no text NOT NULL, warehouse_id uuid NOT NULL, opened_by uuid NOT NULL, opened_at timestamptz NOT NULL DEFAULT now(),
  opening_float numeric(18,2) NOT NULL DEFAULT 0 CHECK (opening_float >= 0),
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open','closed')),
  closed_at timestamptz, closed_by uuid, counted_cash numeric(18,2), expected_cash numeric(18,2), variance numeric(18,2),
  UNIQUE (company_id, shift_no), UNIQUE (company_id, id),
  FOREIGN KEY (company_id, warehouse_id) REFERENCES warehouses(company_id, id)
);
CREATE UNIQUE INDEX one_open_shift_per_user ON pos_shifts (company_id, opened_by) WHERE status = 'open';

CREATE TABLE sales (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id),
  sale_no text NOT NULL, customer_id uuid, warehouse_id uuid NOT NULL, shift_id uuid,
  channel text NOT NULL DEFAULT 'retail' CHECK (channel IN ('retail','wholesale')),
  net_total numeric(18,2) NOT NULL, tax_total numeric(18,2) NOT NULL, total numeric(18,2) NOT NULL, cogs_total numeric(18,2) NOT NULL DEFAULT 0,
  idempotency_key text NOT NULL, created_by uuid, created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id, sale_no), UNIQUE (company_id, idempotency_key), UNIQUE (company_id, id),
  FOREIGN KEY (company_id, customer_id) REFERENCES customers(company_id, id),
  FOREIGN KEY (company_id, warehouse_id) REFERENCES warehouses(company_id, id),
  FOREIGN KEY (company_id, shift_id) REFERENCES pos_shifts(company_id, id)
);
CREATE TABLE sale_lines (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL, sale_id uuid NOT NULL, line_no int NOT NULL, product_id uuid NOT NULL, unit_id uuid NOT NULL,
  quantity numeric(18,6) NOT NULL CHECK (quantity > 0), base_qty numeric(18,6) NOT NULL,
  unit_price numeric(18,4) NOT NULL CHECK (unit_price >= 0), discount_pct numeric(7,4) NOT NULL DEFAULT 0, discount_amount numeric(18,2) NOT NULL DEFAULT 0,
  tax_rate numeric(7,4) NOT NULL DEFAULT 0, line_net numeric(18,2) NOT NULL, tax_amount numeric(18,2) NOT NULL, line_gross numeric(18,2) NOT NULL,
  unit_cost numeric(18,6) NOT NULL DEFAULT 0,       -- COST per base unit at time of sale
  cogs_amount numeric(18,2) NOT NULL DEFAULT 0, stocked boolean NOT NULL DEFAULT true,
  UNIQUE (sale_id, line_no), UNIQUE (company_id, id),
  FOREIGN KEY (company_id, sale_id) REFERENCES sales(company_id, id),
  FOREIGN KEY (company_id, product_id) REFERENCES products(company_id, id)
);
CREATE TABLE sale_payments (
  company_id uuid NOT NULL, sale_id uuid NOT NULL, line_no int NOT NULL,
  method text NOT NULL CHECK (method IN ('cash','card','transfer','credit')), amount numeric(18,2) NOT NULL CHECK (amount > 0), reference text,
  PRIMARY KEY (sale_id, line_no), FOREIGN KEY (company_id, sale_id) REFERENCES sales(company_id, id)
);

CREATE TABLE sale_returns (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id),
  return_no text NOT NULL, sale_id uuid NOT NULL, refund_method text NOT NULL CHECK (refund_method IN ('cash','bank','credit')),
  net_total numeric(18,2) NOT NULL, tax_total numeric(18,2) NOT NULL, gross_total numeric(18,2) NOT NULL, cogs_total numeric(18,2) NOT NULL,
  reason text, shift_id uuid, idempotency_key text NOT NULL, created_by uuid, created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id, return_no), UNIQUE (company_id, idempotency_key), UNIQUE (company_id, id),
  FOREIGN KEY (company_id, sale_id) REFERENCES sales(company_id, id)
);
CREATE TABLE sale_return_lines (
  company_id uuid NOT NULL, return_id uuid NOT NULL, line_no int NOT NULL, sale_line_id uuid NOT NULL,
  quantity numeric(18,6) NOT NULL CHECK (quantity > 0), net numeric(18,2) NOT NULL, tax numeric(18,2) NOT NULL, gross numeric(18,2) NOT NULL, cogs numeric(18,2) NOT NULL,
  PRIMARY KEY (return_id, line_no),
  FOREIGN KEY (company_id, return_id) REFERENCES sale_returns(company_id, id),
  FOREIGN KEY (company_id, sale_line_id) REFERENCES sale_lines(company_id, id)
);

CREATE TABLE customer_receipts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id),
  receipt_no text NOT NULL, customer_id uuid NOT NULL, receipt_date date NOT NULL,
  method text NOT NULL CHECK (method IN ('cash','bank')), amount numeric(18,2) NOT NULL CHECK (amount > 0), reference text,
  idempotency_key text NOT NULL, created_by uuid, created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id, receipt_no), UNIQUE (company_id, idempotency_key),
  FOREIGN KEY (company_id, customer_id) REFERENCES customers(company_id, id)
);

DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['sales','sale_lines','sale_payments','sale_returns','sale_return_lines','customer_receipts'] LOOP
    EXECUTE format('CREATE TRIGGER %I BEFORE UPDATE OR DELETE ON %I FOR EACH ROW EXECUTE FUNCTION app.forbid_mutation()', t || '_immutable', t);
  END LOOP;
  FOREACH t IN ARRAY ARRAY['pos_shifts','sales','sale_lines','sale_payments','sale_returns','sale_return_lines','customer_receipts'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (company_id = app.current_company()) WITH CHECK (company_id = app.current_company())', t);
  END LOOP;
END $$;
CREATE TRIGGER pos_shifts_nodelete BEFORE DELETE ON pos_shifts FOR EACH ROW EXECUTE FUNCTION app.forbid_mutation();
CREATE INDEX ON sale_lines (company_id, product_id);
CREATE INDEX ON sales (company_id, created_at);
CREATE INDEX ON sales (company_id, customer_id);

DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'velto_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO velto_app;
    GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO velto_app;
    GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA app TO velto_app;
  END IF;
END $$;
COMMIT;
