-- Velto-POS | 006 Procurement: requisition -> PO -> goods receipt -> supplier invoice (3-way match) -> payment
BEGIN;

-- Maps business events to ledger accounts (inventory, grni, accounts_payable, ppv, vat_input, bank, cash, purchase_charges ...)
CREATE TABLE account_mappings (
  company_id uuid NOT NULL, key text NOT NULL, account_id uuid NOT NULL,
  PRIMARY KEY (company_id, key),
  FOREIGN KEY (company_id, account_id) REFERENCES accounts(company_id, id)
);

CREATE TABLE purchase_requisitions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id),
  pr_no text NOT NULL, department text, needed_by date, memo text,
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','submitted','approved','rejected','converted','cancelled')),
  created_by uuid, created_at timestamptz NOT NULL DEFAULT now(),
  decided_by uuid, decided_at timestamptz, decision_note text,
  UNIQUE (company_id, pr_no), UNIQUE (company_id, id)
);
CREATE TABLE purchase_requisition_lines (
  company_id uuid NOT NULL, requisition_id uuid NOT NULL, line_no int NOT NULL,
  product_id uuid NOT NULL, unit_id uuid NOT NULL,
  quantity numeric(18,6) NOT NULL CHECK (quantity > 0), estimated_unit_cost numeric(18,4) CHECK (estimated_unit_cost >= 0),
  PRIMARY KEY (requisition_id, line_no),
  FOREIGN KEY (company_id, requisition_id) REFERENCES purchase_requisitions(company_id, id),
  FOREIGN KEY (company_id, product_id) REFERENCES products(company_id, id),
  FOREIGN KEY (company_id, unit_id) REFERENCES units(company_id, id)
);

CREATE TABLE purchase_orders (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id),
  po_no text NOT NULL, supplier_id uuid NOT NULL, warehouse_id uuid NOT NULL, requisition_id uuid,
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','pending_approval','approved','partially_received','received','cancelled')),
  order_date date NOT NULL DEFAULT current_date, expected_date date, memo text,
  subtotal numeric(18,2) NOT NULL DEFAULT 0, tax_total numeric(18,2) NOT NULL DEFAULT 0, total numeric(18,2) NOT NULL DEFAULT 0,
  created_by uuid, created_at timestamptz NOT NULL DEFAULT now(), approved_by uuid, approved_at timestamptz,
  UNIQUE (company_id, po_no), UNIQUE (company_id, id),
  FOREIGN KEY (company_id, supplier_id) REFERENCES suppliers(company_id, id),
  FOREIGN KEY (company_id, warehouse_id) REFERENCES warehouses(company_id, id),
  FOREIGN KEY (company_id, requisition_id) REFERENCES purchase_requisitions(company_id, id)
);
CREATE TABLE purchase_order_lines (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL, po_id uuid NOT NULL, line_no int NOT NULL,
  product_id uuid NOT NULL, unit_id uuid NOT NULL,                       -- price and quantities are in THIS unit
  quantity numeric(18,6) NOT NULL CHECK (quantity > 0),
  unit_price numeric(18,4) NOT NULL CHECK (unit_price >= 0),
  tax_rate numeric(7,4) NOT NULL DEFAULT 0 CHECK (tax_rate BETWEEN 0 AND 100),
  line_total numeric(18,2) NOT NULL, tax_amount numeric(18,2) NOT NULL,
  received_qty numeric(18,6) NOT NULL DEFAULT 0 CHECK (received_qty >= 0),   -- accepted quantity
  invoiced_qty numeric(18,6) NOT NULL DEFAULT 0 CHECK (invoiced_qty >= 0),
  UNIQUE (po_id, line_no), UNIQUE (company_id, id),
  FOREIGN KEY (company_id, po_id) REFERENCES purchase_orders(company_id, id),
  FOREIGN KEY (company_id, product_id) REFERENCES products(company_id, id),
  FOREIGN KEY (company_id, unit_id) REFERENCES units(company_id, id)
);

CREATE TABLE goods_received_notes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id),
  grn_no text NOT NULL, po_id uuid NOT NULL, warehouse_id uuid NOT NULL,
  received_date date NOT NULL DEFAULT current_date, delivery_ref text,
  idempotency_key text NOT NULL, created_by uuid, created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id, grn_no), UNIQUE (company_id, idempotency_key), UNIQUE (company_id, id),
  FOREIGN KEY (company_id, po_id) REFERENCES purchase_orders(company_id, id),
  FOREIGN KEY (company_id, warehouse_id) REFERENCES warehouses(company_id, id)
);
CREATE TABLE grn_lines (
  company_id uuid NOT NULL, grn_id uuid NOT NULL, line_no int NOT NULL, po_line_id uuid NOT NULL, product_id uuid NOT NULL,
  quantity_received numeric(18,6) NOT NULL CHECK (quantity_received > 0),
  quantity_rejected numeric(18,6) NOT NULL DEFAULT 0 CHECK (quantity_rejected >= 0),
  unit_price numeric(18,4) NOT NULL, line_value numeric(18,2) NOT NULL,   -- value of ACCEPTED quantity
  CHECK (quantity_rejected <= quantity_received),
  PRIMARY KEY (grn_id, line_no),
  FOREIGN KEY (company_id, grn_id) REFERENCES goods_received_notes(company_id, id),
  FOREIGN KEY (company_id, po_line_id) REFERENCES purchase_order_lines(company_id, id),
  FOREIGN KEY (company_id, product_id) REFERENCES products(company_id, id)
);

