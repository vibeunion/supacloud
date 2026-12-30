# Durable Commands, State Machines & Approval Workflows

[English](approval-durable.md) | [简体中文](approval-durable.zh-CN.md)

SupaCloud enforces a **Single Execution Owner** rule: every stateful domain mutation or multi-step workflow has exactly one durable coordinator so HTTP retries, worker restarts, and approval callbacks never double-apply business writes.

## 1. Choosing the Right Execution Owner

| Pattern | Owning Package / Engine | Use When |
| --- | --- | --- |
| **Transactional Domain Write** | `@supacloud/commands` + `@supacloud/db` (`@Command`) | Synchronous or queued single-database business mutations requiring authorization, 4-state idempotency receipts, advisory locking, transactional outbox enqueueing, and atomic audit |
| **Maker-Checker / Human Approval** | `@supacloud/approval` (`@@meta("supacloud:approval", ...)`) | Regulated transitions requiring multi-step review, role/quorum sign-off, rejection reasons, or reservation locks before domain commit |
| **Entity Finite-State Machine (FSM)** | ZModel `@@meta("supacloud:transitions", ...)` | Enforcing valid column state graphs (`draft -> pending_review -> approved \| rejected`) simultaneously in PostgreSQL `BEFORE UPDATE` (`ERRCODE 23514`) triggers, TypeScript guards (`generated/fsm.ts`), and UI action filters |
| **Distributed Leases & Barriers** | `supacloud-data-gateway` (`/v1/projects/:ref/{locks,idempotency}/*`) | Cross-worker monotonic `fencing_token` coordination for non-SQL external resource coordination |
| **Async Post-Commit Side Effects** | `@supacloud/worker` + PGMQ (`worker-supervisor`) | Sending emails, calling third-party APIs, or running heavy media jobs triggered via transactional `supacloud_outbox_events` ([Outbox SQL Example](./examples/outbox/README.md)) |

Never open a second transaction or retry loop inside an aspect, and never perform external network or object-storage writes inside an open `@Command` database transaction (`SC4046`).

## 2. Four-State Durable `@Command` Pipeline & Advisory Locks

Every `@Command({ name, permission, idempotency: "required", transaction: "required" })` commits against `supacloud_commands.execution_receipts` and `supacloud_commands.execution_audit` on the **same reserved PostgreSQL connection** as `session.transaction.db`:

1. **Authorization Always Re-Evaluated**: Even when an `Idempotency-Key` matches an existing `succeeded` receipt, caller authorization (`permission` / ReBAC) runs first so revoked actors cannot replay cached responses.
2. **Four Receipt States**:
   - `reserved`: In-flight lease acquired; concurrent duplicate requests wait or receive conflict status rather than double-executing.
   - `succeeded`: Committed atomically with business rows, outbox events, and `execution_audit`.
   - `failed`: Deterministic business validation/domain rejection recorded safely.
   - `unknown`: Connection drop or `COMMAND_OUTCOME_UNKNOWN` SQL failure; requires explicit status reconciliation before issuing a fresh mutation identity.
3. **Aggregate Read-Check-Write Locking (`session.transaction.lock`)**: When checking cross-row quotas or date uniqueness before inserting, acquire sorted transaction-scoped PostgreSQL advisory locks (`pg_advisory_xact_lock`) inside the handler:

```ts
await session.transaction.lock([`venue:${venueId}:date:${weddingDate}`]);
const existing = await session.transaction.db.booking.findFirst({
  where: { venueId, weddingDate, status: "confirmed" },
});
if (existing) return Effect.fail({ _tag: "SlotAlreadyBooked" as const });
```

## 3. Declarative ZModel State Machines & Approvals (`@supacloud/approval`)

Declare entity state transitions, optimistic concurrency, audit masking, and Maker-Checker approvals directly in `zenstack/schema.zmodel`:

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

Compiling with `supacloud app compile` and `bun run db:generate` emits:

- **PostgreSQL 3-Tier Guards**: `BEFORE UPDATE` triggers enforcing legal `status` transitions (`ERRCODE 23514`), monotonic `version` optimistic concurrency, append-only `public.supacloud_audit_logs`, and PII-masked `[REDACTED]` CloudEvents 1.0 rows in `public.supacloud_outbox_events`.
- **Pure XState v5 Machine Descriptors (`generated/approvals.ts` & `generated/fsm.ts`)**: Emitted by `@supacloud/approval/compiler` so backend commands and frontend SVAdmin / Svelte 5 views share identical next-action transition tables without running XState as a stateful in-memory background executor.
- **Atomic Maker-Checker Persistence**: Approval submission, reviewer quorum checks (preventing self-approval when Maker != Checker is required), and final domain state transition commit inside the single `@Command` PostgreSQL transaction.
