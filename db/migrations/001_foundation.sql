-- Velto-POS | 001 Foundation: tenancy, org structure, auth, RBAC, audit
-- Tenancy model: shared schema + PostgreSQL Row-Level Security keyed on company_id.
-- The API must run `SELECT set_config('app.company_id', '<uuid>', true)` per transaction.
BEGIN;

CREATE SCHEMA IF NOT EXISTS app;

CREATE OR REPLACE FUNCTION app.current_company() RETURNS uuid
LANGUAGE sql STABLE AS $$ SELECT NULLIF(current_setting('app.company_id', true), '')::uuid $$;

CREATE OR REPLACE FUNCTION app.current_user_id() RETURNS uuid
LANGUAGE sql STABLE AS $$ SELECT NULLIF(current_setting('app.user_id', true), '')::uuid $$;

CREATE TABLE companies (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL,
  legal_name text,
  industry text NOT NULL CHECK (industry IN ('restaurant','bakery','food_manufacturing','manufacturing',
    'supermarket','wholesale','pharmacy','cosmetics','agro','other')),
  base_currency char(3) NOT NULL DEFAULT 'NGN',
  tax_id text,
  costing_method text NOT NULL DEFAULT 'weighted_average'
    CHECK (costing_method IN ('weighted_average','fifo','standard')),
  allow_negative_stock boolean NOT NULL DEFAULT false,
  settings jsonb NOT NULL DEFAULT '{}',
  is_active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE branches (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id),
  code text NOT NULL, name text NOT NULL, address text,
  is_active boolean NOT NULL DEFAULT true,
  UNIQUE (company_id, code), UNIQUE (company_id, id)
);

CREATE TABLE warehouses (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id),
  branch_id uuid NOT NULL,
  code text NOT NULL, name text NOT NULL,
  kind text NOT NULL DEFAULT 'storage'
    CHECK (kind IN ('receiving','storage','production_staging','finished_goods','dispatch','returns','store')),
  is_active boolean NOT NULL DEFAULT true,
  UNIQUE (company_id, code), UNIQUE (company_id, id),
  FOREIGN KEY (company_id, branch_id) REFERENCES branches(company_id, id)
);

CREATE TABLE users (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id),
  email text NOT NULL CHECK (email = lower(email)),
  full_name text NOT NULL,
  password_hash text NOT NULL,            -- argon2id, never plaintext
  mfa_secret_enc bytea,                   -- encrypted at app layer
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('invited','active','suspended')),
  last_login_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id, email), UNIQUE (company_id, id)
);

CREATE TABLE roles (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id),
  name text NOT NULL, is_system boolean NOT NULL DEFAULT false,
  UNIQUE (company_id, name), UNIQUE (company_id, id)
);

-- permission = module.resource.action, e.g. inventory.stock.adjust, accounting.journal.post
CREATE TABLE role_permissions (
  company_id uuid NOT NULL, role_id uuid NOT NULL,
  permission text NOT NULL,
  approval_limit numeric(18,2),
  PRIMARY KEY (role_id, permission),
  FOREIGN KEY (company_id, role_id) REFERENCES roles(company_id, id) ON DELETE CASCADE
);

CREATE TABLE user_roles (
  company_id uuid NOT NULL, user_id uuid NOT NULL, role_id uuid NOT NULL,
  branch_id uuid, warehouse_id uuid,      -- optional scope restriction
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  FOREIGN KEY (company_id, user_id) REFERENCES users(company_id, id) ON DELETE CASCADE,
  FOREIGN KEY (company_id, role_id) REFERENCES roles(company_id, id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX user_roles_scope_uq ON user_roles (user_id, role_id, COALESCE(branch_id,'00000000-0000-0000-0000-000000000000'), COALESCE(warehouse_id,'00000000-0000-0000-0000-000000000000'));

CREATE TABLE audit_log (
  id bigserial PRIMARY KEY,
  company_id uuid NOT NULL,
  user_id uuid, action text NOT NULL,
  entity text NOT NULL, entity_id text,
  before jsonb, after jsonb, ip inet,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ON audit_log (company_id, entity, entity_id);

CREATE TABLE document_sequences (
  company_id uuid NOT NULL, doc_type text NOT NULL, prefix text NOT NULL DEFAULT '',
  next_number bigint NOT NULL DEFAULT 1,
  PRIMARY KEY (company_id, doc_type)
);

-- Append-only guard reused by ledgers
CREATE OR REPLACE FUNCTION app.forbid_mutation() RETURNS trigger
LANGUAGE plpgsql AS $$ BEGIN
  RAISE EXCEPTION '% on % is not allowed: records are append-only; use a reversal', TG_OP, TG_TABLE_NAME;
END $$;
CREATE TRIGGER audit_log_immutable BEFORE UPDATE OR DELETE ON audit_log
  FOR EACH ROW EXECUTE FUNCTION app.forbid_mutation();

-- Row-Level Security
DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['branches','warehouses','users','roles','role_permissions','user_roles','audit_log','document_sequences']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (company_id = app.current_company()) WITH CHECK (company_id = app.current_company())', t);
  END LOOP;
END $$;
COMMIT;
