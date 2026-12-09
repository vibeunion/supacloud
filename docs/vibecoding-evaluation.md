# Vibecoding Evaluation

Evaluate business changes, not framework API count. The versioned task
definitions are `VIBECODING_TASKS` in `scripts/vibecoding-eval.ts`:

1. Create and register a catalog resource with allowed/denied read tests.
2. Repair a response-contract mismatch without weakening checks.
3. Extend a governed orders command with denial, version and duplicate tests.
4. Generate and complete an approval feature slice with explicit permission,
   durable RPC, database adapters and authenticated acceptance.

Use separate disposable branches with the same starter, dependency versions,
model settings and initial task context for comparisons. The command task uses
the explicit command recipe or an existing governed application, not fabricated
persistence in a minimal application.
The feature-slice task must use the generated scaffold and a real database/host
adapter; passing generation or compiler metadata alone is not business acceptance.

Record one trial per agent run:

```json
{
  "version": 1,
  "trials": [{
    "id": "example-only",
    "task": "create-resource",
    "elapsedMs": 1000,
    "contextBytes": 2048,
    "repairRounds": 0,
    "firstCheckExitCode": 0,
    "finalCheckExitCode": 0,
    "changedFiles": ["src/features/catalog/catalog.ts"]
  }]
}
```

The numbers above are schema examples, not measured performance. Capture actual
wall time, context size, check exits, repair rounds and changed paths from the run.
Include untracked paths. Keep prompts, source contents, credentials and raw logs
out of the report. Retain reviewed test output separately as evidence.

```sh
bun scripts/vibecoding-eval.ts recorded-trials.json
```

The evaluator reports success and first-pass rates, mean elapsed/context/repair
costs, changed-file counts and out-of-scope changes. Passing checks do not excuse
changes outside the task's allowed paths. Invalid records and duplicate trial
identities fail closed.

It deliberately labels results as recorded, not independently attested. It does
not run a model, infer success from a chat message, prove business correctness
or certify deployment. Do not claim an improvement until comparable real agent
runs have been recorded and reviewed.

Daily verification uses `app verify-plan --target <module>` and a directly
relevant single test file. `verify-plan` lists the existing RLS completion
commands and sets `skipped_is_done` to false. It does not execute them.
Generated drift, consumer types, authenticated behavior and delivery read-back
remain release/adoption gates. A backend change is not done when the RLS
reconcile was skipped. See
[Vibecoding Lite agent contract](vibecoding-lite-agent-contract.md).

## Customer Source Inventory

Use `bun scripts/feature-slice-metrics.ts <customer-repository> <inventory.json>`
to compare immutable customer commits without checking out or changing either
revision. The reviewed JSON inventory has this shape (replace both placeholder
refs with full 40-character commit SHAs):

```json
{
  "version": 1,
  "before": {
    "ref": "<full-before-commit-sha>",
    "files": [{ "path": "src/approval.ts", "category": "glue" }]
  },
  "after": {
    "ref": "<full-after-commit-sha>",
    "files": [{ "path": "src/approval.ts", "category": "glue" }]
  }
}
```

Classify every in-scope file as `business`, `database`, `config`, `glue`,
`generated`, or `tests`. Include newly added and deleted paths in their respective
snapshot, SQL and migrations, and copied handwritten code. Exclude SupaCloud's
framework implementation from customer counts. Retain both inventories for
review: the tool does not infer whether omitted files or classifications are fair.
Count nonblank physical UTF-8 lines, including comments. Generated code and
tests are reported separately from handwritten production code.

Output includes commit and blob identities, each file's count, category totals
and the handwritten delta. It rejects missing files, symlinks, binary content,
duplicate paths and mutable Git refs. It never reads the working-tree contents.
It does not measure functional equivalence, wall time, defects, worker recovery,
deployment or stateful upgrades. Record those with reviewed acceptance evidence
alongside the report; absent evidence stays unmeasured, never zero.

## Multi-turn anti-spaghetti benchmark (`version: 3`)

`scripts/vibecoding-eval.ts` also supports `version: 3` reports (`evaluateMultiTurnVibecodingRun`) covering sequential product-evolution turns (`VIBECODING_MULTI_TURN_STAGES`):

- `day0_init_and_first_slice`
- `add_state_transition_and_field`
- `add_rls_tenant_isolation`
- `add_second_feature_and_cross_module_port`
- `hosted_preflight_and_graduation`

