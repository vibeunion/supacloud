# 自托管稳定基线

[English](self-hosted-stable-baseline.md) | [简体中文](self-hosted-stable-baseline.zh-CN.md)

> 状态：产品边界与发布验收契约
>
> 更新时间：2027-01-01

本文界定 SupaCloud 的主产品定位与四道发布验收门：

> **SupaCloud 是一个可长期维护的自托管多项目应用平台。**

团队在自有基础设施上，通过纯 Rust 控制与数据平面（`platformd`、`opsd`、`data-gateway`、`worker-supervisor`）、Web Console、运维 CLI（`supacloud-admin`）、项目 CLI（`supacloud`）、Release Saga 原子交付、VictoriaLogs/Prometheus 可观测性、受控升级事务和灾备恢复流程，统一运营多个相互隔离的 Supabase 兼容项目。

TypeScript 应用工程框架（`@supacloud/app`、`@supacloud/compiler`、`@supacloud/host`）、ZModel/ZenStack 数据库治理与 AI Vibecoding 工具链属于可选的应用开发加速层；仅使用 `@supabase/supabase-js` 的标准项目无需引入 `@supacloud/app` 即可在平台上完整运行。

## 产品层级

| 层级 | 产品职责 | 完整平台使用要求 |
| --- | --- | --- |
| Full Platform | 主产品：多项目控制面、数据网关、运行时隔离、原子发布、运维、升级与恢复 | 多项目平台运营必需 |
| Admin CLI、Web Console 与项目 CLI | 标准运维与研发操作入口 | 必需，确保日常运营不依赖宿主机源码或常规 SSH |
| 应用框架、编译器、SDK 与 AI 工具 | 可选的编译期架构治理、静态 AOT 代码生成与强类型契约 | 非必需 |
| SupaCloud 单文件版（`crates/standalone`） | 单二进制单项目本地优先运行时（Unix Socket PostgreSQL + 内嵌 `SCR1` Worker） | 独立有边界产品，不作为完整平台生产就绪的证明 |

## 首要支持组合

| 维度 | 基线定义 |
| --- | --- |
| 宿主机 | 基于 systemd 的 Linux |
| 首要操作系统验收目标 | Ubuntu 24.04 LTS |
| 首要架构验收目标 | `amd64` |
| 数据库底座 | Pigsty `v4.7.0`、PostgreSQL 19（`PG_VERSION=19`） |
| 边缘网关 | SupaCloud 托管的 Pingap 服务（`crates/pingap-edge`），默认启用安全 `zstd`/`gzip` 压缩与静态资源缓存头策略 |
| 控制面与数据面 | 静态 musl Rust 守护进程（`supacloud-platformd`、`supacloud-opsd`、`supacloud-data-gateway`、`supacloud-worker-supervisor`）、共享多 Realm FerrisKey `v0.10.x`（`:3333`，支持从存量 GoTrue `v2.200.0` 零改密平迁）、每租户 Postrust `v6.0.0`、纯 Rust `pgoutput` `realtime-gateway`、Rust `image-gateway`、Edge Runtime、Web Console 与 VictoriaLogs |
| 对象存储 | 默认采用 PostgreSQL 元数据的 JuiceFS；或按项目显式绑定外部 S3 兼容后端 |
| 制品信任模式 | 已发布且通过 SHA256 与构建来源证明 / Ed25519 验签的 Release 制品 |
| 高可用声明 | 单机基线不声明高可用 |

其他 Linux 发行版、`arm64` 架构、Podman 单机档次（`podman`）与单文件版均按[部署档次选型指南](deployment-profiles.zh-CN.md)各自独立验收，不自动继承 Pigsty 主基线结论。控制面、Web Console 与 Edge Runtime 的协同升级事务要求持久化 `EDGE_RUNTIME_MODE=external`；Pingap 与 FerrisKey 保持独立升级面。

## 支持矩阵

