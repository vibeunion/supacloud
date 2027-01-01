# 部署档次选型指南

[English](deployment-profiles.md) | [简体中文](deployment-profiles.zh-CN.md)

SupaCloud 提供职责边界清晰的多套部署档次。选型时请根据宿主机形态、多租户隔离强度与备份恢复归属选择对应路径，不同档次的验收结论不可相互替代。

## 1. 部署档次全量对比

| 档次 | 适用工作负载 | 基础设施与守护单元组成 | 隔离强度与高可用边界 |
| --- | --- | --- | --- |
| **`pigsty`**（主生产基线） | 自有 Linux 服务器长期运营多个隔离项目 | 原生 systemd + Pigsty `v4.7.0` / PostgreSQL 19 + Pingap + Rust 守护进程组（`platformd`、`opsd`、`data-gateway`、`worker-supervisor`、`realtime-gateway`、`image-gateway`）+ 共享多 Realm `supacloud-ferriskey`（`:3333`）+ 每项目独立 `supacloud-postrust@<ref>`（`:310x`）+ VictoriaLogs | 每项目独立库 `supa_<ref>`、HBA `db: samerole` 配对、项目级 OIDC Realm（`/realms/{ref}`）、`pgBackRest` PITR；单机基线不声明跨节点 HA |
| **`podman`**（新装单机默认） | 不部署 Pigsty 的中小规模单机服务器 | `supacloud.target` 统管的 Podman Quadlet 容器单元（`podman/self-host/quadlet/*.container`）+ 容器化 PostgreSQL 19 + `supacloud-realtime-gateway.service` | 单机 Quadlet 容器隔离与 `/var/lib/supacloud` 本地卷；不替代第二道验收门的多项目 Pigsty HBA 与 pgBackRest 证据 |
| **`solo`** | 绑定已有外部受管 PostgreSQL 19 的轻量 Linux 主机 | 原生 systemd 控制与数据面服务 + 显式 `--external-db-url` + 本地 JuiceFS/文件系统或外部 S3 | 数据库物理备份、HBA 规则与主从切换由外部数据库运维团队负责 |
| **`standalone`**（`crates/standalone`） | 本地 AI Vibecoding、每工作树 CI 并发测试、小型单项目主机 | 单一纯 Rust 二进制（`supacloud` / `supacloud-standalone`）+ 私有 `0700` Unix Socket PostgreSQL + 进程内 Rust Realtime + 内嵌 `SCR1` Bun Worker + `/_studio` | 单进程严格托管单个项目（`listen_addresses=''`），状态位于 `.supacloud/`，无多项目控制面 |
| **`cluster`**（集群交接边界） | Kubernetes / OpenShift 多节点编排 + 外部高可用 PG 19 与 S3 | 用户自有 K8s 控制面 + 外部 Patroni/云数据库 + 外部 S3 | 原生安装器拒绝用单机 Podman 伪装集群；交接流程见 [podman-cluster-migration.md](podman-cluster-migration.md) |

## 2. 宿主机配置文件与状态目录归属

| 路径 | 适用档次 | 权限与职责边界 |
| --- | --- | --- |
| `/etc/supabase/install.env` | `pigsty` / `solo` | 持久化安装输入参数（IP、主域名、存储驱动与档次），不得与运行期密钥混写 |
| `/etc/supabase/management-api.env`（`0600` root） | `pigsty` / `solo` | 启动期不可变根信任锚点（`DATABASE_URL`、`MASTER_TOKEN`、`SECRETS_ENCRYPTION_KEY`、`SUPAOAUTH_BFF_SIGNING_SECRET`、`SUPACLOUD_KMS_*`） |
| `/etc/supacloud/supacloud.env`（`0600` root） | `podman` | Quadlet 根配置及按组件拆分的最小权限私有环境文件（`podman/self-host`） |
| `/var/lib/supacloud/` | `pigsty` / `podman` | 不可变前端 Pages 归档、摘要校验云函数包、原子 CAS 指针（`.project-release.json`、`active-release.json`、`data-plane-snapshot.json`）与本地存储数据 |
| `<project>/.supacloud/` | `standalone` | 当前工作树独立的 Unix Socket PostgreSQL 实例数据、端口锁、开发密钥与 `.supacloud/ai-digest.md` |

## 3. 各档次标准启动入口

```bash
# 1. Podman Quadlet 无 Pigsty 单机安装
sudo ./podman/self-host/install.sh \
  --public-url https://api.example.com \
  --studio-url https://studio.example.com

# 2. 原生 systemd + Pigsty v4.7.0（PostgreSQL 19）完整多项目平台引导
curl -fsSL https://raw.githubusercontent.com/vibeunion/supacloud/main/setup.sh | sudo bash

# 3. 物理隔离内网离线包安装（内置 PG 19 或传入 --external-db-url）
sudo ./supacloud-offline-v<version>-linux-amd64.run -- \
  --ip 10.20.30.40 \
  --domain api.internal.example

# 4. 单文件 Standalone 运行时（本地开发或单项目边缘节点）
./dist/supacloud start --project-dir .
```

## 4. 容量规划与档次迁移约束

- **`pigsty` 多租户单机建议起点**：建议至少 4 核 CPU、8–16 GiB 内存及低延迟 NVMe/SSD 磁盘，为多个 `supa_<ref>` 租户库、共享 FerrisKey 与每项目 Postrust 独立进程、`pgBackRest` WAL 归档与 VictoriaLogs 留足余量。
- **禁止同机混跑与原地强切**：严禁在同一台主机混装 `podman` Quadlet 数据库容器与原生 `pigsty` PostgreSQL 服务。从 `standalone` 或 `podman` 迁往 `pigsty` 或外部 `cluster` 时，须按 [podman-cluster-migration.md](podman-cluster-migration.md) 在静默窗口内执行逻辑备份恢复、对象存储校验同步与 DNS 切流。
