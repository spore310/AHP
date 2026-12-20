-- Agent Hosting Protocol namespace-wide catalogue change counter (PostgreSQL 17).
-- One schema is one namespace; retain the counter across namespace recreation.
BEGIN;

LOCK TABLE host_state, sessions IN ACCESS EXCLUSIVE MODE;
DO $$
DECLARE
  host RECORD;
BEGIN
  -- Protocol 2 owners retain a session lock for their individual lease slot.
  FOR host IN SELECT lease_slot FROM host_state LOOP
    IF NOT pg_try_advisory_xact_lock((host.lease_slot::bigint << 32) | 'host_state'::regclass::oid::bigint) THEN
      RAISE EXCEPTION '0006 requires every existing host of this store to be stopped. No records were changed.';
    END IF;
  END LOOP;
END;
$$;

CREATE OR REPLACE FUNCTION ahp_guard_host_state() RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  IF current_setting('ahp.host_protocol', true) IS DISTINCT FROM '3' THEN
    RAISE EXCEPTION 'This store requires host coordination protocol 3' USING ERRCODE = '42501';
  END IF;
  IF TG_OP = 'INSERT' AND EXISTS (SELECT FROM host_state WHERE host_id <> NEW.host_id)
     AND (SELECT store_mode FROM host_namespaces) <> 'shared' THEN
    RAISE EXCEPTION 'An exclusive store already belongs to another logical host' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$$;

-- Recreation must announce the same protocol as hosts when advancing epochs.
CREATE OR REPLACE FUNCTION ahp_recreate_namespace(new_namespace_id TEXT) RETURNS VOID LANGUAGE plpgsql AS $$
BEGIN
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'A namespace is destroyed or recreated only in a read committed transaction' USING ERRCODE = '42501';
  END IF;
  PERFORM pg_advisory_xact_lock('host_state'::regclass::oid::int, hashtext('ahp-host-join'));
  IF EXISTS (SELECT FROM host_namespaces) THEN
    RAISE EXCEPTION 'The namespace still exists' USING ERRCODE = '42501';
  END IF;
  IF NOT ahp_namespace_idle() THEN
    RAISE EXCEPTION 'A store with active sessions, work or members cannot be bound again' USING ERRCODE = '42501';
  END IF;
  PERFORM set_config('ahp.host_protocol', '3', true);
  UPDATE host_state SET ownership_epoch = ownership_epoch + 1, updated_at = clock_timestamp();
  DELETE FROM host_members;
  PERFORM set_config('ahp.namespace_recreate', '1', true);
  INSERT INTO host_namespaces (namespace_id) VALUES (new_namespace_id);
  PERFORM set_config('ahp.namespace_recreate', '0', true);
END;
$$;
DO $$
BEGIN
  EXECUTE format('ALTER FUNCTION ahp_recreate_namespace(text) SET search_path = %I, pg_temp', current_schema());
END;
$$;

CREATE TABLE IF NOT EXISTS host_catalogue_version (
  singleton BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (singleton),
  version BIGINT NOT NULL DEFAULT 0 CHECK (version >= 0)
);
INSERT INTO host_catalogue_version (singleton) VALUES (TRUE) ON CONFLICT (singleton) DO NOTHING;

-- Like the preceding migrations, table access follows the schema owner's grants;
-- no privileges are granted to PUBLIC.
INSERT INTO schema_migrations (version) VALUES ('0006_catalogue_version') ON CONFLICT (version) DO NOTHING;
COMMIT;
