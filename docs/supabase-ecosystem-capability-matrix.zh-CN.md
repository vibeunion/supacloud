# Supabase 生态能力矩阵

这份矩阵回答一个容易混淆的问题：SupaCloud 已经拥有多少 Supabase 能力，哪些只是安装了
PostgreSQL 扩展，哪些已经成为可运维的项目能力。

## 状态定义

| 状态 | 含义 |
| --- | --- |
| 已具备 | 有项目级 API、运行时实现、权限边界和针对性验证。 |
| 部分具备 | 底层包或兼容层已存在，但缺少产品入口、治理、恢复验证或完整文档。 |
| 待补齐 | 当前没有稳定的 SupaCloud 契约；引入前应先完成设计和验收。 |

## 当前矩阵

| 能力 | 状态 | 当前实现 | 剩余工作 |
| --- | --- | --- | --- |
| PostgreSQL 扩展安装与项目启停 | 已具备 | `packages/management-api/src/routes/extensions.ts`、`extension.service.ts`、`extension-policy.ts`；使用 `RESTRICT` 删除并区分系统包和项目扩展；目录返回 `capability`，包含预加载、迁移、备份、RLS、资源和回滚契约。 | 仍需在目标 PostgreSQL/Pigsty 版本上完成真实启停、备份恢复和升级兼容性验收。 |
| PGMQ / Supabase Queues | 已具备 | `pgmq_public` 官方兼容 RPC、队列管理扩展、幂等入队、可见性超时、队列指标和 SDK。见 `docs/queues-pgmq-migration.md`。 | 继续把死信、重放和消费者幂等要求落实到控制台和运行手册；不要再引入第二套队列。 |
| 后台任务与 Durable Workflows | 已具备 | PGMQ、Worker、Workflow RPC、租约、重试、幂等回执和任务查询均已有实现。 | 只补具体业务需要的执行器和验收，不新建通用工作流引擎。 |
| 定时任务 / Cron | 部分具备 | 全量平台使用 `scheduled_functions`、`scheduled_jobs` 与 `scheduled_function_runs`（支持周期 Cron、One-Shot 幂等延时任务、IANA 时区、Misfire 策略/补跑、多实例 `SKIP LOCKED` 租约回收及 Unified Events 联查）；Lite 提供 `pg_cron` 兼容服务。 | 保持“跨项目函数调度”和“数据库本地 SQL cron”两条边界；仍需在真实多实例宿主机完成压测与故障切换验收。 |
| `pg_net` / Webhooks & 统一出站 Egress Policy | 部分具备 | 已收口项目级出站策略（`project_egress_policies` + `egressProxyService` + `outbound-http.ts` DNS Pinning/重定向重检 + Edge `outbound-egress-policy.ts` + `imgproxy` 默认禁私网），覆盖 Webhook、Auth Hooks、Image 抓取、FDW 与 Edge `fetch`。 | 仍需在真实租户 `pg_net` / FDW 网络隔离环境下完成宿主机端到端回环拦截验收。 |
| Realtime | 已具备 | 项目数据面包含 Realtime；有自动附加触发器、通知 payload 和任务进度回退路径。 | 继续以 outbox/任务状态为事实源，Realtime 只作为通知通道。 |
| `pg_graphql` | 已具备 | `pg_graphql` 可选启用；启用时会修复 `graphql_public` 入口、角色权限和 Postrust schema reload。见 `docs/graphql-project-enablement.md`。 | 保持可选；补充查询深度/复杂度预算和持久化查询策略，不迁移业务写入真相源。 |
| `pgvector` 基础能力 | 部分具备 | PostgreSQL 镜像安装并初始化 `vector`；CLI 有向量列和 HNSW 示例。 | 提供正式的项目模板、维度/索引限制、RLS 安全的匹配 RPC、迁移检查和基准验收。 |
| 向量 + 全文 + 中文分词混合检索 | 部分具备 | 提供 `supacloud_search` 模块（声明式索引注册、源表触发器 + PGMQ 异步切片与 AI Embeddings 增量同步、内容哈希防陈旧覆盖、自带 CJK Bigram 分词与 `zhparser`/`pg_jieba` 自动切换、RLS `SECURITY INVOKER` RRF RPC 及陈旧度监控）。 | 仍需在真实 PostgreSQL（含 `vector`、`pg_trgm`、可选 `zhparser`）与并发写入场景完成规模与检索相关性基准验收。 |
| Storage 异步后处理与上传安全管线 | 部分具备 | 基于上传后事件与异步 Worker 提供魔数检测、SVG 主动脚本拦截、可选 ClamAV `zINSTREAM` 扫描、隔离态下载拦截（423）、`.webp`/`.avif` sidecar 预生成与 `Vary: Accept` 自动返回、视频/PDF 元信息及可选 Artifact Registry 登记。 | 仍需在真实宿主配置 ClamAV / ffmpeg / pdftocairo 与对象存储完成全链路验收。 |
| 应用身份限流配额 & Captcha 核验 | 部分具备 | `pgredis-runtime`（`counter`/`fixed_window`/`sliding_window`/`token_bucket` 持久表）与控制面 Fallback 均已实现，`SupaCloud.ratelimit` / `SupaCloud.captcha` 与 `@supacloud/js` helper 覆盖 Turnstile / hCaptcha / Geetest v4 / reCAPTCHA / Local。 | 仍需接入真实前端人机挑战与宿主机多实例 Postgres 限流压测；DDoS/IP 粗限流继续由 Pingap 承担。 |
| 统一 KMS / 信封加密（去 `pgsodium` 化） | 部分具备 | 实现 `enc:v2:` 信封加密（本地主密钥 HKDF + AAD 与外部 HTTP KMS 插件）、`kmsService` 密钥轮换/重包装与无明文审计账本；Wrappers 与 Control Secrets（含 Webhook/Notification/App-Secret）已支持 KMS，不再强依赖 `pgsodium`/Vault。 | 旧 `enc:v1:` 存量数据与外部 KMS（Vault/AWS KMS）仍需在生产宿主执行轮换、备份恢复与断联演练。 |
| 轻量异常追踪（Error Tracking）与采集器收敛 | 部分具备 | 已清理残余 `supacloud-vector.service` 与 Vector 安装路径，统一由内置采集器 + VictoriaLogs 接管；内置异常指纹归一化、堆栈脱敏、Release/Trace 关联、回归重开与告警回执视图。 | 仍需在真实 VictoriaLogs + 前端/Edge Function 上报场景完成采集延迟与告警冷却验收。 |
| AI 模型与 Edge Functions | 部分具备 | Edge Functions、后台任务、Supabase JS 兼容入口和 `/v1/chat/completions` 代理已有；代理现在写入管理员可读的 AI 用量/成本账本。 | 流式响应仍只能记录请求级用量，模型提供方适配器、精确流式 token 统计和敏感输入脱敏仍需按业务接入。 |
| PostGIS | 部分具备 | 镜像安装并初始化 PostGIS。 | 只有在市场、客户、物流或 PCB 空间查询有实际需求时，才补空间类型、索引、RLS 模板和地理查询基准。 |
| Vault / `pgsodium`（历史兼容） | 部分具备 | 原生 Vault 与 `pgsodium` 默认关闭；新业务密钥统一走 SupaCloud KMS 信封加密。 | 仅保留历史 `vault` 凭据兼容读取；不得围绕待弃用 `pgsodium` 新建业务 API。 |
| Foreign Data Wrappers | 部分具备 | `wrappers` 包已安装；Wrappers 路由支持默认 KMS 凭据（兼容旧 Vault 引用）、出站目标 Egress Policy 校验、`status` 真实评估与 `DROP SERVER ... RESTRICT` 删除。 | 仍需将默认只读、超时/行数限制与跨租户连接隔离落实到真实宿主机 FDW 集成测试并验收。 |
| `pg_jsonschema` | 已具备 | 镜像初始化并使用于数据库契约和输入约束。 | 只在业务 schema 需要 JSON 校验时启用，保留迁移版本和错误码契约。 |
| `pgTAP` / `plpgsql_check` / `hypopg` / `index_advisor` | 部分具备 | 依赖已安装，可用于数据库测试、PL/pgSQL 检查和索引评估。 | 接入迁移 CI 和项目验收命令；不能把静态检查结果当成真实 PostgreSQL/S3/Realtime 验收。 |
| Supabase CLI / 迁移 / 类型生成 | 部分具备 | SupaCloud CLI 支持数据库查询、迁移 dry-run、扩展和 `@supabase/supabase-js` 兼容工作流。 | 补齐本地、预览、测试、生产环境的 migration/seed/types 证据链，并保持发布和恢复边界清晰。 |
| Branching / 应用级 Preview | 部分具备 | 数据库分支已有创建、晋级、删除、TTL 自动清理；分支 API 支持 `application_id`、`release_id`、`environment_id`、`expires_at` 和 cleanup policy，并在没有安全资源删除器时保留 `cleanup_pending` 审计状态。 | 应用发布包、队列、对象存储、Secret、路由和外部服务仍需绑定到同一 Preview 生命周期；当前不会假装自动删除这些资源。 |
| TanStack DB / Local-first 同步 | 待补齐 | 当前没有稳定的 SupaCloud 同步契约。 | 仅在明确需要离线编辑时评估；先解决冲突、RLS、删除传播和恢复语义。 |

