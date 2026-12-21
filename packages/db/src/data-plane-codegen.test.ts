import { describe, expect, test } from "bun:test";
import {
  diffDataPlaneDdlArtifacts,
  diffPolicyRlsMigrationsAst,
  emitModelTriggers,
  emitRealtimeProjection,
  emitStorageBucketRls,
  PolicyRlsError,
} from "./index";

describe("data-plane-codegen (@supacloud/db)", () => {
  test("emitStorageBucketRls projects InitPlan tenant/user path policies and supports AST incremental diffing", async () => {
    const emitted = emitStorageBucketRls(
      [
        {
          id: "case-attachments",
          public: false,
          fileSizeLimit: 10_485_760,
          allowedMimeTypes: ["application/pdf", "image/png"],
          rls: {
            pathPattern: "{auth.tenantId}/{auth.id}/*",
            requireOwner: true,
          },
        },
        {
          id: "public-assets",
          public: true,
          pathPattern: "marketing/*",
        },
      ],
      { emitBucketSeeds: true },
    );

    expect(emitted.ddlArtifacts).toHaveLength(2);
    expect(emitted.ddlArtifacts[0]?.sql).toContain(`INSERT INTO "storage"."buckets"`);
    expect(emitted.policies.sql).toContain(`ALTER TABLE "storage"."objects" ENABLE ROW LEVEL SECURITY;`);
    expect(emitted.policies.sql).toContain(
      `(split_part("name", '/', 1) = (SELECT (auth.jwt() ->> 'tenantId')))`,
    );
    expect(emitted.policies.sql).toContain(
      `("owner_id" = COALESCE((SELECT (auth.jwt() ->> 'sub')), (SELECT (auth.jwt() ->> 'id'))))`,
    );
    expect(emitted.policies.sql).toContain(`TO "anon" USING`);

    // Zero drift when diffed against its own migration via libpg-query PG18 AST differ
    const cleanDiff = await diffPolicyRlsMigrationsAst(emitted.policies, [emitted.policies.sql], {
      managedTables: new Set(["storage.objects"]),
    });
    expect(cleanDiff.hasChanges).toBe(false);

    // Updating pathPattern triggers an incremental policy update
    const updated = emitStorageBucketRls([
      {
        id: "case-attachments",
        public: false,
        rls: {
          pathPattern: "{auth.tenantId}/*",
          requireOwner: false,
        },
      },
      {
        id: "public-assets",
        public: true,
        pathPattern: "marketing/*",
      },
    ]);
    const deltaDiff = await diffPolicyRlsMigrationsAst(updated.policies, [emitted.policies.sql], {
      managedTables: new Set(["storage.objects"]),
    });
    expect(deltaDiff.hasChanges).toBe(true);
    expect(deltaDiff.updatedPolicies.length).toBeGreaterThan(0);
  });

  test("emitStorageBucketRls fails closed when anon role references dynamic auth claims", () => {
    expect(() =>
      emitStorageBucketRls([
        {
          id: "leaked",
          rls: {
            rules: [
              {
                name: "bad_anon",
                pathPattern: "{auth.tenantId}/*",
                operations: ["select"],
                roles: ["anon"],
              },
            ],
          },
        },
      ]),
    ).toThrow(PolicyRlsError);
  });

  test("emitRealtimeProjection emits publication, REPLICA IDENTITY FULL, and realtime.messages topic RLS", () => {
    const zmodel = `
      model LiveOrder {
        id String @id
        tenantId String @map("tenant_id")
        @@map("live_orders")
        @@meta("supacloud:realtime", "full")
        @@meta("supacloud:realtimeChannel", "tenant:{auth.tenantId}:orders")
      }
    `;
    const rt = emitRealtimeProjection(zmodel);
    expect(rt.publicationTables).toEqual(["public.live_orders"]);
    expect(rt.ddlArtifacts.map((a) => a.kind)).toEqual(["realtime_publication", "replica_identity"]);
    expect(rt.ddlArtifacts[0]?.sql).toContain(`ALTER PUBLICATION "supabase_realtime" ADD TABLE "public"."live_orders";`);
    expect(rt.ddlArtifacts[1]?.sql).toBe(`ALTER TABLE "public"."live_orders" REPLICA IDENTITY FULL;\n`);
    expect(rt.channelPolicies.sql).toContain(`ON "realtime"."messages" AS PERMISSIVE FOR SELECT TO "authenticated"`);
    expect(rt.channelPolicies.sql).toContain(
      `(split_part((SELECT realtime.topic()), ':', 2) = (SELECT (auth.jwt() ->> 'tenantId')))`,
    );
  });

  test("emitModelTriggers & diffDataPlaneDdlArtifacts handle @updatedAt, optimisticLock, audit, and Day-2 updates", () => {
    const zmodelV1 = `
      model Order {
        id String @id
        tenantId String @map("tenant_id")
        version Int @default(1)
        updatedAt DateTime @updatedAt @map("updated_at")
        @@map("orders")
        @@meta("supacloud:optimisticLock", "true")
        @@meta("supacloud:audit", "true")
      }
    `;
    const v1 = emitModelTriggers(zmodelV1);
    expect(v1.updatedAtTables).toEqual(["public.orders"]);
    expect(v1.optimisticLockTables).toEqual(["public.orders"]);
    expect(v1.auditedTables).toEqual(["public.orders"]);

    // Day-1 initial diff emits all artifacts
    const d1 = diffDataPlaneDdlArtifacts(v1.ddlArtifacts, []);
    expect(d1.hasChanges).toBe(true);
    expect(d1.sql).toContain(`CREATE TABLE IF NOT EXISTS "public"."supacloud_audit_logs"`);
    expect(d1.sql).toContain(`SET search_path = ''`);
    expect(d1.sql).toContain(`NEW."updated_at" := pg_catalog.clock_timestamp();`);

    // Day-2 unchanged diff produces zero changes
    const d2 = diffDataPlaneDdlArtifacts(v1.ddlArtifacts, [d1.sql]);
    expect(d2.hasChanges).toBe(false);

    // Day-3 switching optimisticLock from "true" to "strict" emits ONLY the updated optimistic_lock trigger
    const zmodelV2 = zmodelV1.replace(`"supacloud:optimisticLock", "true"`, `"supacloud:optimisticLock", "strict"`);
    const v2 = emitModelTriggers(zmodelV2);
    const d3 = diffDataPlaneDdlArtifacts(v2.ddlArtifacts, [d1.sql]);
    expect(d3.hasChanges).toBe(true);
    expect(d3.addedArtifactIds).toEqual([]);
    expect(d3.updatedArtifactIds).toEqual(["trigger:public.orders:trg_supacloud_public_orders_optimistic_lock"]);
    expect(d3.sql).toContain(`IS DISTINCT FROM (OLD."version" + 1)`);
  });

  test("emits FSM state-transition triggers, audit /// @pii redaction, and pgvector + FTS RRF hybrid search RPC", async () => {
    const { emitHybridSearchProjection, parseZModelFsmTransitions } = await import("./index");
    const zmodel = `
      model KnowledgeArticle {
        id String @id
        tenantId String @map("tenant_id")
        title String
        content String
        /// @pii.mask("email")
        authorEmail String @map("author_email")
        /// @pii.redact
        apiSecret String? @map("api_secret")
        status String @default("draft")
        @@map("knowledge_articles")
        @@meta("supacloud:audit", "true")
        @@meta("supacloud:transitions", "status: draft->submitted, submitted->published|archived")
        @@meta("supacloud:hybridSearch", "fields=title,content;dim=768")
      }
    `;

    const fsm = parseZModelFsmTransitions(zmodel);
    expect(fsm.get("KnowledgeArticle")?.[0]?.transitions).toEqual({
      draft: ["submitted"],
      submitted: ["published", "archived"],
    });

    const triggers = emitModelTriggers(zmodel);
    expect(triggers.fsmTables).toEqual(["public.knowledge_articles"]);
    const triggerSql = triggers.ddlArtifacts.map((a) => a.sql).join("\n");
    expect(triggerSql).toContain(`'author_email', CASE WHEN NEW."author_email" IS NULL THEN NULL ELSE '[REDACTED]' END`);
    expect(triggerSql).toContain(`'api_secret', CASE WHEN NEW."api_secret" IS NULL THEN NULL ELSE '[REDACTED]' END`);
    expect(triggerSql).toContain(`Invalid state transition on public.knowledge_articles.status`);
    expect(triggerSql).toContain(`USING ERRCODE = '23514'`);

    const hybrid = emitHybridSearchProjection(zmodel);
    expect(hybrid.models).toHaveLength(1);
    expect(hybrid.models[0]?.rpcName).toBe("match_knowledge_articles_hybrid");
    expect(hybrid.models[0]?.dimensions).toBe(768);
    const hybridSql = hybrid.ddlArtifacts[0]!.sql;
    expect(hybridSql).toContain(`CREATE EXTENSION IF NOT EXISTS "vector";`);
    expect(hybridSql).toContain(`USING hnsw ("embedding" vector_cosine_ops)`);
    expect(hybridSql).toContain(`SECURITY INVOKER`);
    // A single-quoted value becomes one schema name containing a comma and breaks operator lookup.
    expect(hybridSql).toContain(`SET search_path = public, extensions`);
    expect(hybridSql).not.toContain(`SET search_path = 'public, extensions'`);
    expect(hybridSql).toContain(`FULL OUTER JOIN vec ON fts."id" = vec."id"`);

    const dClean = diffDataPlaneDdlArtifacts(hybrid.ddlArtifacts, [hybridSql]);
    expect(dClean.hasChanges).toBe(false);
  });

  test("hybrid search keeps RRF scoring defined and skips the hnsw index above the pgvector dimension limit", async () => {
    const { emitHybridSearchProjection } = await import("./index");
    const largeDim = `
      model Document {
        id String @id
        title String
        @@map("documents")
        @@meta("supacloud:hybridSearch", "fields=title;dim=3072")
      }
    `;
    const projected = emitHybridSearchProjection(largeDim);
    const sql = projected.ddlArtifacts[0]!.sql;
    expect(sql).toContain(`vector(3072)`);
    expect(sql).not.toContain(`USING hnsw`);
    expect(sql).toContain(`REVIEW REQUIRED: pgvector hnsw supports at most 2000 dimensions`);
    expect(sql).toContain(`GREATEST(rrf_k, 1) + fts.rnk`);
    expect(diffDataPlaneDdlArtifacts(projected.ddlArtifacts, [sql]).hasChanges).toBe(false);
  });

  test("diffDataPlaneDdlArtifacts classifies Day-2 evolutions of hybrid_search, outbox, and soft_delete under updatedArtifactIds", async () => {
    const {
      emitHybridSearchProjection,
      emitOutboxProjection,
      emitSoftDeleteProjection,
    } = await import("./index");
    const v1Zmodel = `
      model ExpenseClaim {
        id String @id
        title String
        notes String?
        deletedAt DateTime? @map("deleted_at")
        archivedAt DateTime? @map("archived_at")
        @@map("expense_claims")
        @@meta("supacloud:hybridSearch", "fields=title;dim=768")
        @@meta("supacloud:outbox", "queue=expense_events;events=insert,update")
        @@meta("supacloud:softDelete", "deletedAt")
      }
    `;
    const v1Artifacts = [
      ...emitHybridSearchProjection(v1Zmodel).ddlArtifacts,
      ...emitOutboxProjection(v1Zmodel).ddlArtifacts,
      ...emitSoftDeleteProjection(v1Zmodel).ddlArtifacts,
    ];
    const baselineSql = v1Artifacts.map((a) => a.sql).join("\n");
    expect(diffDataPlaneDdlArtifacts(v1Artifacts, [baselineSql]).hasChanges).toBe(false);

    const v2Zmodel = v1Zmodel
      .replace(`"fields=title;dim=768"`, `"fields=title,notes;dim=768"`)
      .replace(`"queue=expense_events;events=insert,update"`, `"queue=expense_events_v2;events=insert,update"`)
      .replace(`"supacloud:softDelete", "deletedAt"`, `"supacloud:softDelete", "archivedAt"`);
    const v2Artifacts = [
      ...emitHybridSearchProjection(v2Zmodel).ddlArtifacts,
      ...emitOutboxProjection(v2Zmodel).ddlArtifacts,
      ...emitSoftDeleteProjection(v2Zmodel).ddlArtifacts,
    ];
    const diff = diffDataPlaneDdlArtifacts(v2Artifacts, [baselineSql]);
    expect(diff.hasChanges).toBe(true);
    expect(diff.addedArtifactIds).toEqual([]);
    expect(diff.updatedArtifactIds).toEqual([
      "hybrid_search:public.expense_claims:match_expense_claims_hybrid",
      "outbox:public.expense_claims:expense_events_v2",
      "soft_delete:public.expense_claims:archived_at",
    ]);
  });
});
