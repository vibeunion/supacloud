# 统一 CLI、编译器子命令与 MCP 参考手册

[English](cli-guide.md) | [简体中文](cli-guide.zh-CN.md)

SupaCloud 将项目研发（`supacloud`）、静态编译器（`supacloud-compiler`）、平台运维（`supacloud-admin`）、本机/宿主统一分发器（`supacloudctl`）、单文件运行时（`supacloud-standalone`）与仓库/生产就绪门禁工具（`supacloud-doctor`）明确分层，使日常业务迭代完全无需登录服务器 SSH 或接触集群全局凭据。

## 1. 命令行入口（默认纯 Rust 执行）与宿主机脚本矩阵

当本机或 `PATH` 中已安装编译好的原生二进制（`supacloud-cli`、`supacloud-admin` 或 `supacloud-platformd`）时，`supacloud`、`supacloud-admin` 与 `supacloudctl` **默认直接由纯 Rust 原生执行**；仅将应用编译命令（`supacloud app *`）与 TS Edge Function 打包（`edge_functions deploy --path`）桥接给项目本地 `@supacloud/compiler`（`supacloud-compiler`），彻底消除全局 CLI 与项目编译器版本漂移。如需显式回退至旧版 TypeScript 启动路径，可设置 `SUPACLOUD_FORCE_LEGACY=true`（或 `SUPACLOUD_PREFER_NATIVE_CLI=false` / `SUPACLOUD_PREFER_NATIVE_ADMIN=false` / `SUPACLOUD_PREFER_NATIVE_UMBRELLA=false`）。

| 命令 / 脚本 | 所属 Package / Crate | 使用对象与职责边界 |
| --- | --- | --- |
| `supacloud` | `crates/cli` 默认 + `@supacloud/cli` 启动器 | 项目开发者与 AI Agent：纯 Rust 控制面交互（`project`、`logs`/`tail`、`secrets`、`gateway`、`storage`、`edge_functions`、`scheduled_functions`、`frontend`、`release`/`mutations`/`ship`/`deploy`、`remote-dev`、`database`/`db`/`supabase`、`auth`、`oauth_clients`、`queue`、`branch`、`workspace`、`lite`、`ai`、`completion`、`mcp`），`app *` 与函数打包委托给 `@supacloud/compiler` |
| `supacloud-compiler` | `@supacloud/compiler` | 应用静态编译器、Metalama Fabric 织入器、`277` 项 `SC1xxx`–`SC8xxx` 诊断、双模式 `publishAot`（`false | true`，含可选 `"compatible"` CLI 诊断桥）/ Stage-2 `derive-binary` 与 `explain-aot` 分析器、离线 `aspects --html` / SARIF 2.1.0（`--sarif`）、`doctor --production` 生产准入门禁、OpenAPI 3.1 / GraphQL / 多语言 `client-sdk` 生成器、`migrate` 自动源码迁移与 `lsp` 语言服务器 |
| `supacloud-admin` | `crates/admin-cli` 默认 + `@supacloud/admin` 启动器 | 平台运维人员：纯 Rust 多租户 `project` 引导与生命周期、`gateway` 路由与 TLS、加密热生效 `platform` 动态参数、服务控制、备份与 Patroni 切换、升级事务、磁盘水位 GC、`secrets`、`completion` 及带外 `ssh`（`ping`/`versions`/`doctor`/`diagnose-plan`/`exec`） |
| `supacloudctl` | `crates/platformd` / `crates/ops-tooling` 默认 + `supacloud` 启动器 | 开发机与宿主机统一分发器：原生分发 `supacloudctl cli ...` 与 `supacloudctl admin ...`，并执行宿主机离线生命周期命令（`status`、`switch`、`preflight-db`、`rollback`、`cleanup`、`addon`） |
| `supacloud-standalone` | `crates/standalone` | 本地优先与单项目单二进制运行时（`start`、`stop`、`status`、`keys`、`migrate`），内置私有 `0700` Unix Socket PostgreSQL、纯 Rust Realtime、`/_studio` 与内嵌 `SCR1` Bun Worker |
| `supacloud-doctor` | `crates/repo-doctor` | 原生仓库边界、`production-readiness` 表面冻结门禁（`docs/production-readiness-matrix.json`）、多窗口 `soak` 压测巡检与传输等价性校验工具 |
| `setup.sh` / `install.sh` / `switch.sh` | 根目录宿主脚本 + `crates/installer` | 裸机验签引导（`setup.sh`）、运行档次安装与 systemd 单元生成（`install.sh`）及配置/档次原子切换（`switch.sh`） |

