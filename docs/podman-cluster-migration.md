# Podman Single-Node Boundary & Cluster Handoff

[English](podman-cluster-migration.md) | [简体中文](podman-cluster-migration.zh-CN.md)

SupaCloud's `podman` deployment profile manages a single Linux host using systemd Quadlet units (`podman/self-host`). It is deliberately scoped to single-node operation; `scripts/lib/deployment_profile.sh` refuses to emulate a multi-node `cluster` profile with single-host Podman containers.

## 1. What the `podman` Single-Node Profile Owns

- Systemd-supervised Quadlet container units on one Linux host without modifying host-wide Pigsty/Patroni packages.
- Local containerized PostgreSQL 19 (or an explicit external PostgreSQL URI) plus local volume or bound S3 object storage.
- Standard `supacloud` project CLI and `supacloud-admin` HTTP operations within a single-host fault domain.

It **does not** provide multi-node container scheduling, automatic cross-host failover, distributed storage replication, or Gate 2 multi-project Pigsty HBA `samerole` isolation evidence.

## 2. Preconditions for Moving to `pigsty` or `cluster`

Transition off `podman` single-node when you require multi-host database HA, dedicated per-project `supacloud-postrust@<ref>` + shared multi-realm `supacloud-ferriskey` systemd isolation, or Kubernetes/OpenShift horizontal worker scaling.

Prepare the target environment before scheduling cutover:

1. **Accepted Database Provider**: A verified Pigsty `v4.7.0` / PostgreSQL 19 cluster (with `ensure_pigsty_tenant_hba_rule` applied) or an external HA PostgreSQL 19 cluster with `pgvector`, `pgmq`, and logical replication enabled.
2. **Durable Object Storage**: Shared S3-compatible storage (or per-project S3 bindings) reachable from all target data-gateway and image-gateway nodes.
3. **Secret Encryption Key Continuity**: Export and securely transfer `SECRETS_ENCRYPTION_KEY` (or KMS envelope configuration) so `enc:v2:` HKDF-SHA256 + AAD tenant credentials decrypt cleanly on the target control plane (any historical `enc:v1:` rows are re-wrapped during `init-db`).

## 3. Quiesced Handoff Sequence

1. **Freeze Mutations**: Enable maintenance quiesce (`SUPACLOUD_CUTOVER_QUIESCED=1` or gateway read-only window) and drain in-flight `worker-supervisor` background tasks and PGMQ queues.
2. **Logical Database & Metadata Dump**: Run a consistent `pg_dump` (custom format) for the control-plane metadata database and each `supa_<ref>` tenant database; verify schema and migration ledger checksums on the target PostgreSQL 19 cluster.
3. **Object & Release Artifact Sync**: Sync Storage buckets, immutable Edge Function bundles, and active Pages archives to the target storage substrate, preserving `.project-release.json` and `active-release.json` digests.
4. **Target Control & Data Plane Verification**: Start `platformd`, `opsd`, `data-gateway`, and `worker-supervisor` against the target substrate, reconcile tenant snapshots, and run authenticated REST, Auth, Storage, Functions, and cross-tenant denial probes before switching DNS.
5. **Decommission Quadlet Host**: Keep the stopped Podman host snapshot read-only through one full business verification cycle before retiring local volumes.
