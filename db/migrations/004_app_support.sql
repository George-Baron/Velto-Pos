-- Velto-POS | 004 slug for login lookup, doc numbering, grants for the non-superuser app role
BEGIN;
ALTER TABLE companies ADD COLUMN slug text;
UPDATE companies SET slug = id::text WHERE slug IS NULL;
ALTER TABLE companies ALTER COLUMN slug SET NOT NULL;
CREATE UNIQUE INDEX companies_slug_uq ON companies (slug);

CREATE OR REPLACE FUNCTION app.next_doc_no(p_type text, p_prefix text DEFAULT '') RETURNS text
LANGUAGE plpgsql AS $$
DECLARE n bigint; pfx text;
BEGIN
  INSERT INTO document_sequences (company_id, doc_type, prefix)
  VALUES (app.current_company(), p_type, COALESCE(NULLIF(p_prefix,''), upper(left(p_type,3)) || '-'))
  ON CONFLICT DO NOTHING;
  UPDATE document_sequences SET next_number = next_number + 1
   WHERE company_id = app.current_company() AND doc_type = p_type
   RETURNING next_number - 1, prefix INTO n, pfx;
  RETURN pfx || lpad(n::text, 6, '0');
END $$;

DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'velto_app') THEN
    GRANT USAGE ON SCHEMA public, app TO velto_app;
    GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO velto_app;
    GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO velto_app;
    GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA app TO velto_app;
  END IF;
END $$;
COMMIT;
