-- Velto-POS | 010 User security: lockout, forced password change, MFA, login history
BEGIN;
ALTER TABLE users
  ADD COLUMN failed_logins int NOT NULL DEFAULT 0,
  ADD COLUMN locked_until timestamptz,
  ADD COLUMN must_change_password boolean NOT NULL DEFAULT false,
  ADD COLUMN mfa_enabled boolean NOT NULL DEFAULT false,
  ADD COLUMN mfa_last_step bigint,                       -- last accepted TOTP step: a code can never be used twice
  ADD COLUMN password_changed_at timestamptz NOT NULL DEFAULT now();   -- tokens issued before this are rejected

CREATE TABLE login_history (
  id bigserial PRIMARY KEY,
  company_id uuid NOT NULL, user_id uuid, email text NOT NULL, success boolean NOT NULL, reason text, ip text, user_agent text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ON login_history (company_id, user_id, created_at DESC);
CREATE TRIGGER login_history_immutable BEFORE UPDATE OR DELETE ON login_history FOR EACH ROW EXECUTE FUNCTION app.forbid_mutation();
ALTER TABLE login_history ENABLE ROW LEVEL SECURITY;
ALTER TABLE login_history FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON login_history USING (company_id = app.current_company()) WITH CHECK (company_id = app.current_company());
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'velto_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO velto_app;
    GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO velto_app;
  END IF;
END $$;
COMMIT;
