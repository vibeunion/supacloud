# SupaCloud Docker Compose Self-Host

This stack is isolated from `docker/dev` and is intended for one-command self-host bootstrapping.

## Included services

- PostgreSQL 19 (`postgres:19-bookworm` with Pigsty/PGEXT extensions)
- Pingap (API gateway, managed via Admin API)
- GoTrue (`v2.200.0`)
- Postrust (`v3.5.0`)
- SupaCloud Control & Data Plane (`supacloud-platformd`)
- SupaCloud Bun Edge Runtime
- VictoriaLogs (persistent project logs)
- FerretDB MongoDB wire protocol gateway, optional through the `ferretdb` Compose profile

On an empty first start, Pingap validates and serves a bootstrap Pingapfile on ports `80` and `443`; both listeners return `503` until Management publishes the real routing JSON. Bootstrap HTTPS uses one fixed internal certificate for `supacloud-bootstrap.invalid` as the default and fallback SNI, so it can fail closed without issuing certificates on demand. Clients must not trust or hostname-validate that bootstrap-only certificate. Once Management has durably persisted and read back the real JSON, it creates `/etc/supacloud/edge-gateway/INITIALIZED`. Every later Pingap start validates and serves `/etc/supacloud/edge-gateway/config.json` directly, including a Pingap-only container recreation. If the marker remains but the JSON is missing, or if the JSON fails `edge-gateway validate`, Pingap fails closed and leaves the mounted evidence untouched.

The Compose volumes enforce the runtime ownership boundaries: Management writes `frontend-data` and `edge-gateway-managed-config`, while Pingap mounts both read-only. `edge-gateway-managed-state` stays writable from both containers because Management stores manual certificates there and Pingap's configured `file_system` storage writes on-demand TLS state there. Pingap's own `/data` and `/config` volumes remain separate. Pingap does not depend on Management; Management waits for Pingap health before completing its startup recovery and reconciliation. Tenant routes (`/rest/v1`, `/auth/v1`, `/functions/v1`, `/platform/v1`) remain owned by the durable JSON, never by the bootstrap Pingapfile.

## Packaged PostgreSQL extensions

The PostgreSQL image uses `postgres:19-bookworm` and installs PGDG and Pigsty/PGEXT packages. It bootstraps these common Supabase/SupaCloud extensions when available:

- `uuid-ossp`
- `pgcrypto`
- `pg_stat_statements`
- `pg_cron`
- `pgaudit`
- `pgvector`
- `postgis`
- `hypopg`
- `pg_stat_kcache`
- `http`
- Postrust GraphQL is provided by the tenant Postrust runtime; no PostgreSQL
  GraphQL extension is installed or required.
- `pg_jsonschema`
- `wrappers`
- `index_advisor`
- `pg_net`
- `wal2json`

It also packages these PostgreSQL libraries and optional extensions:

- `supautils`
- `pg_plan_filter`, loaded as `plan_filter`
- `documentdb`, created only when the FerretDB profile is enabled
- `pgsodium`, created only when `ENABLE_PGSODIUM=true`
- `supabase_vault`, created only when `ENABLE_SUPABASE_VAULT=true`
- `pg_durable` 0.2.9, always packaged from Pigsty APT (`postgresql-19-pg-durable`)
  on both amd64 and arm64. Preloading and initialization remain opt-in through
  the runtime setting `ENABLE_PG_DURABLE=true`.

Every image build starts an isolated PostgreSQL cluster and creates both
extensions at the required versions. A missing library, SQL installation error,
or default-version mismatch fails the build before publication.

### Publishing

Changes to the PostgreSQL context or its publishing workflow trigger publication
from `main`. When hosted CI is unavailable, use a clean checkout of the current
remote `main`, authenticate Docker to GHCR with package write access, and run:

```bash
bash scripts/publish-postgres-image.sh
```

Run this command from the repository root on a Buildx builder supporting
`linux/amd64` and `linux/arm64` (native nodes or QEMU). Both architectures must
pass the embedded extension verification before `sha-<commit>` and `latest`
are published. Production consumers should pin the resulting image digest.
Publication does not restart or upgrade existing databases.

The approval runtime uses `pg_durable` and the existing `pg_jsonschema` package.
See [Durable Approval Runtime](../../docs/approval-durable.md) for the isolated
local environment, database migration and existing-volume activation procedure.
Enabling the extension does not switch application approval traffic.

It also sets:

- `shared_preload_libraries=pg_stat_statements, pg_cron, pgaudit, pg_net, pg_stat_kcache, plan_filter, pg_documentdb, pg_documentdb_core`
- `cron.database_name=${POSTGRES_DB}`
- `wal_level=logical`

When `ENABLE_PGSODIUM=true`, it also adds `pgsodium` to `shared_preload_libraries`, configures `pgsodium.getkey_script`, and creates the `pgsodium` extension during first database initialization.

When `ENABLE_SUPABASE_VAULT=true`, it also adds `supabase_vault` to `shared_preload_libraries`, configures `vault.getkey_script`, and creates the `supabase_vault` extension during first database initialization.

## Quick start

Generate a production-grade `.env`:

```bash
cd docker/self-host
bash ../../scripts/lib/platformd_exec.sh init-env --public-url https://api.example.com --studio-url https://studio.example.com --output .env
```

The command also creates the private `DASHBOARD_PASSWORD`, the one-shot
`.legacy-secrets-migration.env`, and the Realtime `API_JWT_SECRET` file named
by `REALTIME_CONTAINER_ENV_FILE`. GoTrue, Realtime, Postrust, and Management
must continue to use the same canonical JWT secret; do not point the Realtime
file at a second SupAuth issuer.

Then boot the stack:

```bash
docker compose up -d --build
```

MQTT 5.0 is optional via the pure-Rust RMQTT broker. Add the following values
to `.env`; the `rmqtt` Compose profile keeps the default stack free of MQTT:

```bash
MQTT_ENABLED=true
MQTT_PROVIDER=rmqtt
COMPOSE_PROFILES=rmqtt
MQTT_BROKER_PASSWORD=<random-password>
MQTT_INGRESS_FILE=/etc/supabase/mqtt-ingress.json
```

The profile starts RMQTT and a separate `supacloud-mqtt-ingress` subscriber.
Control-BFF handles authentication, topic ACLs and downlink, not message bodies
on the way to PGMQ. The old webhook is removed. The broker HTTP API (`6060`)
is private. MQTT (`1883`) and WebSocket (`8083`) listeners are plaintext;
use a private network and terminate TLS at the boundary. The subscriber's
MQTT and PostgreSQL connections also require trusted private transport.

Before `docker compose --profile rmqtt up -d --build`, provision the database
and queues on every cell. Ensure the tenant role can use `pgmq_public` and
execute `send_idempotent(text,jsonb,text,integer)`. The subscriber never creates
queues or obtains admin credentials. Mount a secret JSON file outside the build
context, readable by container UID 1000 only. Example for one project:

```json
[{
  "project_ref": "alpha",
  "queues": ["orders"],
  "cells": [
    {"id": "local", "database_url": "postgresql://role_alpha:REPLACE_ME@postgres:5432/supa_alpha"}
  ]
}]
```

Use one subscriber per project (stable `sc-ingress-<ref>` client ID). Partition
projects across processes without overlap. Each process permits 32 projects,
64 tenant/cell pools with one connection each and 16 simultaneous writes.
Each binding has its own MQTT session and bounded channel. Batches flush after
5 ms, 500 messages or reaching 1 MiB of packets, whichever happens first.
These are limits, not throughput guarantees.

1. Subscribe to `tenants/alpha/receipts/orders/<job_key>` before publishing.
2. Send a non-retained MQTT 5 QoS 1 or 2 message on `tenants/alpha/jobs/orders`
   or `tenants/alpha/queues/orders` (optional `/subtopic`). Use UTF-8 text or
   JSON and unique user-property names including `job_key` (`[A-Za-z0-9_.:@-]{1,195}`).
3. Only `{"queued":true,"job_key":"...","cell":"local","msg_id":"..."}` confirms
   enqueue, not job execution. The device's MQTT `PUBACK` confirms broker
   receipt only. The subscriber receives at QoS 1 and queues its own ACK after
   the database response. Invalid envelopes go to `tenants/alpha/receipts/rejected`;
   rejected data or conflicting keys get a negative receipt. Fix these before retry.
4. On missing confirmation, retry with backoff using **the same key, topic,
   properties and payload**. The database key is `mqtt:<job_key>`. Database
   timeouts trigger reconnect, never a write to a different cell. Sessions,
   broker storage and expiry are bounded; keep unconfirmed events at the source.
   The job must tolerate redelivery. A receipt is not proof of publisher identity.