## 2. 项目 CLI 凭据与环境解析优先级

`supacloud` 按确定性顺序解析目标项目上下文（全量环境变量说明见[环境变量与运行期配置参考手册](environment-reference.zh-CN.md)）：

1. 显式命令行参数：`--env <name>`（`-e`）、`--env-file <path>`、`--ref <project-ref>`，以及生产受保护写操作必填的 `--confirm-production <project-ref>`；
2. 环境变量：`SUPACLOUD_API_URL` 或 `SUPABASE_URL`，配合 `SUPACLOUD_API_TOKEN`、`SUPACLOUD_ACCESS_TOKEN` 或 `SUPABASE_SERVICE_ROLE_KEY`；
3. 显式命名的 `.env.supacloud.<name>` 环境档案、`supacloud.json` / `supacloud.environments.json` 绑定以及符合 XDG Base Directory 规范（`$XDG_CONFIG_HOME/supacloud/`）的已保存多环境命名 Profile 凭据与每 Profile 独立 HTTP/SOCKS 代理配置（裸 `.env` 文件绝不会被隐式自动加载；历史项目可执行 `supacloud env migrate --include_dotenv` 显式导入）。请始终通过 `supacloud project endpoints` 读取权威访问地址，不要手工拼接域名。

## 3. 项目研发 CLI 命令分组（`supacloud`）

| 命令域 | 代表性命令 |
| --- | --- |
| `dev` & `lite` | `supacloud dev`、`supacloud lite dev --studio --apphost`、`supacloud lite handoff`、`supacloud lite auth_dev_tokens`、`supacloud lite migrate`、`supacloud lite complete --module_file supabase/db/modules.ts` |
| `app`（Vibecoding 与交付） | `app init`（`--template minimal\|client\|command\|model-command\|fullstack\|enterprise-vibecoding`、`--frontend react\|vue\|svelte\|none`、`--governance starter\|standard\|enterprise`）、`app generate`（`--kind slice\|tx-command\|members\|feature\|module\|controller\|command\|query\|job\|aspect\|contract\|delivery-host`）、`app context`、`app check`、`app verify --changed`、`app doctor [--production]`、`app fix --from-doctor`、`app heal`、`app smoke`（`--dist-dir`、`--max-js-chunk-bytes`、`--reject-dist-placeholders`、`--verify-agent-discovery`、`--oidc-client-id`、`--browser-smoke`）、`app schema-diff`、`app graduate`、`app preview`、`app promote` |
| `db` / `database` / `supabase` | `db context`、`db lint`、`db explain`、`db module_check`、`db role_check`、`db plan`、`db apply --approved_digest`、`database query`（只读）、`database delivery_migration_plan`、`database baseline_migrations --dry_run`、`supabase migration_new`、`supabase push --dry_run` |
| `ship` / `deploy` / `edge_functions` | `ship preflight`、`ship deploy`、`ship status`、`supacloud --env <env> deploy`、`edge_functions deploy`（`--prebundled-path`、`--auto-cas`、`--verify-jwt`）、`edge_functions deploy_manifest --atomic`、`edge_functions activate`、`edge_functions config` |
| `frontend` / `storage` / `queue` / `schedules` | `frontend deploy`、`frontend releases`、`frontend rollback`、`frontend prune_releases --keep 20 [--apply]`、`storage config_*`、`queue list`、`schedules list` / `scheduled_functions list`、`secrets upsert`、`branch create` / `promote` |
| `remote-dev` / `ai` / `mcp` | `remote-dev start`（免 SSH `/v1/projects/:ref/dev-sessions` 隧道调试）、`ai show_skill`、`ai install_skill --target codex\|claude\|agents`、`mcp config --local`、`mcp serve --project-dir .` |

