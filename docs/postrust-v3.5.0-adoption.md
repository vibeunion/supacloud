# Postrust v3.5.0 adoption

SupaCloud's project REST process is
[Postrust v3.5.0](https://github.com/postrust/postrust/releases/tag/v3.5.0),
MIT, Copyright 2024 Postrust Contributors. It replaces the PostgREST v16.6
binary and `postgrest/postgrest:v16.6` image. This is not a claim of
bit-for-bit compatibility.

v3.5.0 is the GraphQL security release. It refuses administrator access to a
caller with no Hasura role, refuses the anonymous fallback when no anonymous
role is configured, expires GraphQL WebSocket tokens, and treats an empty
permission document as granting nothing. REST is unchanged.

## Pin

The upstream release stays v3.5.0. SupaCloud does not install that release's
official image. Two patched artifacts are in use, and they are not the same
binary.

### Host installer and tenant runtime default

The host installer and tenant runtime default to the published temporary layer
`v3.5.0+supacloud.2`. It was built from the pinned v3.5.0 source plus
[`docs/patches/postrust-v3.5.0-temporary-fixes.patch`](./patches/postrust-v3.5.0-temporary-fixes.patch)
and
[`docs/patches/postrust-v3.5.0-sqlx-0.9.1.patch`](./patches/postrust-v3.5.0-sqlx-0.9.1.patch).
It carries the JSON-null, form-encoded query-string, GraphQL type-name, and
sqlx 0.9.1 pool/transaction fixes. The installer downloads the release asset and
verifies the layer SHA-256 and the binary SHA-256 before installing
`/usr/local/bin/postrust`.

| Item | Value |
| --- | --- |
| Version | `v3.5.0+supacloud.2` |
| Release | https://github.com/vibeunion/supacloud/releases/tag/postrust-v3.5.0-supacloud.2 |
| Layer asset | `postrust-v3.5.0-supacloud.2-linux-amd64.tar.gz` |
| Layer SHA256 | `a5792beff02fcde9acd15ce41bc9e381fa59f26a231ac4e332b4c621024f0cdc` |
| Layer member | `usr/local/bin/postrust` |
| Binary SHA256 | `db11b7d7f2091a5c0a84d58e81be001330ee163e48dc3f7e9a29f0bfda13daf6` |
| Patches | `docs/patches/postrust-v3.5.0-temporary-fixes.patch` and `docs/patches/postrust-v3.5.0-sqlx-0.9.1.patch` |
| Rebuild | `scripts/build_postrust_temporary_fixes.sh` and `.github/workflows/postrust-temporary-fixes.yml` |
| Rebuild Rustc | 1.94.1 |

`POSTRUST_SHA256`, `POSTRUST_BINARY_SHA256`, and `POSTRUST_RELEASE_URL` do not
replace this pin. The layer is linux/amd64 only. An arm64 host does not install
it by default.

The version stamp `/usr/local/bin/postrust.postrust-version` lists
`v3.5.0+supacloud.2` and the binary SHA-256 above. Tenant start accepts that
version only when an ELF at the path has that digest.

### Explicit `POSTRUST_VERSION=v3.5.0`, Compose, Podman, and CI

`POSTRUST_VERSION=v3.5.0` builds `postrust-server` from the pinned tag archive
and applies
[`docs/patches/postrust-v3.5.0-null-rpc-plus-query.patch`](./patches/postrust-v3.5.0-null-rpc-plus-query.patch)
before `cargo build --release --locked`. It does not download or install the
official image and refuses the unpatched official binary. This path does not
apply the GraphQL type-name patch.

| Item | Value |
| --- | --- |
| Release | https://github.com/postrust/postrust/releases/tag/v3.5.0 |
| Source archive | https://github.com/postrust/postrust/archive/refs/tags/v3.5.0.tar.gz |
| Source SHA256 | `0faba77399e71d9ca1861063d7872c970f2a0187165c8ea07e01d7dbb51057b9` |
| Patch | `docs/patches/postrust-v3.5.0-null-rpc-plus-query.patch` |
| Patch id | `postrust-v3.5.0-null-rpc-plus-query` |
| Patch SHA256 | `d8680932859334a2f05a4e8bcf3f67e850dbb238d58e14f52d24547cb8ada79d` |
| Rustc | 1.98.1 |
| Package and features | `postrust-server` with `admin-ui,otel` |
| Build script | `scripts/build_supacloud_postrust.sh` |
| Image | `docker/self-host/postrust/Dockerfile`, tagged `supacloud-postrust:3.5.0-null-rpc` |

The source build is the arm64 path. The temporary layer is linux/amd64 only.

### Official image this repository refuses

| Item | Value |
| --- | --- |
| Image | `docker.io/postrust/postrust:v3.5.0` |
| Index digest | `sha256:9a784c0345cbc4e7c6e129f4bc63b24347d82d9491afb9daef8c9fecc52fd7df` |
| linux/amd64 manifest | `sha256:29f786a16615b02a7763ec14898e1351fbaaca35c4f86d838eb2430596824abe` |
| Binary layer | `sha256:8723c8da80d21fa3fa511b1f6d4b723d7f9434148da46f3ba14aef58a3c279ba` |
| Unpatched binary SHA256 | `286d7268b39bfed6542baf47222c395c2924e7aa903f536fd89fcb7781f5a1aa` |

## Patched defects

### JSON null RPC arguments

The official v3.5.0 binary still binds a JSON `null` named RPC argument as the
empty string. PostgreSQL cannot parse `''` as `uuid`, `timestamptz` and similar
types, so a call PostgREST accepts fails with SQLSTATE 22P02. The patch
represents the value as `Option<String>` and binds it as a typed null parameter
(`SqlParam::Null` / `$n::<declared type>`), keeping one statement shape for
prepared statements. A JSON `null` for a `json`/`jsonb` parameter now arrives as
SQL NULL, matching PostgREST's `json_to_record` behavior.

### Form-encoded query strings

PostgREST parses query strings with `parseQueryReplacePlus True`: a raw `+` is a
space and `%2B` is a literal plus. Postrust v3.5.0 percent-decodes without that
step, so `select=id%2C+name` fails as a column named `+name`. The patch decodes
`+` before percent-decoding both keys and values and leaves `%2B` unchanged.

### GraphQL type names

A schema-qualified PostgreSQL type such as `public.example_cases` is not a GraphQL
name. The patch sanitizes it to `pg_type__public_example_cases`. The `pg_type__`
prefix is reserved: a table whose generated type name would start with it gets a
`t_` prefix instead, so the scalar cannot replace a table object type, and a real
PostgreSQL type that already starts with that prefix is prefixed again. Scalar
descriptions keep the original PostgreSQL type name (`public.example_cases`) and
names that would start with `__` are made safe as well.

### `sqlx` 0.9.1 connection pool and prepared-statement fixes

Upstream Postrust v3.5.0 locks `sqlx` at `0.9.0`. `sqlx 0.9.1` fixes
PostgreSQL pool and connection defects observed on long-running multi-tenant
instances:

- `transact-rs/sqlx#4289`: prevents `num_idle` underflow in pool release that
  can wedge the maintenance loop in a CPU spin and starve `acquire()` callers
  into `PoolTimedOut` while database connections remain idle.
- `transact-rs/sqlx#4394`: rolls back a transaction cancelled during `BEGIN`
  instead of returning an in-transaction session to the pool.
- `transact-rs/sqlx#4375`: invalidates stale prepared statements after DDL
  migrations (`cached plan must not change result type`).
- `transact-rs/sqlx#4016` / `#4485`: fixes `PgListener::try_recv` and ignores
  notifications on non-listening connections.

The source-build path (`POSTRUST_VERSION=v3.5.0`, Compose, Podman, and CI)
includes this fix via `docs/patches/postrust-v3.5.0-null-rpc-plus-query.patch`.
The default temporary layer `v3.5.0+supacloud.2` includes it via
`docs/patches/postrust-v3.5.0-sqlx-0.9.1.patch`; the earlier published
`v3.5.0+supacloud.1` temporary layer predates this patch and must not be used as
the default.

The upstream proposals are
[postrust/postrust#79](https://github.com/postrust/postrust/pull/79),
[#80](https://github.com/postrust/postrust/pull/80),
[#84](https://github.com/postrust/postrust/pull/84), and
[#85](https://github.com/postrust/postrust/pull/85).

## Temporary patched artifact

`v3.5.0+supacloud.2` is built from the pinned v3.5.0 source with the upstream PR
follow-ups (typed null parameters, real PostgreSQL type names in GraphQL scalar
descriptions, and the reserved-prefix edge cases) in
`docs/patches/postrust-v3.5.0-temporary-fixes.patch` plus the sqlx 0.9.1 fixes
in `docs/patches/postrust-v3.5.0-sqlx-0.9.1.patch`:

```sh
bash scripts/build_postrust_temporary_fixes.sh
```

The script downloads the pinned v3.5.0 source, checks its SHA-256, applies
`docs/patches/postrust-v3.5.0-temporary-fixes.patch` and
`docs/patches/postrust-v3.5.0-sqlx-0.9.1.patch`, builds
`postrust-server --features admin-ui,otel`, and verifies the binary and
deterministic layer digests. It requires Rust 1.94.1, `curl`, `patch`, GNU tar,
and gzip. `.github/workflows/postrust-temporary-fixes.yml` runs the same script
on demand.

```
db11b7d7f2091a5c0a84d58e81be001330ee163e48dc3f7e9a29f0bfda13daf6  usr/local/bin/postrust
a5792beff02fcde9acd15ce41bc9e381fa59f26a231ac4e332b4c621024f0cdc  postrust-v3.5.0-supacloud.2-linux-amd64.tar.gz
```

This layer is a temporary SupaCloud artifact, not an upstream Postrust release.
It is amd64 only. Replace it with the next official Postrust release once the
fixes are upstream.

## Recovery from pool exhaustion

A tenant's Postrust can keep answering `/healthz` and its root path while its
pool no longer hands connections out. Every REST request then waits
`db-pool-acquisition-timeout` and answers `PGRST500 Service temporarily
unavailable`; the log line to look for is

```
Could not begin a transaction: pool timed out while waiting for an open connection
```

and the tenant's `pg_stat_activity` sessions are all `idle` with no open
transaction. The connections exist and the pool's permits do not, which is the
shape both the `sqlx` 0.9.0 `num_idle` underflow above and a session left in a
cancelled `BEGIN` produce. Deploying a migration, or ending a long transaction,
is when it has been observed.

`/_/ready` reads `SELECT 1` through the tenant pool, so it answers 503 in this
state. The Management API probes that path, reports the tenant `unhealthy`, and
the reconcile sweep restarts it; `supacloud release postrust_status` shows the
observed state. Before that probe existed the sweep read only the root path,
reported a wedged tenant `healthy`, and left the recovery to an operator.

To recover a tenant by hand:

```sh
supacloud release postrust_status --ref <ref>
supacloud release postrust_restart --ref <ref>
```

On a production project, pass `--confirm-production <ref>` as well.
`systemctl restart supacloud-postrust@<ref>` is the same action on a host that
is easier to reach than the Management API, and it is what the sweep runs.

The default `v3.5.0+supacloud.2` temporary layer and the source-build path both
carry `sqlx` 0.9.1. A host still on the earlier `v3.5.0+supacloud.1` temporary
layer keeps the restart as its recovery until it upgrades to `.2`.

## Rollback

The previous `v3.4.0+supacloud.1` release remains published. To pin it
explicitly, set all three values below; an unpinned temporary version is not
resolved from a tag alone:

```sh
POSTRUST_VERSION=v3.4.0+supacloud.1
POSTRUST_RELEASE_URL=https://github.com/vibeunion/supacloud/releases/download/postrust-v3.4.0-supacloud.1/postrust-v3.4.0-supacloud.1-linux-amd64.tar.gz
POSTRUST_SHA256=e9e721400159b4e2cce78a860b2989cb67b3eb3628a232a57a0bd8a0072be79e
POSTRUST_BINARY_SHA256=647e3f3d649f96adca20db8d8b774167d8b4129d186dfa76839e6ed8866c457e
```

See [Postrust v3.4.0 adoption](./postrust-v3.4.0-adoption.md) for the historical
layer and its reproducibility notes.

## Verification boundary

The patch applies to the pinned v3.5.0 source and the crate unit tests pass
locally. This is not a production host upgrade, and it is not a replay of the
PostgREST conformance suite. The previous v3.4.0 adoption notes still describe
the compatibility-mode gaps that v3.5.0 does not change.

No production host was upgraded, retagged, or deployed for this pin.
