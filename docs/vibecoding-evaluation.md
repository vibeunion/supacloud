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

Verified local scenarios in `scripts/run-vibecoding-e2e-benchmark.ts`:

1. `slice_real_pglite_http_rls_ledger`: `minimal` scaffold + `Order` ZModel -> `app generate --kind slice` -> `app compile` (`generated/slices.ts` + `generated/application.ts`) -> `createLiteDevHost` + `supacloud-lite` Model Bridge -> live HTTP unauthenticated `401`, `POST /orders` create + idempotent replay, PostgreSQL RLS tenant isolation (`tenantARows: 1`, `tenantBRows: 0`), `POST /orders/:id/approve` + stale-version conflict, and verified `3` rows in `supacloud_commands.execution_receipts` / `execution_audit`.
2. `day2_zmodel_schema_diff_pglite`: ZModel additive column (`priority Int?`) + `delete` policy -> `computeZModelSchemaDiff` forward SQL -> applied onto live PGlite database without dropping existing columns.
3. `strict_ts_env_autofix`: `analyzeVibecodingProject` detects `VIBECODING_ENV_INDEX_ACCESS` (`process.env.DEMO_BENCH_FLAG`) -> `applyVibecodingFix` rewrites to `process.env["DEMO_BENCH_FLAG"]` -> re-analysis clears the warning.
4. `multi_framework_panels_and_query_reactivity`: React (`.tsx`), Vue 3 (`.vue`), and Svelte 5 (`.svelte`) slice panels generated without `service_role` strings, plus live `@supacloud/query` (`createProcedureQuerySubscription` + `createProcedureMutationController`) tag-invalidated state update verification.

These are local workspace E2E results against embedded PGlite, not hosted production deployment or live multi-turn LLM benchmark runs.
