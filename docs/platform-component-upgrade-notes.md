# 平台组件升级兼容说明

本说明对应 2026-10-30 的组件基线。它和版本号清单一起使用，明确区分“升级后自动生效的修复”“需要迁移或回滚准备的破坏性变化”和“仅作为可选能力保留的新功能”。本轮不在生产环境自动启用可选功能。

## 版本与影响

| 组件 | 旧版本 | 当前版本 | 破坏性/迁移关注点 | 本仓库处理 |
| --- | --- | --- | --- | --- |
| GoTrue | v2.191.0 | v2.200.0 | v2.192 增加 `custom_oauth_providers.custom_claims_allowlist` 数据库迁移；v2.193.1 关闭 refresh token 与 OAuth authorization code 重放问题；v2.194 的 admin users cursor pagination 默认关闭；v2.195 将 SCIM router 置于实验性 feature flag 之后并拒绝已封禁用户的 access token；v2.196 增加 SCIM 元数据端点和规范错误响应、identity link/unlink 审计动作，并修复 email 替换、identity unlink、未支持 JWKS 算法和遗留 email token 处理；v2.197 增加 MFA recovery codes、`one_time_tokens.expires_at` 和 SCIM 表；v2.198 将 OTP 的权威状态迁至 `one_time_tokens`，新增 `link_token_hash`、对应索引和 `saml_providers.dedicated_scope`，并限制 OAuth client access token 的用户修改权限；v2.199 为 `custom_oauth_providers` 增加 `client_auth_method`（默认 `client_secret`）和可空 `client_assertion_audience`，`private_key_jwt` 仍由实验开关控制且本仓库不启用；v2.200 无新增迁移，修复 Postgres hook 超时改为告警、hook 错误响应不再回显 hook URI、OAuth client token 需要会话、OAuth client state 使用 flow state 过期、MFA recovery 后不再移除最后一个因子、`chi` 路由指标，并升级 Go 1.27.5 与 x/net、etree、goxmldsig、go-jose 安全补丁 | GoTrue 启动时执行嵌入迁移；`supabase_auth_admin` 保留建表/改列权限。Compose、Podman、CI 和二进制 pin 同步。升级前在隔离副本验证邮件链接、OTP、密码恢复和 OAuth client token；保留升级前数据库备份 |
| Postrust | PostgREST v16.6 | v3.5.0+supacloud.2 | Official v3.5.0 image is linux/amd64 only. It is the GraphQL security release, but still binds JSON null RPC arguments as empty strings, does not decode form-encoded `+`, and emits schema-qualified GraphQL type names. The host default is the temporary layer, which carries all three fixes plus the sqlx 0.9.1 pool/transaction fixes. Compatibility mode is required because the default API lives under /api and RPC bodies differ. OpenAPI and object key order are not bit-for-bit with PostgREST. Public `/graphql/v1` is this process's Hasura dialect. `/rest/v1/rpc/graphql` is 404. | The host installer and tenant runtime pin the published temporary layer `v3.5.0+supacloud.2` and verify its layer and binary SHA-256. `POSTRUST_VERSION=v3.5.0` builds pinned v3.5.0 source with `docs/patches/postrust-v3.5.0-null-rpc-plus-query.patch` and rustc 1.98.1, and refuses the official unpatched binary. Compose, Podman, and CI stay on that source-build. They do not install the official image and they do not switch to the temporary layer. The launcher keeps per-tenant .conf files and translates them to env with PGRST_COMPAT_MODE=true. See [Postrust v3.5.0 adoption](./postrust-v3.5.0-adoption.md). |
| Realtime | v2.111.4 | v2.150.0 | 2.112 恢复 pg filters；2.117-2.121 增加 inspector/status、tenant shutdown、Muster 和 fanout 可观测性；2.121.1 更新 pg-delta。v2.120.1 修订既有 `20241019105805_uuid_auto_generation.ex`，先回填 `realtime.messages.uuid` 空值，再设置 default 和 `NOT NULL`。2.130 修复容器内 pg-delta 的 `libpg-query.wasm` 运行时资产，2.132 增加 broadcast persistence，并把 tenant migration 总数提升到 82；v2.138.1 包含 86 个 tenant migrations，新增权限委派迁移和空 selected_columns 修复；2.139-2.150 增加私有频道授权、broadcast 持久化 opt-in、presence/连接指标、RLS 评估实验、Postgres Changes 订阅修复与多项传输稳定性修复。v2.150.0 包含 95 个 tenant migrations 和 26 个导出 schema 文件，manifest 与 schema tree 校验值已更新 | 多租户默认使用 `REGION=us-east-1`、`SEED_SELF_HOST=false`。fresh tenant 由官方 migrator 接管；已有 hybrid tenant 必须先备份，再使用镜像自带 tenant schema/profile 执行 pg-delta plan/apply，二次确认零漂移后才补齐官方 migration ledger 和 `migrations_ran`。不得用顺序迁移强行重放已存在的中间对象。升级后读回 `uuid`、default、`NOT NULL`、schema owner、migration marker、publication 和 replication slot，并完成真实 CDC/broadcast 验收 |
| Pingap | v2.10.2 | v2.11.9 | 2.11 对 HTTPS upstream 默认重写 `Host`；2.11.7 的路径、rewrite、模板和下划线 header 安全修复可能让依赖旧错误行为的配置失效 | SupaCloud JSON 路由显式设置 `Host`/`X-Forwarded-Host`，并只发送连字符 header；此前的双架构构建验证针对 v2.11.7，不能替代 v2.11.9 的验证 |
| JuiceFS | 1.2.2 | 1.4.1 | 1.4 是 LTS；启用 storage tiers 时所有客户端必须先到 1.4.0；元数据备份默认清理两年以上备份；1.4 包含 SQL 元数据字段类型调整 | 本平台只使用单一 gateway 和 Postgres metadata；不启用 storage tiers。已有 `juicefs` metadata 在生产升级前必须做 `juicefs dump`/pg_dump 并保留回滚副本 |
| Docker Compose | v2.29.2 | v5.5.1 | v5 删除内部构建器，`compose build` 改走 Docker Bake，并要求 Docker Buildx >= 0.17；这是唯一需要额外运行时前置条件的主版本更新 | CI 已使用 Docker Buildx；安装器的 Podman 路径只负责 `pull/up`，不把 Compose v5 当作 Podman 的构建器。Podman 用户构建镜像应使用 Podman build/兼容的 Buildx，或先提供已构建镜像 |