## 推荐补齐顺序

1. **扩展真实验收**：目录契约已补齐；下一步在目标 PostgreSQL/Pigsty 版本执行启停、备份恢复和升级回滚。
2. **pgvector 项目接入**：starter 已补齐；下一步由项目落迁移、接入 Embedding Worker，并完成小数据集正确性、权限和规模基准验收。
3. **AI 运行账本增强**：基础账本已接入聊天代理；下一步按模型供应商补充流式 token、价格版本和敏感输入脱敏，敏感输入只保存哈希或脱敏摘要。
4. **Wrappers/Vault 治理**：把外部数据源和密钥引用纳入项目级网络策略、审计和恢复演练。
5. **分支环境**：最后再实现完整 Branching；它会同时影响 PostgreSQL、Storage、Auth、Realtime、
   Functions、域名和费用配额。

## 不应重复建设

- 不再引入第二套 Redis、Kafka 或通用工作流引擎；PGMQ、Worker 和 Durable Workflows 已经是平台
  的异步执行边界。
- 不把 GraphQL、PostgREST 和业务 RPC 变成多个写入真相源。
- 不先引入 `pg_search`、ParadeDB 或 VectorChord；只有在原生混合检索基准不足且完成许可证、升级
  和恢复评估后才考虑。
- 不把浏览器直接连接到私有 pgredis、数据库或服务角色；项目权限仍由 JWT、grants、RLS 和受信任
  的 RPC/Worker 共同约束。
