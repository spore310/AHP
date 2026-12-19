# Overall handoff

The candidate on `feature/ahp-v1` is based on `6e9aab27a6ebc315b017558954d0c59eb533ea0f`. Its product SHA-256 is `d61c3ebbe0dbd329a6f5b4643d1d6b49999fd55339207074c426c22925697694`. The [candidate record](evidence/P01_VERIFICATION.md) names the commands, controls and exact scope. [Acceptance](ACCEPTANCE.md) owns the individual outcomes.

P00 reconciled all 107 historical rows and tested the fresh-checkout PostgreSQL guide. DH00-03 remains open because the historical probe's source hashes exclude the checkout. The user explicitly allowed P01 to proceed. [P00 handoff](handoffs/P00.md)

On this candidate, `pnpm validate` passed 1,748 tests in 156 files. The full disposable PostgreSQL 17.12 run passed. Its run ID is `b7db0ad9fab447e582ba3bcb2583cbfd`.

P01 integrates the application source, canonical review-role withdrawal and restoration, exact-revision startup and refresh, host credential expiry and rotation, relay generation fencing, and pending registrations for RPC replies. The user selected durable pending sends. A lost settlement or registration response can keep revocation pending until the exact sender process exits and its supervisor confirms cleanup. [P01 handoff](handoffs/P01.md)

T08 now passes on product candidate `e54f308245dd4f8e3315c178abd4078c3353a881ab1df63008535ff32ce9036e`: an independent owner process refuses a mutation over a relay retained by a replaced sender generation, and a sabotage control shows the test fails when both receiver fences are disabled. `pnpm validate` passed 1,749 tests; PostgreSQL run `6118d687534a4bebbe10209d109d3225` passed. P01 is verified, so the DH01-07 decision is no longer needed. P02 is next and starts by recording D05 in DECISIONS.md. Local note: this OneDrive checkout needs `pnpm install --frozen-lockfile --config.node-linker=hoisted` because pnpm junctions fail to read under OneDrive. No archive moved. The prior multi-host plan remains active pending retirement, the V1 P0 through P5 documents remain in their existing archive, and ProvidersPlan remains active.
