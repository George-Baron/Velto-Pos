-- Velto-POS | 009 Restaurant: tables, reservations, menu (recipe-linked), orders, kitchen display, waste
BEGIN;

CREATE TABLE restaurant_tables (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id),
  branch_id uuid NOT NULL, code text NOT NULL, seats int NOT NULL CHECK (seats > 0), area text, is_active boolean NOT NULL DEFAULT true,
  UNIQUE (company_id, code), UNIQUE (company_id, id),
  FOREIGN KEY (company_id, branch_id) REFERENCES branches(company_id, id)
);
CREATE TABLE table_reservations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id),
  table_id uuid NOT NULL, guest_name text NOT NULL, phone text, party_size int NOT NULL CHECK (party_size > 0),
  reserved_for timestamptz NOT NULL, status text NOT NULL DEFAULT 'booked' CHECK (status IN ('booked','seated','cancelled','no_show')),
  created_by uuid, created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id, id), FOREIGN KEY (company_id, table_id) REFERENCES restaurant_tables(company_id, id)
);

-- A menu item is a sellable dish. Its product carries the recipe (active BOM); a product with no BOM is deducted as itself (e.g. bottled drink).
CREATE TABLE menu_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id),
  product_id uuid NOT NULL, name text NOT NULL, category text,
  station text NOT NULL DEFAULT 'hot' CHECK (station IN ('hot','cold','bakery','drinks','grill','dessert')),
  price numeric(18,2) NOT NULL CHECK (price >= 0), is_active boolean NOT NULL DEFAULT true,
  UNIQUE (company_id, id), UNIQUE (company_id, product_id),
  FOREIGN KEY (company_id, product_id) REFERENCES products(company_id, id)
);
CREATE TABLE menu_modifiers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL, menu_item_id uuid NOT NULL, name text NOT NULL,
  price_delta numeric(18,2) NOT NULL DEFAULT 0, product_id uuid, quantity numeric(18,6) NOT NULL DEFAULT 0 CHECK (quantity >= 0),
  is_active boolean NOT NULL DEFAULT true, UNIQUE (company_id, id),
  FOREIGN KEY (company_id, menu_item_id) REFERENCES menu_items(company_id, id),
  FOREIGN KEY (company_id, product_id) REFERENCES products(company_id, id)
);

CREATE TABLE restaurant_orders (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id),
  order_no text NOT NULL, table_id uuid, warehouse_id uuid NOT NULL,
  order_type text NOT NULL CHECK (order_type IN ('dine_in','takeaway','delivery')),
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open','closed','cancelled')),
  idempotency_key text NOT NULL, pay_key text, guests int,
  net_total numeric(18,2), discount_total numeric(18,2), service_charge numeric(18,2), tax_total numeric(18,2), total numeric(18,2), cogs_total numeric(18,2),
  created_by uuid, created_at timestamptz NOT NULL DEFAULT now(), closed_by uuid, closed_at timestamptz,
  UNIQUE (company_id, order_no), UNIQUE (company_id, idempotency_key), UNIQUE (company_id, id),
  FOREIGN KEY (company_id, table_id) REFERENCES restaurant_tables(company_id, id),
  FOREIGN KEY (company_id, warehouse_id) REFERENCES warehouses(company_id, id)
);
CREATE TABLE restaurant_order_lines (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL, order_id uuid NOT NULL, line_no int NOT NULL, menu_item_id uuid NOT NULL, product_id uuid NOT NULL,
  item_name text NOT NULL, quantity numeric(18,6) NOT NULL CHECK (quantity > 0), unit_price numeric(18,2) NOT NULL,
  modifiers jsonb NOT NULL DEFAULT '[]', modifier_total numeric(18,2) NOT NULL DEFAULT 0, line_net numeric(18,2) NOT NULL,
  station text NOT NULL, notes text,
  status text NOT NULL DEFAULT 'new' CHECK (status IN ('new','accepted','preparing','ready','served','cancelled')),
  stock_state text NOT NULL DEFAULT 'none' CHECK (stock_state IN ('none','deducted','returned','wasted')),
  cogs_amount numeric(18,2) NOT NULL DEFAULT 0, cancel_reason text,
  created_at timestamptz NOT NULL DEFAULT now(), status_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (order_id, line_no), UNIQUE (company_id, id),
  FOREIGN KEY (company_id, order_id) REFERENCES restaurant_orders(company_id, id),
  FOREIGN KEY (company_id, menu_item_id) REFERENCES menu_items(company_id, id),
  FOREIGN KEY (company_id, product_id) REFERENCES products(company_id, id)
);
-- What was actually consumed for a line (frozen at deduction time, so a later reversal returns exactly this, at the same cost).
CREATE TABLE restaurant_line_consumption (
  company_id uuid NOT NULL, line_id uuid NOT NULL, product_id uuid NOT NULL,
  quantity numeric(18,6) NOT NULL, unit_cost numeric(18,6) NOT NULL, amount numeric(18,2) NOT NULL,
  PRIMARY KEY (line_id, product_id),
  FOREIGN KEY (company_id, line_id) REFERENCES restaurant_order_lines(company_id, id),
  FOREIGN KEY (company_id, product_id) REFERENCES products(company_id, id)
);
CREATE TABLE restaurant_payments (
  company_id uuid NOT NULL, order_id uuid NOT NULL, line_no int NOT NULL,
  method text NOT NULL CHECK (method IN ('cash','card','transfer')), amount numeric(18,2) NOT NULL CHECK (amount > 0), reference text,
  PRIMARY KEY (order_id, line_no), FOREIGN KEY (company_id, order_id) REFERENCES restaurant_orders(company_id, id)
);
CREATE TABLE stock_waste (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id),
  product_id uuid NOT NULL, warehouse_id uuid NOT NULL, quantity numeric(18,6) NOT NULL CHECK (quantity > 0),
  unit_cost numeric(18,6) NOT NULL, amount numeric(18,2) NOT NULL, reason text NOT NULL, idempotency_key text NOT NULL,
  created_by uuid, created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id, idempotency_key),
  FOREIGN KEY (company_id, product_id) REFERENCES products(company_id, id),
  FOREIGN KEY (company_id, warehouse_id) REFERENCES warehouses(company_id, id)
);

