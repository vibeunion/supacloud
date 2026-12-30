# 兼容性、弃用诊断与自动退役策略

[English](compatibility-and-deprecation-policy.md) | [简体中文](compatibility-and-deprecation-policy.zh-CN.md)

SupaCloud 按架构分层治理向后兼容性，而不是在静态编译工具链与长生命周期自托管宿主机之间套用单一的日历倒计时。每一项兼容桥接层都必须同时声明三要素：

1. **可检测（Detection）**：如何暴露存量调用（`SC9xxx` 编译器诊断、Edge Runtime `deprecation_warning`、Prometheus 使用计数或 `--dry-run` 扫描）。
2. **可迁移（Migration）**：脱离旧接口的确定性路径（`supacloud-compiler migrate --write`、幂等宿主机迁移命令或显式替代接口）。
3. **可退役（Retirement trigger）**：终结兼容垫片的有界版本/纪元窗口或零流量前置门禁。

## 分层治理矩阵

| 架构层 | 弃用暴露信号 | 退役触发条件 | 有界保留窗口 |
| --- | --- | --- | --- |
| `@supacloud/app` 与 `@supacloud/compiler` | JSDoc `@deprecated` + `SC9xxx` 编译器诊断（`DEPRECATION_REGISTRY`） | **按版本门禁自动退役**：在 `[introducedIn, removeIn)` 窗口内输出 `warn`；当 `@supacloud/compiler` 到达 `removeIn`（或开启 `--strict-deprecations`）时自动升级为 `error`。CI 门禁 `findOverdueDeprecations()` 会阻断逾期垫片直至物理移除，同时永久保留自动迁移 Codemod。 | `removeIn` 前至少保留 1 个完整次版本警告期 |
| Edge Runtime（`supacloud.edge-runtime-compat.v1`） | `/check`、`/config` 与函数列表接口返回 `deprecationStatus: "deprecated"` 及 `deprecation_warning` | **锁定下限 `compat_epoch >= 2` 的双纪元滑动窗口 `[N-1, N]`**：Epoch 1 与旧兼容开关（`legacy_follow_redirect_error`、`legacy_json_response_coercion`）已在 `@supacloud/edge-runtime`、`crates/worker-supervisor` 与 `crates/control-bff` 中物理退役；发布 Epoch `N+1` 时宿主默认下限推进至 `N`（低于下限返回 `COMPAT_EPOCH_RETIRED` / HTTP 503），且 `EDGE_RUNTIME_MIN_COMPAT_EPOCH` 不得低于 `2`。 | 最多保留前 1 个纪元（`>= 2`） |
| 网关与传统 API Key（`anon` / `service_role`） | Prometheus 使用计数器（`supacloud_legacy_api_key_uses_total`）+ `GET /v1/projects/{ref}/api-keys/legacy-policy` 前置预检 | **前置条件门禁守护的显式切换**：硬性校验项目已激活 ES256 非对称 `JWT_KEYS` 以及 `sb_publishable_*` + `sb_secret_*` 不透明密钥；运维通过 `PATCH /v1/projects/{ref}/api-keys/legacy-policy`（`{"legacy_api_keys_enabled": false}`）直接下线传统密钥。 | 运维显式控制，零静默中断 |
| 外部标准协议（`Realtime`、`MCP`、`GraphQL`） | 冻结的上游兼容锚点 | 对不受支持的协议版本失败关闭（`400`/`503`），绝不静默降级。 | 不模拟历史废弃协议版本 |

## 已完成物理退役的 `SC9001`–`SC9009` 批次与常驻 Codemod

首轮编译器弃用批次（`SC9001`–`SC9009`，以及过渡期 `@supacloud/elysia` 与 `@supacloud/devtools-contract` 包）已完成**物理退役**。`packages/compiler/src/deprecations.ts` 中的 `DEPRECATION_REGISTRY` 当前保持零逾期垫片（由 `findOverdueDeprecations()` CI 门禁守护），而 `supacloud-compiler migrate --write` 永久保留 AST 自动改写规则，使历史下游仓库仍可一键升级：

