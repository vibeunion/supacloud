# RFC：AI/MCP Gateway 作为 SupaCloud 第六大平台原语

- 状态：Draft（Architecture Standard Proposal）
- 适用范围：`crates/ai-gateway`、`crates/data-gateway`、`crates/pingap-edge`、`packages/management-api`、`packages/db`、`packages/app`、Elygate 控制面
- 关联文档：`docs/feature-development.md`、`docs/architecture/static-aop.md`、`docs/edge-runtime-guide.md`
- 目标读者：平台内核 / 控制面 / 数据面 / SDK 维护者

## 1. 背景与平台定位

### 1.1 现状

SupaCloud 当前的自托管 BaaS 形态已经稳定提供五大平台原语：

| # | 原语 | 承载 | 契约边界 |
|---|------|------|----------|
| 1 | Database | PostgreSQL（`supa_<ref>` 每项目一库）+ PostgREST | RLS / Data Gateway |
| 2 | Auth | GoTrue | JWT / 角色 |
| 3 | Storage | Storage 服务 | 对象 / 策略 |
| 4 | Realtime | Rust Gateway（`wss://<project-api-host>/realtime/v1/websocket`） | 发布订阅 |
| 5 | Edge Functions | Edge Runtime | 请求级执行 |

应用侧的 AI 能力目前是"用户自带脚本 + 临时密钥"的旁路状态：没有统一的模型出口、没有配额与预算强制、没有调用审计、没有 MCP 工具治理，也无法在多模型供应商之间做无发版切换。

### 1.2 升级判断

SupaCloud 的定位从 **自托管 BaaS** 升级为 **AI & Agent-Native 应用底座**：

- 应用的一等公民从"表 + 函数"扩展为"表 + 函数 + **模型与工具**"。
- Agent 成为典型的应用运行时组件，其数据面需要 低延迟流式代理、工具协议归一化、预算与租约、可审计。
- 平台必须让"调用一次模型/工具"和"读写一行数据"具有同等的治理等级：身份、配额、审计、多租户隔离缺一不可。

因此引入 **AI/MCP Gateway** 作为与 DB/Auth/Storage/Edge 并列的**第六大平台原语**。

### 1.3 设计目标

1. **单一出口**：项目内所有模型与 MCP 调用经由 `<project-api-host>/ai/v1/*` 与 `/mcp/*`。
2. **热路径在 Rust**：SSE、HTTP/2、路由匹配、熔断、MCP 代理、批量计量在数据面完成，控制面故障不阻断推理流量。
3. **契约驱动**：AI 原语的声明在 `supacloud.json` 的 `ai` 段，与数据库/策略同源生成与迁移。
4. **强制治理**：身份绑定、FORCE RLS、预算租约、追加写账本由控制面强制，数据面无绕过通道。
5. **无发版扩展**：新增长尾供应商优先走声明式映射，其次走可插拔扩展，不改内核发布节奏。

### 1.4 非目标

- 不在内核实现模型训练、微调、向量数据库或 Agent 编排 DSL。
- 不在数据面实现计费结算逻辑（只产生不可变计量事件）。
- 不引入第二套鉴权体系：AI 原语复用项目 JWT / API Key 与角色模型。
- 不把 Elygate 企业控制面能力下沉进 SupaCloud 社区内核。

## 2. 平台核心 vs Elygate 产品边界

### 2.1 分层模型

```
┌─────────────────────────────────────────────────────────────┐
│ Elygate 旗舰企业控制面（多租户运营、长尾 Sidecar 扩展）        │
├─────────────────────────────────────────────────────────────┤
│ SupaCloud 控制面（Bun + ZenStack, Management API）           │
│  身份 · FORCE RLS · 审批 · 计费 · 配置下发 · 编排             │
├─────────────────────────────────────────────────────────────┤
│ SupaCloud Rust 数据面微内核（热路径）                         │
│  crates/ai-gateway · crates/data-gateway · crates/pingap-edge│
└─────────────────────────────────────────────────────────────┘
```

### 2.2 职责切分表