## 2026-10-30 核验补充

- 已通过官方 GitHub Releases API 核实并更新 Realtime v2.150.0、PostgREST v16.5、
  JuiceFS v1.4.1、Docker Compose v5.5.1、PGMQ v1.13.0。
- GoTrue v2.197.0、Pingap v2.11.7、cargo v0.4.7、VictoriaLogs v1.52.0、
  FerretDB v2.7.0、Pigsty v4.5.0、Bun v1.4.2、pgflow 0.16.0 已匹配最新稳定 release，
  不为升级而重复改写。Storage、Edge Runtime 和 pg-meta 采用仓库自身实现，
  不替换为上游同名容器；未执行任何生产部署。
- PGMQ 测试镜像统一到 v1.13.0，并更新已有 digest-pinned RPC fixture；
  PostgreSQL Supabase 兼容 fixture 更新至官方非测试版本 17.11.0.011。
  生产 PostgreSQL 扩展仍由 Pigsty 软件源管理，源码升级不等于已有数据库执行了
  `ALTER EXTENSION UPDATE`。
- PostgREST v16.5 修复 `db-channel-enabled=false` 时 admin `/live`、`/metrics`
  等待连接池的问题，并在旧版 PostgreSQL 上校验 `Prefer: timezone` 值长度以缓解
  CVE-2026-14669；双架构二进制 SHA256 同步官方 release assets。
- `@supabase/supabase-js` 统一到 2.118.0，生成模板、SupaCloud JS peer 依赖和
  starter metadata 同步到 `^2.118.0`。Storage API 与 Lite 均持久化并回放
  `Content-Encoding` 元数据，覆盖原始、multipart、签名上传和 TUS 完成路径。
