# SupaCloud Web Console 角色导向 UX/UI 持续优化台账与首轮样板验收

> 状态：已实施并完成本地验证（非生产部署/真实主机验收；遵守[自托管稳定基线](./self-hosted-stable-baseline.zh-CN.md)：合码 ≠ 上线）
>
> 更新时间：2026-12-08

## 1. 与既有控制台进展去重

本轮盘点 `packages/web-console` 现有路由与测试基线，确认以下优化**已完成并保留**，不再重复立项：

1. **信息架构与分组收口**（已于 `navigation.test.ts` 固化）：
   - `Sidebar.svelte` 已将散落的 `Database` 能力收敛为可折叠的 `database` 组，并将 `reports/*` 收口为统一的 `Monitoring & Diagnostics` 入口。
   - `PlatformSidebar.svelte` 已按“基础设施 / 性能与运行时 / 运维操作”分组，移除了冗余顶部 Tab。
   - `database/+layout.svelte` 与 `auth/+layout.svelte` 已将密集子页面收敛至下拉分组导航。
2. **SVAdmin 组件化基础与 i18n 回归防线**（已于 `extensions/page.test.ts`、`reports/content-primitives.test.ts`、`i18n-reported-issues.test.ts`、`platform/reported-issues.test.ts` 固化）：
   - 列表与配置页已迁移 `PagePattern`、`FilterToolbar`、`DataTableShell`、`DataState`、`FeedbackNotice`、`StatusBadge`。
   - 平台运维（PgBackRest 不可用提示、Postgres `8kB` 单位转换、Grafana 错误态、诊断可读标签）已完成第一批问题修复。

## 2. 角色审查与信息屏蔽/折叠矩阵

基于控制面实际授权边界（`packages/management-api/src/services/collaborator-capabilities.ts` 的 `owner` / `admin` / `member` / `viewer` 与 `platformAdmin`），梳理四类控制台核心角色关心与不关心的数据：

| 角色视角 | 核心关注数据与高频操作 | 屏蔽/默认折叠的低频或无关信息 |
| --- | --- | --- |
| **Platform Operator**（平台运维 / `platformAdmin`） | 多项目整体健康率、异常/死信任务、运行时服务单元（`patroni`、`supacloud-postrust@<ref>`、`supacloud-gotrue@<ref>`、`realtime`、`storage`、`pingap`）、活跃 SQL 会话、集群调优/备份/诊断 | 正常态项目应用层明细可折叠查看，优先保留故障服务与死信异常自动展开告警 |
| **App Developer**（应用开发 / 项目 `member`、`admin`） | 快速跳转 SQL 编辑器、表编辑器、Auth 用户与策略、Edge Functions、对象存储、Connect/API 凭据、缓存命中率与连接配额 | 默认折叠底层 systemd `controlUnit` 名称、`runtimeMode` 与平台宿主机全局运行明细（除非发生服务异常） |
| **Project Owner / Admin** | 项目运行态健康度、任务异常与 Top 失败原因、认证体系模式（Local / SupAuth / External）、最近注册用户摘要、协作者与项目设置 | 健康状态下底层基础设施单元折叠为摘要行，点击按需展开 |
| **Read-only Viewer**（只读/审计） | 项目概览健康度、服务可用性徽章、日志检索与监控指标入口 | 避免把高危操作或无关底层细节铺在首屏 |

## 3. 本轮原子问题实施清单

### 3.1 `@svadmin/*` 依赖升级（`0.142.0` / `0.85.0` 发布线）
- `packages/web-console/package.json` 升级至 `@svadmin/ui@0.142.0`、`@svadmin/core@^0.85.0`、`@svadmin/ai-elements@0.15.10`、`@svadmin/elysia@0.14.44`、`@svadmin/sveltekit@0.13.42`、`@svadmin/devtools@0.6.22`、`svelte@^5.60.2`；同步更新 [SVAdmin SDK 集成基线](./svadmin-sdk-integration.md)、`packages/web-console/README.md` 与 `tables/page.test.ts`。
- `+layout.svelte` 的 `<Header>` 显式传入 `showLocaleSwitcher={false}`，保留控制台自有的 `svelte-i18n` 语言切换并继续双向同步到 `@svadmin/core`。
- `project/[ref]/+page.svelte` 消费 `@svadmin/ui@0.142.0` 新增原语：`DashboardPage` `toolbar` 片段、`MetricBlock` 原生 `href`、`DataPanel` `collapsible` 模式，并移除局部双栏 CSS 兜底。
- 因 `svelte@5.60.2` 运行时读取全局 `customElements`，同步为 `packages/web-console/src/` 下 18 个 `new JSDOM(...)` 夹具补齐 `customElements` 注入。

### 3.2 旗舰整页样板：`project/[ref]/+page.svelte`（项目概览）
1. **消除硬编码英文与原始枚举**（[page.test.ts](../packages/web-console/src/routes/project/[ref]/page.test.ts)）：全页接入 `ProjectOverview.*` 中英文对等词条；服务状态通过 `@svadmin/ui` `StatusBadge` 本地化展示并保留 `title={service.status}`。
2. **三层信息层级与按角色折叠**：
   - Tier 1（核心 KPI）：利用 `MetricBlock` 展示数据库体积 + 表/索引计数 + 缓存命中率、活跃连接数 + 配额占比、认证用户/模式、运行中任务 + 死信/失败预警、对象存储、边缘函数，且每张卡支持 1 键直达对应功能区。
   - Tier 2（高频工作流与异常置顶）：引入 `StatusTabs` 切换 `综合概览 / 应用开发视角 / 平台运维视角`；按当前视角重排高频工作流入口（SQL、表、认证、函数、存储、API、日志、服务）；存在降级服务或死信任务时自动置顶 `FeedbackNotice` 与失败 Top 原因卡片。
   - Tier 3（按需侧栏）：全部健康且非运维视角时，运行时服务列表默认折叠为健康摘要；活跃 SQL 查询与最近注册用户按需展开，无数据时不渲染空壳。