## 4. 静态编译器全量子命令速查（`supacloud-compiler`）

在任意 `@supacloud/app` 工程内通过 `bunx supacloud-compiler <subcommand>` 调用（共 34 个子命令）：

| 子命令 | 功能与关键参数 |
| --- | --- |
| `compile [rootDir]` | 解析 AST，校验 DI/Fabrics/契约，写出 `generated/*` 与 `.supacloud/ai-digest.md`（支持 `--vcs-clean` 封闭构建干净源码门禁与 `--sarif <file\|->`） |
| `check [rootDir]` | 只读零漂移检查（`--strict`、`--strict-deprecations`、`--vcs-clean`、`--offline`、`--sarif <file\|->`、`--json`）；生成物或契约漂移时返回非零退出码 |
| `dev [rootDir]` | 增量监听编译（`--debounce <ms>`）；报错时保留最后一次健康产物 |
| `diagnostics [rootDir]` | 输出结构化 `SC1xxx`–`SC8xxx` 编译器与治理诊断 JSON（`--json`）或 GitHub Code Scanning / IDE 原生 SARIF 2.1.0 报告（`--sarif`） |
| `doctor [rootDir]` | 按 `source` / `artifact` / `runtime` 分层诊断项目健康度（`--production` 拒绝警告、`starter` 档位、不完整契约与非零 `eval` 产物；`--json`） |
| `graph` / `health-graph` | 输出模块依赖拓扑（`graph`）或带权重的架构健康图（`health-graph --json`） |
| `explain <name>` | 解释指定模块、Provider、外部 Token 或静态 Command 执行管线 |
| `context <name>` | 为 AI Agent 输出收敛邻域上下文包（支持 `--delivery-manifest` / `--delivery-target` / `--events` 关联不可变构建快照） |
| `dev-context` / `environment-bindings` | 只读导出本地开发期上下文（`dev-context`）与运行期所需的密钥/能力绑定清单（`environment-bindings`） |
| `aot [rootDir]` | 审计逐路由 TypeBox 静态 AOT 覆盖率、ZModel 绑定（`--zmodel`）与回退原因（`--target`、`--json`） |
| `explain-aot <entrypoint>` | 在临时隔离目录执行 `bun build --compile --aot --explain=json`，按频次输出慢路径成因（`--app-only`、`--limit <n>`、`--timeout-ms <ms>`、`--json`） |
| `aspects [rootDir]` | 预览 Metalama Fabric 织入统一 Diff（`--diff [--ade]`）、单页零脚本离线双栏 HTML 审查报告（`--html <file\|->`）、`.mlsym` 自省（`--introspect`）与跨 `supacloud.workspace.json` 全仓聚合自省（`--workspace`），或执行 `divorce` 物理物化退网（`--materialize [--strip-config] [--write]`） |
| `lens` / `semantic-diff` | 计算 `sourceHash` + `semanticHash` 语义身份（`lens [--detail]`），并对比两份快照拦截治理退化（`semantic-diff <base.json> <current.json>`） |
| `preview-fix` / `fix <fix.json>` | 校验语义化 AST 自动修复（`fix` 默认只读预览，传 `--write` 原子落盘）或预览事务/幂等策略变更（`preview-fix`） |
| `migrate` / `migration-assess` | 执行确定性 AST 升级迁移（`migrate [--write]`，覆盖已退役 `SC9001`–`SC9009`、`hostTarget` 与 `balanced` `aotProfile`）或生成只读升级评估（`migration-assess --json`） |
| `plan` / `build-delivery` | 只读预览交付目标拓扑（`plan --json`）并在隔离子进程构建 Stage-1 零 `eval` `DeliveryObject`（`build-delivery --json`，保留 `bundle/index.aot.ts` 类型 sidecar） |
| `release-evidence` | 校验不可变 Stage-1 零 `eval`、AOT 能力与命令治理证据（`--delivery-manifest <file> --delivery-target <name> --json`） |
| `derive-binary <bundlePath>` | 将经 SHA-256 校验的 Stage-1 产物派生为独立可执行文件（`--expected-sha256 <hex> --out <file> --tier <compatible\|aot-compatible\|native-aot>`、`--pgo-auto`、`--aot-order`、`--bytecode-order`、`--no-compile-runtime`、`--invariant-globalization`、`--trim-locales`、`--external-sourcemap`、`--json`） |
| `bundle-edge <entrypoint>` | 打包 Edge Function 入口，注入 ES3 虚拟原生 Shim 并强制校验 `verifyZeroEval`（`--out`、`--slug`、`--file-type <stub\|memory-only>`、`--verify-zero-eval`、`--json`） |
| `openapi-export` / `openapi-diff` | 将 `generated/openapi.ts` 导出为独立 JSON（`openapi-export <module> <out.json>`）并在 CI 阻断破坏性接口变更（`openapi-diff <base.json> <current.json>`） |
| `graphql-schema` / `graphql` | 导出/核验按角色隔离的 Postrust GraphQL SDL（`graphql-schema --url ... --key-env ... [--check]`），并执行 `graphql compatibility`、`graphql diff` 或 `graphql roles` |
| `database-contracts <config.json>` | 生成或零写盘核验（`--check`）Postrust + ZModel + RPC + GraphQL 统一 `database.manifest.json` 与 `data-catalog.json` |
| `client-sdk` | 基于 `data-catalog.json` / `openapi.json` 生成多语言强类型客户端 SDK（`--lang <python\|go\|dart> --out <dir> --package <name>`） |
| `mcp-tool <toolName>` | 直接离线执行 6 项 `Metalama.Mcp` 对齐的只读编译器分析工具（`--project <dir>`、`--args <json>`） |
| `lsp` / `content-mapper` | 启动基于 stdio 的 `SupaCloudLanguageServer`（`lsp [--root <dir>]`）或运行 TypeScript 7 `.svelte` / 领域文件虚拟内容映射器（`content-mapper`） |

