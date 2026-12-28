# 持久化命令、业务状态机与审批工作流手册

[English](approval-durable.md) | [简体中文](approval-durable.zh-CN.md)

SupaCloud 严格遵循**单一执行所有者（Single Execution Owner）**原则：每一项有状态领域写操作或多步审批流都只有唯一的持久化协调者，确保 HTTP 客户端重试、Worker 进程重启与审批回调绝不会重复扣减或双写业务数据。

## 1. 选择正确的执行所有者

| 业务模式 | 归属组件 / 引擎 | 适用场景 |
| --- | --- | --- |
| **事务性领域写操作** | `@supacloud/commands` + `@supacloud/db`（`@Command`） | 需要权限校验、四态幂等回执、咨询锁（Advisory Lock）、事务性 Outbox 入队与原子审计的单库同步或队列写操作 |
| **Maker-Checker 多人审批流** | `@supacloud/approval`（`@@meta("supacloud:approval", ...)`） | 落库生效前需经多级复核、角色/会签法定人数签署、驳回原因留痕或资源预占锁定的受监管变更 |
| **实体有限状态机（FSM）** | ZModel `@@meta("supacloud:transitions", ...)` | 在 PostgreSQL `BEFORE UPDATE` 触发器（`ERRCODE 23514`）、TypeScript 守卫（`generated/fsm.ts`）与前端操作按钮上同步强制合法状态流转图 |
| **跨进程分布式租约与屏障** | `supacloud-data-gateway`（`/v1/projects/:ref/{locks,idempotency}/*`） | 面向非 SQL 外部资源协调的跨 Worker 单调递增 `fencing_token` 互斥锁 |
| **提交后异步副作用** | `@supacloud/worker` + PGMQ（`worker-supervisor`） | 由事务性 `supacloud_outbox_events` 触发的邮件通知、第三方接口回调或重型媒体处理任务（附 [Outbox SQL 示例](./examples/outbox/README.md)） |

严禁在切面（Aspect）内部开启第二层事务或写重试循环，也严禁在未提交的 `@Command` 数据库事务内直接执行外部网络请求或对象存储写入（`SC4046`）。

## 2. 四态持久化 `@Command` 管线与事务级咨询锁

每个 `@Command({ name, permission, idempotency: "required", transaction: "required" })` 均在与 `session.transaction.db` **完全相同的那条 PostgreSQL 连接**上原子提交 `supacloud_commands.execution_receipts` 与 `supacloud_commands.execution_audit`：

1. **每次调用先重验权限**：即使请求携带的 `Idempotency-Key` 命中已成功的幂等回执，也会首先校验当前调用者权限（`permission` / ReBAC），防止已被吊销权限的账号重放历史响应。
2. **四态幂等回执**：
   - `reserved`：已获取执行租约；并发重复请求等待或返回冲突状态，杜绝并发双写。
   - `succeeded`：与业务行修改、Outbox 事件及 `execution_audit` 在同一事务内原子提交。
   - `failed`：安全记录确定性业务校验或领域规则拒绝。
   - `unknown`：连接中断或 `COMMAND_OUTCOME_UNKNOWN` 异常；发起新变更前须先对账确认真实终态。
3. **聚合根读-检-写咨询锁（`session.transaction.lock`）**：涉及跨行配额或档期唯一性校验时，在处理器内获取按字典序排序的事务级 PostgreSQL 咨询锁（`pg_advisory_xact_lock`）：

```ts
await session.transaction.lock([`venue:${venueId}:date:${weddingDate}`]);
const existing = await session.transaction.db.booking.findFirst({
  where: { venueId, weddingDate, status: "confirmed" },
});
if (existing) return Effect.fail({ _tag: "SlotAlreadyBooked" as const });
```

## 3. 声明式 ZModel 状态机与审批流（`@supacloud/approval`）

直接在 `zenstack/schema.zmodel` 中声明实体状态流转、乐观锁、PII 审计脱敏与 Maker-Checker 审批规则：

```prisma
/// @@meta("supacloud:optimisticLock", "true")
/// @@meta("supacloud:audit", "true")
/// @@meta("supacloud:transitions", "status: draft->pending_review, pending_review->approved|rejected")
/// @@meta("supacloud:approval", "key=purchase_order;version=v1;transitions=submit:draft->pending_review,approve:pending_review->approved,reject:pending_review->rejected")
/// @@meta("supacloud:outbox", "queue=erp_sync;events=update")
model PurchaseOrder {
  id          String  @id @default(uuid())
  tenantId    String  @map("tenant_id")
  status      String  @default("draft")
  version     Int     @default(1)
  amountCents Int     @map("amount_cents")
  /// @pii.mask("phone")
  contactTel  String? @map("contact_tel")

  @@allow("read", auth().tenantId == tenantId)
  @@map("purchase_orders")
}
```

执行 `supacloud app compile` 与 `bun run db:generate` 后自动产出：

- **PostgreSQL 三重库内守卫**：校验合法 `status` 迁移的 `BEFORE UPDATE` 触发器（`ERRCODE 23514`）、单调递增 `version` 乐观并发锁、只追加 `public.supacloud_audit_logs`，以及自动将 `@pii` 字段掩码为 `[REDACTED]` 的 CloudEvents 1.0 `public.supacloud_outbox_events` 事件表。
- **纯数据态 XState v5 状态机描述（`generated/approvals.ts` & `generated/fsm.ts`）**：由 `@supacloud/approval/compiler` 产出，使后端 Command 与前端 SVAdmin / Svelte 5 视图共用完全一致的可执行动作表，而无需在内存中驻留有状态 XState 后台引擎。
- **Maker-Checker 原子持久化**：提审、复核法定人数与禁止自审自批校验，以及最终业务状态变更全部收敛在单次 `@Command` PostgreSQL 事务内提交。
