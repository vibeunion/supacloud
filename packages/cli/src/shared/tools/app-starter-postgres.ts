export const STARTER_REVIEW_SCHEMA = `-- Apply with the platform migration owner, never from the HTTP process.
-- One application database belongs to one explicitly provisioned project/tenant.
CREATE TABLE public.starter_application (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  project_id text NOT NULL CHECK (length(project_id) > 0),
  tenant_id text NOT NULL CHECK (length(tenant_id) > 0)
);
CREATE TABLE public.starter_reviews (
  id text PRIMARY KEY, owner_id text NOT NULL,
  state text NOT NULL CHECK (state IN ('draft','approved')),
  version integer NOT NULL CHECK (version > 0)
);
CREATE TABLE public.starter_members (
  subject text PRIMARY KEY, enabled boolean NOT NULL DEFAULT true,
  can_approve boolean NOT NULL DEFAULT false
);
ALTER TABLE public.starter_application ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.starter_reviews ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.starter_members ENABLE ROW LEVEL SECURITY;
DO $supacloud_policy_rls$ BEGIN IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'authenticated') THEN CREATE ROLE "authenticated" NOLOGIN; END IF; END $supacloud_policy_rls$;
DROP POLICY IF EXISTS "starter_application_select" ON "public"."starter_application";
CREATE POLICY "starter_application_select" ON "public"."starter_application" FOR SELECT TO "authenticated" USING (((SELECT auth.jwt()) IS NOT NULL));
DROP POLICY IF EXISTS "starter_reviews_select" ON "public"."starter_reviews";
CREATE POLICY "starter_reviews_select" ON "public"."starter_reviews" FOR SELECT TO "authenticated" USING ((((SELECT auth.jwt()) IS NOT NULL) AND (("owner_id" = (SELECT (auth.jwt() ->> 'id'))) OR ((SELECT (auth.jwt() ->> 'canApprove')) = 'true'))));
DROP POLICY IF EXISTS "starter_members_select" ON "public"."starter_members";
CREATE POLICY "starter_members_select" ON "public"."starter_members" FOR SELECT TO "authenticated" USING ((((SELECT auth.jwt()) IS NOT NULL) AND ("subject" = (SELECT (auth.jwt() ->> 'id')))));
`;