- Storage 对象版本能力已落地：`storage.buckets.versioning_status`、
  `storage.object_versions`、删除标记（delete marker）、按 `versionId` 下载/删除、
  非当前版本归档到内部 `.supacloud_versions` 桶，以及
  `noncurrentVersionExpiration` 生命周期清理 worker。已有租户首次访问时执行幂等
  schema 补齐；恢复与过期行为由 `storage-versioning.test.ts` 覆盖。生命周期过滤
  仍只支持上游当前的空 filter，版本能力仅面向 standard bucket。
  旧 bucket 默认保持 `DISABLED`，旧对象的 bytes、version、metadata、owner 和既有
  RLS 不做批量重写。首次 bucket 读取/写入前在事务内补齐 schema，失败会回滚并允许
  重试；部署前也可运行已有 tenant schema migration。启用版本管理后，首次真实覆盖
  或删除才归档旧文件，dry-run 不复制文件。升级前应同时备份租户数据库和底层对象存储。
  回退到不支持版本管理的旧程序前，应停止 Storage 写入及生命周期清理，并保留
  `storage.object_versions` 与内部 `.supacloud_versions` 桶；仅回退二进制不会恢复
  已清理的历史文件，也不能保证之后的覆盖写入继续保留历史。
  `.supacloud_versions` 是保留命名空间；若旧库已有同名用户 bucket，归档会拒绝执行，
  不会复用并覆盖该 bucket。应先备份并迁出同名用户 bucket，再启用版本管理。
- 官方 Supabase CLI 推荐版本更新到 2.122.0。适配器放行 `PGSSL*` TLS 配置并继续
  阻断密码、连接 URL 和 `PGPASSFILE`；`supabase/supabase.lock` 由官方 CLI 在
  workdir 内直接读取，不复制到控制面。
- Realtime v2.138.1 的 86 个 tenant migrations 包括 `20260827120000`、
  `20260914120000`、`20260916120000`、`20260922120000`。空 `selected_columns`
  现在表示仅主键，NULL 表示全部列。权限迁移包含 `REVOKE GRANT OPTION ... CASCADE`，
  升级前必须备份并盘点委派授权链；回退镜像不会恢复已撤销的授权。
- pg-delta profile 排除了默认权限和授予 postgres 的 ACL。即使返回 `no_changes`，
  reconciliation 也不得代写上述三个权限迁移的账本：必须先由官方 migrator 执行，
  缺失时拒绝 ledger synchronization。已有 hybrid tenant 不可通过伪造版本号绕过。
- Realtime 镜像 index、双架构 manifest/config、源提交、源文件及补丁 SHA256 同步；
  schema tree 必须按 manifest 的 `loadOrder` 校验。镜像默认使用 nobody，需验证
  BEAM 挂载可读和 pg-delta cache 可写，不能仅用宿主 root 验证替代运行验收。