### 3.3 平台根概览（`+page.svelte`）与全局壳层（`+layout.svelte`、`Sidebar.svelte`、`PlatformSidebar.svelte`）
- 修复原 `8px–11px` 微缩字号排版，提升桌面可读性。
- 接通全局 `⌘K / Ctrl+K` 搜索快捷键与 `Escape` 重置，增加按项目状态（全部 / 运行中 / 已暂停 / 其他）一键过滤胶囊。
- 去掉“数据库”列对 `project.ref` 的重复展示，替换为每项目的 **1 键快捷跳转（`SQL` / `表` / `认证` / `日志`）**；修复顶部“新建项目”直达 `/projects/create` 并保留“查看全部项目”入口。
- 宿主机系统运行详情（`systemInfo`）支持折叠/展开，并在全局侧栏展示真实登录会话用户名（`session.username`）、修复 `"GraphQL Explorer"` 未走 i18n、隐藏 `<Header>` 空通知铃铛与重复主题抽屉、并将组织面包屑改为返回 `/` 的可点击链接。

### 3.4 上游 `vibeunion/svadmin` PR 追踪（已在 `0.142.0` / `0.85.0` 消费）
- `vibeunion/svadmin#964`–`#969`、`#972`、`#976`、`#979` 已合入并随 `@svadmin/ui@0.142.0` / `@svadmin/core@0.85.0` 发布：涵盖 `MetricBlock` `href` 交互、`DataPanel` `collapsible` 模式、`DashboardPage` `toolbar`/`secondaryWidth` 透传、`FilterToolbar` 本地化与 `onClear`、`WorkspaceLayout` Tailwind v4 桌面双栏修复、`DataTableShell` 相对定位以及 monorepo 架构收口。

### 3.5 P0 / P1 / P2 竞品对标能力落地
1. **P0 高频开发路径（已完成）**：
   - `projects/+page.svelte` 接入 `FilterToolbar`、`StatusBadge`、状态筛选胶囊与每项目 1 键直达 `SQL / 表 / 认证 / 日志`。
   - `tables/[schema]/[table_name]/+page.svelte` 增加只读权限徽章与直达 `SQL / RLS Tester / Schema 关系图 / REST 文档` 快捷入口。
   - `sql/SqlEditor.svelte` 支持 `?sql=` / `?name=` URL 预填，并新增 5 套 PostgreSQL / RLS / 慢查询 SQL 模板菜单与性能报告/关系图跳转。
2. **P1 接入引导、排障分层与协作者 RBAC（已完成）**：
   - `project/[ref]/+page.svelte` 增加按 `table_count === 0` 自动展开的“4 步新手接入清单”；`api/+page.svelte` 全量接入 `ApiDocs.*` 中英文 i18n 并增加 `.env.local` 一键复制与 CLI 起步卡片。
   - `reports/+page.svelte` 拆分为“高频运行信号（支持带 `?service=` 参数直达日志）”与“专项体检”；`logs/+page.svelte` 恢复委托 `LogsViewer.svelte` 并读取 URL 参数预选服务与时间窗。
   - 新增 `src/lib/project-collaborators.ts` 与 `settings/collaborators/+page.svelte`，完整映射控制面 `owner / admin / member / viewer` 34 项能力矩阵、成员管理、一次性邀请令牌与 403 只读降级保护。
3. **P2 Schema 可视化、迁移预览、分支入口与函数模板（已完成）**：
   - 新增 `src/lib/schema-visualizer.ts` 与 `database/visualizer/+page.svelte`，实时查询 PostgreSQL 表/主键/外键并绘制交互式 ER 图（缩放、点击高亮关联表、跳转表数据与 SQL）。
   - `database/migrations/+page.svelte` 支持逐行展开查看只读迁移 SQL 语句与一键复制。
   - `database/+page.svelte` 增加分支入口，`settings/branches/+page.svelte` 补充迁移 Ledger 与 Schema 关系图跳转指引。
   - 新增 `src/lib/function-templates.ts` 并在 `functions/+page.svelte` 创建面板接入 5 套可一键载入的 Edge Function 起步模板。

## 4. 后续按原子问题推进计划（待真机验收）
1. **上游 PR 合入与版本消费（已完成）**：`web-console` 已升级至 `@svadmin/ui@0.142.0` / `@svadmin/core@0.85.0`，并移除 `project/[ref]/+page.svelte` 中的局部双栏 CSS 兜底。
2. **真实 Pigsty v4.6.0 / PG18 多项目主机验收（第 2–4 道验收门）**：在真机完成多项目隔离、加密密钥、`Patroni HA` 切换及协作者/Schema 关系图真实数据联调。

## 5. 本地验证边界说明
- 本轮已通过：`packages/web-console` 聚焦单测/编译 DOM 测试、`svelte-check`（0 errors / 0 warnings）、`vite build` 静态构建、`git diff --check`、以及本地 Playwright Chromium（拦截 `/auth/session` 与 `/v1/*` 夹具）多路由截图目检。
- 上述结果仅代表前端本地与契约测试证据，不构成真实 Pigsty 多项目主机部署或稳定基线第 2–4 道验收门通过证明。