To scale, use the same stable cell IDs as the [host queue ports](../../packages/host/README.md).
Stop admission and resolve outstanding receipts before changing the cell set or
backend. Start workers draining the old queue during cutover. No message is
copied across databases by this switch. Restart the subscriber to reload bindings.

When upgrading data created by a release that derived `enc:v1` values from
`MASTER_TOKEN`, generate the new `.env` once with the old token supplied as
`--legacy-secrets-encryption-key`. The key is written only to the root-only
`.legacy-secrets-migration.env` one-shot file, never to the Compose environment.
`management-api` keeps that file intact when initialization fails and truncates
it only after the durable encryption checkpoint commits. Startup rejects
non-regular, symbolic-link, or group/world-accessible migration inputs. New
installations get an empty `0600` migration file.

Endpoints:

- API gateway: `${PUBLIC_URL}` (default `http://localhost:8000`)
- Management API / Studio shell: `${STUDIO_URL}` (default `http://localhost:9090`)

## TrueNAS SCALE

For TrueNAS SCALE `Custom App` deployment of the published PostgreSQL image, see [`TRUENAS.md`](./TRUENAS.md).

## Optional FerretDB profile

FerretDB is disabled by default. To expose the MongoDB wire protocol on top of the same PostgreSQL container and `postgres-data` volume, enable it before the first database initialization:

```bash
ENABLE_FERRETDB=true COMPOSE_PROFILES=ferretdb docker compose up -d --build
```

The profile creates a separate FerretDB database user and installs `documentdb` in `${FERRETDB_DATABASE}`. By default `${FERRETDB_DATABASE}` is the same as `${POSTGRES_DB}` because `documentdb` depends on `pg_cron`, and `pg_cron` can only be created in the database configured by `cron.database_name`. The MongoDB wire protocol endpoint is exposed on `${FERRETDB_PORT}` (default `27017`).

If `postgres-data` already exists, Docker entrypoint init scripts will not run again. Enable FerretDB on a fresh volume or create the FerretDB role/database and `documentdb` extension manually.

## PgSodium and Vault runtime

The recommended `platformd_exec.sh init-env` quickstart enables `pgsodium` and Supabase Vault and generates independent, stable 64-character hex keys. Rerunning the generator preserves those keys. This makes the built-in Stripe and MongoDB Wrappers usable on a fresh standard installation.

The manual `.env.example` template remains fail-closed with both extensions disabled because PostgreSQL must never start encrypted storage with a placeholder or ephemeral key. If you use that template instead of the generator, enable the extensions on a fresh database volume only after setting stable keys:

```bash
ENABLE_PGSODIUM=true
PGSODIUM_KEY=<64-character-hex-key>
PGSODIUM_ENABLE_EVENT_TRIGGER=off
```

Generate a key with:

```bash
openssl rand -hex 32
```

Prefer mounting the key as a secret file and setting `PGSODIUM_KEY_FILE` when your runtime supports it. `PGSODIUM` is provided as a simple fallback for Compose and Custom App deployments.

To create Supabase Vault on top of the same runtime, also set:

```bash
ENABLE_SUPABASE_VAULT=true
```

Vault can use its own root key:

```bash
VAULT_KEY=<64-character-hex-key>
```

or its own secret file:

```bash
VAULT_KEY_FILE=/run/secrets/vault_key
```

If `VAULT_KEY` and `VAULT_KEY_FILE` are both unset, Vault falls back to `PGSODIUM_KEY_FILE`, then `PGSODIUM_KEY`.

`ENABLE_SUPABASE_VAULT=true` requires `ENABLE_PGSODIUM=true`. The active Vault key must stay stable across restarts and upgrades; rotating it without a planned migration can make encrypted data unreadable.


## Rolling back pgsodium

If you enabled pgsodium on a fresh volume and need to disable it:

1. Stop the stack: `docker compose down`.
2. Remove or rename the `postgres-data` volume to start fresh: `docker volume rm supacloud_postgres-data`.
3. Set `ENABLE_PGSODIUM=false` and `ENABLE_SUPABASE_VAULT=false` in `.env`.
4. Start the stack again: `docker compose up -d --build`.

**Important**: Once pgsodium has been initialized, encrypted data (including Vault secrets) depends on the original key. Starting over with a new volume means that data is lost. If you need to keep existing data, do **not** remove the volume. Instead, keep the same `PGSODIUM_KEY` or `PGSODIUM_KEY_FILE` value and simply stop using the `pgsodium` and `vault` schemas. The extension stays loaded in `shared_preload_libraries` until you rebuild PostgreSQL with `ENABLE_PGSODIUM=false` on a fresh volume.

