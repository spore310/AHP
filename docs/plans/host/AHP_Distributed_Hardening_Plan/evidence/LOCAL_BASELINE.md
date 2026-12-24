# P00 local baseline

From the AHP repository root on Windows, the planning pass tested `feature/ahp-v1` at `6e9aab27a6ebc315b017558954d0c59eb533ea0f` (Git tree `e61518e1d3f5ba6e69d6bf40f2663cd107002045`). Both tracked diffs were empty. Before execution the orchestrator rechecked the branch, status and all 47 untracked package files. Their SHA-256 was `53006d583ab94d07f39a8017d18e9299e78acef6e7d32ccb1a57418231557143`: concatenate each sorted repository-relative UTF-8 path, NUL, and the 32 raw bytes of its content SHA-256, then hash the concatenation. All 46 original payloads matched the supplied delivery manifest. Keep that manifest as the receipt for the original package.

| Evidence | Command or inspection | Observed result |
| --- | --- | --- |
| BASE-ENV | `node --version`, `pnpm --version` | v24.21.0 and 10.34.6 |
| BASE-GATE | `pnpm validate` | Exit 1 in ESLint. The untracked diagnostic had 543 errors and zero warnings. Subsequent stages did not run in this command. |
| BASE-TS | `pnpm run typecheck` | Exit 0 |
| BASE-TEST | `pnpm test --reporter=dot` | Exit 0, 1,741 tests in 156 files |
| BASE-DOC | `pnpm docs:check` | Exit 0, 314 mapped sources |
| BASE-BUILD | `pnpm build` | Exit 0, 240 modules transformed |

## Diagnostic provenance

The working files and the Git blobs at HEAD have the same LF-normalized hashes. All three historical hashes match **only with one extra trailing LF**. The source-hash guard excludes this checkout. The supplied diagnostic was not executed.

| Reviewed input | SHA-256 in this checkout |
| --- | --- |
| router.ts | `cf76d52de0e8232b9c44f2baff7b10f3480a88a013ddf223c358c8ed95e4b78a` |
| order.ts | `60429e5981cf609891debeb7869cc3dcfeba0d25101885a2dae139cbb7042d65` |
| constants.ts | `b0fff4ad86cdda91621f0464e001fba7078320b6ef34b95cab56da925a791198` |

The original four outcomes remain [historical diagnostic evidence](BASELINE.md). The local protected catalogue rejects a basis above 128 rows in `src/sessions/helpers/views/helpers.ts`. The distributed collector has a separate limit of 1,000 per owner in `src/host/helpers/routing/router.ts`. Track the real catalogue through P04. Offline totals provide no live database, independent-process or pod proof.
