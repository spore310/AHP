# Packet index

One orchestrator owns integration and shared contracts. Read the packet, its current handoff and the cited owning code before editing. There is one top-level [execution prompt](../PROMPT.md).

| Packet | Outcome | Depends on | Criteria | Handoff |
| --- | --- | --- | --- | --- |
| [P00](./P00_Baseline_Reconciliation.md) | Baseline and prior-plan reconciliation | — | 8 | [P00](../handoffs/P00.md) |
| [P01](./P01_Authority_Freshness.md) | Distributed authority and host identity freshness | P00 | 10 | [P01](../handoffs/P01.md) |
| [P02](./P02_Buffered_Delivery.md) | Permission-safe buffered delivery | P01 | 10 | [P02](../handoffs/P02.md) |
| [P03](./P03_Routing_Subscriptions.md) | Complete owner routing and subscription lifecycle | P01, P02 | 10 | [P03](../handoffs/P03.md) |
| [P04](./P04_Authorized_Pagination.md) | Authorized distributed catalogue and pagination | P01, P02, P03 | 10 | [P04](../handoffs/P04.md) |
| [P05](./P05_Horizontal_Scaling.md) | Horizontal host scaling and namespace allocation | P03, P04 | 9 | [P05](../handoffs/P05.md) |
| [P06](./P06_Lifecycle_Capacity_Ordering.md) | Host lifecycle, ordering and resource bounds | P01, P02, P03 | 10 | [P06](../handoffs/P06.md) |
| [P07](./P07_Work_Tools_Recovery.md) | Cross-host work, tools and recovery compatibility | P01, P02, P03, P06 | 8 | [P07](../handoffs/P07.md) |
| [P08](./P08_Production_Deployment.md) | Production configuration, deployment and observability | P04, P05, P06, P07 | 10 | [P08](../handoffs/P08.md) |
| [P09](./P09_Conformance_Review.md) | Conformance, fault matrix and integrated code review | P01, P02, P03, P04, P05, P06, P07, P08 | 9 | [P09](../handoffs/P09.md) |
| [P10](./P10_Archive_Final_Handoff.md) | Archive reconciliation and final chat handoff | P09 | 8 | [P10](../handoffs/P10.md) |

## Dependency flow

```mermaid
flowchart TD
    P00["P00 Baseline"] --> P01["P01 Authority"]
    P01 --> P02["P02 Buffered delivery"]
    P02 --> P03["P03 Routing"]
    P03 --> P04["P04 Pagination"]
    P04 --> P05["P05 Scaling"]
    P03 --> P06["P06 Lifecycle and bounds"]
    P06 --> P07["P07 Work and recovery"]
    P05 --> P08["P08 Production profile"]
    P07 --> P08
    P08 --> P09["P09 Integrated proof"]
    P09 --> P10["P10 Archive and chat handoff"]
```

The table is authoritative for complete dependencies; the diagram shows the main path. P05 and P06 still touch shared host/deployment boundaries, so parallel execution requires explicit non-overlapping ownership. Default to sequential implementation with bounded independent tests/review.
