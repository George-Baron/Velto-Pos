-- Velto-POS | 002 Catalog + inventory ledger
-- Rules: NUMERIC only (no floats). All stock stored in the product's BASE unit.
-- stock_movements is append-only; balances are maintained by trigger under row lock.
BEGIN;

CREATE TABLE units (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id),
  code text NOT NULL, name text NOT NULL,
  UNIQUE (company_id, code), UNIQUE (company_id, id)
);

CREATE TABLE categories (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id),
  parent_id uuid REFERENCES categories(id), name text NOT NULL,
  UNIQUE (company_id, id)
);

CREATE TABLE products (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id),
  code text NOT NULL, sku text, barcode text, name text NOT NULL, description text,
  product_type text NOT NULL CHECK (product_type IN ('raw_material','ingredient','packaging','semi_finished',
    'finished_good','retail','consumable','spare_part','equipment','service','non_stock')),
  category_id uuid REFERENCES categories(id),
  base_unit_id uuid NOT NULL,
  track_stock boolean NOT NULL DEFAULT true,
  track_batch boolean NOT NULL DEFAULT false,
  track_expiry boolean NOT NULL DEFAULT false,
  track_serial boolean NOT NULL DEFAULT false,
  standard_cost numeric(18,4) NOT NULL DEFAULT 0 CHECK (standard_cost >= 0),
  retail_price numeric(18,4) NOT NULL DEFAULT 0 CHECK (retail_price >= 0),
  wholesale_price numeric(18,4) NOT NULL DEFAULT 0 CHECK (wholesale_price >= 0),
  reorder_level numeric(18,6) NOT NULL DEFAULT 0,
  is_active boolean NOT NULL DEFAULT true,
  UNIQUE (company_id, code), UNIQUE (company_id, id),
  FOREIGN KEY (company_id, base_unit_id) REFERENCES units(company_id, id)
);
CREATE UNIQUE INDEX products_barcode_uq ON products (company_id, barcode) WHERE barcode IS NOT NULL;

-- 1 <unit> = factor x <base unit>   e.g. carton -> 24 (piece)
CREATE TABLE product_units (
  company_id uuid NOT NULL, product_id uuid NOT NULL, unit_id uuid NOT NULL,
  factor numeric(18,6) NOT NULL CHECK (factor > 0),
  is_purchase_unit boolean NOT NULL DEFAULT false,
  is_sales_unit boolean NOT NULL DEFAULT false,
  PRIMARY KEY (product_id, unit_id),
  FOREIGN KEY (company_id, product_id) REFERENCES products(company_id, id) ON DELETE CASCADE,
  FOREIGN KEY (company_id, unit_id) REFERENCES units(company_id, id)
);

CREATE TABLE stock_balances (
  company_id uuid NOT NULL, product_id uuid NOT NULL, warehouse_id uuid NOT NULL,
  quantity numeric(18,6) NOT NULL DEFAULT 0,
  reserved numeric(18,6) NOT NULL DEFAULT 0 CHECK (reserved >= 0),
  avg_cost numeric(18,6) NOT NULL DEFAULT 0,
  PRIMARY KEY (product_id, warehouse_id),
  FOREIGN KEY (company_id, product_id) REFERENCES products(company_id, id),
  FOREIGN KEY (company_id, warehouse_id) REFERENCES warehouses(company_id, id)
);

CREATE TABLE stock_movements (
  id bigserial PRIMARY KEY,
  company_id uuid NOT NULL, product_id uuid NOT NULL, warehouse_id uuid NOT NULL,
  movement_type text NOT NULL CHECK (movement_type IN ('opening','receipt','issue','transfer_in','transfer_out',
    'adjustment','sale','sale_return','production_consume','production_output','waste','reversal')),
  quantity numeric(18,6) NOT NULL CHECK (quantity <> 0),   -- signed, in BASE unit
  unit_cost numeric(18,6) NOT NULL CHECK (unit_cost >= 0), -- cost, never selling price
  ref_type text NOT NULL, ref_id text NOT NULL,
  idempotency_key text NOT NULL,
  reversal_of bigint REFERENCES stock_movements(id),
  created_by uuid, created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id, idempotency_key),
  FOREIGN KEY (company_id, product_id) REFERENCES products(company_id, id),
  FOREIGN KEY (company_id, warehouse_id) REFERENCES warehouses(company_id, id)
);
CREATE INDEX ON stock_movements (company_id, product_id, warehouse_id, created_at);
CREATE TRIGGER stock_movements_immutable BEFORE UPDATE OR DELETE ON stock_movements
  FOR EACH ROW EXECUTE FUNCTION app.forbid_mutation();

-- Applies a movement to balances. Row-locks the balance so two cashiers cannot sell the last unit.
CREATE OR REPLACE FUNCTION app.apply_stock_movement() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE b stock_balances%ROWTYPE; neg_ok boolean; new_qty numeric; new_cost numeric;
BEGIN
  INSERT INTO stock_balances (company_id, product_id, warehouse_id)
  VALUES (NEW.company_id, NEW.product_id, NEW.warehouse_id) ON CONFLICT DO NOTHING;
  SELECT * INTO b FROM stock_balances
   WHERE product_id = NEW.product_id AND warehouse_id = NEW.warehouse_id FOR UPDATE;
  SELECT allow_negative_stock INTO neg_ok FROM companies WHERE id = NEW.company_id;
  new_qty := b.quantity + NEW.quantity;
  IF new_qty < 0 AND NOT neg_ok THEN
    RAISE EXCEPTION 'Insufficient stock: product %, warehouse %, on hand %, requested %',
      NEW.product_id, NEW.warehouse_id, b.quantity, -NEW.quantity USING ERRCODE = 'check_violation';
  END IF;
  -- weighted average: only inbound movements change the average cost
  IF NEW.quantity > 0 AND new_qty > 0 THEN
    new_cost := (b.quantity * b.avg_cost + NEW.quantity * NEW.unit_cost) / new_qty;
  ELSE new_cost := b.avg_cost; END IF;
  UPDATE stock_balances SET quantity = new_qty, avg_cost = new_cost
   WHERE product_id = NEW.product_id AND warehouse_id = NEW.warehouse_id;
  RETURN NEW;
END $$;
CREATE TRIGGER stock_movements_apply AFTER INSERT ON stock_movements
  FOR EACH ROW EXECUTE FUNCTION app.apply_stock_movement();

DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['units','categories','products','product_units','stock_balances','stock_movements']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (company_id = app.current_company()) WITH CHECK (company_id = app.current_company())', t);
  END LOOP;
END $$;
COMMIT;