| 范围 | 状态 | 边界与证据要求 |
| --- | --- | --- |
| 原生单机 Full Platform | 稳定基线目标 | Ubuntu 24.04 LTS、`amd64`、systemd、Pigsty `v4.7.0` / PostgreSQL 19、Pingap、Rust 控制与数据面及已验签制品；声明生产验收前须具备实机带日期的第 2–4 道验收门记录 |
| SupaCloud 单文件版（`crates/standalone`） | 独立有边界产品 | 单进程单项目运行时，具备独立协议兼容测试，但不能替代多项目平台验收 |
| Podman 单机与其他 OS / `arm64` 路径 | 特定部署支持／独立验收 | 遵循[部署档次选型指南](deployment-profiles.zh-CN.md)与 [Podman 单机及集群交接](podman-cluster-migration.zh-CN.md) |
| 内网完整离线包（Air-Gap） | 受支持交付形态 | Ed25519 签名的 `linux-amd64` / `linux-arm64` `.run` 与 `.tar.xz` 完整离线包，见[内网离线安装与升级手册](offline-airgap-delivery.zh-CN.md) |
| 项目级外部 S3 存储 | 特定部署支持／独立验收 | 单项目独立 S3 绑定且故障绝不回退至共享存储，见[存储与 Candle 媒体服务手册](image-service-imgproxy-compatibility.zh-CN.md) |
| 控制面重启期间的数据面独立存活 | 独立 systemd cgroup | `supacloud-data-gateway`（`:9112`）、`supacloud-worker-supervisor`（`:9114`）、Postrust 与 FerrisKey（`:3333`）不绑定 `PartOf=supacloud.service`，基于签名快照继续处理活跃租户流量；不构成跨机高可用承诺 |
| 跨节点高可用、多活调度与多地域容灾 | 单机基线范围外 | 需独立的 Patroni 故障切换、容量压测与跨区恢复证据 |
| 应用框架、编译器、SDK 与 AI 工具 | 可选开发加速层 | 提升业务模块化与静态契约质量，不作为运营平台项目的前置条件 |

## 平台职责边界

### 控制面（`platformd` 与 `opsd`）

`supacloud-platformd`（内聚 `control-bff`、`studio-host`、`meta-db`）与 `supacloud-opsd`（`:9110`）负责租户身份、加密凭据库、组织协作者 RBAC、Pingap 路由下发、Release Saga v2 统一发布编排（`supacloud.release-control.v2`）、自动备份清册与运维诊断。

所有变更操作遵循六步闭环：

1. 校验调用方授权与前置不变量；
2. 持久化操作意图并获取单调递增的 `project_mutations` 互斥租约（fencing lease）；
3. 仅执行幂等或可前向收敛的步骤；
4. 读回真实资源状态（含三级 Postrust Schema 重载门禁）；
5. 遇到响应丢失或观察超时，先按原变更 ID 对账，禁止盲目新建重复变更；
6. 明确落盘成功、逆拓扑自动 CAS 回滚或需人工介入的最终结论。

### 数据面（`data-gateway`、`worker-supervisor`、Postrust、FerrisKey、Realtime）

Pingap 将已认证 REST 与只读 GraphQL 直接路由至每项目 Postrust（`:310x`），Auth 流量（`/auth/v1/*` 与 `/realms/{ref}/*`）路由至共享多 Realm FerrisKey（`:3333`）及 `auth-broker`，Realtime WebSocket 路由至纯 Rust `pgoutput` `supacloud-realtime-gateway`（`:4000`），并将 `/functions/v1*` 与 `/storage/v1*` 直接交由 `supacloud-data-gateway`（`127.0.0.1:9112`）处理。`data-gateway` 基于无锁签名租户快照校验 JWT 与不透明 `sb_*` API Key，内聚私有 `pgredis` 零拷贝 L1 + `LISTEN/NOTIFY` 缓存与四类限流器，提供分布式锁与四态幂等屏障，并在不经过控制面 HTTP 监听器的前提下完成同步函数转发与 PGMQ 异步任务准入。

### 静态交付与网关缓存边界

受管 Pingap 网关在路由契约允许的接口上启用 `zstd`/`gzip` 协商压缩；前端 Pages 静态产物直接由 Pingap `file_server` 配合预构建 `br`/`zstd`/`gzip` 与 `.avif`/`.webp` sidecar（`Vary: Accept`）及内核 Page Cache 提供服务，不挂载额外的网关磁盘缓存插件。HTML（`no-cache`）、缺失资源 `404`（`no-cache`）、发布指针（`no-store`）及带鉴权响应保持重验证或不缓存。

## 发布术语定义

