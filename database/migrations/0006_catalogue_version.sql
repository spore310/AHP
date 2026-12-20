-- Agent Hosting Protocol namespace-wide catalogue change counter (PostgreSQL 17).
-- One schema is one namespace; retain the counter across namespace recreation.
BEGIN;

CREATE TABLE IF NOT EXISTS host_catalogue_version (
  singleton BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (singleton),
  version BIGINT NOT NULL DEFAULT 0 CHECK (version >= 0)
);
INSERT INTO host_catalogue_version (singleton) VALUES (TRUE) ON CONFLICT (singleton) DO NOTHING;

-- Like the preceding migrations, table access follows the schema owner's grants;
-- no privileges are granted to PUBLIC.
INSERT INTO schema_migrations (version) VALUES ('0006_catalogue_version') ON CONFLICT (version) DO NOTHING;
COMMIT;
