# PostgreSQL major upgrade

## Support boundary

`SUPPORTED_POSTGRES_MAJORS` is a version allowlist, not a measurement claim. A
target major is operationally supported only after a dated drill on a real host
proves restore, cutover and rollback.

| Profile | Fresh install | Major upgrade |
| --- | --- | --- |
| Docker/Podman/Dev/Approval/Restore-drill | PostgreSQL 19 images | Docker provider implemented; production acceptance pending |
| SupaCloud Lite | PostgreSQL 19 | Not applicable |
| Pigsty native | PostgreSQL 19 (`Pigsty v4.7.0`, EL9/10, Debian 12/13, Ubuntu 22/24/26; EL8 capped at PostgreSQL 18) | Existing PG18 hosts stay on PG18 across `scripts/upgrade_pigsty.sh`; live 18→19 cutover provider and real-host Gate 3/4 acceptance remain pending |

The in-repo provider, `scripts/lib/postgres_major_upgrade_provider.sh`, plans
and runs isolated drills. It always reports `execute_supported=false` because it
never cuts over a live cluster. The Docker self-host provider in
`scripts/lib/postgres_major_upgrade_docker_provider.sh` implements live
cutover and rollback for one Compose PostgreSQL service.

## Evidence contract

`SUPACLOUD_POSTGRES_MAJOR_UPGRADE_EVIDENCE_FILE` points at one JSON receipt.
The provider accepts it only when all of the following hold:

- the path is absolute, regular, not a symlink, and owned by the provider
  account (root when the provider runs as root);
- the mode is not group/world writable and the file is at most 256 KiB;
- `schema` is `supacloud.postgres-major-upgrade-evidence.v1`;
- `provider`, `current_major`, `target_major` and `profile` match the request;
- `measured_at` is timezone-aware, not in the future, and at most
  `SUPACLOUD_POSTGRES_MAJOR_UPGRADE_EVIDENCE_MAX_AGE_DAYS` old (default 365);
- every capability that is `true` carries a UUID `drill_id` and a 64-hex
  `receipt_sha256`;
- `execute_supported` matches the provider's actual live-cutover capability.

```json
{
  "schema": "supacloud.postgres-major-upgrade-evidence.v1",
  "provider": "supacloud-postgres-major-upgrade-docker-provider",
  "current_major": 18,
  "target_major": 19,
  "profile": "docker-self-host",
  "measured_at": "2026-12-07T00:00:00Z",
  "restore_verified": true,
  "cutover_capability": true,
  "rollback_capability": true,
  "execute_supported": true,
  "restore": {"drill_id": "…", "receipt_sha256": "…"},
  "cutover": {"drill_id": "…", "receipt_sha256": "…"},
  "rollback": {"drill_id": "…", "receipt_sha256": "…"}
}
```

The Management API preflight requires `restore_verified`,
`cutover_capability`, `rollback_capability` and `execute_supported` before it
will take a backup and offer approval. This prevents a provider that can only
restore from passing preflight and then failing after the backup.

### Producing the evidence file

Run the drill on a representative host with the same source and target images.
Map the receipt's `upgrade_id`, `restore_verified`, `cutover_verified`,
`rollback_verified` and `execute_supported` into the evidence object, and use
the SHA-256 of the receipt file as each `receipt_sha256`. A local synthetic
drill is not production acceptance evidence; repeat it on a real host and keep
the dated operator sign-off with the receipt.

```json
{
  "schema": "supacloud.postgres-major-upgrade-evidence.v1",
  "provider": "supacloud-postgres-major-upgrade-docker-provider",
  "current_major": 18,
  "target_major": 19,
  "profile": "docker-self-host",
  "measured_at": "2026-12-07T11:15:24Z",
  "restore_verified": true,
  "cutover_capability": true,
  "rollback_capability": true,
  "execute_supported": true,
  "restore": {"drill_id": "<upgrade_id>", "receipt_sha256": "<sha256>"},
  "cutover": {"drill_id": "<upgrade_id>", "receipt_sha256": "<sha256>"},
  "rollback": {"drill_id": "<upgrade_id>", "receipt_sha256": "<sha256>"}
}
```

