-- Application-owned fixture tables, installed once in the example namespace schema.
-- Only the application administrator provisions grants or records a proven process exit.
BEGIN;
CREATE TABLE IF NOT EXISTS example_authority (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  revision bigint NOT NULL DEFAULT 1 CHECK (revision > 0),
  namespace_revision bigint NOT NULL CHECK (namespace_revision >= 0),
  withdrawing boolean NOT NULL DEFAULT false
);
CREATE TABLE IF NOT EXISTS example_resource_grants (
  subject text NOT NULL,
  incarnation uuid NOT NULL,
  permission text NOT NULL,
  PRIMARY KEY (subject, incarnation, permission)
);
CREATE TABLE IF NOT EXISTS example_pending_sends (
  delivery_id uuid PRIMARY KEY,
  host_id text NOT NULL,
  instance_id text NOT NULL,
  member_generation bigint NOT NULL,
  source_revision bigint NOT NULL,
  payload_digest bytea NOT NULL CHECK (octet_length(payload_digest) = 32)
);
CREATE INDEX IF NOT EXISTS example_pending_activation
  ON example_pending_sends(host_id, instance_id, member_generation);
CREATE TABLE IF NOT EXISTS example_terminated_activations (
  host_id text NOT NULL,
  instance_id text NOT NULL,
  member_generation bigint NOT NULL,
  PRIMARY KEY (host_id, instance_id, member_generation)
);
-- Seed the demo service grants only when this schema first receives its application authority row.
WITH initialized AS (
  INSERT INTO example_authority(namespace_revision)
    SELECT authority_revision FROM host_namespaces ON CONFLICT (singleton) DO NOTHING RETURNING singleton
)
INSERT INTO example_resource_grants(subject,incarnation,permission)
  SELECT subject,'30000000-0000-4000-8000-000000000001',permission
  FROM initialized CROSS JOIN unnest(ARRAY['senior','junior','backup','pm','observer']) AS subject
  CROSS JOIN unnest(ARRAY['service','review']) AS permission;
COMMIT;