| 术语 | 工程定义 |
| --- | --- |
| 平台发布（Platform Release） | `platformd`、`opsd`、`data-gateway`、`worker-supervisor`、Web Console、Edge Runtime、配置契约及受支持组件固定版本的已验证组合 |
| 项目应用发布（Project Release） | 由 `opsd` 原子编排的不可变项目产物集合（云函数、前端 Pages 归档、定时调度与正向迁移清册） |
| 基础设施升级（Infrastructure Upgrade） | Pigsty、PostgreSQL、Pingap、FerrisKey、Realtime、存储或宿主 OS 的独立变更面及各自回滚边界 |
| 恢复回执（Restore Receipt） | 独立快照在洁净环境完成数据库、对象、加密密钥、路由、函数与跨租户隔离核验的带日期记录，含实测 RPO/RTO |

## 四道发布验收门

1. **第一门（产品与支持边界）**：根 README 与文档中心清晰界定完整平台、单文件版与应用工程层边界，明确首要 OS、架构、Pigsty/PG 锁定版本及单机非 HA 限制。
2. **第二门（洁净安装与双项目隔离）**：在干净的 Ubuntu 24.04 `amd64` 主机以正式发布制品同时运行纯 `@supabase/supabase-js` 项目与 `@supacloud/app` 项目，验证数据库/Auth/REST/Storage/Functions 跨租户访问被拒绝、不可变激活可回读，且整机重启后自动收敛。
3. **第三门（有状态平台升级）**：携带真实租户数据从上一受支持版本升级，完整记录源/目标清单、制品摘要、迁移兼容性、各组件健康回读、观察超时处置与回滚路径。
4. **第四门（独立环境完整恢复）**：使用脱离源主机存放的快照恢复至全新环境，逐项核验数据库、对象存储、加密密钥、Auth 边界、路由、函数、队列、跨项目隔离及实测 RPO/RTO。

## 证据状态分级

| 状态 | 含义 |
| --- | --- |
| 已实施 | 源码或文档已合入仓库 |
| 本地已验证 | 确定性单测、夹具或本机集成测试通过 |
| Release 已验证 | 已发布制品、SHA256 校验和与构建来源签名已核验 |
| 已部署 | 具名主机完成制品安装并通过健康状态回读 |
| 在线已验收 | 目标主机上带认证的代表性多租户业务流验收通过 |
| 未完成 | 关键证据缺失、执行中断或尚未实测 |

## 密钥加密与包边界收敛后的运维核查表

合并 PR 不等于生产上线（合码≠上线）。`docker/self-host` 仅运行单租户容器评估栈，不能作为第二道验收门的多项目 Pigsty 与多 Realm FerrisKey 通过证据。