| 能力 | SupaCloud Rust 数据面微内核 | Elygate 旗舰企业控制面 / Sidecar |
|------|----------------------------|----------------------------------|
| 协议入口 | HTTP/2 与 SSE 转发、OpenAI/Anthropic/Gemini/MCP 入口 | 企业级域名、私有网络接入、专线 |
| 路由匹配 | 无锁路由表（按项目/模型/协议维度） | 策略编排、灰度与跨区调度 |
| 供应商选择 | 静态优先级 + 熔断 + 健康探测结果 | 成本/延迟/合规多维策略决策 |
| 声明式映射 | `declarative.rs` 运行时加载（L2） | 映射模板仓库、企业私有映射下发 |
| 长尾协议 | 扩展加载点 + 能力调用 ABI（L3） | Elygate Sidecar 实现与镜像分发 |
| 计量 | 异步批量产出 `usage_events` | 计费聚合、账单、成本分摊、结算 |
| 预算 | 读取本地租约并强制快速拒绝 | 租约授予、审批、调整、超额告警 |
| 身份 | 校验 JWT/Key 签名与项目绑定 | 企业 SSO、SCIM、组织与成员管理 |
| 审计 | MCP 调用与工具审批事件写入账本 | 审计检索、留存策略、合规导出 |
| 配置运维 | 消费 `pg_notify` 热刷新，不回调控制面 | 控制台、审批流、发布与回滚 |
| 部署形态 | 每项目/每节点常驻，轻量无状态 | 独立集群、可插拔 Sidecar 生命周期管理 |

### 2.3 硬边界

- **控制面不可位于推理热路径**：控制面宕机时，数据面按最后一次有效配置继续服务并拒绝超预算请求。
- **数据面不含业务逻辑**：任何"按组织计费""审批流"逻辑必须留在控制面，数据面只上报事实事件。
- **Elygate 不进内核仓库**：内核只暴露 L3 扩展点与稳定 ABI，Elygate 以构建产物/Sidecar 形式接入。
- **不共享数据库写权限**：Elygate 只通过控制面提供的接口读写；数据面账本为追加写。

## 3. 双语言分层铁律

### 3.1 语言分工

| 语言栈 | 归属 | 允许做的事 | 禁止做的事 |
|--------|------|------------|------------|
| Rust | 数据面亚核（`crates/ai-gateway`、`crates/data-gateway`、`crates/pingap-edge`） | HTTP/2 复用、零拷贝 SSE 转发、无锁路由与连接池、熔断、MCP 代理、异步批量计量、协议编解码 | 业务规则、审批流程、账单计算、动态生成 SQL、运行期反射式插件发现 |
| Bun + ZenStack | 控制面（`packages/management-api`、`packages/db`、`packages/app`） | 配置 CRUD、FORCE RLS 强制、审批与计费、业务编排、声明式契约校验、租约授予、迁移治理 | 进入推理热路径、按请求逐个转发模型流量、缓存响应流 |

### 3.2 热路径判定规则

一个操作属于热路径，当且仅当它位于**单次模型/工具调用的同步响应路径**上：

- 命中热路径 → 必须 Rust 实现。
- 仅在配置变更、审批、结算、统计时触发 → Bun + ZenStack 实现。

### 3.3 数据面质量约束

- 数据面不得引入 `unwrap()`/panic 于请求路径，错误统一转为协议级错误响应。
- SSE 转发不得做整包缓冲；首字节延迟与背压为受测指标。
- 路由表为不可变快照，热刷新通过原子指针交换完成，无锁读。
- 计量事件写入必须为追加写、可批量、可丢弃重试失败但不可丢失已确认请求。
- 数据面对控制面的依赖只允许通过 PG（读取配置/租约、写入事件）与 `pg_notify`，不引入 RPC 回调。

### 3.4 契约所有权的语言归属

- TypeBox 公共契约（对外类型）在 Bun 侧定义并生成。
- 数据面消费的 wire 契约由生成产物提供，Rust 侧不手写两份协议。
- 配置先行落库、再热刷新；数据面永不成为配置的真实来源（source of truth）。

## 4. 三层协议拓展模型

### 4.1 分层概览

| 层 | 名称 | 接入成本 | 覆盖对象 |
|----|------|----------|----------|
| L1 | 内置核心协议族 | 内核内置 | OpenAI Chat/Responses、Anthropic、Gemini、MCP |
| L2 | 声明式映射 | 零发版（配置） | 与 L1 同构但字段/路径/鉴权有差异的供应商 |
| L3 | 可插拔长尾扩展 | 独立产物 | 异构协议、私有鉴权、企业专有协议 |

### 4.2 L1 内置核心协议族

内置协议族负责完整的请求/响应语义，数据面直接编解码：

- **OpenAI Chat Completions / Responses**：流式 chunk、`usage` 字段、工具调用（function calling）。
- **Anthropic Messages**：`content` 分块、`delta` 事件、`stop_reason`。
- **Gemini generateContent**：候选块与安全元数据。
- **MCP**：JSON-RPC over HTTP/SSE，`initialize`、`tools/list`、`tools/call`、`resources/*`、`prompts/*`。

L1 只做**协议归一化**，不做业务语义：归一化后的事件写入计量账本，原始方言在响应中还原以保持客户端兼容。

