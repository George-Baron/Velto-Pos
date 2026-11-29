-- Velto-POS | 007 Manufacturing: BOMs, production orders, reservations, costing
BEGIN;

-- Reserved stock (e.g. held for a production order) can no longer be taken by sales or transfers.
CREATE OR REPLACE FUNCTION app.apply_stock_movement() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE b stock_balances%ROWTYPE; neg_ok boolean; new_qty numeric; new_cost numeric;
BEGIN
  INSERT INTO stock_balances (company_id, product_id, warehouse_id)
  VALUES (NEW.company_id, NEW.product_id, NEW.warehouse_id) ON CONFLICT DO NOTHING;
  SELECT * INTO b FROM stock_balances WHERE product_id = NEW.product_id AND warehouse_id = NEW.warehouse_id FOR UPDATE;
  SELECT allow_negative_stock INTO neg_ok FROM companies WHERE id = NEW.company_id;
  new_qty := b.quantity + NEW.quantity;
  IF new_qty < 0 AND NOT neg_ok THEN
    RAISE EXCEPTION 'Insufficient stock: product %, warehouse %, on hand %, requested %',
      NEW.product_id, NEW.warehouse_id, b.quantity, -NEW.quantity USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.quantity < 0 AND new_qty < b.reserved THEN
    RAISE EXCEPTION 'Stock is reserved: product %, warehouse %, on hand %, reserved %, requested %',
      NEW.product_id, NEW.warehouse_id, b.quantity, b.reserved, -NEW.quantity USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.quantity > 0 AND new_qty > 0 THEN
    new_cost := (b.quantity * b.avg_cost + NEW.quantity * NEW.unit_cost) / new_qty;
  ELSE new_cost := b.avg_cost; END IF;
  UPDATE stock_balances SET quantity = new_qty, avg_cost = new_cost
   WHERE product_id = NEW.product_id AND warehouse_id = NEW.warehouse_id;
  RETURN NEW;
END $$;

CREATE TABLE boms (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id),
  product_id uuid NOT NULL, version int NOT NULL, name text,
  output_qty numeric(18,6) NOT NULL CHECK (output_qty > 0),            -- finished units per batch (base unit)
  labour_cost numeric(18,4) NOT NULL DEFAULT 0 CHECK (labour_cost >= 0),      -- per batch
  machine_cost numeric(18,4) NOT NULL DEFAULT 0 CHECK (machine_cost >= 0),
  overhead_cost numeric(18,4) NOT NULL DEFAULT 0 CHECK (overhead_cost >= 0),
  instructions text, status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','active','retired')),
  effective_from date, created_by uuid, created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id, product_id, version), UNIQUE (company_id, id),
  FOREIGN KEY (company_id, product_id) REFERENCES products(company_id, id)
);
CREATE TABLE bom_lines (
  company_id uuid NOT NULL, bom_id uuid NOT NULL, line_no int NOT NULL, component_product_id uuid NOT NULL,
  quantity numeric(18,6) NOT NULL CHECK (quantity > 0),                 -- per batch, component base unit
  wastage_pct numeric(7,4) NOT NULL DEFAULT 0 CHECK (wastage_pct BETWEEN 0 AND 100),
  PRIMARY KEY (bom_id, line_no),
  FOREIGN KEY (company_id, bom_id) REFERENCES boms(company_id, id),
  FOREIGN KEY (company_id, component_product_id) REFERENCES products(company_id, id)
);

CREATE TABLE production_orders (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id),
  order_no text NOT NULL, bom_id uuid NOT NULL, product_id uuid NOT NULL, warehouse_id uuid NOT NULL,
  planned_qty numeric(18,6) NOT NULL CHECK (planned_qty > 0),
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','released','in_progress','completed','cancelled')),
  est_material_cost numeric(18,2) NOT NULL DEFAULT 0, est_conversion_cost numeric(18,2) NOT NULL DEFAULT 0,
  material_cost numeric(18,2) NOT NULL DEFAULT 0, labour_cost numeric(18,2) NOT NULL DEFAULT 0,
  machine_cost numeric(18,2) NOT NULL DEFAULT 0, overhead_cost numeric(18,2) NOT NULL DEFAULT 0, total_cost numeric(18,2),
  good_qty numeric(18,6), rejected_qty numeric(18,6), unit_cost numeric(18,6), yield_pct numeric(9,4),
  material_variance numeric(18,2), conversion_variance numeric(18,2),
  created_by uuid, created_at timestamptz NOT NULL DEFAULT now(), released_by uuid, released_at timestamptz, completed_by uuid, completed_at timestamptz,
  UNIQUE (company_id, order_no), UNIQUE (company_id, id),
  FOREIGN KEY (company_id, bom_id) REFERENCES boms(company_id, id),
  FOREIGN KEY (company_id, product_id) REFERENCES products(company_id, id),
  FOREIGN KEY (company_id, warehouse_id) REFERENCES warehouses(company_id, id)
);
CREATE TABLE production_materials (
  company_id uuid NOT NULL, order_id uuid NOT NULL, product_id uuid NOT NULL,
  required_qty numeric(18,6) NOT NULL CHECK (required_qty >= 0), reserved_qty numeric(18,6) NOT NULL DEFAULT 0 CHECK (reserved_qty >= 0),
  issued_qty numeric(18,6) NOT NULL DEFAULT 0 CHECK (issued_qty >= 0), issued_cost numeric(18,2) NOT NULL DEFAULT 0,
  PRIMARY KEY (order_id, product_id),
  FOREIGN KEY (company_id, order_id) REFERENCES production_orders(company_id, id),
  FOREIGN KEY (company_id, product_id) REFERENCES products(company_id, id)
);
CREATE TRIGGER production_orders_nodelete BEFORE DELETE ON production_orders FOR EACH ROW EXECUTE FUNCTION app.forbid_mutation();
CREATE TRIGGER boms_nodelete BEFORE DELETE ON boms FOR EACH ROW EXECUTE FUNCTION app.forbid_mutation();

-- A completed order's figures are frozen.
CREATE OR REPLACE FUNCTION app.guard_completed_order() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN IF OLD.status IN ('completed','cancelled') THEN RAISE EXCEPTION 'A % production order is immutable', OLD.status; END IF; RETURN NEW; END $$;
CREATE TRIGGER production_orders_guard BEFORE UPDATE ON production_orders FOR EACH ROW EXECUTE FUNCTION app.guard_completed_order();

DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['boms','bom_lines','production_orders','production_materials'] LOOP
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