| 验收项 | 通过条件 |
| --- | --- |
| 租户密钥 | `db_password`、`jwt_secret`、`anon_key`、`service_role_key` 和 `s3_secret_key` 只写入 AES-256-GCM 加密的 `*_encrypted` 列（运行期强制 `enc:v2:` HKDF-SHA256 + AAD，`init-db` 自动重加密历史 `enc:v1:`）。查询走哈希列（`anon_key_hash`、`service_role_key_hash`、`secret_key_hash`）。启动时自动迁移残留明文、校验解密往返并清空明文列。 |
| CONNECT | 新建项目库与分支库对 `PUBLIC` 和 `supabase_realtime_admin` 执行 `REVOKE CONNECT`；`role_<ref>` 与 `authenticator_<ref>` 仅在各自的 `supa_<ref>` 上获得 `CONNECT`。 |
| HBA 配对 | Pigsty `pg_hba.conf` 仅当 `authenticator_<ref>` / `role_<ref>` 属于与数据库同名的 `NOLOGIN` 角色成员（`db: samerole`）时才从 `127.0.0.1/32` 放行，随后显式拒绝未配对的本机登录。 |
| 集群 LOGIN 审计 | `supabase_auth_admin`（Auth 投影与存量迁移兼容）与 `supabase_admin`（`pgoutput` Realtime CDC）保留上游要求的集群级角色名。管理员通过 `GET /v1/system/cluster-login-audit` 审计活跃会话（不含密码与 SQL 文本）。集群密码一旦泄漏仍可访问各租户库；审计不是隔离。 |
| 默认 app init | 不带参数的 `supacloud app init` 是模板 `minimal`。它安装 `@supacloud/app`、`@supacloud/compiler`、`@supacloud/host` 和 Effect。数据面客户端仍是 `@supabase/supabase-js`。`--template client` 是仅含 supabase-js 的脚手架。`command`、`model-command`、`fullstack` 和 `enterprise-vibecoding` 仍是显式配方。 |
| ZenStack 与 DB 拆分 | ZenStack 与 Kysely 位于 `@supacloud/db-zenstack`。`@supacloud/db` 拆分零 `eval` 运行期入口与离线治理入口（按需延迟加载 `libpg-query`），不依赖 ZenStack；Rust 控制面不引入 ZenStack。 |
| Angular 边界 | 调用 `inject()` 的注入器与 `HttpClient` 仅位于 `@supacloud/app/runtime`；`@supacloud/app`、`@supacloud/app/core`、`@supacloud/app/http` 与 `@supacloud/app/pending-work` 保持零 Angular 依赖。 |
| Compose 与 Pigsty | 不得将 `docker/self-host` 容器启动记为第二道验收门的多项目 Pigsty 通过记录。 |
| Realtime 占比 | `:4000` 运行纯 Rust `pgoutput` `supacloud-realtime-gateway`（历史 Elixir `container` 回退与 `wal2json` 已退役）。生产 WebSocket 流量占比在下表填入实机数据前保持 `uncounted`。 |
| 第 2–4 道门与高可用 | 仅依据具名真实主机上的带日期验收记录声称，不依据文档或代码合并声称。 |

### 重新套用 Pigsty HBA `samerole` 配对

Pigsty 从 `pg_hba_rules` 重新生成 `/pg/data/pg_hba.conf`。升级 Pigsty 或修改清单后，须确认同名 `NOLOGIN` 角色成员关系已授予（`WITH INHERIT FALSE, SET FALSE`），再执行以下函数重刷配对与拒绝规则：

```bash
cd /path/to/supacloud
PIGSTY_PATH="${PIGSTY_PATH:-$HOME/pigsty}" bash -c 'source ./install.sh && ensure_pigsty_tenant_hba_rule'
```

### Realtime `:4000` 生产流量实测记录表

| 测量项 | 取值 | 主机 | 日期 | 方法 |
| --- | --- | --- | --- | --- |
| Realtime `:4000` 占生产 WebSocket 流量的比例 | uncounted | | | |

## 发布前 Rust 路由与传输层契约门禁

从 `main` 切出平台版本前，应执行 Rust 控制面与数据面契约回归测试、V1 生产边界冻结门禁（`docs/production-readiness-matrix.json`）、7 阶段混沌故障演练与多窗口浸泡测试：

- `cargo test --manifest-path crates/Cargo.toml -p supacloud-meta-db -p supacloud-studio-host -p supacloud-control-bff -p supacloud-data-gateway -p supacloud-opsd -p supacloud-repo-doctor`
- `cargo run --manifest-path crates/Cargo.toml -p supacloud-repo-doctor --locked -- production-readiness --root .`
- `supacloud-doctor soak --url https://<host>/health --metrics-url https://<host>/metrics --duration-secs 259200 --window-secs 60`
- `supacloud-platformd rust-ops-fault-drill`（7 阶段演练：含 Saga 执行中断崩溃租约接管、上游故障隔离与多租户嘈杂邻居限流防饿死）
- `supacloud-platformd production-gate-runner <gate2|gate3|gate4|realtime-traffic>`（输出 `supacloud.production-gate-receipt.v1` 回执；本机回环或测试域名严格标记为 `locally_verified`，绝不虚报 `accepted_online`）

进程内契约测试与回环验收仅作为发版前置门禁，不替代真实多租户主机验收。

## 关联手册

- [平台安装与运维手册](platform-operations.zh-CN.md)
- [多租户控制与数据面架构](architecture-multi-tenant.zh-CN.md)
- [Rust 自治运维与 Release Saga](rust-ops-cutover.zh-CN.md)
- [PostgreSQL 19 与 Pigsty v4.7 升级操作单](postgres-major-upgrade.zh-CN.md)
- [统一 CLI 与 MCP 参考手册](cli-guide.zh-CN.md)
