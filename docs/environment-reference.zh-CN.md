# 环境变量、运行期路径与端口权威参考手册

[English](environment-reference.md) | [简体中文](environment-reference.zh-CN.md)

本手册系统归档 SupaCloud 引导安装脚本（`setup.sh` / `install.sh` / `switch.sh`）、纯 Rust 控制与数据平面（`crates/*`）、单文件版运行时（`crates/standalone`）以及 TypeScript 研发与编译器工具链（`packages/*`）的全部配置文件、保留端口、宿主机目录布局与核心环境变量。

首装默认参数模板请参阅仓库根目录 [config.env](../config.env) 与 [supacloud.yml.example](supacloud.yml.example)。

## 1. 宿主机配置文件与落盘目录布局

| 路径 | 权限与属主 | 用途与变更边界 |
| --- | --- | --- |
| `config.env`（仓内模板）-> `/etc/supabase/install.env` | `0600` `root:root` | 首装持久化参数（域名、部署档次、Pigsty/PG 版本、存储驱动、VictoriaLogs、pgBackRest）。严禁与 `management-api.env` 互相覆盖 |
| `/etc/supabase/management-api.env` | `0600` `root:root` | 控制面不可变根信任锚点（`DATABASE_URL`、`MASTER_TOKEN`、`SECRETS_ENCRYPTION_KEY`、`SUPAOAUTH_BFF_SIGNING_SECRET`、`SUPACLOUD_KMS_*`）。禁止经由 HTTP `/v1/platform/settings` 修改；运行期密文强制使用 `enc:v2:` HKDF-SHA256 + 表/列/行 AAD（`init-db` 自动重加密历史 `enc:v1:`） |
| `/opt/supacloud/bun/<version>/bun` | `0755` `root:root` | 由 root 态 `supacloud-opsd` 锁定的宿主机 Bun 编译器二进制，专用于隔离沙箱 Stage-2 Native AOT 派生 |
| `/var/supacloud/application-derived-cache` | `0700` `root:root`（条目 `0400`） | Stage-2 共享运行时 `.aot` 产物的内容寻址缓存目录（`STAGE2_CACHE_SCHEMA_V2`，60 秒编译超时、256 MiB 上限，`platform gc_apply` 自动清理未引用代际） |
| `/var/lib/supacloud/backups/platform` | `0700` `root:root` | `supacloud-opsd` 定时控制面 `pg_dump`、激活态云函数产物与租户运行配置滚动备份目录 |
| `/var/lib/supacloud/victorialogs` | 服务账户 | VictoriaLogs 独立日志持久化目录（默认保留 `7d`；永不安装旧版 Logflare） |
| `<project>/.env.supacloud.<env>` 与 `.supacloud/` | `0700` 当前用户 | 显式命名的 CLI 环境配置档案（裸 `.env` 绝不隐式自动加载，可通过 `supacloud env migrate --include_dotenv` 导入）及本地 Standalone 状态目录（`ai-digest.md`、`db-governance.lock.json`） |

## 2. 平台保留端口与 systemd 服务单元

端口 `9110`、`9112` 与 `9114` 在 `RESERVED_PLATFORM_PORTS` 中硬性保留，且 `supacloud-opsd`、`supacloud-data-gateway` 与 `supacloud-worker-supervisor` 运行在独立 systemd cgroup 中（不设置 `PartOf=supacloud.service` 或 `BindsTo=supacloud.service`）：