export const STARTER_REVIEW_POSTGRES = `import { createTransactionalCommand, plaintextCommandInput } from "@supacloud/commands";
import { CommandError } from "@supacloud/contracts";
import { createPostgresCommandStore, type CommandDatabase, type CommandTransaction } from "@supacloud/db";
import {
  ApplicationError, createSchemaDecoder, createSupAuthRequestContext, requireTrustedIdentity,
  createTransactionalCommandGovernance,
  type SupAuthContextOptions,
} from "@supacloud/host";
import type { AppAdapters } from "../application";
import type { ReviewStore } from "../review/review";
import type { ReviewUploadPort } from "../review/uploads";
import type { ReviewTaskPort } from "../review/tasks";
import { ApprovalInput, ReviewResult } from "../review/contracts";
import type { ReviewRow } from "../../db/schema";

const input = createSchemaDecoder(ApprovalInput, { normalize: false });
const result: (value: unknown) => Pick<ReviewRow, "state" | "version"> =
  createSchemaDecoder(ReviewResult, { normalize: false });

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function record(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) throw new TypeError("Invalid review record");
  return value;
}
function rows(value: unknown): Record<string, unknown>[] {
  if (!Array.isArray(value)) throw new TypeError("Invalid database result");
  return value.map(record);
}
function isPublicConflict(value: unknown): boolean {
  return value instanceof ApplicationError && value.status === 409
    || isRecord(value) && value["expose"] === true && value["status"] === 409 && typeof value["code"] === "string";
}
export interface ReviewPostgresOptions {
  database: CommandDatabase;
  tenantId: string;
  identity: Omit<SupAuthContextOptions, "resolveAccess">;
  uploads?: ReviewUploadPort;
  tasks?: ReviewTaskPort;
  // Only database effects here: they commit/rollback with the approval and receipt.
  afterApproved?(tx: CommandTransaction, id: string, version: number): Promise<void>;
}

export async function createReviewPostgresAdapters(options: ReviewPostgresOptions): Promise<
  AppAdapters & { requestContext: ReturnType<typeof createSupAuthRequestContext> }
> {
  const { database, tenantId, identity } = options;
  const projectId = identity.projectId;
  const afterApproved = options.afterApproved;
  if (!tenantId.trim()) throw new TypeError("Review tenantId is required");
  const query = (text: string, parameters: readonly string[] = []) =>
    database.transaction(tx => tx.query(text, parameters));
  const binding = rows(await query(
    "SELECT project_id,tenant_id FROM public.starter_application WHERE singleton",
  ));
  if (binding.length !== 1 || binding[0]?.["project_id"] !== projectId || binding[0]?.["tenant_id"] !== tenantId) {
    throw new Error("Review database project/tenant binding mismatch");
  }
  const requestContext = createSupAuthRequestContext({
    ...identity,
    async resolveAccess(who) {
      const found = rows(await query(
        "SELECT m.can_approve FROM public.starter_members m,public.starter_application a " +
        "WHERE m.subject=$1 AND m.enabled AND a.singleton AND a.project_id=$2 AND a.tenant_id=$3",
        [who.subject, projectId, tenantId],
      ));
      return found.length === 1 ? { projectId, tenantId,
        permissions: found[0]?.["can_approve"] === true ? ["review.approve"] : [],
      } : null;
    },
  });
  const transaction = () => commandBinding.transaction();
  const store: ReviewStore = {
    ...options.uploads,
    ...options.tasks,
    async lookupOperation(context, operation) {
      const subject = actor(context);
      try {
        let confirmed: boolean = false;
        if (operation.kind === "upload") {
          if (!options.uploads?.lookupUpload) {
            throw new ApplicationError("Upload receipt lookup unavailable", { status: 503, code: "RECEIPTS_UNAVAILABLE" });
          }
          confirmed = await options.uploads.lookupUpload(context, {
            reviewId: operation.reviewId, artifactId: operation.operationId, expectedVersion: operation.expectedVersion,
          });
        } else {
          const command = createTransactionalCommand({
            name: "review.approve", store: commandStore, inputCodec: plaintextCommandInput, input, result,
            authorize: authorizeApproval,
            execute: async () => { throw new Error("Receipt lookup cannot execute a command"); },
            audit: { event: "review.approved", details: request => ({ reviewId: request.id }) },
          });
          const receipt = await command.lookup({ actorId: subject, tenantId }, operation.operationId,
            { id: operation.reviewId, expectedVersion: operation.expectedVersion });
          confirmed = receipt?.status === "confirmed";
        }
        return { status: confirmed ? "confirmed" : "unknown", operationId: operation.operationId, reviewId: operation.reviewId };
      } catch (error) {
        if (error instanceof ApplicationError) throw error;
        if (error instanceof CommandError && ["COMMAND_REJECTED", "COMMAND_IDEMPOTENCY_CONFLICT"].includes(error.code)) {
          throw new ApplicationError(error.code, { code: error.code, status: error.code === "COMMAND_REJECTED" ? 403 : 409 });
        }
        throw new ApplicationError("Receipt lookup unavailable", { status: 503, code: "RECEIPTS_UNAVAILABLE" });
      }
    },
    async get(table, id) {
      if (table !== "reviews") throw new Error("Unsupported review table");
      return rows(await transaction().query(
        "SELECT state,version FROM public.starter_reviews WHERE id=$1 FOR UPDATE", [id],
      ))[0];
    },
    async set(table, id, value) {
      if (table !== "reviews") throw new Error("Unsupported review table");
      const review = result(value);
      const updated = rows(await transaction().query(
        "UPDATE public.starter_reviews SET state=$2,version=$3 WHERE id=$1 RETURNING id",
        [id, review.state, review.version],
      ));
      if (updated.length !== 1) throw new Error("Review write did not update one record");
      await afterApproved?.(transaction(), id, review.version);
    },
  };
  function actor(context: unknown): string {
    const who = requireTrustedIdentity(context);
    const access = record(record(context)["access"]);
    if (access["projectId"] !== projectId || access["tenantId"] !== tenantId
      || !Array.isArray(access["permissions"]) || !access["permissions"].includes("review.approve")) {
      throw new ApplicationError("Command permission denied", { status: 403, code: "REVIEW_PERMISSION_DENIED" });
    }
    return who.subject;
  }
  const commandStore = createPostgresCommandStore(database);
  async function authorizeApproval(who: { actorId: string; tenantId: string }, request: ReturnType<typeof input>, tx: CommandTransaction): Promise<"allow" | "deny"> {
    const found = rows(await tx.query(
      "SELECT r.id FROM public.starter_reviews r JOIN public.starter_members m ON m.subject=r.owner_id " +
      "CROSS JOIN public.starter_application a " +
      "WHERE r.id=$1 AND r.owner_id=$2 AND m.enabled AND m.can_approve " +
      "AND a.singleton AND a.project_id=$3 AND a.tenant_id=$4 FOR UPDATE OF r,m FOR SHARE OF a",
      [request.id, who.actorId, projectId, who.tenantId],
    ));
    return found.length === 1 ? "allow" : "deny";
  }
  const commandBinding = createTransactionalCommandGovernance({
    permission: "review.approve",
    identity: invocation => ({ actorId: actor(invocation.requestContext), tenantId }),
    input: invocation => ({
      ...record(invocation.input.body), id: invocation.input.params["id"],
    }),
    rejection: error => isPublicConflict(error) ? new CommandError("COMMAND_IDEMPOTENCY_CONFLICT") : undefined,
    definition: {
      name: "review.approve", store: commandStore,
      inputCodec: plaintextCommandInput, input, result,
      authorize: authorizeApproval,
      audit: { event: "review.approved", details: request => ({ reviewId: request.id }) },
    },
  });
  return { deps: { dbClient: store }, requestContext, commandGovernance: commandBinding.governance };
}
`;