### 4.1 离线切面织入双栏审查报告（`aspects --html`）、SARIF 2.1.0 代码扫描（`--sarif`）与 6 项只读编译器 MCP 工具

`--html`（专用于 `aspects`）与 `--sarif`（支持 `diagnostics`、`check`、`compile`）均支持传入文件路径或 `-`（流式输出至 `stdout`），无需联网或启动数据库即可在本地、内网审计环境与 GitHub Actions CI 中产出确定性治理证据：

```bash
# 1. 生成全项目（或通过 --target 按模块/端点过滤）零脚本离线切面织入双栏 HTML 审查报告
bunx supacloud-compiler aspects --root ./src --out ./generated --html ./reports/aspects-review.html
bunx supacloud-compiler aspects --target orders --html ./reports/orders-aspects.html

# 2. 导出带 dry-run QuickFix 预计算替换补丁的 OASIS SARIF 2.1.0 静态扫描报告
bunx supacloud-compiler diagnostics --root ./src --out ./generated --strict --sarif ./reports/compiler.sarif

# 3. 在 CI 零漂移与封闭源码树（--vcs-clean）门禁中同步写出 SARIF 产物
bunx supacloud-compiler check --strict --vcs-clean --sarif ./reports/supacloud.sarif
```

#### 离线双栏 HTML 报告（`aspects --html`）的四层审计结构

对齐 `Metalama.Extensions.HtmlWriter`（`2026.1` LTS），输出文件不含任何 `<script>` 标签与外部 CDN 引用，并对所有源码与审计备注执行全量 HTML 实体转义：

