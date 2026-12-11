# RFC: Frontend per-file asset upload and publish separation

- Status: Proposed
- Scope: Management API, immutable frontend release storage, Project CLI
- Related: `ship deploy --dry-run` (CLI-only parity, separate PR)

## Problem

Frontend releases currently upload one verified archive, then activate the
resulting immutable release. That is safe and atomic, but it has two UX costs:

1. A one-file change re-uploads the entire archive.
2. A failed upload cannot resume at file granularity.
3. Wrangler-style workflows expect `upload` (immutable, no traffic) to be
   separate from `publish`/activate.

The Function path already has this split (`stage` / `deploy_manifest` /
`activate`). Frontend assets do not.

## Goals

- Upload immutable frontend assets per file with SHA-256 verification.
- Skip files that the server already has for the active release.
- Resume interrupted uploads.
- Create a release without activating it.
- Activate a release atomically with the existing release authority/CAS rules.
- Keep archive upload as a compatible fallback.

## Non-goals

- Changing gateway routing or cache headers.
- Migrating existing releases to a content-addressed store in the first phase.
- Per-file deployment of Functions.
- General-purpose object storage APIs for tenant data.

## Proposed API

All endpoints require the same frontend-release principal and production
confirmation as the current release mutation endpoints.

### 1. Create upload session

`POST /v1/projects/:ref/frontend/deployments/:id/asset-uploads`

```json
{
  "tree_sha256": "<canonical-tree-sha256>",
  "files": [
    { "path": "index.html", "sha256": "<sha256>", "size": 1234, "content_type": "text/html" },
    { "path": "assets/app.js", "sha256": "<sha256>", "size": 5678, "content_type": "text/javascript" }
  ]
}
```

Response:

```json
{
  "upload_id": "<uuid>",
  "missing": [{ "path": "index.html", "sha256": "<sha256>", "size": 1234 }],
  "existing": ["assets/app.js"],
  "expires_at": "2026-12-11T00:00:00.000Z"
}
```

The server may satisfy `existing` from the active release or from a completed
upload session. It never trusts client sizes or hashes.

### 2. Upload one file

`PUT /v1/projects/:ref/frontend/deployments/:id/asset-uploads/:uploadId/files/:sha256`

- Raw body stream.
- `Content-Length` must equal the manifest size.
- `x-content-sha256` must equal the path parameter.
- Idempotent: re-uploading the same verified bytes returns `200`.
- A hash mismatch returns `400` and the file is not committed.

### 3. Complete upload

`POST /v1/projects/:ref/frontend/deployments/:id/asset-uploads/:uploadId/complete`

```json
{ "tree_sha256": "<canonical-tree-sha256>" }
```

The server verifies every manifest entry, the canonical tree hash, the total
size/file-count limits, and then creates an **immutable release** without
activating it:

```json
{
  "project_ref": "abc123",
  "deployment_id": "web",
  "release_id": "<release-id>",
  "tree_sha256": "<canonical-tree-sha256>",
  "active": false
}
```

### 4. Activate release

Reuse the existing frontend release activation endpoint and CAS semantics:

`POST /v1/projects/:ref/frontend/deployments/:id/releases/:releaseId/activate`

### 5. Inspect / abort

- `GET .../asset-uploads/:uploadId` returns uploaded/missing files.
- `DELETE .../asset-uploads/:uploadId` aborts and removes staging data.

## Manifest and tree hash

The client and server compute the same canonical tree hash:

```json
{
  "schema": "supacloud.frontend-asset-manifest.v1",
  "files": [
    { "path": "index.html", "sha256": "...", "size": 1234 },
    { "path": "assets/app.js", "sha256": "...", "size": 5678 }
  ]
}
```

Rules:

- Paths are relative, POSIX-normalized, no `..`, no absolute paths, no symlinks.
- Duplicate paths are rejected.
- Maximum 20,000 files, 25 MiB per file, 1 GiB total.
- `tree_sha256 = sha256(canonical-json(manifest))`.

## Storage design

### Phase 1: staging tree + existing release storage

- Uploaded files land under
  `.uploads/<uploadId>/files/<path>` with `O_NOFOLLOW` and directory binding.
- Completion verifies bytes and builds the existing immutable release directory
  using the current storage contract (`release.json`, archive fallback, build
  tree, `tree_sha256`).
- No deduplication yet; existing archive upload keeps working.

This phase delivers per-file upload, resume, and upload/publish separation
without changing gateway or release serving.

### Phase 2: content-addressed blobs

- Store verified bytes once under
  `<deployment>/assets/<sha256>`.
- Release directory contains only `release.json` and a manifest mapping
  logical path to blob hash.
- Gateway resolves a request path through the active release manifest.
- Rollback switches the manifest; blobs are shared.
- GC uses release references plus a grace period (for example 7 days).

Phase 2 is a separate PR because it changes release serving and GC.

## CLI UX

Target commands:

```bash
# read-only plan
supacloud ship deploy --dry-run

# build + upload only, no traffic switch
supacloud ship upload

# activate an already uploaded release
supacloud ship publish <release-id>

# upload + publish
supacloud ship deploy
```

`ship upload` reports:

- files reused
- files uploaded
- bytes uploaded
- release id (not active)

`ship publish` requires an explicit release id and the same production
confirmation gate as activation.

## Security and correctness

- Path traversal, symlinks, hard links and non-regular files are rejected.
- Every file is verified while being written and again at completion.
- Upload session id is bound to project, deployment and principal.
- Completion is idempotent by `(upload_id, tree_sha256)`.
- Activation keeps the existing release CAS and mutation receipt.
- Partial uploads are never served.

## Compatibility and rollout

- Keep the archive upload endpoint as v1.
- Add asset-upload endpoints as v2; no change to existing release records.
- Add optional `asset_manifest_sha256` to release records; old releases omit it.
- Feature flag the CLI path until staging acceptance passes.
- Rollback remains release-based.

## Acceptance tests

- 10,000-file tree uploads and completes.
- Resume after interrupting between files.
- Re-upload of an existing hash is a no-op.
- Hash mismatch, size mismatch, duplicate path and traversal are rejected.
- Concurrent uploads for the same deployment cannot create two active releases.
- Uploaded-but-not-activated release serves no traffic.
- Activation is atomic and rollback restores the previous manifest.
- GC keeps blobs referenced by active or rollback-eligible releases.

## Implementation split

1. RFC + API contract (this document).
2. Management API asset-upload session/staging + completion.
3. CLI `ship upload` / `ship publish`.
4. Content-addressed blob storage + gateway manifest resolution.
5. GC and operational metrics.