## Docker self-host provider

The provider upgrades one Compose PostgreSQL service with a logical
dump/restore into a new volume. The source volume is never mounted into the
target image, and no volume is deleted.

Actions:

- `plan`: print the JSON plan; no changes.
- `preflight`: verify the running source, target image, source/target volumes,
  free space and measured evidence; exit 0 only when live cutover is possible.
- `execute`: dump globals and every non-template database, create the target
  volume, start the target image, restore, validate the target major and the
  upgrade sentinel, switch `docker-compose.override.yml` to the target
  image/volume, start the service and validate the live major.
- `rollback`: switch the override back to the source image/volume, start it and
  validate the live major and sentinel.

Required environment:

```sh
SUPACLOUD_DOCKER_COMPOSE_FILE=/path/to/docker-compose.yml
SUPACLOUD_DOCKER_PROJECT_DIR=/path/to/compose/project
SUPACLOUD_DOCKER_POSTGRES_SERVICE=postgres
SUPACLOUD_DOCKER_POSTGRES_VOLUME=postgres-data
SUPACLOUD_DOCKER_POSTGRES_TARGET_VOLUME=postgres-data-pg19
SUPACLOUD_DOCKER_POSTGRES_TARGET_IMAGE=postgres:19-bookworm
SUPACLOUD_DOCKER_BACKUP_DIR=/var/lib/supacloud/pg-upgrade-backups
SUPACLOUD_POSTGRES_MAJOR_UPGRADE_EVIDENCE_FILE=/etc/supacloud/postgres-major-upgrade-evidence.json
```

The provider needs bash, python3, the Docker socket, Docker Compose v2 and write
access to the Compose project directory. The default Management API container
does not have these. `docker/self-host/docker-compose.major-upgrade.yml` is the
opt-in wiring: it builds the Management image with `INSTALL_DOCKER_PROVIDER=true`,
mounts the socket, the Compose project directory, the backup directory and a
read-only evidence receipt, and points
`SUPACLOUD_POSTGRES_MAJOR_UPGRADE_PROVIDER_EXECUTOR` at the Docker provider.

```sh
docker compose -f docker-compose.yml -f docker-compose.major-upgrade.yml up -d --build
```

The evidence receipt must be root-owned with mode `0600` and is mounted read-only.
The default stack does not include this override and keeps the Docker socket out
of the Management container. Mounting the Docker socket is root-equivalent: keep
it on a single-host self-host profile and never expose the Management API
publicly.

## Local drill

```sh
bash scripts/postgres-major-upgrade-drill.sh
```

The drill creates a disposable Compose project, seeds PostgreSQL 18 with two
databases, runs preflight, execute and rollback, verifies row counts, and writes
a synthetic receipt under
`output/customer-acceptance/<timestamp>/postgres-major-upgrade-drill/receipt.json`.

Local result on 2026-12-07: PostgreSQL 18.7 to 19.0 and back to 18.7, with two
databases and sentinel validation. The same drill passes on the host and inside
the built Management image with the opt-in provider tooling. This is locally
verified, not production acceptance evidence.

## Production acceptance

Gate 3 and Gate 4 require a real host and an approved snapshot. Record:

1. source and target release manifests, image digests and component versions;
2. the approved-snapshot restore receipt with measured RPO/RTO;
3. provider preflight output showing restore, cutover, rollback and
   `execute_supported`;
4. execute output with the live target major and sentinel validation;
5. rollback output with the restored source major and sentinel validation;
6. the dated operator sign-off and the support-matrix update.

Do not claim production support from a local drill, a generated plan or a merged
pull request.

## Rollback and retention

- The provider never deletes a volume.
- Rollback switches `docker-compose.override.yml` back to the source
  image/volume.
- The target volume and backup directory are retained for diagnosis.
- Cleanup is an explicit operator action after the rollback window closes.

## Related

- [Project restore drills](project-restore-drill.md)
- [Self-hosted stable baseline](self-hosted-stable-baseline.md)
- [Docker PostgreSQL 4.4 compatibility](upgrade-postgres-docker-4.4.md)