Each recorded stage reports `passed`, `repairRounds`, `handwrittenLoc`, `generatedLoc`, `moduleBoundaryViolations`, `rlsGaps`, `serviceRoleLeaks`, and `unauthorizedEdits`. `antiSpaghettiPassed` succeeds only when all five stages are present, every stage passes, and all four invariant violation counters equal `0`.

Wave 3 adds runnable scripted `version: 3` baseline measurement (`bun run scripts/run-vibecoding-multiturn-eval.ts`) and real headless Chromium Playwright + framework compiler verification (`bun run scripts/run-vibecoding-browser-e2e.ts`). Scripted baselines emit `provenance: "scripted-reference-baseline-not-live-llm"` and must never be reported as live LLM trials until external agent runs are recorded via `--live-agent-cmd`.

## Deterministic slice vs. legacy feature scaffold measurement

Run:

```bash
bun scripts/run-vibecoding-slice-benchmark.ts
```

This compares the legacy `app generate --kind feature` scaffold (including its test scaffold) against the ZModel-driven `app generate --kind slice` (`3+1` handwritten `src/features/<slug>/` files plus generated `generated/models.schema.ts`, `generated/tx.ts`, and `db/migration-candidates/<slug>.sql`) under strict compiler checks (`strict: true`, `0` error diagnostics). Recorded single-run output: `933` handwritten non-blank lines across `10` legacy files vs. `257` handwritten non-blank lines across `4` slice `src/` files (`72.45%` reduction, with `104` lines offloaded to generated/migration artifacts).

## Non-mocked End-to-End Vibecoding Benchmark

Run locally against embedded SupaCloud Lite PGlite + Model Bridge + real compiled `createLiteDevHost`:

```bash
bun run scripts/run-vibecoding-e2e-benchmark.ts
bun test --timeout 60000 scripts/vibecoding-eval.test.ts
```

## Extended 12-Stage Anti-Spaghetti Benchmark & Friction Taxonomy (`version: 4`)

To evaluate long-horizon evolution from a low-friction starter project (`governance: "starter"`) through Day-2 changes, governance upgrades, aspect weaving, and pre-deploy checks without mistaking ceremony for safety, `scripts/vibecoding-eval.ts` and `scripts/run-vibecoding-extended-eval.ts` add a `version: 4` 12-stage evaluation protocol:

- **12 sequential stages (`EXTENDED_MULTI_TURN_STAGES`)**:
  1. `stage01_starter_init` — `app init --governance starter` minimal workspace setup
  2. `stage02_first_slice` — `DecoratedModelCommand` + `simpleReads` (`effect: false`) slice generation + live PGlite HTTP create
  3. `stage03_day2_schema_diff` — ZModel additive evolution (`computeZModelSchemaDiff`) applied to PGlite
  4. `stage04_rls_isolation` — cross-tenant PostgreSQL RLS isolation check
  5. `stage05_cross_table_tx` — relational `OrderItem` slice + cross-table atomic `tx-command` (`checkout`)
  6. `stage06_storage_callback` — feature-scoped storage callback provider without shared-I/O leakage (`SC4204`)
  7. `stage07_second_feature_import` — second independent `Invoice` feature module boundary check
  8. `stage08_async_job_slice` — background worker `job-slice` compilation & manifest registration
  9. `stage09_dead_command_prune` — `lintSliceHygiene` (`SC4222`) detection of an unbound `@Command` and Autofix-First pruning via `applyDiagnosticFix` (`remove_unused_command`)
  10. `stage10_upgrade_standard_governance` — guided graduation via `supacloud app upgrade --governance standard --write` (verifying `starter -> standard` readiness and `SC4230` downgrade rejection)
  11. `stage11_default_aspects_and_skip` — built-in (`@supacloud/app/aspects`) and local static `defaultAspects` weaving into `generated/application.ts` + audited `skipAspects` verification in `executionPlan` and `inspectApplicationAspects`
  12. `stage12_hosted_preflight_and_ratchet` — `runHostedCompatPreflight`, non-destructive adversarial probes (`SC4207` cross-feature table write, `SC4208` cross-feature deep import, `SC4209` unguarded mutation route, `SC4214`/`SC4215` client-ZModel RLS/PII query & `narrow_client_select_columns` autofix, `SC4230` config downgrade, `SC4233` `@ts-ignore` escape hatch), and full strict `tsc --noEmit` (including generated feature & job-slice tests)