| 端口 / 范围 | 守护进程 / systemd 单元 | 协议与核心职责 |
| --- | --- | --- |
| `:80` / `:443`（含 Admin `:2019`） | `supacloud-edge-gateway`（`crates/pingap-edge`） | 公网 HTTP/TLS 入口、按需 TLS 签发、每项目分级限流、`zstd`/`gzip` 压缩与前端 Pages `file_server`（内部传播 `x-supacloud-project-ref`，入口剥离伪造 `x-project-ref`） |
| `:8080` / `:9090` | `supacloud.service`（`supacloud-platformd`） | 多租户控制面 BFF（`control-bff`，支持最大 `600 MiB` 多文件函数包部署）、Web Console（`studio-host`）、协作者 RBAC 与 Streamable HTTP 远端运维 MCP |
| `127.0.0.1:9110` | `supacloud-opsd.service`（`crates/opsd`） | 统一 Release Saga v2、`project_mutations` 围栏租约、Stage-2 `.aot` 沙箱派生、Postrust 三级重载、逆拓扑自动 CAS 回滚与定时备份 |
| `127.0.0.1:9112` | `supacloud-data-gateway.service`（`crates/data-gateway`） | `/functions/v1*`、`/storage/v1*`、`/ai/v1*`、`pgredis` 零拷贝缓存与限流、分布式锁、四态幂等屏障、SSE 实时日志流与免 SSH `dev-sessions` |
| `127.0.0.1:9114` | `supacloud-worker-supervisor.service`（`crates/worker-supervisor`） | Worker 生命周期与隔离、`compat_epoch >= 2` 准入、`project_tasks` 异步函数与 DLQ、Cron/单次定时调度及 `v1=` HMAC-SHA256 Webhook Outbox 投递 |
| `127.0.0.1:9005` | `supacloud-edge-runtime.service`（`@supacloud/edge-runtime`） | 外部独立托管的 `/proc/self/fd` 认证零 `eval` Bun Worker 线程池（`EDGE_RUNTIME_MODE=external`） |
| `:4000` | `supacloud-realtime-gateway`（`crates/realtime-gateway`） | 纯 Rust Realtime WebSocket 网关（内置 `pgoutput` `CopyBoth` 流式逻辑复制、`table_invalidated` 失效广播、Shapes、CRDT、Presence、`realtime.messages` RLS） |
| `:9012` & `6600-6699` | `supacloud-jit-gateway`（`crates/jit-gateway`） | 控制端口（`:9012`）与按 CIDR 白名单授权的临时数据库连接代理端口池（`6600-6699`） |
| `:310x` / `:3333` | `supacloud-postrust@<ref>` / `supacloud-ferriskey` | 每项目独立隔离的 Postrust `v6.0.0` REST/GraphQL（`:310x`）与共享零分叉多 Realm FerrisKey `v0.10.x` OIDC 认证服务（`:3333`） |

## 3. 引导安装、离线验签与升级变量（`setup.sh`、`install.sh`、`crates/installer`、`crates/ops-tooling`）

| 环境变量 | 默认值 / 可选值 | 含义说明 |
| --- | --- | --- |
| `SUPACLOUD_DEPLOYMENT_PROFILE` | `podman`（新装默认）\| `pigsty` \| `solo` \| `external` | 选择宿主机部署形态；`external` 必须显式配合 `SUPACLOUD_DATABASE_URL` |
| `SUPACLOUD_DATABASE_URL` | 未设置 | `SUPACLOUD_DEPLOYMENT_PROFILE=external` 时绑定的外部 PostgreSQL 连接串 |
| `SUPACLOUD_SETUP_ARTIFACT_MODE` | `release` \| `local` | `release` 强制核验 SHA-256 与 Sigstore/Ed25519 来源证明；`local` 仅限开发机使用本地预编译产物 |
| `SUPACLOUD_GITHUB_PROXY` | 直连 GitHub | 后续 Release 资产下载回退代理（不包裹根引导脚本 URL，也不跳过 SHA-256 与签名校验） |
| `SUPACLOUD_ATTESTATION_TRUSTED_ROOT` / `SUPACLOUD_ATTESTATION_SIGNER_WORKFLOW` | 官方 Sigstore 信任根与工作流 | 企业私有发布流水线的自定义 Sigstore 信任根与签名工作流标识覆写 |
| `SUPACLOUD_ALLOW_UNVERIFIED_RELEASE` | `false` | 仅限隔离测试环境的应急跳过验签开关；预发与生产环境必须保持 `false` |
| `INTERNAL_IP` / `SUPABASE_PUBLIC_DOMAIN` / `SUPABASE_STUDIO_DOMAIN` | 自动探测 / `api.<ip>.nip.io` / `studio.<base>` | 宿主机内网 IP、全局 API 入口域名与 Web Console 域名 |
| `PG_VERSION` / `PIGSTY_VERSION` | `19` / `v4.7.0` | 锁定的 PostgreSQL 大版本（`15`–`19`）与 Pigsty 基线版本 |
| `S3_STORAGE_TYPE` / `JUICEFS_BACKEND` / `STORAGE_MAX_SIZE_MB` | `juicefs` / `postgres` / `1024` | 平台默认对象存储驱动及单对象上传体积上限（`1024` MiB = `1 GiB`） |
| `SUPACLOUD_POSTGRES_MAJOR_UPGRADE_PROVIDER_EXECUTOR` / `..._EVIDENCE_FILE` | 空（默认阻断） | PostgreSQL 跨大版本升级所需的部署专属执行器与实测证据回执文件 |

