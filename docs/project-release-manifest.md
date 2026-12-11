# Multi-function release units

## CLI

The project-scoped CLI can stage and publish a complete Function release with
one compare-and-swap publication:

```bash
supacloud edge_functions deploy_manifest \
  --ref "$PROJECT_REF" \
  --manifest supacloud.functions.json \
  --bundles-dir ./dist/functions \
  --atomic \
  --mutation-id "$MUTATION_ID"
```

`--mutation-id` is optional; CI can provide a UUIDv4 to correlate the release
receipt with the mutation. The CLI returns `OUTCOME_UNKNOWN` for a transport
failure, HTTP 408/5xx, or malformed mutation receipt. Check the project release
status before retrying: if that mutation is already active, stop. Otherwise
start a new attempt with a new mutation ID, because staging creates new
immutable Function versions and changes the release request fingerprint.

The manifest is JSON with zero to 128 entries:

```json
{
  "functions": [
    {
      "slug": "api",
      "entrypoint": "functions/api/index.ts",
      "verify_jwt": false,
      "framework": "fetch",
      "bytecode": "off",
      "background_routes": ["/jobs/*"],
      "capabilities": {
        "secrets": ["API_KEY"],
        "outbound_hosts": ["api.example.com"],
        "bindings": ["DATABASE_URL"],
        "background": true
      },
      "limits": {
        "timeout_ms": 30000
      }
    }
  ]
}
```

`slug` values must be unique and safe for Function URLs. `entrypoint` is
required and must stay inside the current project. With `--bundles-dir`, the
CLI uploads the prebuilt UTF-8 bundle at `<bundles-dir>/<slug>.js`; without
that option it runs `bun build` for each entrypoint before staging. The
manifest is the complete desired Function set: members omitted from a release
are removed from the active set, and an empty array clears all active Functions.

Removing an active member is destructive — the Function stops being routed and
answers `404 Function not found`, taking any scheduled job with it — so it must
be requested explicitly:

```bash
supacloud edge_functions deploy_manifest ... --atomic --allow-remove
```

Without `--allow-remove` the CLI stops before staging anything when the
manifest omits a member, and the Management API rejects the publication with
`409 FUNCTION_RELEASE_MEMBERS_REMOVED` naming the members, before recording the
mutation. Adding members, publishing the first release and rolling back to
previous versions never need the flag.

## Acceptance contract

```gherkin
Scenario: All candidates are ready before a generation is visible
  Given two immutable function versions and the expected project release ID
  When either foreground or background preheat fails
  Then the active project manifest is unchanged

Scenario: One publication wins a concurrent compare-and-swap
  Given two publishers use the same expected release ID
  When both publish
  Then exactly one replaces the project authority
  And the other receives a conflict without changing any member

Scenario: Interruption and lost responses do not repeat a publication
  Given a durable mutation and immutable release generation
  When the process stops before or after the authority rename
  Then status identifies the current authoritative release
  And replay with the same mutation reads back or resumes that generation

Scenario: A release cannot drop a routed Function by accident
  Given functions already belong to the active release unit
  When a manifest omits one of them without confirming the removal
  Then the publication is rejected before any member is staged or switched
  And the active release still routes every previous member

Scenario: A release cannot be bypassed with individual activation
  Given functions belong to an active release unit
  When a single-function deploy, config update, activation or delete is requested
  Then it is rejected and staging a new immutable version remains available
```

The release authority is a single fsync-backed `.project-release.json` rename.
It references immutable function versions and is an exact desired-state
snapshot: members omitted from a new release are removed from the active
Function set, and an empty `members` object clears the active set. Use a new
release containing previous versions to roll back; do not edit history or
remove the authority file.

Requests resolved before a switch may finish on their selected immutable
version. A request racing the final authority check may fail with the existing
runtime-changed response. Separate HTTP requests are not a cross-request
transaction. Pinned background tasks retain their original immutable version.
Runtime restart reloads the durable authority, not a memory-only switch.

Preheat runs for every immutable candidate in both runtime pools before
publication. It validates the existing artifact/environment attestation.
It does not promise that every subsequent worker is hot: eviction, scaling,
runtime restart and the new activation cache identity can require re-import.
Function module initialization must be side-effect free, as for existing preheat.

This is opt-in for a shared trusted functions filesystem, not a distributed
transaction across independent runtime hosts or filesystems. Deploy a runtime
supporting the manifest before using the API. Old runtimes are rejected by
the release-capability check. No database, queue or external side effect is
made atomic by this mechanism.

## API

Authenticated project/admin APIs:

- `POST /v1/projects/:ref/functions/:slug/stage`: `{code, config?}` returns
  `version` and `artifact_sha256` without changing the active version.
- `GET /v1/projects/:ref/function-releases`: active ID, generation and members.
- `POST /v1/projects/:ref/function-releases`: `{mutation_id,
  expected_release_id, functions:[{slug,version,expected_activation_id}],
  allow_removed_functions?}`. Use null for the first expected release ID;
  per-member IDs come from the existing function state API. The list is exact,
  so omitted members are removed and an empty list clears the active set; both
  require `allow_removed_functions: true`, otherwise the request fails with
  `409 FUNCTION_RELEASE_MEMBERS_REMOVED` listing the members it would drop.
- `GET /v1/projects/:ref/function-releases/:mutationId`: active authority and
  durable mutation status. A lost response is not a reason for a new ID.

After an interrupted unpublished preparation, resubmit the exact same request
and mutation ID after its lease expires (maximum one hour). After publication
with an unknown receipt, the same request confirms disk durability and
reconciles the receipt without repeating publication. No background retry loop
automatically publishes a release. Unresolved mutations block other release
mutations for the project.
