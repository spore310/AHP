# Overall handoff

## Current state

- Branch `feature/ahp-v1`; P07 done-partial, pending (a) PostgreSQL runs to be recorded in its commit. P08 is next; P08–P10 NOT STARTED.
- P01 VERIFIED; P02–P07 PARTIAL by user decisions, with open rows carried forward. See [ACCEPTANCE](ACCEPTANCE.md), [P07](handoffs/P07.md), [P08](handoffs/P08.md) and [P09](handoffs/P09.md).
- P00's DH00-03 remains open by user decision. [Acceptance](ACCEPTANCE.md) owns individual outcomes; [ledger](LEDGER.md) and older handoffs retain historical evidence.
- Start Docker Desktop before the PostgreSQL runner. After a CRLF incident, local `core.autocrlf=false`; never switch branches with `autocrlf=true`.

## P07 closeout

The user chose "finish P07" and, after the audit, "Close (a) now; carry the MP items to P09". DH07-01 PASS; 02 OPEN; 03 PASS (pending runs recorded in the commit); 04 and 05 OPEN; 06 PASS for failed restore at DB+MP, mismatched-provider MP open; 07 OPEN; 08 PASS. See the [P07 handoff](handoffs/P07.md) for unit history, evidence and limits, and [P09](handoffs/P09.md) for the carried items.

## Later packet decisions

P08: opt-in mutual TLS for routing links, with client certificate bound to membership host ID and a rotation test. Revision-overlap design: a new-version host writes an approved-members list and fixed deadline; revocation is immediate; a grace period has a default fallback, explicit values override it, and 0 disables it. Prototype cross-version routing proofs and obtain independent security review.
