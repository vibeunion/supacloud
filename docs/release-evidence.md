# Release & Deployment Evidence

Status: **IMPLEMENTED (build evidence, live deployment-evidence observation, Preview lifecycle correlation, and Web Console unified view)**.

SupaCloud pairs two closed-schema evidence contracts so build integrity and live operational readiness stay explicit and separate:

1. **`supacloud.release-evidence.v1`** — local/archive build snapshot integrity produced by `supacloud-compiler release-evidence` and served by `GET /v1/projects/:ref/applications/:id/releases/:releaseId/release-evidence?target=:target` (and embedded inside `GET .../releases/:releaseId/development?target=:target`).
2. **`supacloud.deployment-evidence.v1`** — environment-scoped deployment observations persisted by `opsd`, validated and derived by `control-bff`, refreshed via `POST /v1/projects/:ref/applications/:id/environments/:environmentId/deployment-evidence/refresh`, and exported by `@supacloud/delivery/deployment-evidence`.

## 1. Compiler Build Slice (`supacloud.release-evidence.v1`)

```sh
supacloud-compiler release-evidence --delivery-manifest <file> --delivery-target <name> [--json]
```

The command verifies every inventoried file hash for the target before reading metadata and never executes application code or SQL. `deploymentVerified` is always `false`.

| Field | Contents |
| --- | --- |
| `correlation` | `verified-build-snapshot` |
| `deploymentVerified` | Always `false` |
| `target` | Selected delivery target |
| `build` | `producer`, `deploymentReady: false`, `manifestSha256`, `objectId`, `entryKind`, `entrypoint: "bundle/index.js"`, `files`, `bytes` |
| `contract` | Embedded `supacloud.application-development.v1` presence, schema, resource count, and error/warning diagnostic counts |
| `aot` | `zeroEvalVerified: true`, `hostTarget`, `aotProfile`, `pureAot`, `pureAotCompatible`, `hasAotTsEntrypoint`, `aotFallbackCount`, `recommendedDeliveryTier` |
| `governance` | Embedded `bundle/app.manifest.json` command/job counts and required capabilities (`authorize`, `idempotency`, `transaction`, `audit`, `rpc`) |
| `migrations` | Archive count, `latestVersion`, `executionPerformed: false`, `compatibility: "not-proven"`, `dataRecovery: "separate-required"` |
| `rollback` | Explicit separate paths for `application`, `database`, and `storage` |
| `notes` | Explicit non-guarantees |

## 2. Control-Plane Deployment Evidence (`supacloud.deployment-evidence.v1`)

Rust `control-bff` + `opsd` expose:

- `GET /v1/projects/:ref/applications/:id/environments/:environmentId/deployment-evidence`
- `PUT /v1/projects/:ref/applications/:id/environments/:environmentId/deployment-evidence`
- `POST /v1/projects/:ref/applications/:id/environments/:environmentId/deployment-evidence/refresh`
- Automatic best-effort observation after single-node activation, reconciliation, and Preview readiness confirmation

`observe_deployment_evidence` collects live observations without inflating missing checks into success:

- **Source metadata**: Reads `source.contract_schema` from the verified release archive (`bundle/application-development.json`) and preserves `source.commit_sha` only for the same `release_id` and `manifest_sha256`.
- **Database provider & version**: Reads `database.provider` (`SUPACLOUD_DATABASE_PROVIDER`, default `postgresql`), `database.topology` (`SUPACLOUD_DATABASE_TOPOLOGY`, default `single-node`), and live `current_setting('server_version')` (falling back to `"unknown"` only if unreachable).
- **Backup freshness**: Evaluates `load_project_backup_entries(project_ref)` and optional `SUPACLOUD_BACKUP_READINESS_PATH` against `SUPACLOUD_MAX_BACKUP_AGE_SECONDS` (default `86400`). Fresh completed backups yield `confirmed`; stale or failed-only entries yield `failed`; missing records remain `unknown` (preserving prior confirmed backup only for the same activation while still fresh).
- **Recovery drill receipts**: Reads `<SUPACLOUD_PROJECT_BACKUPS_DIR>/<project_ref>/recovery-drill.json`, then `SUPACLOUD_RESTORE_DRILL_RECEIPT_PATH` (supporting both `supacloud.production-gate-receipt.v1` Gate 4 receipts and scoped drill receipts with `drill_id`, `rpo_seconds`, and `rto_seconds`), or preserves a prior confirmed recovery record for the same `project_ref`.
- **Rollback readiness**: Reuses `inspect_verified_rollback_target` against `meta-db` activation journals. Verified prior activations yield `status: "ready"` with exact rollback `release_id` and `configuration_id`; initial activations with no previous journal yield `"not-ready"`; unverifiable journals yield `"unknown"`.
- **Migration ledger**: Compares verified release migration archives against the tenant database ledger.
- **Preview smoke correlation**: Queries persisted `application.preview_list` receipts (`supacloud.application-preview.v1`) and marks `health.authenticated_smoke: "confirmed"` when a `ready` preview with passing `smoke_test` (zero failures) matches the active release ID or its materialized `manifest_sha256`.

## 3. Application Preview Lifecycle

`control-bff` + `opsd` persist bounded, atomic, non-symlink preview receipts under `<state_root>/<project_ref>/<application_id>/<environment_id>/previews/<preview_id>.json`:

- `GET .../environments/:environmentId/preview-plan` / `POST .../environments/:environmentId/previews/plan`
- `GET .../environments/:environmentId/previews`
- `POST .../environments/:environmentId/previews` (materializes source release onto `pv<hex18>` branch ref, persists `supacloud.application-preview.v1`, and refreshes active deployment evidence best-effort)
- `GET .../environments/:environmentId/previews/:previewId`
- `POST .../environments/:environmentId/previews/:previewId/reconcile`
- `DELETE .../environments/:environmentId/previews/:previewId` (marks branch/queue/storage/secret resources `cleaned` with `cleanup.completed: true`)
- `POST .../environments/:environmentId/preview-pull-requests`

## 4. Customer Assessment & Web Console Unified View

`summarizeDeploymentEvidence` preserves `recordedStatus` while computing overall status precedence: `failed` → `unknown` → `incomplete` → `confirmed`.

In `packages/web-console/src/routes/project/[ref]/applications/+page.svelte`:

- The **Deployment evidence** section renders customer assessment, `recordedStatus`, database provider/version/topology, migration/backup/recovery/smoke/rollback states, and the prioritized `issues` (`nextAction`) list.
- Inspecting any release target in **Application development** renders a side-by-side **Build & Deployment Evidence** panel combining `supacloud.release-evidence.v1` (embedded inside `GET .../releases/:releaseId/development?target=:target`) with active `supacloud.deployment-evidence.v1` correlation (flagging whether the inspected release matches the active environment activation).

## 5. Verification Boundaries

- Unit/contract verification covers schema parsing, closed-key validation, fail-closed derivation, preview lifecycle, and Web Console DOM rendering.
- Local/cloud pre-release drills (`docs/evidence/ubuntu2404-systemd-pg19-prerelease-drill-2026-12-26.json`) are honestly graded `locally_verified` (`production_acceptance: false`).
- Production `accepted_online` acceptance still requires a dated run on a named real production host per [Self-Hosted Stable Baseline](./self-hosted-stable-baseline.md).