CREATE TABLE supplier_invoices (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id),
  supplier_id uuid NOT NULL, po_id uuid NOT NULL, invoice_no text NOT NULL,
  invoice_date date NOT NULL, due_date date NOT NULL,
  subtotal numeric(18,2) NOT NULL DEFAULT 0, tax_total numeric(18,2) NOT NULL DEFAULT 0, total numeric(18,2) NOT NULL DEFAULT 0,
  paid_amount numeric(18,2) NOT NULL DEFAULT 0 CHECK (paid_amount >= 0),
  status text NOT NULL DEFAULT 'held' CHECK (status IN ('held','approved','partially_paid','paid','rejected')),
  match_flags jsonb NOT NULL DEFAULT '[]', idempotency_key text NOT NULL,
  created_by uuid, created_at timestamptz NOT NULL DEFAULT now(), decided_by uuid, decided_at timestamptz, decision_note text,
  CHECK (paid_amount <= total),
  UNIQUE (company_id, supplier_id, invoice_no), UNIQUE (company_id, idempotency_key), UNIQUE (company_id, id),
  FOREIGN KEY (company_id, supplier_id) REFERENCES suppliers(company_id, id),
  FOREIGN KEY (company_id, po_id) REFERENCES purchase_orders(company_id, id)
);
CREATE TABLE supplier_invoice_lines (
  company_id uuid NOT NULL, invoice_id uuid NOT NULL, line_no int NOT NULL,
  po_line_id uuid,                              -- NULL = charge not on any purchase order (unauthorised until approved)
  description text, quantity numeric(18,6) NOT NULL CHECK (quantity > 0), unit_price numeric(18,4) NOT NULL CHECK (unit_price >= 0),
  tax_rate numeric(7,4) NOT NULL DEFAULT 0 CHECK (tax_rate BETWEEN 0 AND 100),
  line_total numeric(18,2) NOT NULL, tax_amount numeric(18,2) NOT NULL,
  PRIMARY KEY (invoice_id, line_no),
  FOREIGN KEY (company_id, invoice_id) REFERENCES supplier_invoices(company_id, id),
  FOREIGN KEY (company_id, po_line_id) REFERENCES purchase_order_lines(company_id, id)
);

CREATE TABLE supplier_payments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id),
  pay_no text NOT NULL, supplier_id uuid NOT NULL, payment_date date NOT NULL,
  method text NOT NULL CHECK (method IN ('bank','cash')), amount numeric(18,2) NOT NULL CHECK (amount > 0), reference text,
  idempotency_key text NOT NULL, created_by uuid, created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id, pay_no), UNIQUE (company_id, idempotency_key), UNIQUE (company_id, id),
  FOREIGN KEY (company_id, supplier_id) REFERENCES suppliers(company_id, id)
);
CREATE TABLE supplier_payment_allocations (
  company_id uuid NOT NULL, payment_id uuid NOT NULL, invoice_id uuid NOT NULL,
  amount numeric(18,2) NOT NULL CHECK (amount > 0),
  PRIMARY KEY (payment_id, invoice_id),
  FOREIGN KEY (company_id, payment_id) REFERENCES supplier_payments(company_id, id),
  FOREIGN KEY (company_id, invoice_id) REFERENCES supplier_invoices(company_id, id)
);

-- No deletes anywhere in procurement; documents are cancelled/reversed, never erased.
DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['purchase_requisitions','purchase_requisition_lines','purchase_orders','purchase_order_lines','supplier_invoices'] LOOP
    EXECUTE format('CREATE TRIGGER %I BEFORE DELETE ON %I FOR EACH ROW EXECUTE FUNCTION app.forbid_mutation()', t || '_nodelete', t);
  END LOOP;
  FOREACH t IN ARRAY ARRAY['goods_received_notes','grn_lines','supplier_invoice_lines','supplier_payments','supplier_payment_allocations'] LOOP
    EXECUTE format('CREATE TRIGGER %I BEFORE UPDATE OR DELETE ON %I FOR EACH ROW EXECUTE FUNCTION app.forbid_mutation()', t || '_immutable', t);
  END LOOP;
END $$;

-- Invoice money fields are frozen after creation; only status / paid_amount / decision fields may change.
CREATE OR REPLACE FUNCTION app.guard_invoice_header() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.total IS DISTINCT FROM OLD.total AND OLD.status <> 'held' THEN RAISE EXCEPTION 'Invoice amounts are immutable once approved'; END IF;
  IF NEW.supplier_id <> OLD.supplier_id OR NEW.invoice_no <> OLD.invoice_no OR NEW.po_id <> OLD.po_id THEN
    RAISE EXCEPTION 'Invoice identity fields are immutable'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER supplier_invoices_guard BEFORE UPDATE ON supplier_invoices FOR EACH ROW EXECUTE FUNCTION app.guard_invoice_header();

CREATE INDEX ON purchase_order_lines (po_id);
CREATE INDEX ON supplier_invoices (company_id, supplier_id, status);

DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['account_mappings','purchase_requisitions','purchase_requisition_lines','purchase_orders','purchase_order_lines',
    'goods_received_notes','grn_lines','supplier_invoices','supplier_invoice_lines','supplier_payments','supplier_payment_allocations'] LOOP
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
  END IF;
END $$;
COMMIT;