## 4. 控制平面、自治运维与 Stage-2 AOT 变量（`platformd`、`control-bff`、`opsd`）

| 环境变量 | 默认值 / 可选值 | 含义说明 |
| --- | --- | --- |
| `DATABASE_URL` / `MASTER_TOKEN` / `SECRETS_ENCRYPTION_KEY` | 安装期自动生成（`0600` `management-api.env`） | 控制面元数据库连接串、根管理员令牌与 `enc:v2:` HKDF-SHA256 租户主加密密钥 |
| `SUPACLOUD_API_BIND` / `SUPACLOUD_API_HOST` / `SUPACLOUD_API_PORT` / `SUPACLOUD_API_EXTERNAL_URL` | `:8080` / `:9090` | `studio-host` / `control-bff` 监听地址、端口与对外公开基准 URL |
| `SUPACLOUD_BASE_DOMAIN` | 由 `SUPABASE_PUBLIC_DOMAIN` 推导 | 用于推导每租户 API 与前端 Pages 子域名的根域名 |
| `SUPACLOUD_AUTH_RUNTIME_MODE` / `SUPACLOUD_AUTH_RUNTIME_OWNER_REF` / `SUPACLOUD_AUTH_ISSUER` | `local` \| `shared`（SupAuth） | 选择每项目独立 FerrisKey OIDC Realm（`local`，`/realms/{ref}`）或接入外部非对称 ES256/RS256 JWKS 统一认证中心（`SupAuth`） |
| `SUPACLOUD_APPLICATION_RUNTIME_PORT_RANGE` | 内部回环端口段 | `control-bff` 为托管编译态应用实例分配的本机监听端口池 |
| `SUPACLOUD_BUN_EXECUTABLE` / `SUPACLOUD_ALLOW_STAGE2_BUN_OVERRIDE` | `/opt/supacloud/bun/<ver>/bun` / `false` | 仅限非 root 本地测试套件覆写 Stage-2 派生所用的 Bun 可执行文件路径 |
| `SUPACLOUD_AUTOBACKUP_ENABLED` / `SUPACLOUD_AUTOBACKUP_DIR` / `SUPACLOUD_AUTOBACKUP_INTERVAL_SECS` | `true` / `/var/lib/supacloud/backups/platform` / `21600` | `supacloud-opsd` 定时平台备份开关、落盘目录与周期（默认每 6 小时） |
| `SUPACLOUD_AUTOBACKUP_KEEP_RECENT` / `..._HOURLY_HOURS` / `..._DAILY_DAYS` / `..._WEEKLY_WEEKS` / `..._MONTHLY_MONTHS` | `4` / `48` / `14` / `8` / `6` | `opsd` 自动维护的多级滚动备份保留窗口 |
| `SUPACLOUD_PGBACKREST_CONFIG` / `SUPACLOUD_PGBACKREST_STANZA` / `SUPACLOUD_PITR_ENABLED` | `/etc/supabase/pgbackrest.conf` / `db-main` / `false` | `pgBackRest` 物理备份配置与按时间点恢复（PITR）开关 |
| `SUPACLOUD_ALERT_WEBHOOK_URL` / `SUPACLOUD_METRICS_TOKEN` | 空 | `opsd` 健康/看门狗告警外发 Webhook 及保护 `/metrics` 指标采集端点的可选 Bearer 令牌 |
| `SUPACLOUD_CUTOVER_QUIESCED` | `0` \| `1` | 停机切流窗口写操作围栏（置 `1` 时拒绝控制面变更请求） |