新增官方记录：
[Realtime v2.150.0](https://github.com/supabase/realtime/releases/tag/v2.150.0)、
[PostgREST v16.5](https://github.com/PostgREST/postgrest/releases/tag/v16.5)、
[PGMQ v1.13.0](https://github.com/pgmq/pgmq/releases/tag/v1.13.0)、
[JuiceFS v1.4.1](https://github.com/juicedata/juicefs/releases/tag/v1.4.1)、
[Compose v5.5.1](https://github.com/docker/compose/releases/tag/v5.5.1)。

## Pingap 构建工具链

Pingap 升级至 v2.11.9，cargo 从 v0.4.5 升级至 v0.4.7，Go 编译器统一固定为
1.27.1。源码脚本和 Docker builder 显式使用 `GOTOOLCHAIN=go1.27.1`，发布与 CI
通过 `GO_VERSION` 选择相同版本，不再使用浮动的 `stable`。Docker 基础镜像摘要随 2.11.9 更新（`pingap:2.11.9`
`sha256:4851e54a46b206517c574821bb5cc67f170d2156041e9fbc4c9193b45e84a75b`、
`pingap:2.11.9-builder`
`sha256:f9beaa5ddbe7df6f26ebbcf9cbf44e05a1917b9bba464f0c3229038d7e2e6e13`），
限流与缓存插件提交保持不变；源码安装器始终安装指定 cargo，避免复用主机旧版本。

Go 1.21 或更高版本可自动下载该工具链，离线构建需要提前缓存。源码构建可通过
`GO_VERSION` 显式选择回滚版本；Docker 和发布回滚仍应使用已验证的旧产物，
不要仅根据 Pingap 的版本字符串判断编译器是否升级，应读取 `go version -m <binary>`。

Docker 构建默认使用官方 Go 模块代理；网络受限时可通过 `--build-arg GOPROXY=...`
显式指定可信代理，不关闭 Go 模块校验。

## PostgreSQL 19 边界

SupaCloud 的 Docker/Podman/Dev/Approval/Restore-drill 镜像使用 `postgres:19-bookworm`，SupaCloud Lite 的 PGlite 与 native 引擎也已同步到 PostgreSQL 19.0（Theseus `19.0.0`）。随上游 Pigsty `v4.7.0`（2026-12-16 正式发版）开放稳定源 `pg19-*` 扩展包别名，Pigsty 原生新装默认（`config.env`、`install.sh`、`install_config.sh` 与 Management API 安装入口）已同步切换为 `PIGSTY_VERSION=v4.7.0` 与 `PG_VERSION=19`（EL8 上游仅支持 PG15–18，新装在 EL8 下未显式指定 `PG_VERSION=18` 时会拒绝执行）。存量 Pigsty 主机运行 `scripts/upgrade_pigsty.sh` 时会自动识别并保持现有活跃 `PGDATA` 主版本（如 PG18），不会就地改写既有数据目录主版本。CI 中的 `supabase/postgres:17.11.0.011` 只是上游 Supabase 兼容 fixture，用于验证 Supabase schema/Realtime 迁移，不表示部署回退到 PostgreSQL 17。跨 PostgreSQL 大版本升级仍然是独立的备份、迁移和回滚任务：仓库现在提供证据契约、Docker 自托管 provider 和本地 18→19 演练脚本，真实主机 Gate 3/4 验收仍未完成，见 [PostgreSQL major upgrade](./postgres-major-upgrade.md)。

## 升级顺序与回滚

1. 先保存当前 GoTrue/PostgREST 二进制、Realtime 镜像、Pingap 二进制和 Pingap TOML 状态；JuiceFS 额外保存 metadata dump。
2. 先更新一台非关键节点或本地 Compose，再检查 GoTrue migration 日志、PostgREST `/`、Realtime `/api/tenants` 和 Pingap `config/`。
3. 生产滚动更新时一次只重启一个组件；如果 GoTrue 数据库迁移已执行，二进制可以回滚，但数据库迁移不能假设存在自动 down migration，必须按 GoTrue 上游迁移策略处理。
4. Pingap/Realtime/PostgREST/GoTrue 的二进制或镜像回滚必须保留旧 digest；JuiceFS 回滚前先停止 gateway 并确认 metadata dump 可读；Compose v5 构建失败时回退到预构建镜像，不删除数据库卷。

## 官方变更记录

- [GoTrue v2.198.0](https://github.com/supabase/auth/releases/tag/v2.198.0)：OAuth client token 仍可读取 `/user`（临时兼容）和 `/oauth/userinfo`，但不能修改用户或访问管理端点；普通用户会话 token 不受此限制。回退二进制不会撤销数据库迁移，也不保证已签发 OTP 仍可用。

- [GoTrue v2.192.0](https://github.com/supabase/auth/releases/tag/v2.192.0)、[v2.193.1](https://github.com/supabase/auth/releases/tag/v2.193.1)、[v2.194.0](https://github.com/supabase/auth/releases/tag/v2.194.0)、[v2.195.0](https://github.com/supabase/auth/releases/tag/v2.195.0)、[v2.196.0](https://github.com/supabase/auth/releases/tag/v2.196.0)、[v2.197.0](https://github.com/supabase/auth/releases/tag/v2.197.0) / [v2.196.0...v2.197.0](https://github.com/supabase/auth/compare/v2.196.0...v2.197.0)
- [PostgREST v16.6](https://github.com/PostgREST/postgrest/releases/tag/v16.6) / [v16.5...v16.6](https://github.com/PostgREST/postgrest/compare/v16.5...v16.6)
- [Realtime v2.150.0](https://github.com/supabase/realtime/releases/tag/v2.150.0) / [v2.138.1...v2.150.0](https://github.com/supabase/realtime/compare/v2.138.1...v2.150.0)
- [Pingap v2.11.1](https://github.com/pingapserver/pingap/releases/tag/v2.11.1) / [v2.11.7](https://github.com/pingapserver/pingap/releases/tag/v2.11.7)
- [JuiceFS v1.4.1](https://github.com/juicedata/juicefs/releases/tag/v1.4.1)
- [Docker Compose v5.5.1](https://github.com/docker/compose/releases/tag/v5.5.1)

## 2026-11-20 运行时与网关基线

| 组件 | 旧版本 | 当前版本 | 本仓库处理 |
| --- | --- | --- | --- |
| Bun | 1.4.4 | 1.4.5 | 安装器、CI 与验收流程、Docker 与 Podman 容器、`packageManager`、`@types/bun` 与锁文件同步到 1.4.5 |
| Pingap | 2.11.7 | 2.11.9 | Docker 与 Podman 的 builder/runtime 摘要同步到 2.11.9；保留各自现有的插件组合，并同步更新 Compose、安装器和 CI 的版本号 |

Bun 1.4.5 是补丁级运行时更新，没有已知的配置迁移项。Pingap 2.11.8/2.11.9 属于
2.11 系列的修复版本，未引入新的配置语法；升级后仍应复核自定义 rate-limit/cache
模块的构建产物，并读取 `go version -m <binary>` 确认 `GOTOOLCHAIN=go1.27.1`
未变。本节只记录版本与文件同步，没有执行任何主机升级或生产部署。

## 2026-11-20 Pigsty 4.6.0 基线

| 组件 | 旧版本 | 当前版本 | 破坏性/迁移关注点 | 本仓库处理 |
| --- | --- | --- | --- | --- |
| Pigsty | v4.5.0 | v4.6.0 | 默认 PostgreSQL 18.7、扩展目录 625 项（+52/−2）、pgrx 0.19.3、PostGIS 3.7.0、pgvector 0.8.7、TimescaleDB 2.31.0、DocumentDB 1.0。`conf/supabase.yml` 的变化：`supabase_etl_admin` 增加 `bypassrls: true`；`postgres` 库增加 `app.settings.jwt_exp: 3600`；docker 网段 HBA 由 `172.17.0.0/16` 扩大到 `172.16.0.0/12`（`postgres` 与 `_supabase`）；模板 demo JWT 重新生成并新增 `API_GW_HTTP_PORT` | 默认值统一为 v4.6.0，详见 [Upgrade to Pigsty 4.6](./upgrade-to-pigsty-4.6.md)。原生安装和升级在应用配置前保留旧版 HBA 网段及 ETL 的 `NOBYPASSRLS`；升级保留已配置的租户 HBA 配对规则。新装仍使用生成的 JWT 凭据。租户已有扩展在显式 `ALTER EXTENSION ... UPDATE` 前不会自行升级 |

PostgreSQL 19 不在本次范围内：Pigsty 软件源没有任何 `postgresql-19-*` 包，
`pg_graphql`（最新 v1.6.3，仅 pg14–pg18）和 `pg_durable`（最新 v0.2.9，仅 pg17/pg18）
也没有 PG19 制品，且 `pg_durable` 是 `shared_preload_libraries` 扩展，无法绕过。
`PG_VERSION` 保持 18。本节只记录版本与文档同步，未在任何主机执行升级，也不构成
第二至第四道验收门的结果。

## 2026-11-24 GoTrue adoption review

The GoTrue row above is now v2.200.0. On 2026-11-24, v2.198.0 was still the newest stable official `supabase/auth` release, and this repository did not pin pre-release `v2.199.0-rc.5`. Stable [v2.199.0](https://github.com/supabase/auth/releases/tag/v2.199.0) was published on 2026-11-25. The current contract is the [GoTrue v2.200.0 adoption review](./gotrue-v2.200-adoption.md). The [v2.199.0 review](./gotrue-v2.199-adoption.md) and the [v2.198.0 review](./gotrue-v2.198-adoption.md) remain the previous baselines.

v2.198.0 already contains the startup migrations `20260911120000` (`one_time_tokens.link_token_hash`) and `20261030120000` (`saml_providers.dedicated_scope`). `GOTRUE_EXPERIMENTAL_ENABLE_OTT_AS_SOURCE_OF_TRUTH` defaults to false, and SupaCloud does not set it, so phone OTP and the Send SMS Hook stay on the existing path. The Chinese GoTrue cell above compresses the v2.198 OTP work into an automatic source-of-truth move; the English v2.198 review is the precise contract for that release.

v2.199.0 adds `custom_oauth_providers.client_auth_method` and nullable `client_assertion_audience` on first start. `private_key_jwt` stays behind `GOTRUE_EXPERIMENTAL_CLIENT_ASSERTION_*`, which this repository does not set. No host was upgraded for the pin change. Do not start a `v2.199.1` release candidate to obtain a newer column early.

## 2026-11-24 Postrust adoption

The REST process is [Postrust v3.4.0](https://github.com/postrust/postrust/releases/tag/v3.4.0) in official PostgREST compatibility mode (`PGRST_COMPAT_MODE=true`). v3.4.0 publishes no linux/arm64 image or GitHub release binary. The official image digest and the unpatched binary SHA256 are recorded in [Postrust v3.4.0 adoption](./postrust-v3.4.0-adoption.md) as the artifact that release did not install. The host installer default is the temporary layer described below.

## 2026-11-25 JSON null RPC arguments

`POSTRUST_VERSION=v3.4.0`, Compose, Podman, and CI apply `docs/patches/postrust-v3.4.0-null-rpc-args.patch` to the pinned v3.4.0 source archive (SHA256 `2c5de117fe288a18046776dfd0505d21845ba49b072d62bdab2c29ce3f2fe722`) with rustc 1.98.1. The patch SHA256 is `b47ff5c66126de0734c9f07ee8d56985ae6912622086fbc56b8653ad40839be0`. The official layer member `f174c84a1b3ac8a24c13a4ef7896adfc029ece8c1b206ee715e3864f5f169b7a` binds JSON `null` named RPC arguments as empty strings and is refused. That source-build records the built binary beside the install (`postrust.postrust-version` and `postrust.postrust-patch`). It does not download the official image.

## 2026-12-10 Postrust form-encoded query strings

PostgREST decodes a raw `+` in the query string as a space (`parseQueryReplacePlus True`). Postrust v3.4.0 percent-decodes without that step, so `supabase-js`/`URLSearchParams` output such as `select=id%2C+name` is read as a column named `+name` and fails before SQL. A literal plus must use `%2B`. The same source patch now decodes `+` for query keys and values while preserving `%2B`, and includes regression tests. The published `v3.4.0+supacloud.1` temporary layer predates the fix; applications can also send `select('id,name')` without spaces. See [Postrust v3.4.0 adoption](./postrust-v3.4.0-adoption.md#postgrest-form-encoded-query-strings).

## 2026-11-25 temporary Postrust layer

The host installer and tenant runtime default to `v3.4.0+supacloud.1` from https://github.com/vibeunion/supacloud/releases/tag/postrust-v3.4.0-supacloud.1. Layer SHA-256 `e9e721400159b4e2cce78a860b2989cb67b3eb3628a232a57a0bd8a0072be79e`. Binary SHA-256 `647e3f3d649f96adca20db8d8b774167d8b4129d186dfa76839e6ed8866c457e`. The layer carries the null-RPC fix and the GraphQL type-name fix. `scripts/build_postrust_temporary_fixes.sh` reproduces it with Rust 1.94.1. Compose, Podman, and CI stay on the null-RPC source-build above.

No host was upgraded, no image was retagged, and npm was not published.

## 2026-12-07 PostgreSQL 19 容器与 Lite 基线

- Docker（`docker/self-host/postgres`、`docker/dev`、`docker/approval`、`infrastructure/restore-drill`）与 Podman（`podman/self-host/postgres`）镜像基础镜像升级至 `postgres:19-bookworm`，安装 PGDG 19（含 `postgresql-19-pgaudit` 19.0 GA）与 Pigsty APT `postgresql-19-*` 扩展包（含 `postgresql-19-pg-durable` 0.2.9 与 `postgresql-19-documentdb` 1.2）；已退役的 `pg_graphql` 同步从 Podman `Containerfile`、`verify-extensions.sh` 及管理端能力目录标为弃用并移除构建安装。
- `timescaledb` 已确认未在 SupaCloud 使用：从 Pigsty `supabase` 模板 `pg_libs` 自动剥离（`patch_pigsty_tenant_hba.sh` 与 `pigsty.ts`），并从控制台推荐扩展列表移除。
- `docker/dev/docker-compose.yml` 数据卷由 `pgdata18` 切至 `pgdata19`，保留旧 PG18 开发卷用于显式 dump/restore；`postgres-major-upgrade.service.ts`、`postgres_major_upgrade_executor.sh` 与 `postgres_major_upgrade_provider.sh` 已放行目标主版本 `19`。
- SupaCloud Lite native 引擎默认版本从 Theseus `18.6.1` 升级至 `19.0.0`（四平台 SHA-256 已固定），PGlite 保持 `@electric-sql/pglite@0.6.1`（PostgreSQL 19.0）。
- Pigsty 原生宿主安装仍维持 `PG_VERSION=18` 与 `PIGSTY_VERSION=v4.6.0`（`v4.6.0` 尚无 `pg19-*` 包别名，待 Pigsty `v4.7.0` 正式发版后再切换）。本轮仅包含仓库配置与本地契约测试验证，未执行线上宿主升级或镜像发布。
- 新增 PostgreSQL 大版本升级证据契约（`scripts/lib/postgres_major_upgrade_evidence.sh`）、Docker 自托管 provider（`scripts/lib/postgres_major_upgrade_docker_provider.sh`）、一次性演练脚本（`scripts/postgres-major-upgrade-drill.sh`）与可选的 `docker/self-host/docker-compose.major-upgrade.yml` 接入。Management 预检现在要求 restore、cutover、rollback 与 `execute_supported` 证据齐全才允许备份与审批；in-repo provider 永远报告 `execute_supported=false`。本地 Compose 演练完成 PostgreSQL 18.7→19.0→18.7 并校验两个业务库行数，宿主机与构建后的管理镜像内均通过，属于本地验证，不构成 Gate 3/4 生产验收。

## 2026-12-10 Postrust v3.5.0

The REST process moves to [Postrust v3.5.0](https://github.com/postrust/postrust/releases/tag/v3.5.0), the GraphQL security release. REST behavior is unchanged. The host installer and tenant runtime default to `v3.5.0+supacloud.2`, built from the pinned v3.5.0 source plus `docs/patches/postrust-v3.5.0-temporary-fixes.patch` and `docs/patches/postrust-v3.5.0-sqlx-0.9.1.patch`. Layer SHA-256 `a5792beff02fcde9acd15ce41bc9e381fa59f26a231ac4e332b4c621024f0cdc`; binary SHA-256 `db11b7d7f2091a5c0a84d58e81be001330ee163e48dc3f7e9a29f0bfda13daf6`. The layer carries the JSON-null RPC fix, form-encoded `+` decoding, the `pg_type__` GraphQL scalar naming/collision fix, and sqlx 0.9.1 pool/transaction fixes. `POSTRUST_VERSION=v3.5.0` builds the source archive with `docs/patches/postrust-v3.5.0-null-rpc-plus-query.patch` and rustc 1.98.1. See [Postrust v3.5.0 adoption](./postrust-v3.5.0-adoption.md). No production host was upgraded by this note; the earlier `v3.5.0+supacloud.1` layer remains published but is superseded by `.2`.

The source-build patch (`docs/patches/postrust-v3.5.0-null-rpc-plus-query.patch`, SHA-256 `d8680932859334a2f05a4e8bcf3f67e850dbb238d58e14f52d24547cb8ada79d`) includes the upstream PR follow-ups (typed null RPC parameters, real PostgreSQL type names in GraphQL scalar descriptions, reserved-prefix handling) and bumps `sqlx` from `0.9.0` to `0.9.1` (fixing `num_idle` pool spin/#4289, cancelled `BEGIN` rollback/#4394, and stale prepared statement invalidation/#4375; upstream [postrust/postrust#85](https://github.com/postrust/postrust/pull/85)). The standalone patch is at `docs/patches/postrust-v3.5.0-sqlx-0.9.1.patch` and is included in the published `v3.5.0+supacloud.2` temporary layer; the earlier `v3.5.0+supacloud.1` temporary layer predates this patch.

## 2026-12-16 Pigsty 4.7.0 与原生 PostgreSQL 19 基线

| 组件 | 旧版本 | 当前版本 | 破坏性/迁移关注点 | 本仓库处理 |
| --- | --- | --- | --- | --- |
| Pigsty | v4.6.0（原生新装 `PG_VERSION=18`） | v4.7.0（原生新装 `PG_VERSION=19`） | 上游将 PostgreSQL 19.0 纳入稳定 `pgsql` 源（EL9/10、Debian 12/13、Ubuntu 22/24/26 双架构；EL8 上限保持 PG15–18；PG14 退役），扩展目录扩充至 632 项（+7），PIG 1.13.0、Grafana 13.4.0、VictoriaMetrics 1.158.0、VictoriaLogs 1.55.0、etcd 3.7.4。`conf/supabase.yml`（`self-hosted/v0.8.6`）将 `pg_libs` 中的 `pgsodium` 切换为 `supabase_vault`（配合 `pg_secret_key` / `/pg/bin/pg-getkey`），仍包含 `timescaledb`、`supabase_etl_admin` `bypassrls: true` 与 `172.16.0.0/12` HBA 规则；`node_admin_ssh_exchange` 默认改为 `false`，证书签发由 certbot 改为 `lego`（`acme_sign: false`） | 所有安装与升级入口锁定 `v4.7.0`，新装显式向 `./configure -c supabase -v "${PG_VERSION}"` 传入 `19`，详见 [Upgrade to Pigsty 4.7](./upgrade-to-pigsty-4.7.md)。`patch_pigsty_tenant_hba.sh` 与 `pigsty.ts` 同步剥离 `pg_libs` 和 `pg_databases` 中的 `timescaledb`，并保留 `172.17.0.0/16` HBA 收敛与 `supabase_etl_admin` `NOBYPASSRLS`。`scripts/upgrade_pigsty.sh` 自动保持存量主机的活跃 PG 主版本并拒绝跨大版本就地覆盖 `PGDATA`，同时修复为优先调用 `deploy.yml`。租户已有扩展在显式 `ALTER EXTENSION ... UPDATE` 前不会自动升级 |

本节仅记录仓库配置、脚本与本地契约测试同步，未在任何真实服务器执行升级或部署（合码≠上线），不构成第二至第四道验收门的线上通过记录。

## 2026-12-19 Bun 1.5.0 运行时基线

| 组件 | 旧版本 | 当前版本 | 破坏性/迁移关注点 | 本仓库处理 |
| --- | --- | --- | --- | --- |
| Bun | 1.4.5 | 1.5.0 | `Bun.serve()`、`bun build` 与 `Bun.build()` 默认切换为生产模式；`bun test` 异步断言（`.resolves`/`.rejects`/异步 `toThrow`）必须显式 `await`；内置 ICU 升级至 79.1 且多处底层 C 库迁至 Rust；新增实验性 `bun compile`（`--compile --aot`）原生机器码编译器（不支持 `--target` 交叉编译，且无 JIT 会使运行时 `new Function` 动态生成代码走解释器） | 安装器、全部 CI 与验收工作流、Docker 与 Podman 容器、`packageManager`、`@types/bun`、CLI 脚手架模板、Lite `engines.bun` 与 `BUN-1.5.0-RUNTIME-NOTICES.txt` 及各包 `bun.lock` 同步到 `1.5.0`；现有单文件发布与跨架构构建保持 `bun build --compile`（JIT/bytecode）路径，不默认启用实验性 `--aot` |

本节仅记录仓库配置、锁文件与本地契约测试同步，未在任何真实主机执行升级或生产部署（合码≠上线）。

## 2026-12-21 GoTrue v2.200.0

Stable [v2.200.0](https://github.com/supabase/auth/releases/tag/v2.200.0) was published on 2026-12-17; the current contract is the [GoTrue v2.200.0 adoption review](./gotrue-v2.200-adoption.md), and the [v2.199.0 review](./gotrue-v2.199-adoption.md) remains the previous baseline.

The release adds no embedded migration (78 `*.up.sql` files in both tags). It warns instead of failing when a Postgres hook exceeds its timeout, stops echoing the hook URI in hook error responses, requires a session for OAuth client tokens, uses the flow state expiry for OAuth client state, stops MFA recovery sign-in from removing the last factor, reports the `chi` route in `http.server.request.duration`, and moves to Go 1.27.5 with `x/net`, `etree`, `goxmldsig`, and `go-jose` vulnerability patches. SupaCloud does not set new environment variables for it and no host was upgraded for the pin change.