export const STARTER_REVIEW_POSTGRES_TEST = `import { expect, test } from "bun:test";
import { createReviewPostgresAdapters } from "../src/host/review-postgres";
import type { ReviewStore } from "../src/review/review";

const identity = {
  issuer: "https://identity.example.test", audience: "review-test", clientId: "review-client",
  projectId: "review-test", jwksUrl: "https://identity.example.test/jwks",
};
function database(binding: unknown) {
  const queries: string[] = [];
  return {
    queries,
    async transaction<T>(run: (tx: { query(text: string): Promise<unknown> }) => Promise<T>): Promise<T> {
      return run({ async query(text) { queries.push(text); return binding; } });
    },
  };
}

test("PostgreSQL host rejects missing or mismatched application ownership without creating data", async () => {
  for (const binding of [[], [{ project_id: "other", tenant_id: "review-test" }],
    [{ project_id: "review-test", tenant_id: "other" }]]) {
    const db = database(binding);
    await expect(createReviewPostgresAdapters({ database: db, identity, tenantId: "review-test" }))
      .rejects.toThrow("binding mismatch");
    expect(db.queries).toEqual(["SELECT project_id,tenant_id FROM public.starter_application WHERE singleton"]);
  }
});

test("PostgreSQL host never falls back to demo identity or unbound business storage", async () => {
  const db = database([{ project_id: "review-test", tenantId: undefined, tenant_id: "review-test" }].map(r => ({ project_id: r.project_id, tenant_id: r.tenant_id })));
  const adapters = await createReviewPostgresAdapters({ database: db, identity, tenantId: "review-test" });
  await expect(adapters.requestContext(new Request("http://localhost/reviews/health")))
    .rejects.toMatchObject({ code: "AUTHENTICATION_REQUIRED" });
  const store = adapters.deps["dbClient"] as ReviewStore;
  await expect(store.get("reviews", "example")).rejects.toThrow("not active");
  await expect(store.set("reviews", "example", { state: "approved", version: 2 }))
    .rejects.toThrow("not active");
  expect(db.queries).toHaveLength(1);
});
`.replace('[{ project_id: "review-test", tenantId: undefined, tenant_id: "review-test" }].map(r => ({ project_id: r.project_id, tenant_id: r.tenant_id }))', '[{ project_id: "review-test", tenant_id: "review-test" }]');

