# Required final response from the coding agent

This is a content template. Replace all placeholders with observed facts. Do not copy claims that were not established. The final response belongs in chat, even when full records are also in Markdown.

## 1. Outcome first

**Status:** VERIFIED for [declared profile], or IMPLEMENTED / VALIDATION INCOMPLETE, or BLOCKED / PARTIAL.  
**Candidate:** [commit and/or working-tree fingerprint].  
[One paragraph explaining what the server can now do safely and which important gap remains, if any.]

## 2. What changed, at a high level

Use a concise table or connected paragraphs covering every completed area:

| Area | What changed | Practical result |
| --- | --- | --- |
| Distributed authority | [Durable grant/currentness and refresh behavior] | [Revocation across hosts/reconnect/recovery] |
| Buffered output | [Delivery settlement and final checks] | [No stale protected output; valid streams retained] |
| Routing/subscriptions | [Owner resolution, unsubscribe, membership reconciliation, outcomes] | [Complete correct views and predictable failures] |
| Catalogue/pagination | [Permission filtering, cursor basis, large catalogues] | [Every authorized item reachable without hidden omissions] |
| Horizontal serving | [Identity allocation, scale up/down, replacement] | [Supported owner/replica behavior and tested limits] |
| Lifecycle/capacity/order | [Start/drain/stop, bounds, shared sequence] | [Bounded resources and safe failure/recovery] |
| Work/tools/providers | [Authority, capacity, compatibility/cleanup] | [Cross-host work without lost ownership or leaked execution rights] |
| Deployment/operations | [TLS, secrets, probes, migration/runbooks, diagnostics] | [Reproducible declared deployment profile] |
| Plans/docs | [Retired plan paths and updated active docs] | [One clear baseline and preserved history] |

Mention an area as unchanged only if necessary to explain the outcome or a preserved compatibility guarantee; avoid filling the table with unsupported “all fixed” statements.

## 3. Verification actually completed

Report exact commands/categories and observed results:

- repository gate and actual test totals;
- real PostgreSQL conformance/migrations;
- separate-process topology, scale and revocation tests;
- Kubernetes pod/TLS/network-policy evidence actually executed;
- pressure/soak workload and observed bounds;
- final review and regressions that failed before the correction.

Distinguish new execution from inherited evidence. Link the ledger/handoffs for logs. Do not replace the results with “tests added.”

## 4. Consumer-facing configuration

Explain what a consuming app must supply for distributed mode, including authoritative permission source, namespace/host identity, credentials, TLS and capacity. Show a short valid configuration example only if it helps and has been run; prefix it with its actual example filename.

Explain same-host replicas versus distinct active owners and the exact scale profile tested.

## 5. Archives and outstanding limits

Name what moved to archive, what remains active and where unresolved work is tracked. State any untested deployment environment, required gate, availability limitation, external provider responsibility or capacity ceiling.

Do not hide a required failure under “future enhancements.”

## 6. Next safe action

State the actual next action: review the final diff, run a specific missing gate, or deploy the verified profile under the user's deployment authorization. Do not claim pushed/merged/deployed unless that happened and was authorized. Do not propose the next feature phase while a required baseline blocker remains.

## Completion rule

A final message consisting only of file links, “done,” a test count or a commit hash does not satisfy DH10-08.