## 5. 数据平面、Edge Runtime、媒体服务与可观测性变量

| 环境变量 | 默认值 / 可选值 | 含义说明 |
| --- | --- | --- |
| `DATA_GATEWAY_PORT` | `9112` | `supacloud-data-gateway` 本机监听端口（统一承载云函数、存储、AI、`pgredis`、分布式锁与 SSE） |
| `SUPACLOUD_RATE_LIMIT_{PASSWORD,SIGNUP,REFRESH,API}_PER_MINUTE` | `10` / `5` / `120` / `100` | Pingap 按项目、请求类别与直连客户端 IP 隔离的默认每分钟限流阈值 |
| `EDGE_RUNTIME_MODE` / `EDGE_RUNTIME_MIN_COMPAT_EPOCH` / `SUPACLOUD_EDGE_FUNCTION_VERSION_RETENTION` | `external` / `2`（硬下限 `>= 2`） / `20` | 外部独立 systemd 托管模式、兼容纪元下限（Epoch 1 已退役）及单函数历史版本保留数 |
| `SUPACLOUD_EDGE_TRUSTED_EGRESS_ORIGINS` | 空 | 允许豁免每项目私网 CIDR SSRF 拦截的逗号分隔可信出站域名白名单 |
| `SUPACLOUD_EDGE_TLS_CA_FILE` / `SUPACLOUD_EDGE_TLS_CA` / `SUPACLOUD_EDGE_TLS_INSECURE_SKIP_VERIFY` | 空 / 空 / `false` | Edge Worker 出站 HTTPS `fetch()` 的自定义 CA 证书路径或内联 PEM（`INSECURE_SKIP_VERIFY` 仅作最后兼容手段） |
| `SUPACLOUD_REALTIME_ENGINE` / `REALTIME_PORT` | `rust` / `4000` | 纯 Rust `pgoutput` Realtime 引擎与端口（`container` Elixir 回退通道已退役，无任何 `LISTEN/NOTIFY` 静默降级） |
| `PG_HOST` / `PG_PORT` / `PG_DIRECT_HOST` / `PG_DIRECT_PORT` | `localhost` / `6432` / `$PG_HOST` / `5432` | 租户 PostgreSQL 池化与直连端点；当直连地址与池化 DSN 不同时，Postrust 通过直连端点渲染 `PGRST_DB_DIRECT_URI` 以承载 `LISTEN/NOTIFY` 订阅 |
| `SUPACLOUD_ASYNC_SCHEDULER_ENGINE` | `rust` | `supacloud-worker-supervisor` 异步任务与定时调度执行引擎 |
| `IMGPROXY_KEY` / `IMGPROXY_SALT` / `IMGPROXY_ALLOWED_SOURCES` / `SUPACLOUD_IMAGE_WATERMARK_ALLOWED_ORIGINS` | 空（严格白名单） | `supacloud-image-gateway` URL HMAC 签名密钥、源图白名单与远程水印源域名白名单 |
| `JIT_DATABASE_GATEWAY_PUBLIC_HOST` / `..._PORT_RANGE` / `..._CONTROL_PORT` | `INTERNAL_IP` / `6600-6699` / `9012` | `supacloud-jit-gateway` 公网可达地址、CIDR 受限临时 TCP 端口池与控制端口 |
| `SUPACLOUD_LOGS_ENABLED` / `VICTORIALOGS_VERSION` / `VICTORIALOGS_DATA_DIR` / `VICTORIALOGS_RETENTION` | `true` / `v1.52.0` / `/var/lib/supacloud/victorialogs` / `7d` | VictoriaLogs 日志采集开关、锁定版本、存储路径与保留时长 |