export const STARTER_REVIEW_DELIVERY_HOST = `
import { createClient } from "@supabase/supabase-js";
import { createBunCommandDatabase, createBunSqlHost } from "@supacloud/db/bun";
import { createApplication, type CompiledModule } from "@supacloud/host";
import { createReviewPostgresAdapters } from "./host/review-postgres";
import { createReviewAttachmentAdapters } from "./host/review-attachments";
import { createReviewUploadAdapters } from "./host/review-uploads";
import { createReviewTaskAdapters } from "./host/review-tasks";
import { createReviewHttpObserver } from "./host/review-execution-observability";

function required(name: string): string {
  const value = process.env[name];
  if (!value?.trim()) throw new Error("Missing required host setting: " + name);
  return value;
}

export async function createDeliveryApplication(modules: CompiledModule[], lifecycle: { signal: AbortSignal }) {
  lifecycle.signal.throwIfAborted();
  const attachments = process.env["REVIEW_ATTACHMENTS"];
  if (attachments !== undefined && attachments !== "enabled") throw new Error("Invalid attachment configuration");
  const settings = {
    tenantId: required("APP_TENANT_ID"),
    identity: {
      issuer: required("SUPAUTH_ISSUER"), audience: required("SUPAUTH_AUDIENCE"),
      clientId: required("SUPAUTH_CLIENT_ID"), projectId: required("SUPACLOUD_PROJECT_ID"),
      jwksUrl: required("SUPAUTH_JWKS_URL"),
    },
  };
  const host = createBunSqlHost({ max: 12, connectionTimeout: 5 });
  const pool = host.pool;
  let closing: Promise<void> | undefined;
  const close = () => closing ??= host.close();
  let stage: "attachments" | "uploads" | "postgres" | "application" = "attachments";
  try {
    const database = createBunCommandDatabase(pool);
    const attachmentOptions = attachments === "enabled" ? {
      database, tenantId: settings.tenantId, projectId: settings.identity.projectId,
      service: createClient(required("SUPACLOUD_URL"), required("SUPACLOUD_SERVICE_ROLE_KEY"), {
        auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
      }),
    } : undefined;
    const durable = attachmentOptions ? await createReviewAttachmentAdapters(attachmentOptions) : undefined;
    stage = "uploads";
    const uploads = attachmentOptions ? await createReviewUploadAdapters(attachmentOptions) : undefined;
    const tasks = attachmentOptions ? await createReviewTaskAdapters(attachmentOptions) : undefined;
    stage = "postgres";
    const adapters = await createReviewPostgresAdapters({
      database, tenantId: settings.tenantId, identity: settings.identity,
      ...(uploads ? { uploads } : {}),
      ...(tasks ? { tasks } : {}),
      ...(durable ? { afterApproved: durable.enqueue } : {}),
    });
    lifecycle.signal.throwIfAborted();
    stage = "application";
    const app = createApplication({ name: "review", modules, ...adapters, onExecution: createReviewHttpObserver() });
    return { fetch: (request: Request) => app.handle(request), close };
  } catch (error) {
    await close();
    const code = error !== null && typeof error === "object" && "code" in error
      && typeof error.code === "string" && /^[A-Z0-9_]{1,64}$/.test(error.code) ? error.code : "UNKNOWN";
    console.error(JSON.stringify({ event: "review-host-initialization-failed", stage, code }));
    // Database/identity errors can contain connection details; never echo the underlying cause.
    throw new Error("Review host initialization failed");
  }
}
`;
