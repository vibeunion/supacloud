# Deploy UX alignment with Wrangler

Status: design note (scope confirmation before code)
Related: [deployment experience](./deploy-experience.md),
[frontend fast release](./frontend-fast-release.md),
[project release manifest](./project-release-manifest.md)

This note scopes the *remaining* distance between SupaCloud's deploy UX and the
Wrangler / Cloudflare Workers model on three axes: immutable upload versus
release separation, read-only planning, and per-file asset upload. It does not
repeat the boundaries already settled in `deploy-experience.md`, and it does not
propose re-adding the removed `deploy --dry_run/--plan/--diff` flags.

## What already matches Wrangler

| Wrangler | SupaCloud today | State |
| --- | --- | --- |
| `wrangler d1 migrations apply` | `supacloud database push_migrations` (own ledger, serialized, idempotent) | already separate from code deploy |
| `wrangler secret put` | project secrets API / `supacloud secrets` | already separate |
| `wrangler deploy` (build+upload+activate) | `supacloud deploy` / `deploy --backend` / `ship deploy` | single command, receipts + CAS |
| `wrangler versions upload` (immutable version) | **Functions**: `POST /functions/:slug/stage` + `deploy_manifest` (CLI) ✅. **Static**: immutable release is created inside `deploy`/`ship` (`POST .../deployments/web-release`), but `frontend upload_release` was **deliberately removed** from the CLI | inside deploy |
| `wrangler versions deploy <id>` (assign traffic) | Functions: `POST /function-releases` (CAS) ✅. Static: activation is a CAS step inside `deploy`/`ship` (`activateRelease` with `expectedActiveReleaseId`/`expectedActivationId`); `frontend activate_release` is likewise removed, only `rollback` remains public | inside deploy |
| `wrangler deploy --dry-run` | Removed on purpose. Read-only alternatives: `ship preflight`, `app deploy-plan` (Application candidates only) | by design, static path has no plan |
| Workers static assets upload protocol (manifest + missing-content negotiation) | whole `tar.zst` archive only, with content-equivalent tree skip | not implemented |
| `wrangler tail` | `supacloud logs --follow` | covered |

## Gaps worth closing, in order

### Slice 1 — static release staging surface: **rejected, deliberately removed**

This note originally proposed re-exposing the server primitives as
`frontend upload_release` / `frontend activate`. Verifying before implementing
turned up the blocker: both are on the CLI's explicit legacy-removal list.

```ts
// packages/cli/src/shared/deployment-upgrade.ts
const removedFrontendActions = new Set([
    "deploy_git", "deploy_upload", "redeploy", "upload_release", "activate_release",
]);
```

Any invocation is rejected with `DEPLOYMENT_UPGRADE_REQUIRED`, i.e. the split is
intentionally *not* part of the public surface: `supacloud deploy` (static) and
`ship deploy` (backend + functions + schedules) own upload and activation, and
the control plane owns activation policy. Re-adding those verbs would resurrect
a surface the project decided to remove, so this slice is dropped rather than
implemented.

What Wrangler expresses as `versions upload` + `versions deploy` therefore maps
here to: immutable staging inside `deploy`/`ship` (server-side release id) and a
single CAS activation step, both already receipted. The remaining honest gap is
the *read-only* view of what a deploy would change, which Slice 2 covers without
adding a write surface.

### Slice 2 — read-only plan for the static path — **implemented**

`ship preflight` already reports discovered migrations/functions. Extend the
read-only report (no new `deploy` flags) with what a static publish would do:

- `frontend.tree_sha256` of the local build output, compared with the active
  release: `upload: none|archive`, and the file-level summary when Slice 3 lands;
- Function members that would be added/removed, using the same comparison the
  release API performs (removal stays an explicit opt-in);
- schedule diff (`create/update/delete` counts) computed by the same converger
  that `ship deploy` uses.

Implemented for `ship preflight` (and `preview preflight`): the JSON payload now
carries a `plan` object and the text report appends a `Deploy plan (read-only)`
section. `plan.functions` compares the active release members with the declared
inventory, `plan.schedules` reuses the converger's drift rules
(create/update/delete), and `plan.static` hashes the local output directory
(`tree_sha256`) and compares it with the active release to say
`reuse the active release` or `upload a new archive`. The deployment id comes
from `context.environments.<env>.frontend_id` when declared (it is not in the
schema yet, so it is only read when present) and otherwise from the top-level
`frontend.id`; if that deployment is not readable in the target project the plan
says so instead of comparing the wrong site. Every remote read failure
degrades to a skipped reason instead of failing the preflight, and no write path
was added.

Acceptance: `ship preflight --format json` is stable and contains no secrets;
running it twice changes nothing remotely; it never requires production
confirmation.

### Slice 3 — per-file asset upload (large, needs its own design)

Current static uploads are whole archives. Aligning with the Workers asset
protocol means:

1. `POST .../web-release/plan` with a manifest of `{path, sha256, size}` returns
   the missing blobs plus the target release identity (no bytes uploaded);
2. the CLI uploads only missing blobs, content-addressed, resumable per blob;
3. the server assembles the release from the blob store, verifies the manifest,
   and only then exposes `release_id`;
4. GC: blobs unreferenced by any retained release are collected, never while a
   deployment holds them.

Acceptance: changing N files uploads only those blobs; an interrupted upload
resumes without re-sending completed blobs; the active release is unchanged
until activation; peak CLI memory stays bounded by one blob, not the tree.

## Non-goals

- Re-introducing `deploy --dry_run/--plan/--diff`; planning stays a separate
  read-only command, per `deploy-experience.md`.
- Client-side truth about the active release: the server remains authoritative,
  CAS tokens are always read back, never cached locally.
- Exactly-once uploads or deployments. Receipts, `OUTCOME_UNKNOWN` and
  reconciliation semantics stay as documented.
- Per-file upload for **Function** artifacts; Functions stay immutable single
  bundles.

## Local / cloud boundary this preserves

The CLI builds locally and uploads immutable artifacts; the control plane owns
active authority, CAS, compatibility checks, receipts and recovery. Nothing in
this note moves that line: planning reads cloud state without writing, staging
creates immutable local-built content, activation is the only traffic change and
always carries an expected-release token.

## Suggested sequencing

1. ~~Read-only plan~~ — implemented in this PR (see Slice 2).
2. **Per-file asset upload** (Slice 3) — separate design + PR series, behind a
   capability check so older servers keep working with whole archives.

The static staging surface stays out of scope, per the removal above.