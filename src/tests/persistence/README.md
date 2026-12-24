# Persistence conformance fixtures

The PostgreSQL host-coordination conformance fixture runs each scenario in a
fresh migrated schema. `adapters/postgres/rotation.ts` covers dropped
membership hints and overlapping host-credential rotation using independent
processes. `adapters/postgres/takeover.ts` exercises transfer ordering and
predecessor fencing after lease loss in independent processes.
`adapters/postgres/support/rotationHost.ts` is their sample host.
`adapters/postgres/workClaims.ts` checks claim capacity across independent
PostgreSQL host connections and a session ownership transfer.
The dropped-hint scenario injects membership hints because PostgreSQL does not
emit membership host events on its own; this verifies the drop path separately
from reconciliation.