| 已退役编码 | 历史写法 | 现行强制契约 | 常驻 Codemod（`supacloud-compiler migrate --write`） |
| --- | --- | --- | --- |
| `SC9001` | 单 Schema 路由 `response: Schema` | 按状态码映射的 `responses: { 200: Schema }`（`SC3026`） | `route-response-to-responses` |
| `SC9002` | `typeSafety.noAnyInGenerated` / `scanProductionSource` | 在严格类型安全门禁（`SC6001`–`SC6010`）中常驻开启 | `remove-deprecated-compiler-config` / `openapi-json-to-serializer` |
| `SC9003` | `databaseGovernance.databaseUrlEnv` | 控制面 `db plan`/`db apply` 或本地显式 `databaseUrl` | `remove-deprecated-compiler-config` |
| `SC9004` | `hostTarget` 配置项与 `@supacloud/elysia` | 纯 `@supacloud/host`（`bun-native`；`hostTarget` 已退役） | `migrate-elysia-host-target` |
| `SC9005` | `bundle-edge --legacy-allow-eval` | 无条件执行 `verifyZeroEval` 零动态求值打包门禁 | 移除旧参数并修补含 `eval` 的依赖 |
| `SC9006` | `delivery.build.legacyAllowRuntimeEval` | 无条件零 `eval` 的 Stage-1 `DeliveryObject` 构建产物 | `remove-deprecated-compiler-config` |
| `SC9007` | `openApi.snapshots: true` 急切快照 | 按需调用 `createOpenApiDocument()` | `remove-deprecated-compiler-config` |
| `SC9008` | `databaseGovernance.rpcBoundary.legacy` | 受治理的 `registry` / `catalog` SQL 函数契约 | `remove-deprecated-compiler-config` |
| `SC9009` | `permissions.syntax: "dot"`（`orders.approve`） | 统一冒号权限语法 `resource:action`（`SC4032`） | `remove-deprecated-compiler-config` |

### 后续 `SC9xxx` 诊断条目的生命周期规则

- 在 `[introducedIn, removeIn)` 期间，即使开启默认 `strict: true`，`supacloud-compiler compile` 与 `check` 仍将活跃 `SC9xxx` 条目作为 `warn` 输出，在不中断既有构建的前提下提供明确的迁移指引。
- 传入 `--strict-deprecations`（或在 `supacloud.config.ts` 中设置 `strictDeprecations: true`）可将所有活跃 `SC9xxx` 警告升级为 `error`，用于升级前 CI 准入门禁。
- 当 `@supacloud/compiler` 版本达到 `removeIn` 时，`evaluateDeprecationLifecycle()` 自动将该条目切换为 `auto-retired`（`severity: "error"`），且 `findOverdueDeprecations()` 会阻断编译器 CI 直至兼容分支完成物理清理，同时将其 Codemod 长期保留在 `packages/compiler/src/migrations.ts` 中。

## 执行自动化代码与配置迁移

在不修改文件的前提下预览全部源码与配置迁移项：

```sh
supacloud-compiler migrate
# or via the standalone helper:
bun scripts/migrate_deprecations.ts --root /path/to/app --runtime-checklist
```

原子应用全部自动化 Codemod：

```sh
supacloud-compiler migrate --write
# or:
bun scripts/migrate_deprecations.ts --root /path/to/app --write
```

在升级依赖前验证零残留弃用项：

```sh
supacloud-compiler check --strict-deprecations
```

## 已退役与过渡期包、配置及路由替代清单