### 4.3 L2 声明式映射（`declarative.rs`）

目标：同一协议族下的新供应商，仅通过配置即可接入，不需要发布内核。

映射声明描述四类差异：

1. **端点与路径**：base URL、path 模板、方法。
2. **鉴权注入**：header 名称、前缀、查询参数位置。
3. **字段映射**：请求/响应/流式事件字段的重命名、嵌套路径、默认值。
4. **能力开关**：是否支持流式、工具调用、`usage`、系统提示词位置。

约束：

- 映射表达式为受限白名单语法（点路径 + 常量 + 条件选择），不允许脚本求值。
- 无法表达的能力必须显式降级并上报，不允许静默丢弃字段。
- 映射校验在控制面发布阶段完成，数据面仅做解析与拒绝（fail-fast）。

### 4.4 L3 可插拔长尾扩展

适用场景：L2 无法表达的异构协议、企业私有鉴权、私有计费口径。

接入形态：

- **Wasm 扩展**：数据面承载，沙箱内执行协议适配与字段变换，无网络与文件系统权限，仅通过宿主提供的受限能力调用。
- **Edge 扩展**：以 Edge Function 形式做前置/后置加工，适合低频长尾与租户自定义。
- **Elygate Sidecar**：企业场景下的独立进程，与数据面通过本地 socket 通信，不进入内核代码。

扩展 ABI 稳定性：ABI 变更走版本化且至少兼容一个小版本；扩展失败不得影响 L1/L2 路径。

## 5. 声明式契约与数据治理

### 5.1 `supacloud.json` 的 `ai` 原语段

AI 原语与数据库/策略同级声明，由控制面校验并物化为 `ai_gateway_configs` 记录：

```json
{
  "project": "demo",
  "ai": {
    "enabled": true,
    "providers": [
      {
        "id": "openai-primary",
        "protocol": "openai-chat",
        "endpoint": "https://api.openai.com/v1",
        "auth": { "type": "secret", "ref": "OPENAI_API_KEY" },
        "models": ["gpt-4.1", "gpt-4.1-mini"],
        "priority": 10
      },
      {
        "id": "acme-gateway",
        "protocol": "openai-chat",
        "endpoint": "https://ai.acme.internal/v1",
        "auth": { "type": "header", "name": "x-api-key", "secretRef": "ACME_AI_KEY" },
        "mapping": "acme-openai-chat",
        "priority": 20
      }
    ],
    "mappings": [
      {
        "id": "acme-openai-chat",
        "protocol": "openai-chat",
        "capabilities": { "stream": true, "tools": false, "usage": true },
        "request": { "model": "model", "messages": "input.messages" },
        "response": { "usage.prompt": "meta.input_tokens" }
      }
    ],
    "routes": [
      { "match": { "model": "gpt-*" }, "provider": "openai-primary" },
      { "match": { "model": "acme/*" }, "provider": "acme-gateway" }
    ],
    "limits": {
      "budget": { "currency": "usd", "monthly": 500 },
      "rate": { "rpm": 600, "tpm": 200000 }
    },
    "mcp": {
      "servers": [
        { "id": "internal-docs", "transport": "http", "url": "https://docs.internal/mcp" }
      ],
      "policy": { "requireApproval": ["tools/call"], "audit": true }
    }
  }
}
```

契约规则：

- `protocol` 必须是 L1 枚举值；L2 通过 `mapping` 引用，不新增协议字面量。
- 密钥只允许引用（`secretRef`），明文密钥禁止入库与入仓。
- `limits` 与 `mcp.policy` 为**强制**字段：缺省即采用平台默认拒策略（无预算 → 无调用）。
- 契约变更由生成器同步产出 TypeBox 类型、迁移候选 SQL 与 Rust wire 类型，三者同批提交。

### 5.2 计量与治理账本（PG 统一追加写）

所有账本表位于项目库，遵循同一治理规则：**只追加、不更新、不删除**，FORCE RLS 强制按项目/角色隔离。

| 表 | 用途 | 写入方 | 关键约束 |
|----|------|--------|----------|
| `ai_gateway_configs` | 生效配置快照（路由、映射、限额） | 控制面（事务写） | 每项目版本递增，只插入新版本；数据面只读 |
| `ai_gateway_usage_events` | 每请求计量事实（tokens、延迟、供应商、模型、状态） | 数据面（异步批量） | 追加写，幂等键 `(request_id, event_seq)` 去重 |
| `ai_gateway_budget_leases` | 预算租约（额度预占/释放） | 控制面授予，数据面消费 | 租约带有效期；过期由控制面回收 |
| `ai_gateway_mcp_audit_logs` | MCP 工具调用与审批审计 | 数据面（追加） | 记录工具名、参数摘要、决策结果，不含明文敏感参数 |

