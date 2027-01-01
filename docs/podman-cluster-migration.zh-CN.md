# Podman 单机边界与集群交接手册

[English](podman-cluster-migration.md) | [简体中文](podman-cluster-migration.zh-CN.md)

SupaCloud 的 `podman` 部署档次使用 systemd Quadlet 单元（`podman/self-host`）管理单台 Linux 宿主机。该档次明确限定为单节点运行边界；`scripts/lib/deployment_profile.sh` 拒绝使用单机 Podman 容器模拟多节点 `cluster` 集群档次。

## 1. `podman` 单机档次的职责范围

- 在单台 Linux 主机上由 systemd 监管 Quadlet 容器单元，无需改动宿主机全局 Pigsty/Patroni 软件包。
- 托管本机容器化 PostgreSQL 19（或连接显式指定的外部 PostgreSQL URI）以及本地卷或绑定的 S3 对象存储。
- 在单机故障域内完整支持标准 `supacloud` 项目 CLI 与 `supacloud-admin` HTTP 运维操作。

该档次**不提供**跨主机容器调度、自动跨节点故障转移、分布式存储复制，也不作为第 2 道验收门（Pigsty 多项目 HBA `samerole` 隔离）的替代证据。

## 2. 演进至 `pigsty` 或 `cluster` 档次的前置条件

当业务需要多主机数据库高可用、每项目独立的 `supacloud-postrust@<ref>` 与共享多 Realm `supacloud-ferriskey` systemd 进程隔离，或基于 Kubernetes/OpenShift 的水平 Worker 扩缩容时，应按计划从 `podman` 单机档次迁出。

预约切流窗口前需先备妥目标环境：

1. **合规数据库底座**：通过验收的 Pigsty `v4.7.0` / PostgreSQL 19 集群（已执行 `ensure_pigsty_tenant_hba_rule`），或已开启 `pgvector`、`pgmq` 与逻辑复制的外部高可用 PostgreSQL 19 集群。
2. **持久化对象存储**：所有目标 `data-gateway` 与 `image-gateway` 节点均可访问的共享 S3 兼容存储（或项目级独立 S3 绑定）。
3. **主加密密钥连续性**：导出并安全移交 `SECRETS_ENCRYPTION_KEY`（或 KMS 信封密钥配置），确保 `enc:v2:` HKDF-SHA256 + AAD 租户凭据可在目标控制面无缝解密（任何历史残留 `enc:v1:` 记录会在目标库 `init-db` 期间自动重封装）。

## 3. 停机静默交接步骤

1. **冻结写变更**：开启维护期静默（设置 `SUPACLOUD_CUTOVER_QUIESCED=1` 或网关只读窗口），排空在途 `worker-supervisor` 后台任务与 PGMQ 队列。
2. **逻辑导出元数据库与租户库**：对控制面元数据库及每个 `supa_<ref>` 租户库执行一致性 `pg_dump`（自定义归档格式），导入目标 PostgreSQL 19 集群并核对 Schema 与迁移账本校验和。
3. **同步对象存储与不可变发布产物**：将 Storage 存储桶、不可变 Edge Function 构建包与生效中的 Pages 归档同步至目标存储底座，保持 `.project-release.json` 与 `active-release.json` 摘要一致。
4. **目标控制面与数据面验收**：在目标底座启动 `platformd`、`opsd`、`data-gateway` 与 `worker-supervisor`，对账租户快照，并在切换 DNS 前完成带鉴权的 REST、Auth、Storage、Functions 及跨租户越权拒绝探针核验。
5. **下线原 Quadlet 主机**：将已停止写入的原 Podman 主机快照以只读状态保留至少一个完整业务核验周期，确认无误后再回收本地卷。
