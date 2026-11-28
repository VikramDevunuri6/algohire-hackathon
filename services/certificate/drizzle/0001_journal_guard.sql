-- The journal head starts at position 0. Appends take this row's lock (see journal.ts).
INSERT INTO journal_head (id, position) VALUES (1, 0) ON CONFLICT DO NOTHING;
--> statement-breakpoint
-- The lifecycle journal is append-only for everyone, enforced by the database, not by convention.
CREATE OR REPLACE FUNCTION certificate_journal_append_only() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'certificate_journal is append-only (% rejected)', TG_OP;
END;
$$ LANGUAGE plpgsql;
--> statement-breakpoint
CREATE TRIGGER certificate_journal_no_update_delete
  BEFORE UPDATE OR DELETE ON certificate_journal
  FOR EACH ROW EXECUTE FUNCTION certificate_journal_append_only();
--> statement-breakpoint
CREATE TRIGGER certificate_journal_no_truncate
  BEFORE TRUNCATE ON certificate_journal
  FOR EACH STATEMENT EXECUTE FUNCTION certificate_journal_append_only();
--> statement-breakpoint
-- Defence in depth: the runtime role cannot even attempt it.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'certificate_app') THEN
    REVOKE UPDATE, DELETE, TRUNCATE ON certificate_journal FROM certificate_app;
  END IF;
END $$;