治理规则：

1. **账本即事实**：计费、配额、审计均从账本派生，不在数据面维护可变计数器。
2. **预算快速拒绝**：数据面持有本地租约视图，租约耗尽立即 429/402，不回调控制面。
3. **幂等**：计量事件必须携带请求幂等键；重试不得产生重复计费。
4. **脱敏**：账本不写提示词与响应正文，仅写元数据与摘要。
5. **保留**：留存与导出策略由 Elygate/运维策略控制，内核不提供删除接口。

### 5.3 `pg_notify` 热刷新

- 控制面写入新版本 `ai_gateway_configs` 后，在同一事务内 `pg_notify('ai_gateway_config_changed', payload)`。
- 数据面每个节点订阅该频道，收到通知后按项目加载最新版本，构造不可变配置快照并原子交换。
- 刷新语义：**至少一次**；版本号单调递增，旧版本通知被丢弃。
- 数据面额外以固定周期做兜底轮询（应对通知丢失），周期显著大于通知延迟预算。
- 通知丢失不影响正确性：最坏情况为配置生效延迟，而非错误配置。

```
控制面事务: INSERT ai_gateway_configs(v+1) ──┐
                                              ├─ COMMIT ──> pg_notify
数据面: LISTEN ai_gateway_config_changed <───┘
        └─> load config(v+1) ─> atomic swap snapshot
```

### 5.4 身份与隔离

- 请求身份沿用项目 JWT；API Key 由控制面签发并绑定项目与角色。
- 数据面校验签名与项目绑定，不查库完成鉴权（无控制面依赖）。
- 账本表启用 FORCE RLS，数据面写入使用仅具有 INSERT 权限的角色。
- 多项目隔离沿用一项目一库（`supa_<ref>`），不引入 schema 分租。

## 6. 演进里程碑与验收门禁

### 6.1 里程碑

| 阶段 | 内容 | 出口条件 |
|------|------|----------|
| M0 骨架 | `crates/ai-gateway` 落地，L1 OpenAI Chat 流式代理，`ai_gateway_configs` 读取与 `pg_notify` 热刷新 | 单项目 LLM 流式调用走统一出口，配置热切换无需重启 |
| M1 治理 | 计量事件批量写入、预算租约、429/402 快速拒绝、MCP 代理与审计表 | 超预算请求被拒且账本可对账，MCP 调用可审计 |
| M2 协议族 | Anthropic、Gemini、OpenAI Responses 归一化，MCP 工具调用完整语义 | 四协议族流式与工具调用回归通过 |
| M3 声明式 | `declarative.rs` L2 映射上线，控制面发布期校验 | 新增同类供应商零发版接入并通过契约校验 |
| M4 长尾 | L3 扩展点与 Wasm 沙箱、Elygate Sidecar 接入协议 | 扩展故障不影响 L1/L2，ABI 版本化生效 |
| M5 企业面 | Elygate 控制面接入（SSO、成本策略、审计导出、跨区调度） | 企业能力全部位于 Elygate 侧，内核无企业逻辑 |

### 6.2 验收门禁

**契约门禁**

- `supacloud.json` 的 `ai` 段通过 schema 校验；密钥字段仅允许引用。
- 生成产物（TypeBox / 迁移候选 SQL / Rust wire 类型）同批提交且一致。
- 未新增 `any`/`@ts-ignore`，未在 Rust 请求路径引入 panic。

**架构门禁**

- 推理热路径无 Bun 参与；控制面不可达时 L1 流量仍可服务（按最后有效配置）。
- 数据面对控制面的依赖仅限 PG 读写与 `pg_notify`，无 RPC 回调、无控制面写权限。
- Elygate 相关代码不进入内核仓库；L3 仅通过版本化扩展点接入。
- 账本表只追加写，数据面写入角色无 UPDATE/DELETE 权限。

**运行时门禁**

- 流式路径零整包缓冲；首字节延迟与背压有实测记录。
- 预算租约耗尽快速拒绝路径有独立用例；租约过期回收有验证。
- `pg_notify` 通知丢失时兜底轮询可收敛到最新版本。
- 计量事件幂等去重有回归测试，重复投递不产生重复计费。

**文档门禁**

- 变更涉及的原语契约、迁移与边界说明同步更新，并由 `git diff --check` 与链接一致性检查通过。
- 涉及部署与 HA 的结论须注明为本地验证或真实主机验证，不以合码替代上线。