1. **顶部 `.mlsym` 语义哈希与 6 项 KPI 卡片**：展示 `supacloud.aspects.introspection.v1` 的 64 位 SHA-256 `Semantic Hash`，汇总模块数、操作总数、织入绑定数、`Direct Fast-Path`（零切面单态直调）与 `Pipeline Routes`（静态展开洋葱链）分布及活跃豁免数。
2. **反向切面使用矩阵（Reverse Aspect Usage Index）**：按 `Aspect Symbol -> Bound Operations` 倒排展示每个切面（含编译器自动生成的内联契约切面 `createInline_*ContractAspect`）绑定的全部路由、Command 与 Job。
3. **逐操作 8 层溯源表与双栏展开代码对比（Before vs After Weaving）**：上方列出切面拓扑序号、来源层级（`defaultAspects` / `moduleFabric` / `controllerFabric` / `contracts` / `route` 等）、角色与常量折叠参数；下方并排展示 `Authored Boundary (Before Weaving)` 与 `Static AOT Woven Pipeline (After Weaving)`（零切面操作标记绿色 `direct` 徽章）。
4. **受审治理豁免台账（Audited Governance Exemptions Ledger）**：集中公示全项目所有 `skipAspects` 与 `suppressDiagnostics`（含参数级 `target`）的边界位置与必填 `reason` 审计理由。

#### 带预计算 QuickFix 补丁的 OASIS SARIF 2.1.0 载荷结构

当命中具备确定性 AST 修复器的诊断（例如 `SC6024` 禁用 `Math.random()`、`SC4253` 遗留包替换、`SC4254` 单态对象键重排或 `SC4255` ZModel 复合索引补齐）时，`createSarifReportWithFixes` 会在内存中以 `dryRun: true` 预执行 `applyDiagnosticFix`，将 1-based 源码区间与精确替换文本写入 `results[].fixes`：

```json
{
  "version": "2.1.0",
  "runs": [
    {
      "tool": {
        "driver": {
          "name": "@supacloud/compiler",
          "semanticVersion": "0.163.0",
          "informationUri": "https://supacloud.dev/",
          "rules": [
            {
              "id": "SC6024",
              "name": "source-insecure-randomness",
              "helpUri": "https://supacloud.dev/errors/SC6024",
              "defaultConfiguration": { "level": "error" }
            }
          ]
        }
      },
      "results": [
        {
          "ruleId": "SC6024",
          "level": "error",
          "locations": [
            {
              "physicalLocation": {
                "artifactLocation": { "uri": "orders.module.ts", "uriBaseId": "%SRCROOT%" },
                "region": { "startLine": 50, "startColumn": 1 }
              }
            }
          ],
          "fixes": [
            {
              "description": { "text": "Apply SupaCloud QuickFix (replace_insecure_random) on orders.module.ts" },
              "artifactChanges": [
                {
                  "artifactLocation": { "uri": "orders.module.ts", "uriBaseId": "%SRCROOT%" },
                  "replacements": [
                    {
                      "deletedRegion": { "startLine": 50, "startColumn": 1, "endLine": 50, "endColumn": 89 },
                      "insertedContent": {
                        "text": "    return { orderId: \"ord_01\", status: \"approved\", token: crypto.randomUUID() };"
                      }
                    }
                  ]
                }
              ]
            }
          ]
        }
      ]
    }
  ]
}
```

#### 6 项只读编译器 MCP 工具速查（`supacloud mcp serve` / `supacloud-compiler mcp-tool`）

