# 平台安装与运维手册

[English](platform-operations.md) | [简体中文](platform-operations.zh-CN.md) · [项目概览](../README.zh-CN.md)

本手册说明主产品 Full Platform 的首装引导与日常运维流程。执行前请先阅读[自托管稳定基线](self-hosted-stable-baseline.zh-CN.md)，确认首要支持组合、四道验收门与证据分级。单项目轻量运行请参阅 [SupaCloud 单文件版](../README.zh-CN.md#supacloud-lite)。

## 首要支持组合

首要生产基线为 Ubuntu 24.04 LTS（`amd64`）+ systemd，运行 Pigsty `v4.7.0` / PostgreSQL 19、SupaCloud 受管 Pingap 网关（`crates/pingap-edge`）、纯 Rust 控制与数据平面（`supacloud-platformd`、`supacloud-opsd`、`supacloud-data-gateway`、`supacloud-worker-supervisor`）、共享多 Realm FerrisKey `v0.10.x`（`:3333`）、每租户独立 Postrust `v6.0.0`、Edge Runtime、Web Console 及 VictoriaLogs，全部采用通过 SHA256 与构建来源证明核验的正式发布制品。

单机基线不声明跨节点高可用。第 2–4 道验收门与高可用须以真实主机带日期的验收记录为准，仓库合入代码不等于生产已验收（合码≠上线）。`docker/self-host` 仅启动单租户评估容器栈，不能替代多项目 Pigsty 与多 Realm FerrisKey 隔离验收。

## 安装前准备

先核对 [setup.sh](../setup.sh) 与 [install.sh](../install.sh) 中的宿主机依赖与端口要求，按租户规模、WAL 保留窗口与 VictoriaLogs 日志量规划 CPU、内存与 NVMe/SSD 磁盘，并准备好泛域名/项目 DNS 解析、ACME 证书签发可达性（或自有证书）、运维凭据及异机备份目标。

仓库中的 [config.env](../config.env) 提供默认参数模板，全部守护进程、Stage-2 AOT、网关与 CLI 变量详见[环境变量与运行期配置参考手册](environment-reference.zh-CN.md)；宿主机持久化安装参数保存在 `/etc/supabase/install.env`，控制面根信任锚点独立保存在权限 `0600` 的 `/etc/supabase/management-api.env`，严禁互相覆盖。

## 带验签的引导安装

以 root 执行前应先审阅安装脚本，并直接从官方仓库拉取引导入口：

```bash
curl -fsSL https://raw.githubusercontent.com/vibeunion/supacloud/main/setup.sh | sudo bash
```

若宿主机下载后续 GitHub Release 资产需要经过企业可信镜像代理，可通过环境变量显式传入回退代理，不要用第三方代理包裹根引导脚本 URL：

```bash
curl -fsSL https://raw.githubusercontent.com/vibeunion/supacloud/main/setup.sh \
  | sudo env SUPACLOUD_GITHUB_PROXY=https://your-trusted-proxy.example bash
```

任何网络下载的 Release 资产均须通过 SHA256 与 SLSA/Ed25519 来源验签，下载代理不能替代签名校验。无公网出口的内网服务器请按[内网离线安装与升级手册](offline-airgap-delivery.zh-CN.md)执行。

### 源码与开发环境本地构建安装

Git 源码检出不包含预编译发布产物。启用本地产物模式前，须完整构建 `crates/` Rust 工作区、Pingap 边缘网关（`scripts/build_supacloud_edge_gateway.sh`）、Edge Runtime 与 Web Console 并通过对应自检：

```bash
sudo env SUPACLOUD_SETUP_ARTIFACT_MODE=local \
  bash install.sh --ip 203.0.113.10 --domain api.example.com --s3 juicefs
```

上方 IP 与域名仅为占位符。生产环境应始终部署经校验的正式 Release 制品，而非临时源码构建产物。

## CLI 连接与 AI Skill 安装

项目 CLI（`supacloud`）通过 `SUPABASE_URL`（或 `SUPACLOUD_API_URL`）配合 `SUPABASE_SERVICE_ROLE_KEY`（或 `SUPACLOUD_API_TOKEN`）鉴权，按显式 `--env <name>`（`.env.supacloud.<name>`）、`supacloud.json` 或本地 `auth_store` 凭据解析（不再隐式自动加载工作区裸 `.env`）。严禁将密钥提交至代码库或打入前端包。

```bash
supacloud status
supacloud project get
supacloud project logs --log_type database
```

npm 包默认通过 Node.js 启动；如需显式指定 Bun 运行时：

```bash
bunx --bun --package @supacloud/cli supacloud status
```

AI 编程助手可先预览再安装随包内置的 SupaCloud CLI 与 Vibecoding Skill：

```bash
supacloud ai install_skill --dry_run
supacloud ai install_skill                  # Codex default
supacloud ai install_skill --target claude  # or agents/project
```

按[统一 CLI 与 MCP 参考手册](cli-guide.zh-CN.md)配好管理员凭据后，通过 `supacloud-admin` 执行平台与主机治理：

```bash
npx @supacloud/admin status
npx @supacloud/admin ssh ping
```

`supacloud` 严格限定在单项目边界内；主机升级、全局设置、备份恢复、SSH 诊断与平台级租户生命周期归属 `supacloud-admin`。`supacloudctl` 为本地可选统一分发入口。

## 四层运维平面与免 SSH 边界

日常业务交付、运行期治理、自治自愈与带外灾难恢复划分为四个平面，使常规变更彻底脱离宿主机 SSH：

| 运维场景 | 归属平面 | 标准入口与执行机制 | 是否需要 SSH |
| :--- | :--- | :--- | :--- |
| 应用代码、云函数、定时任务、数据库迁移、前端 Pages 发布 | **Project Key** | `supacloud ship preflight/deploy`、`supacloud deploy`（由 `supacloud-opsd` Release Saga 编排） | 不需要 |
| 项目 Secret、OAuth 2.1 客户端、声明式存储桶、项目级 S3 绑定 | **Project / Admin Key** | `supacloud secrets`、`auth oauth-clients`、`storage config_*` | 不需要 |
| 租户引导、项目网关限流档位、CIDR 白名单、自定义域名路由 | **Admin Key** | `supacloud-admin project bootstrap`、`gateway config/upsert_route`、`platform update_network` | 不需要 |
| 全局 API 读写限流阈值、默认日志级别、CORS、保留水位线 | **Admin Key** | `supacloud-admin platform set_settings / effective_settings`（加密落库并热生效） | 不需要 |
| 共享服务（`edge_runtime`、Pingap、数据面单元）受控重启与日志检索 | **Admin Key + 进程自愈** | `supacloud-admin platform service_control`、`platform logs` | 不需要 |
| PostgreSQL 物理/逻辑备份触发、逻辑恢复、Patroni 主从切换与重载 | **自治运维 + Admin Key** | `supacloud-admin platform create_backup / db_switchover / db_reload` | 不需要 |
| 常规正式发布版升级与事务进度轮询 | **Admin Key + 升级守护** | `supacloud-admin platform upgrade_trigger / upgrade_inspect`（独立临时 systemd 单元执行） | 不需要（SSH 仅作兜底） |
| 按需 TLS 续期、历史发布包与运行日志磁盘水位回收、进程崩溃拉起 | **自治运维** | Pingap On-Demand TLS、Lego 到期前 30 天续签、`opsd` 自动备份与版本保留 GC（`platform gc_plan/gc_apply`） | 不需要 |
| 空机首次引导安装、根信任锚点（`DATABASE_URL`/`MASTER_TOKEN`/KMS 根密钥）轮换、控制面或元数据库彻底失联 PITR | **带外应急 SSH** | `cloud-init` / `supacloud-admin ssh install`、宿主机 `0600` `/etc/supabase/management-api.env`、带外 `pgBackRest` 物理恢复 | **需要** |

`/etc/supabase/management-api.env` 仅存放启动期根信任锚点（`DATABASE_URL`、`MASTER_TOKEN`、`SECRETS_ENCRYPTION_KEY`、`SUPAOAUTH_BFF_SIGNING_SECRET`、`SUPACLOUD_KMS_*`），禁止经由 HTTP `/v1/platform/settings` 覆写以防控制面自锁；其余动态运行参数均通过 Admin Key 热更新：

```bash
npx @supacloud/admin platform effective_settings
npx @supacloud/admin platform set_settings \
  --setting_key management_api_write_rate_limit_max \
  --setting_value 240
npx @supacloud/admin platform logs --unit edge_runtime --limit 100
npx @supacloud/admin platform service_control --service edge_runtime --service_action restart
npx @supacloud/admin platform gc_plan
```

## 生产有状态升级

升级前先核对 [PostgreSQL 19 与 Pigsty 升级操作单](postgres-major-upgrade.md)及[兼容性与自动退役策略](compatibility-and-deprecation-policy.md)，选定精确的**已正式发布**平台版本（`management-api-v*` / `platformd`）与 Edge Runtime 版本：

```bash
: "${MANAGEMENT_VERSION:?Choose an exact published Management version}"
: "${EDGE_RUNTIME_VERSION:?Choose an exact published Edge Runtime version}"
npx @supacloud/admin ssh upgrade \
  --version "$MANAGEMENT_VERSION" \
  --edge_runtime_version "$EDGE_RUNTIME_VERSION" \
  --artifact_transport local \
  --github_proxy direct
```

`--artifact_transport local` 会在运维工作站下载精确 Release，核验 `SUPACLOUD-RELEASE.json`、SHA256、文件体积、源码提交与 CPU 架构后通过 SFTP 上传至原子暂存目录；服务器以 root 权限离线复验摘要，并在独立命名的临时 systemd 单元内直接启动**目标版本** `supacloud-platformd` 执行升级事务。控制面、Web Console 与 Edge Runtime 协同升级要求持久化 `EDGE_RUNTIME_MODE=external`；Pingap 与 FerrisKey 保持独立升级周期。

若宿主机具备受控公网出口且仅需升级控制面与 Web Console，可使用 `remote` 传输并省略 `--edge_runtime_version`：

```bash
: "${MANAGEMENT_VERSION:?Choose an exact published Management version}"
npx @supacloud/admin ssh upgrade \
  --version "$MANAGEMENT_VERSION" \
  --artifact_transport remote
```

### 升级观察超时与回滚边界

所有升级入口共用主机级非阻塞互斥锁并写入原子阶段状态，`supacloud-admin` 通过短连接轮询最长 30 分钟。**观察超时不会终止后台临时 systemd 单元，也不代表升级失败。** 重试或清理暂存目录前，务必先核查输出中的 unit 名称、当前 stage、status 文件与 journal 日志。二进制回滚仅恢复服务程序与控制台静态资产，不会回退已执行的数据库迁移。

## 数据面路由、备份恢复与可观测性

- **Stage-2 应用二进制派生缓存**：当应用配置 `delivery_tier`（`native-aot`，或在 Bun >= `1.5.0` 上针对带有 `bundle/index.aot.ts` 且已核验 `pureAotCompatible` 产物自动晋升的 `auto`）时，`supacloud-opsd` 在清空环境变量（`env_clear()`）的临时隔离沙箱中调用 `/opt/supacloud/bun/<version>/bun`（60 秒超时、256 MiB 体积上限）以 `--compile --aot --no-compile-runtime` 派生共享运行时 `.aot` 产物（通过 `bun --aot-program-file` 启动），并以 `0400` 权限落盘至内容寻址缓存 `/var/supacloud/application-derived-cache`，在 `platform gc_apply` 期间自动回收未引用历史制品（见[双模式 PublishAot 治理规范](architecture/tiered-aot-governance.zh-CN.md)）。
- **单轨纯 Rust 数据面**：Pingap 将 REST/GraphQL 直连每租户 Postrust（`:310x`），Auth 路由至共享多 Realm FerrisKey（`:3333`）与 `auth-broker`，Realtime WebSocket 路由至纯 Rust `pgoutput` `supacloud-realtime-gateway`（`:4000`，详见 [Edge Runtime 手册](edge-runtime-guide.zh-CN.md#realtime-gateway-model)），并将 `/functions/v1*` 与 `/storage/v1*` 直接交由 `supacloud-data-gateway`（`127.0.0.1:9112`）与 `supacloud-worker-supervisor`（`127.0.0.1:9114`）承载。
- **私有缓存与队列隔离**：`pgredis` 缓存与限流数据面内聚于 `supacloud-data-gateway`（见[私有缓存数据面手册](pgredis-runtime.md)），Edge Worker 仅注入短期请求作用域能力而不接触数据库凭据；PGMQ 为唯一平台队列。
- **项目级 S3 零回退**：绑定外部 S3 的项目严格按 `projectRef` 隔离路由，后端故障直接报错，绝不静默回退共享存储（见[存储与 Candle 媒体服务手册](image-service-imgproxy-compatibility.zh-CN.md)）。
- **备份演练与 SLO 监控**：将 `supacloud-opsd` 定时平台自动备份与 Pigsty `pgBackRest` 物理备份清册核验、异机恢复演练配合使用；VictoriaLogs 日志采集、Prometheus 指标与线上告警排查详见[可观测性手册](observability.md)与 [SLO 告警处置单](request-task-tracing.md)。