CREATE TRIGGER restaurant_payments_immutable BEFORE UPDATE OR DELETE ON restaurant_payments FOR EACH ROW EXECUTE FUNCTION app.forbid_mutation();
CREATE TRIGGER stock_waste_immutable BEFORE UPDATE OR DELETE ON stock_waste FOR EACH ROW EXECUTE FUNCTION app.forbid_mutation();
CREATE TRIGGER restaurant_consumption_immutable BEFORE UPDATE OR DELETE ON restaurant_line_consumption FOR EACH ROW EXECUTE FUNCTION app.forbid_mutation();
CREATE TRIGGER restaurant_orders_nodelete BEFORE DELETE ON restaurant_orders FOR EACH ROW EXECUTE FUNCTION app.forbid_mutation();
CREATE TRIGGER restaurant_lines_nodelete BEFORE DELETE ON restaurant_order_lines FOR EACH ROW EXECUTE FUNCTION app.forbid_mutation();

CREATE OR REPLACE FUNCTION app.guard_closed_restaurant_order() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN IF OLD.status IN ('closed','cancelled') THEN RAISE EXCEPTION 'A % restaurant order is immutable', OLD.status; END IF; RETURN NEW; END $$;
CREATE TRIGGER restaurant_orders_guard BEFORE UPDATE ON restaurant_orders FOR EACH ROW EXECUTE FUNCTION app.guard_closed_restaurant_order();

-- After payment the kitchen may still mark lines served, but money and stock figures are frozen.
CREATE OR REPLACE FUNCTION app.guard_closed_restaurant_lines() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM restaurant_orders WHERE id = OLD.order_id AND status = 'closed')
     AND (NEW.line_net <> OLD.line_net OR NEW.quantity <> OLD.quantity OR NEW.unit_price <> OLD.unit_price OR NEW.cogs_amount <> OLD.cogs_amount
          OR NEW.stock_state <> OLD.stock_state OR NEW.order_id <> OLD.order_id OR (NEW.status = 'cancelled' AND OLD.status <> 'cancelled')) THEN
    RAISE EXCEPTION 'Lines of a closed restaurant order are immutable (money, stock and cancellation)';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER restaurant_lines_guard BEFORE UPDATE ON restaurant_order_lines FOR EACH ROW EXECUTE FUNCTION app.guard_closed_restaurant_lines();

CREATE INDEX ON restaurant_order_lines (company_id, status);
CREATE INDEX ON restaurant_order_lines (order_id);

DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['restaurant_tables','table_reservations','menu_items','menu_modifiers','restaurant_orders','restaurant_order_lines',
    'restaurant_line_consumption','restaurant_payments','stock_waste'] LOOP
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