| MCP 工具名 | 核心参数（`--args '<json>'`） | 用途 |
| --- | --- | --- |
| `app_aspect_introspect` | `{ "target"?: string, "aspect"?: string, "workspace"?: boolean }` | `O(1)` 查询单应用或跨 `supacloud.workspace.json` 的 `.mlsym` 8 层切面溯源链、合并参数与豁免项 |
| `app_aspect_preview_diff` | `{ "target"?: string, "format"?: "ade" \| "unified" }` | 预览织入前后的词法 Token Diff、ADE 审查摘要与内联 Mermaid 切面管线图 |
| `app_syntax_pattern_search` | `{ "pattern": string, "maxMatches"?: number }` | 使用 `$(var)` 元变量在 Rust Oxc / TS AST 上执行跨文件语法结构检索 |
| `app_compiler_diagnostics_sarif` | `{ "strict"?: boolean }` | 返回内存态 OASIS SARIF 2.1.0 诊断日志与 dry-run QuickFix 补丁 |
| `app_diagnostic_explain` | `{ "code": string }` | 离线检索 `docs/errors/SC*.md` 全部 277 项错误码说明、违规反例与修复步骤（支持 `SC4258` 或语义别名） |
| `app_code_metrics` | `{ "module"?: string, "kind"?: string, "minCyclomaticComplexity"?: number }` | 统计模块与操作的方法圈复杂度、语句数、源码行数与构造器 DI 扇入数 |

#### GitHub Actions CI 代码扫描与 HTML 构件归档片段

```yaml
- name: Run SupaCloud Governance Gate & Emit SARIF + HTML Weaving Report
  run: |
    bunx supacloud-compiler aspects --html ./reports/aspects-review.html
    bunx supacloud-compiler check --strict --vcs-clean --sarif ./reports/supacloud.sarif

- name: Upload SARIF 2.1.0 to GitHub Code Scanning
  if: always()
  uses: github/codeql-action/upload-sarif@v3
  with:
    sarif_file: ./reports/supacloud.sarif
    category: supacloud-compiler

- name: Archive Offline Aspect Weaving HTML Workbench
  if: always()
  uses: actions/upload-artifact@v4
  with:
    name: supacloud-aspects-html-report
    path: ./reports/aspects-review.html
```

## 5. 多函数原子发布与 Stage-2 AOT 二进制交付

### 多函数原子清单契约

批量云函数更新采用 `edge_functions deploy_manifest --atomic` 实现的确定性清单契约：

```bash
supacloud edge_functions deploy_manifest --atomic --manifest ./supacloud.functions.json
```

该命令对清单内全部函数统一校验 `verifyZeroEval` 与 `compat_epoch >= 2` 兼容纪元，预热全部候选产物（支持最大 `600 MiB` 多文件函数包上传）后通过 CAS 原子切换激活指针，杜绝灰度中途出现新旧版本混跑。

<a id="bind-a-function-database"></a>
### 绑定云函数数据库凭据与允许密钥

对于受信任项目中的同步 `model-command` 函数，通过 `secrets upsert` 与 `edge_functions deploy` 绑定请求作用域数据库访问能力与白名单密钥，禁止在产物代码中硬编码静态 `DATABASE_URL`：

```bash
supacloud secrets upsert --ref <project-ref> --from-env ORDER_SIGNING_KEY
supacloud edge_functions deploy --ref <project-ref> --slug orders-api --path ./supabase/functions/orders-api --expected-active-version 1 --expected-activation-id <uuid>
```

### Stage-2 应用二进制派生（`delivery_tier`、`derive-binary` 与 `explain-aot`）

编译后的应用 HTTP/Worker 发布包默认采用 `delivery_tier: "js-bundle"`（在 `Bun.serve` + JSC FTL JIT 上直接执行零 `eval` Stage-1 `bundle/index.js`）。项目可在应用运行配置中全局或按目标（`targets[].delivery_tier`）开启宿主机本地 Stage-2 共享运行时 `native-aot` 派生或 `auto` 自动晋升：

```json
{
  "bun_version": "1.5.0",
  "delivery_tier": "auto",
  "targets": [
    {
      "name": "api",
      "kind": "http",
      "hosts": ["orders-api.internal"],
      "delivery_tier": "native-aot"
    }
  ]
}
```

