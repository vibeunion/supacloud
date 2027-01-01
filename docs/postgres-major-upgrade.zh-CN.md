# PostgreSQL 19 与 Pigsty v4.7 升级操作单

[English](postgres-major-upgrade.md) | [简体中文](postgres-major-upgrade.zh-CN.md)

SupaCloud 自托管多项目主生产基线锁定 **Pigsty `v4.7.0`** 与 **PostgreSQL 19（`PG_VERSION=19`）**。升级 Pigsty 基础设施软件包与跨大版本升级 PostgreSQL（`18 -> 19`）是两项拥有独立回滚边界的运维事务，严禁混在单次步骤中同时变更。

## 1. 当前基础设施版本锁定

| 组件 | 基线锁定版本 | 适用范围 |
| --- | --- | --- |
| Pigsty 数据库底座 | `v4.7.0` | 宿主机软件源、Patroni/pgBackRest 编排与 `pg_hba_rules` 规则生成 |
| PostgreSQL 主版本 | `19`（`PG_VERSION=19`） | 新装主机默认部署 PostgreSQL 19，预装 `pgvector`、`pgmq` 并启用内置 `pgoutput` 逻辑复制（零 `wal2json` C 插件依赖） |
| 存量 PostgreSQL 18 主机 | 显式两阶段大版本升级 | 先保持 `PG_VERSION=18` 原地将 Pigsty 升级至 `v4.7.0`，验收通过后再执行 `18 -> 19` 跨大版本升级流程 |

## 2. 存量 PostgreSQL 18 主机的两阶段升级铁律

`scripts/upgrade_pigsty.sh` 内置失败关闭守卫：原地升级 Pigsty 软件源期间严禁同时修改 `PG_VERSION`。

1. **阶段 A — 原地对齐 Pigsty `v4.7.0`**：保持 `PG_VERSION=<现网主版本>` 与运行中集群一致，核验 `pgBackRest` 备份新鲜度，升级 Pigsty 软件包并重刷租户 HBA `samerole` 配对规则：

   ```bash
   sudo PG_VERSION=18 bash scripts/upgrade_pigsty.sh --apply
   PIGSTY_PATH="${PIGSTY_PATH:-$HOME/pigsty}" bash -c 'source ./install.sh && ensure_pigsty_tenant_hba_rule'
   ```

2. **阶段 B — PostgreSQL `18 -> 19` 跨大版本升级**：待阶段 A 验收健康并完成新一轮全量备份后，预约独立停机维护窗口执行大版本升级。

## 3. PostgreSQL 跨大版本升级预检与执行（`18 -> 19`）

大版本升级编排器（`supacloud-platformd pg-major-upgrade` 与 `scripts/postgres-major-upgrade-drill.sh`）在触碰数据目录前严格执行前置失败关闭预检：

### 前置预检项

- 确认目标 PostgreSQL 19 二进制及全部已启用扩展（`pgvector`、`pgmq`、`pg_stat_statements`、`uuid-ossp`、`pgcrypto`）均已安装对应的 `19` 版本包。
- 扫描控制面库与全部 `supa_<ref>` 租户库中的复制槽（`pg_replication_slots`）、两阶段预备事务（`pg_prepared_xacts`）、不兼容的 `reg*` / 数据类型列以及磁盘剩余空间水位。
- 核实在静默业务流量前已存在最新通过校验的 `pgBackRest` 全量物理备份（或 `docker/self-host/docker-compose.major-upgrade.yml` 容器快照）。

### 演练与生产窗口执行步骤

```bash
# Run local / containerized 18 -> 19 drill and emit structured evidence JSON
bash scripts/postgres-major-upgrade-drill.sh
```

在生产主机预约停机维护窗口内按序执行：

1. 静默控制面变更（`SUPACLOUD_CUTOVER_QUIESCED=1`）并停止全部租户写入组件（`Postrust`、`FerrisKey`、`data-gateway`、`worker-supervisor`）。
2. 先运行 `pg_upgrade --check` 只读预检，通过后按恢复预案以 `--link` 或拷贝模式执行大版本升级，并运行 `vacuumdb --all --analyze-in-stages` 重建统计信息。
3. 重建 `supacloud-realtime-gateway` 所需的逻辑复制槽，重新执行 `ensure_pigsty_tenant_hba_rule`，拉起数据面服务并归档带日期的升级验收回执。

## 4. 回滚边界

一旦 PostgreSQL 19 启动升级后的集群并开始接受业务写入，若需回退至 PostgreSQL 18，必须从升级前的 `pgBackRest` 物理备份或逻辑快照执行还原；仅替换二进制无法逆转磁盘上已改写的 PG 19 系统目录页。
