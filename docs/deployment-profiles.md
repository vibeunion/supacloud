# Deployment Profiles

[English](deployment-profiles.md) | [简体中文](deployment-profiles.zh-CN.md)

SupaCloud ships explicit deployment profiles with non-overlapping operational boundaries. Choose the profile that matches your host topology, tenant isolation requirements, and backup/recovery ownership.

## 1. Profile Comparison Matrix

| Profile | Target Workload | Substrate & Runtime Units | Isolation & HA Boundary |
| --- | --- | --- | --- |
| **`pigsty`** (Primary Production Target) | Multi-project self-hosted platform on dedicated Linux servers | Native systemd + Pigsty `v4.7.0` / PostgreSQL 19 + Pingap + Rust daemons (`platformd`, `opsd`, `data-gateway`, `worker-supervisor`, `realtime-gateway`, `image-gateway`) + shared multi-realm `supacloud-ferriskey` (`:3333`) + per-tenant `supacloud-postrust@<ref>` (`:310x`) + VictoriaLogs | Per-project DB `supa_<ref>`, HBA `db: samerole` pairing, per-project OIDC realm (`/realms/{ref}`), `pgBackRest` PITR; single-host baseline does not claim multi-node HA |
| **`podman`** (Fresh-Install Single-Node Default) | Small single-node hosts without installing Pigsty | Podman Quadlet (`podman/self-host/quadlet/*.container`) under `supacloud.target` + containerized PostgreSQL 19 + `supacloud-realtime-gateway.service` | Single-node Quadlet containment with local `/var/lib/supacloud` storage; not Gate 2 multi-project Pigsty HBA/pgBackRest evidence |
| **`solo`** | Single-node systemd host bound to an operator-managed external PostgreSQL 19 | Native systemd control/data-plane units + explicit `--external-db-url` + local JuiceFS/filesystem or bound S3 | Database physical backups, HBA rules, and failover remain owned by the external PostgreSQL operator |
| **`standalone`** (`crates/standalone`) | Local AI Vibecoding, per-worktree CI tests, and compact single-project edge hosts | Single Rust binary (`supacloud` / `supacloud-standalone`) + private `0700` Unix-socket PostgreSQL + in-process Rust Realtime + embedded `SCR1` Bun worker + `/_studio` | Strictly one project per process (`listen_addresses=''`); state in `.supacloud/`; no multi-project control plane |
| **`cluster`** (External Handoff Boundary) | Multi-node Kubernetes/OpenShift with managed HA PostgreSQL and S3 | Operator-managed K8s control plane + external Patroni/cloud PG 19 + external S3 | `install.sh` refuses to emulate a cluster via single-node Podman; see [podman-cluster-migration.md](podman-cluster-migration.md) |

## 2. Host Configuration & Directory Ownership

| Path | Profile | Owner & Mutability Rule |
| --- | --- | --- |
| `/etc/supabase/install.env` | `pigsty` / `solo` | Persisted installer flags (`--ip`, `--domain`, `--s3`, profile); never overwrite with runtime secrets |
| `/etc/supabase/management-api.env` (`0600` root) | `pigsty` / `solo` | Immutable bootstrap root trust anchors (`DATABASE_URL`, `MASTER_TOKEN`, `SECRETS_ENCRYPTION_KEY`, `SUPAOAUTH_BFF_SIGNING_SECRET`, `SUPACLOUD_KMS_*`) |
| `/etc/supacloud/supacloud.env` (`0600` root) | `podman` | Quadlet root environment and per-component scoped env files (`podman/self-host`) |
| `/var/lib/supacloud/` | `pigsty` / `podman` | Immutable Pages archives, attested Edge Function bundles, CAS pointers (`.project-release.json`, `active-release.json`, `data-plane-snapshot.json`), and local storage |
| `<project>/.supacloud/` | `standalone` | Per-worktree Unix-socket PostgreSQL cluster, port lock, dev keys, and `.supacloud/ai-digest.md` |

## 3. Installation Entrypoints by Profile

```bash
# 1. Default single-node Podman Quadlet install (when Pigsty is not requested)
sudo ./podman/self-host/install.sh \
  --public-url https://api.example.com \
  --studio-url https://studio.example.com

# 2. Full multi-project native systemd + Pigsty v4.7.0 (PostgreSQL 19) install
curl -fsSL https://raw.githubusercontent.com/vibeunion/supacloud/main/setup.sh | sudo bash

# 3. Air-gapped Linux host (bundled PG 19 or --external-db-url)
sudo ./supacloud-offline-v<version>-linux-amd64.run -- \
  --ip 10.20.30.40 \
  --domain api.internal.example

# 4. Single-file Standalone runtime (local worktree or single-project host)
./dist/supacloud start --project-dir .
```

## 4. Resource Sizing & Transition Rules

- **Minimum Host Sizing (`pigsty` multi-project)**: At least 4 vCPU, 8–16 GiB RAM, and low-latency NVMe/SSD storage sized for `supa_<ref>` databases, `pgBackRest` local staging/WAL, and VictoriaLogs retention.
- **No In-Place Profile Mixing**: Never run `podman` Quadlet database containers and native `pigsty` PostgreSQL systemd units on the same server. Transitioning from `standalone` or `podman` to `pigsty` or `cluster` follows the quiesced logical dump, object sync, and DNS cutover runbook in [podman-cluster-migration.md](podman-cluster-migration.md).
