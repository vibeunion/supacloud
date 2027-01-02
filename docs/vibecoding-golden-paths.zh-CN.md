# Vibecoding 黄金路径与 AI 协作规范

[English](vibecoding-golden-paths.md) | [简体中文](vibecoding-golden-paths.zh-CN.md)

SupaCloud 将目录结构、依赖边界、横切治理与行级安全策略固化为可执行的编译器契约，让 AI 编程 Agent 在无需扫描全仓的前提下快速交付全栈切片，同时杜绝漏配 RLS 或跨模块越界引用。

## 1. 三项唯一事实源（严禁手改生成产物）

在标准 SupaCloud 应用工作区中，人工与 AI 只维护以下三处源定义：

1. **`zenstack/schema.zmodel`**：业务实体关系、`@@allow` / `@@deny` 行级安全策略，以及全栈声明式注解（`@@meta("supacloud:transitions")` 状态机、`supacloud:approval` 审批流、`supacloud:outbox` 事务消息、`supacloud:hybridSearch` 向量全文混合检索、`supacloud:softDelete`、`supacloud:realtime`、`@pii.*` 脱敏、`@ui.*` 界面元数据）。
2. **`src/features/<slice>/**`**：`@Module`、`@Controller`、`@Command`、`@Query`、`@Job`、`@Schedule`、架构封装装饰器（`@Internal`、`@Closed`、`@Immutable`、`@Experimental`）、零落盘虚拟领域模块（`.linq` 声明式查询、`.logdef` 强类型日志与指标、`.read.sql`、`.graphql`）及纯 TypeScript 领域逻辑。
3. **`supacloud.config.ts`**：治理档位（`starter` | `standard` | `enterprise`）、`moduleBoundaryPreset`、8 层 Metalama `fabrics`（含 `includeDerivedTypes` 引用传递规则）、`cacheGovernance`（`profiles` 命名缓存档案与 `tagDependencies` 级联失效 DAG）、`contracts`、`platformRequirements`、`storageBuckets` 与 `imagePresets`。

`generated/**` 与 `.supacloud/ai-digest.md` 完全由编译器确定性产出，修改源码后须一并重新生成并提交。

## 2. AI Agent 五步收敛工作流

1. **优先读取 `.supacloud/ai-digest.md`（`< 4 KB`）**：无需遍历源码树，先读 `.supacloud/ai-digest.md`（或本地 MCP 资源 `supacloud://project/ai-digest`）即可掌握全量数据模型、RLS 矩阵、路由与受治理的 Command。
2. **提取目标模块的聚焦上下文**：

   ```bash
   supacloud app context --target orders --format json > context.json
   ```

3. **用官方生成器创建切片与无状态切面**：

   ```bash
   supacloud app generate --kind feature --name invoices
   supacloud app generate --kind aspect --name tenant-metrics
   ```

4. **按 Git 增量验证并预览确定性 AST 修复**：

   ```bash
   supacloud app verify --changed --format json
   supacloud app doctor --format json > doctor.json
   supacloud app fix --from-doctor doctor.json --fix-index 0
   ```

   `fix` 默认仅输出带 SHA-256 指纹保护的 AST 修复预览（支持切面拓扑重排、移除违规切面或跨层导入、显式开启实验依赖等 QuickFix）；确认无误后再加 `--write` 落盘，工具绝不会替开发者猜测业务权限字符串。

5. **通过只读编译器 MCP、离线双栏 HTML 报告与 SARIF 2.1.0 审查切面织入与治理诊断**：

   AI Agent 在本地 MCP 会话（`supacloud mcp serve --project-dir .` 或 `bunx supacloud-compiler mcp-tool <name>`）中优先调用 6 项 `Metalama.Mcp` 对齐的只读分析工具，无需跑全量构建即可精确定位问题：
   - `app_aspect_introspect` / `supacloud://project/aspects-introspection`：`O(1)` 读取单应用或跨 `supacloud.workspace.json`（`workspace: true`）的 8 层切面溯源链与合并参数；
   - `app_aspect_preview_diff`：预览目标边界 `Authored vs Woven` 词法 Token Diff 与内联 Mermaid 管线图；
   - `app_diagnostic_explain`：离线读取全部 277 项 `docs/errors/SCxxxx.md` 违规反例与修复步骤；
   - `app_compiler_diagnostics_sarif`：获取附带预计算 dry-run QuickFix 替换补丁的 SARIF 2.1.0 诊断结果；
   - `app_syntax_pattern_search` 与 `app_code_metrics`：按 `$(var)` 元变量做 AST 模式检索，或排查高圈复杂度/高 DI 扇入热点。

   在提交 PR 或归档 CI 证据前，可一键导出零脚本离线双栏 HTML 织入审查报告与 SARIF 2.1.0 代码扫描文件：

   ```bash
   supacloud-compiler aspects . --diff --ade
   supacloud-compiler aspects . --html ./reports/aspects-review.html
   supacloud-compiler check --strict --vcs-clean --sarif ./reports/supacloud.sarif
   ```

## 3. 多 Agent 并行工作树与 Standalone 契约

当多个 Agent 在独立 Git Worktree 中并行开发时，遵循以下隔离约定：

- 在各自工作树内运行独立的 `supacloud-standalone` 实例（`supacloud dev` 或 `./dist/supacloud start --project-dir .`）。运行状态隔离在当前工作树的 `.supacloud/` 下，原生 PostgreSQL 通过私有 `0700` Unix Domain Socket 监听且自动分配空闲 HTTP 端口，内置本机回环 OAuth 2.1 / OIDC PKCE S256 与 ES256 `id_token` 鉴权路由（`/auth/v1/.well-known/openid-configuration`、`/auth/v1/oauth/{authorize,token,userinfo}`；需要第三方 OAuth 或 MFA 时显式传 `--full-auth` 委托上游 FerrisKey/OIDC），无需 Docker，多工作树并发互不抢占。
- 所有表结构与 RLS 变更均落地为 `supabase/migrations/` 下的正向 SQL 文件（经 `bun run db:generate && bun run db:check` 与 `schema.zmodel` 对齐），通过 `supacloud lite migrate` 或 `supacloud dev` 自动演进。
- 新表与前端切片交付前必须同时完成 `ENABLE ROW LEVEL SECURITY`、`FORCE ROW LEVEL SECURITY`、与 `schema.zmodel` 等价的 `anon` / `authenticated` 策略校验（`supacloud-db check`）、未登录 `401`/`403` 及幂等重放验证（`generated/api-smoke.ts`），并通过 `supacloud app smoke` 完成生产构建产物（chunk 体积预算、占位符扫描、Agent 发现资产一致性与本机 OIDC PKCE 登录）冒烟。
- 本地 stdio MCP（`supacloud mcp serve --project-dir .`）用于本地编译诊断，远端运维 MCP 对所有写操作严格执行仅计划（plan-only）策略。
