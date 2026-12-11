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
| `wrangler versions upload` (immutable version) | **Functions**: `POST /functions/:slug/stage` + `deploy_manifest` (CLI) ✅. **Static**: server has `POST /v1/projects/:ref/environments/:env/deployments/web-release` returning an immutable `release_id`, but **no CLI command** | half |
| `wrangler versions deploy <id>` (assign traffic) | Functions: `POST /function-releases` (CAS) ✅. Static: activation exists server-side (`FrontendReleaseService.activateRelease`, used by the Application orchestrator and frontend routes); CLI only exposes `frontend rollback` | half |
| `wrangler deploy --dry-run` | Removed on purpose. Read-only alternatives: `ship preflight`, `app deploy-plan` (Application candidates only) | by design, static path has no plan |
| Workers static assets upload protocol (manifest + missing-content negotiation) | whole `tar.zst` archive only, with content-equivalent tree skip | not implemented |
| `wrangler tail` | `supacloud logs --follow` | covered |

## Gaps worth closing, in order

### Slice 1 — static release staging surface (small)

Expose the two primitives the server already has so a static release can be
staged, inspected and activated independently:

```bash
supacloud frontend upload_release --id <deployment> --dir dist   # → release_id (immutable)
supacloud frontend activate --id <deployment> --release <release_id> \
  --expected-release <current|none> --expected-activation <current>  # CAS, receipt
```

The server-side equivalents already carry the compare-and-swap tokens
(`ActivateFrontendReleaseInput.expectedActiveReleaseId` /
`expectedActivationId`), so the CLI only has to surface them.

Acceptance:

- `upload_release` never changes traffic; it prints `release_id`, `tree_sha256`,
  `file_count` and the archive hash, and can be re-run idempotently for an
  identical tree (existing content-equivalence skip).
- `activate` requires the expected current release id (or `none`) and returns a
  mutation receipt; a CAS conflict fails closed without touching traffic.
- Neither command may create a second path around Application deployment
  receipts: activating a release that an *in-flight* Application deployment owns
  is rejected with the existing conflict code.
- `deploy` becomes a composition of the two instead of a private upload+activate
  sequence, so the CLI has one implementation of each remote step.

### Slice 2 — read-only plan for the static path (small)

`ship preflight` already reports discovered migrations/functions. Extend the
read-only report (no new `deploy` flags) with what a static publish would do:

- `frontend.tree_sha256` of the local build output, compared with the active
  release: `upload: none|archive`, and the file-level summary when Slice 3 lands;
- Function members that would be added/removed, using the same comparison the
  release API performs (removal stays an explicit opt-in);
- schedule diff (`create/update/delete` counts) computed by the same converger
  that `ship deploy` uses.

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

1. Slice 1 (static staging surface) — smallest win, removes the CLI/server
   asymmetry, prerequisites for Slice 2's "would change" report.
2. Slice 2 (read-only plan) — pure additive reporting.
3. Slice 3 (per-file upload) — separate design + PR series, behind a capability
   check so older servers keep working with whole archives.