- **12-stage live agent prompts (`scripts/vibecoding-agent-driver.ts`)**:
  - `buildStageAgentPrompt` injects stage-specific invariants for every stage in `EXTENDED_MULTI_TURN_STAGES` when invoking external agents via `--live-agent-cmd` (`--adapter claude|codex|gemini|agy|custom`).

- **Diagnostic friction taxonomy (`classifyDiagnosticFriction`)**:
  - **Good friction (`"good"`)**: High-signal architectural, security, RLS, command-capability, hygiene, and ratchet guardrails (`SC42xx`, `SC43xx`, `SC4008`–`SC4011`, `SC4016`, `SC4021`, `SC4024`, `SC4025`, `SC4031`, `SC4032`, `SC4104`–`SC4107`, `VIBECODING_*`).
  - **Bad friction (`"bad"`)**: Ceremony/configuration boilerplate friction without safety payoff (`SC4101`–`SC4103`, `SC4006`, `SC4012`, `SC4013`, `SC4017`, `SC4018`).
  - **Neutral (`"neutral"`)**: All other informational diagnostics, excluded from `goodFrictionRatio = good / (good + bad)`.

- **Running locally**:

```bash
bun scripts/run-vibecoding-extended-eval.ts --compare-bare
bun scripts/run-vibecoding-extended-eval.ts --live-agent-cmd "<command>" --compare-bare --model-label claude-4 --ledger output/vibecoding-eval-ledger.jsonl --compare-baseline output/vibecoding-eval-ledger.jsonl --ledger-markdown-out ledger.md --markdown-out report.md
```

- **Eval Ledger & CI (`scripts/vibecoding-eval-ledger.ts`, `.github/workflows/app-governance-check.yml`)**:
  - Multi-model historical metrics are persisted in JSONL (`--ledger`), keeping `scripted-reference-baseline-not-live-llm` strictly segregated from `external-agent-command` runs via `provenanceMismatch` checks when running `--compare-baseline`.
  - Runs without `--live-agent-cmd` explicitly report `provenance: "scripted-reference-baseline-not-live-llm"`, and `--compare-bare` materializes a temporary ungoverned bare Elysia + `@supabase/supabase-js` project and measures real static analyzer violations (`lintArchitectureRules`, `lintClientDataQueries`, `lintSliceHygiene`, `checkGovernanceRatchet`, and missing RLS policies) plus actual handwritten LOC (`bareBaselineSource: "measured-local-bare-project"`), without claiming live LLM A/B attestation unless recorded from real agent runs.

Verified local scenarios in `scripts/run-vibecoding-e2e-benchmark.ts`:

1. `slice_real_pglite_http_rls_ledger`: `minimal` scaffold + `Order` ZModel -> `app generate --kind slice` -> `app compile` (`generated/slices.ts` + `generated/application.ts`) -> `createLiteDevHost` + `supacloud-lite` Model Bridge -> live HTTP unauthenticated `401`, `POST /orders` create + idempotent replay, PostgreSQL RLS tenant isolation (`tenantARows: 1`, `tenantBRows: 0`), `POST /orders/:id/approve` + stale-version conflict, and verified `3` rows in `supacloud_commands.execution_receipts` / `execution_audit`.
2. `day2_zmodel_schema_diff_pglite`: ZModel additive column (`priority Int?`) + `delete` policy -> `computeZModelSchemaDiff` forward SQL -> applied onto live PGlite database without dropping existing columns.
3. `strict_ts_env_autofix`: `analyzeVibecodingProject` detects `VIBECODING_ENV_INDEX_ACCESS` (`process.env.DEMO_BENCH_FLAG`) -> `applyVibecodingFix` rewrites to `process.env["DEMO_BENCH_FLAG"]` -> re-analysis clears the warning.
4. `multi_framework_panels_and_query_reactivity`: React (`.tsx`), Vue 3 (`.vue`), and Svelte 5 (`.svelte`) slice panels generated without `service_role` strings, plus live `@supacloud/query` (`createProcedureQuerySubscription` + `createProcedureMutationController`) tag-invalidated state update verification.

These are local workspace E2E results against embedded PGlite, not hosted production deployment or live multi-turn LLM benchmark runs.