## PostgreSQL major upgrade (opt-in)

The Management API can run the Docker provider for a logical PostgreSQL major
upgrade, for example 18 to 19. This is opt-in because it mounts the Docker
socket into the Management container, which is root-equivalent. The default
stack does not include the override and keeps the socket out of the container.

1. Record a measured evidence receipt and keep it root-owned with mode `0600`.
2. Set `SUPACLOUD_POSTGRES_MAJOR_UPGRADE_EVIDENCE_HOST_FILE` in `.env` to that
   file, and optionally `SUPACLOUD_PG_UPGRADE_BACKUP_DIR`.
3. Start with both Compose files:

```bash
docker compose -f docker-compose.yml -f docker-compose.major-upgrade.yml up -d --build
```

4. Run the upgrade through the Management API so backup, approval, fencing and
   the rollback journal are recorded. The provider never deletes a volume;
   rollback switches `docker-compose.override.yml` back to the source image and
   volume. Keep starting the stack with both Compose files during the rollback
   window so the Management container retains provider access. See
   [PostgreSQL major upgrade](../../docs/postgres-major-upgrade.md).

## Frontend release activation: unresolved `outcome_unknown` recovery

Management refuses to open its listener while any frontend release activation mutation is still unresolved (`pending`, `running`, `failed_retryable`, or `outcome_unknown`). Startup first drains every automatically recoverable row; only rows whose outcome cannot be proven remain. Because the Compose service uses `restart: unless-stopped`, an unresolved `outcome_unknown` row keeps the container in a restart loop. This is an intentional fail-closed gate: the platform cannot prove whether the gateway route was switched, so it refuses to serve rather than risk split-brain route authority.

Symptom: the Management container never becomes healthy and logs `Frontend release activation remains unresolved after startup recovery`.

Diagnosis:

1. Find the blocking mutation in the platform database:
   `SELECT project_ref, mutation_id, operation, resource_key, principal_type, principal_id, fencing_epoch, checkpoint, receipt, completed_at FROM project_mutations WHERE status = 'outcome_unknown' ORDER BY updated_at;`
2. Establish ground truth on the gateway: compare the live Pingap configuration (`GET http://localhost:2019/config/`) and the durable JSON in the `edge-gateway-managed-config` volume against the release recorded in the mutation's `resource_key`/`checkpoint`. Decide whether the activation actually took effect.

Resolution:

- There is deliberately no public reconciliation endpoint; `POST /v1/projects/:ref/mutations/:id/reconcile` returns 403. Reconciliation is an internal, audited operation (`crates/opsd` / `crates/control-bff` mutation fencing ledger) that must be executed by a platform maintainer through a supervised one-off privileged call inside the control-plane environment.
- The call must come from the mutation's original principal (`principal_type`/`principal_id`), supply the row's current `fencing_epoch` as `expectedFencingEpoch`, and include evidence whose `observedAt` falls between the row's `completed_at` and the database clock (plus skew allowance).
- If ground truth shows the activation took effect, reconcile to `succeeded`; otherwise roll the gateway route back to the previously active release and reconcile to `failed_terminal`.
- Never delete the row or overwrite `status` directly with SQL: that bypasses the audit event, the fencing-epoch CAS, and the evidence window, and can mask a real split-brain.
- Once no unresolved rows remain, start Management normally; the startup gate passes and the background recovery worker resumes its normal polling.

## Notes

- This stack is one GoTrue and one Postrust beside one PostgreSQL service. It is a self-host bootstrap, not evidence of multi-project Pigsty behavior, and not a Gate 2–4 or HA pass. It borrows Pigsty/PGEXT packages for extension coverage, but it does not replace a full Pigsty deployment. HA is not claimed here.
- The generated quickstart creates `pgsodium` and `supabase_vault`; the manual `.env.example` template keeps both disabled until stable keys are supplied.
- `supabase_vault` has its own preload-time key loader. If you enable it, either set `VAULT_KEY` / `VAULT_KEY_FILE` explicitly or let it reuse the pgsodium key sources by leaving those variables empty.
- `BASE_DOMAIN` is derived from `PUBLIC_URL` by `platformd_exec.sh init-env`. Override it manually if you need a different wildcard routing suffix.
- `platformd_exec.sh init-env --output .env` replaces the file atomically with mode `0600`; reruns preserve the existing independent `SUPAOAUTH_BFF_SIGNING_SECRET` unless an explicit replacement is supplied.