## 6. 单文件版、默认纯 Rust CLI、静态编译器与应用运行期变量

| 环境变量 | 归属组件 | 含义说明 |
| --- | --- | --- |
| `SUPACLOUD_API_URL` / `SUPABASE_URL` | `supacloud` CLI 与客户端 SDK | 目标项目 API 或控制面访问地址 |
| `SUPACLOUD_API_TOKEN` / `SUPACLOUD_ACCESS_TOKEN` / `SUPABASE_SERVICE_ROLE_KEY` | `supacloud` CLI | 项目或协作者鉴权令牌（严禁提交入库或打入浏览器前端包） |
| `SUPACLOUD_FORCE_LEGACY` / `SUPACLOUD_PREFER_NATIVE_{CLI,ADMIN,UMBRELLA}` | `supacloud`、`supacloud-admin`、`supacloudctl` | 默认优先执行纯 Rust 原生二进制（`true`）；设 `SUPACLOUD_FORCE_LEGACY=true`（或 `PREFER_NATIVE_*=false`）可显式回退旧版 TS CLI |
| `SUPACLOUD_READ_ONLY` / `SUPACLOUD_ADMIN_HOME` / `SUPACLOUD_ADMIN_NATIVE_BIN` | `supacloud-admin` | 运维只读保护锁、本地凭据目录及原生二进制路径覆写 |
| `SUPACLOUD_AUTH_MODE` / `SUPACLOUD_AUTH_UPSTREAM_URL` | `supacloud-standalone` | 单文件版选择内置回环 OAuth 2.1/OIDC `dev_auth` 或委托外部上游 FerrisKey/SupAuth |
| `SUPACLOUD_STARTER_POSTGRES_BIN` | `crates/standalone` 与集成测试 | 开发机本地 PostgreSQL `bin/` 目录显式路径（含 `initdb`、`postgres`） |
| `SUPACLOUD_OFFLINE` | `supacloud-compiler`（`1` / `true`） | 将 `databaseGovernance.mode: "enforce"` 降级为无需数据库凭据的纯离线 SQL/契约校验（等价于 `check --offline`） |
| `SUPACLOUD_ASPECT_LOG` | `@supacloud/app` | 本地开发或测试期间输出静态切面管线（`aspectPipeline`）结构化执行日志 |
| `SUPACLOUD_AUTO_UPDATE` | `supacloud`（`supacloudctl`） | 控制本地 CLI 自动版本检查（CI 环境可设 `false` 或 `0` 关闭） |
| `DATABASE_URL` 或 `DATABASE_SOCKET_PATH` + `DATABASE_NAME` + `DATABASE_USER`（`DATABASE_PREPARE`） | `@supacloud/db/bun`（`createBunSqlHost`） | 业务应用运行期 PostgreSQL 连接输入（PgBouncer 事务池环境可设 `DATABASE_PREPARE=false`） |
| `HOST` / `PORT` / `SHUTDOWN_TIMEOUT_MS` | `@supacloud/host` 与编译交付入口 | HTTP 监听地址（默认 `127.0.0.1`）、端口（默认 `3000`，`0` 为随机测试端口）及优雅停机排空时限（默认 `10000` ms，范围 `1`–`300000` ms） |