| `delivery_tier` | 托管平台 `opsd` / `control-bff` 行为 |
| --- | --- |
| `js-bundle`（默认） | 在宿主机共享 Bun 运行时（JSC FTL JIT）上直接执行 Stage-1 `bundle/index.js` |
| `native-aot` | 仅限同 ABI 宿主机：强制要求并编译已核验的 `bundle/index.aot.ts`（缺失或损坏直接失败关闭），参数 `--compile --aot --no-compile-runtime --disallow-code-generation-from-strings=strict --no-compile-function-source --define __SUPACLOUD_PURE_AOT__=true`（不加 `--trim`，可选 `--aot-order=pgo.order`），通过 `bun --aot-program-file <artifact>` 启动 |
| `auto` | 仅控制面配置态：当 `opsd` 核验 `bundle/aot.json`（`pureAotCompatible == true`、`recommendedDeliveryTier == "native-aot"`）与 `bundle/index.aot.ts` 且 `bun_version >= 1.5.0` 时由 `control-bff` 自动晋升为 `native-aot`，否则回退为 `js-bundle` |

在本地或 CI 从不可变 Stage-1 产物派生双模式独立单文件二进制（`--tier <compatible|native-aot>` 及可选过渡诊断桥 `aot-compatible`，可选 `--pgo-auto`）并分析慢路径：

```bash
bunx supacloud-compiler explain-aot ./src/index.ts --app-only --limit 20 --json

bunx supacloud-compiler derive-binary ./generated/delivery/objects/<objectId>/bundle/index.aot.ts \
  --expected-sha256 <64-hex-sha256> \
  --out ./dist/orders-api \
  --tier native-aot \
  --pgo-auto \
  --json
```

详见[双模式 PublishAot 治理规范](architecture/tiered-aot-governance.zh-CN.md)。

## 6. 多应用单仓拓扑（`supacloud.workspace.json`）

包含多个业务应用的单仓在根目录声明唯一的 `supacloud.workspace.json`（`schema: "supacloud.workspace.v1"`）：

```json
{
  "schema": "supacloud.workspace.v1",
  "applications": [
    {
      "id": "orders-api",
      "path": "apps/orders-api",
      "environments": { "staging": { "project_ref": "ord_stg" } }
    }
  ],
  "shared_paths": ["packages/*", "tools"]
}
```

`shared_paths` 标识仓内共享包路径（支持精确目录如 `"tools"` 或相对通配如 `"packages/*"`），通过 `supacloud workspace plan --env staging` 规划受变更影响的应用发布。

## 7. 平台运维 CLI（`supacloud-admin`）与本地/远端 MCP

```bash
npx @supacloud/admin status
npx @supacloud/admin project list
npx @supacloud/admin project bootstrap --file ./project-bootstrap.yml
npx @supacloud/admin gateway upsert_route --ref <ref> --route_id api --hosts "api.example.com" --paths "/*" --upstream 127.0.0.1:9112
npx @supacloud/admin platform effective_settings
npx @supacloud/admin platform create_backup
npx @supacloud/admin platform upgrade_trigger --version <published-version>
```

- **本地研发工作区 MCP（`supacloud mcp serve --project-dir .`）**：暴露 23+ 项工程与编译器工具——包括项目/数据库治理工具（`project_status_and_handoff`、`db_schema_and_rls`、`run_rls_matrix`、`app_context`、`app_compiler_check`、`app_generate_slice`、`app_doctor`、`app_fix`、`app_verify`、`app_schema_diff` 等）以及对标 `Metalama.Mcp` 的 **6 项只读编译器分析工具**（`app_aspect_introspect`、`app_aspect_preview_diff`、`app_syntax_pattern_search`、`app_compiler_diagnostics_sarif`、`app_diagnostic_explain` 离线检索全部 277 项 `SCxxxx` 文档、`app_code_metrics` 圈复杂度与代码度量）——同时提供 `< 4 KB` `supacloud://project/ai-digest`、`.mlsym` 对齐的切面自省资源 `supacloud://project/aspects-introspection` 以及 3 项支持推送订阅的运行时资源（`supacloud://local/{preview-errors,traces,doctor}`）。
- **远端运维 MCP**：承载于 `platformd` 的 Streamable HTTP MCP，受协作者 RBAC 与**只出方案不自动改生产（plan-only）**写安全边界严格约束。