- 历史 `@supacloud/elysia` / `@supacloud/elysia/bun-native` 及 `SupaCloudConfig.hostTarget` / `CompilerHostTarget` -> 统一迁移至 `@supacloud/host` 与 `@supacloud/host/router`（`supacloud-compiler migrate --write` 自动清理 `hostTarget` 字段）。
- 历史 `aotProfile: "balanced"` 别名 -> 迁移至 `aotProfile: "compatible"` / `publishAot: false`（`supacloud-compiler migrate --write` 自动改写）。
- 历史 `@supacloud/devtools-contract` -> 迁移至 `@vibeunion/devtools-protocol`（`supacloud-compiler migrate --write` 自动改写）。
- 历史 `@supacloud/cli` `queue` 工具 `delay_ms` / `delay_ms_release`（`delayMs`） -> 统一使用与 PGMQ 原生对齐的整数秒参数 `sleep_seconds`（`sleepSeconds`）。
- 历史 `@supacloud/cli` 与 `@supacloud/admin` 隐式自动加载裸 `.env`（`legacy_dotenv`） -> 改为显式 `--env <name>`（`.env.supacloud.<name>`）、`--env-file <path>`、`supacloud.json` 或 `auth_store`（可通过 `supacloud env migrate --include_dotenv` 显式导入历史 `.env`）。
- 历史 `@supacloud/approval/example` -> 迁移至 `schema.zmodel` 声明式 `@@meta("supacloud:approval", ...)` + `@supacloud/approval/compiler`。
- 历史 `@supacloud/worker` `QueueWorkerOptions.retryLimit` -> 迁移至 `policy.maxRetries`。
- 历史 `/v1/projects/{ref}/egress-policy`、`/v1/projects/{ref}/config/auth` 与 `/v1/projects/{ref}/config/storage` 路由 -> 统一使用 `/v1/projects/{ref}/egress-policies`、`/v1/projects/{ref}/auth/config` 与 `/v1/projects/{ref}/storage/config`（已退役的 `/config/auth` 与 `/config/storage` 别名以 `410 LEGACY_CONFIG_ROUTE_RETIRED` 失败关闭）。
- 历史 `/v1/projects/{ref}/auth` 裸根别名、`/v1/projects/{ref}/auth/template` 单数别名、`/v1/projects/{ref}/auth/generate_link` 下划线别名、`/v1/projects/{ref}/auth/factors/{factor_id}` 未限定用户删除别名以及 `/v1/storage/vector/{operation}` 501 桩路由 -> 均已物理退役，统一使用规范路径 `/v1/projects/{ref}/auth/config`、`/v1/projects/{ref}/auth/templates`、`/v1/projects/{ref}/auth/users/generate-link`、`/v1/projects/{ref}/auth/users/{user_id}/factors/{factor_id}`（配合 `GET /v1/projects/{ref}/auth/factors`）以及 `/v1/projects/{ref}/storage/vector/{operation}`。
- 历史管理面 HTTP（`control-bff` / `:8080`）上的裸 `/functions/v1/*` 兼容反向代理回退 -> 已物理退役（返回 `404 MANAGEMENT_FUNCTIONS_PREFIX_RETIRED`）；调用 Edge Functions 必须走项目数据面 API 源站（通过 `/v1/projects/{ref}/endpoint/projection` 的 `endpoints.api.origin` 或显式 `functionsUrl` 获取）。
- 历史 `/v1/storage/*` 非 S3 控制面与媒体变换前缀 -> 已退役（返回带 RFC `Deprecation`/`Link`/`Warning` 响应头的 `410 LEGACY_STORAGE_PREFIX_RETIRED`）；请使用规范路径 `/v1/projects/{ref}/storage/*`、`/v1/platform/storage/*` 与 `/storage/v1/render/*`（活跃 S3 数据面路径 `ANY /v1/storage/{ref}/s3/*` 保持不变）。
- 历史 `POST /v1/projects/{ref}/database/sql`（及 `/database/sql/{query_id}/cancel`） -> 已退役（返回带 RFC `Deprecation`/`Link`/`Warning` 响应头的 `410 LEGACY_DATABASE_SQL_RETIRED`）；请使用携带显式 `mode: "read" | "migration" | "admin"` 的规范接口 `POST /v1/projects/{ref}/database/query`（及 `/database/query/{query_id}/cancel`）。
- 历史内部路由头 `x-project-ref` -> 已在 `pingap-edge` 及内部 Rust/Bun 网关间统一退役并切换为规范头 `x-supacloud-project-ref`（外部入站伪造的 `x-project-ref` 仍继续在边缘剥离拦截）。
- 历史 `enc:v1:` AES-256-GCM 密钥信封 -> 在执行 `supacloud-meta-db init-db`（以及 `supacloud-platformd migrate-secret-envelopes --apply`）期间自动幂等重加密为绑定表/列/行 AAD 的 `enc:v2:` HKDF-SHA256 信封；运行期密钥解析器仅接受 `enc:v2:`（遇到残留旧格式直接返回 `LegacyV1Retired`）。

### 宿主机升级前置核查

`install.sh` 会自动执行 `--init-db`。只要库内已存在 `enc:v2:` 数据，必须保持 `SECRETS_ENCRYPTION_KEY` 不变：安装器仅重封装历史 `enc:v1:`，不会轮换既有 `enc:v2:` 记录。

原生在线与离线 `upgrade` 事务会在激活新版本前自动运行待切换二进制的只读校验 `migrate-secret-envelopes --verify`。若经由不含该守卫的早期升级器跨版本升级，请先加载生产数据库、加密密钥与 KMS 环境，手动运行**目标版本**二进制的 `--verify` 校验。

若核查发现仍有残留 `enc:v1:` 记录，请先静默写入端并同时备份控制面元数据库与 `AI_GATEWAY_STATE_DIR`（默认 `/var/lib/supacloud/ai-gateway`），再使用目标版本二进制在同一环境下依次执行 `migrate-secret-envelopes --dry-run`、`--apply` 与 `--verify`，待全部解密与校验零报错后再恢复写入并完成切流。
