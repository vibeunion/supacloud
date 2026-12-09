import { createHash } from "node:crypto";
import type { SQL } from "bun";
import { sql } from "../db";

export type AiUsageStatus =
  | "succeeded"
  | "streamed"
  | "upstream_error"
  | "transport_error"
  | "budget_exceeded";

export type AiUsage = {
  requestId: string;
  projectRef?: string | null;
  provider: string;
  model: string;
  endpoint: string;
  status: AiUsageStatus;
  promptTokens?: number | null;
  completionTokens?: number | null;
  totalTokens?: number | null;
  latencyMs: number;
  costMicrounits?: number | null;
  pricingRevision?: string | null;
  errorCode?: string | null;
  inputHash?: string | null;
};

export type AiTokenUsage = Pick<AiUsage, "promptTokens" | "completionTokens" | "totalTokens">;

export interface ProjectAiUsageWindow {
  requests: number;
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
  cost_microunits: number;
}

export interface ProjectAiUsageSummary {
  project_ref: string;
  daily: ProjectAiUsageWindow;
  monthly: ProjectAiUsageWindow;
}

const schemaReadyByDb = new WeakMap<object, Promise<void>>();

export function hashAiProvider(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 16);
}

export function hashAiInput(payload: unknown): string {
  const serialized = typeof payload === "string" ? payload : JSON.stringify(payload ?? null) ?? "null";
  return createHash("sha256").update(serialized).digest("hex");
}

function readTokenCount(row: Record<string, unknown>, ...keys: string[]): number | null {
  for (const key of keys) {
    const candidate = row[key];
    if (typeof candidate === "number" && Number.isSafeInteger(candidate) && candidate >= 0) {
      return candidate;
    }
  }
  return null;
}

export function extractAiTokenUsage(value: unknown): AiTokenUsage | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const root = value as Record<string, unknown>;
  const nestedMessage = root.message && typeof root.message === "object" && !Array.isArray(root.message)
    ? (root.message as Record<string, unknown>)
    : null;
  const rawUsage = root.usage ?? nestedMessage?.usage;
  if (!rawUsage || typeof rawUsage !== "object" || Array.isArray(rawUsage)) return null;
  const row = rawUsage as Record<string, unknown>;

  const promptTokens = readTokenCount(row, "prompt_tokens", "input_tokens");
  const completionTokens = readTokenCount(row, "completion_tokens", "output_tokens");
  let totalTokens = readTokenCount(row, "total_tokens");
  if (totalTokens === null && (promptTokens !== null || completionTokens !== null)) {
    totalTokens = (promptTokens ?? 0) + (completionTokens ?? 0);
  }
  if (promptTokens === null && completionTokens === null && totalTokens === null) return null;
  return { promptTokens, completionTokens, totalTokens };
}

export function extractAiTokenUsageFromSseEvent(eventText: string): AiTokenUsage | null {
  const dataLines: string[] = [];
  for (const rawLine of eventText.split(/\r?\n/)) {
    if (rawLine.startsWith("data:")) {
      dataLines.push(rawLine.slice(5).trimStart());
    }
  }
  if (dataLines.length === 0) return null;
  const payload = dataLines.join("\n").trim();
  if (!payload || payload === "[DONE]") return null;
  try {
    return extractAiTokenUsage(JSON.parse(payload));
  } catch {
    return null;
  }
}

export function createSseUsageMeteringStream(
  upstream: ReadableStream<Uint8Array>,
  onComplete: (result: {
    usage: AiTokenUsage | null;
    status: "streamed" | "transport_error";
    errorCode?: string;
  }) => Promise<void> | void,
): ReadableStream<Uint8Array> {
  const reader = upstream.getReader();
  const decoder = new TextDecoder();
  let buffered = "";
  let latestUsage: AiTokenUsage | null = null;
  let settled = false;

  const mergeUsage = (next: AiTokenUsage | null) => {
    if (!next) return;
    latestUsage = {
      promptTokens: next.promptTokens ?? latestUsage?.promptTokens ?? null,
      completionTokens: next.completionTokens ?? latestUsage?.completionTokens ?? null,
      totalTokens: next.totalTokens ?? latestUsage?.totalTokens ?? null,
    };
  };

  const scanBufferedEvents = (flushRemainder: boolean) => {
    const normalized = buffered.replace(/\r\n/g, "\n");
    const frames = normalized.split("\n\n");
    if (!flushRemainder) {
      buffered = frames.pop() ?? "";
    } else {
      buffered = "";
    }
    for (const frame of frames) {
      if (!frame.trim()) continue;
      mergeUsage(extractAiTokenUsageFromSseEvent(frame));
    }
  };

  const finish = async (statusValue: "streamed" | "transport_error", errorCode?: string) => {
    if (settled) return;
    settled = true;
    await Promise.resolve(onComplete({ usage: latestUsage, status: statusValue, errorCode })).catch(() => undefined);
  };

  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { value, done } = await reader.read();
        if (done) {
          buffered += decoder.decode();
          scanBufferedEvents(true);
          await finish("streamed");
          controller.close();
          return;
        }
        if (value && value.byteLength > 0) {
          buffered += decoder.decode(value, { stream: true });
          scanBufferedEvents(false);
          controller.enqueue(value);
        }
      } catch (error: unknown) {
        const code = error instanceof Error ? error.name : "STREAM_ERROR";
        buffered += decoder.decode();
        scanBufferedEvents(true);
        await finish("transport_error", code);
        controller.error(error);
      }
    },
    async cancel(reason) {
      await reader.cancel(reason).catch(() => undefined);
      await finish("streamed");
    },
  });
}

export function calculateAiCostMicrounits(
  usage: AiTokenUsage | null,
  inputMicrounitsPerMillion: number | null,
  outputMicrounitsPerMillion: number | null,
): number | null {
  if (!usage || inputMicrounitsPerMillion === null || outputMicrounitsPerMillion === null) return null;
  const prompt = usage.promptTokens ?? 0;
  const completion = usage.completionTokens ?? 0;
  const cost = (prompt * inputMicrounitsPerMillion + completion * outputMicrounitsPerMillion) / 1_000_000;
  return Number.isSafeInteger(Math.round(cost)) ? Math.max(0, Math.round(cost)) : null;
}

export function parseAiPricing(value: string): number | null {
  if (!/^\d+$/.test(value.trim())) return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
}

export async function ensureAiUsageSchema(db: SQL = sql): Promise<void> {
  const existing = schemaReadyByDb.get(db);
  if (existing) {
    await existing;
    return;
  }
  const initPromise = db.unsafe(`
    CREATE TABLE IF NOT EXISTS ai_usage_ledger (
      request_id text PRIMARY KEY CHECK (request_id ~ '^[A-Za-z0-9_.:@/-]{8,200}$'),
      project_ref text,
      provider text NOT NULL CHECK (length(provider) BETWEEN 1 AND 200),
      model text NOT NULL CHECK (length(model) BETWEEN 1 AND 200),
      endpoint text NOT NULL CHECK (length(endpoint) BETWEEN 1 AND 500),
      status text NOT NULL CHECK (status IN ('succeeded', 'streamed', 'upstream_error', 'transport_error', 'budget_exceeded')),
      prompt_tokens bigint CHECK (prompt_tokens IS NULL OR prompt_tokens >= 0),
      completion_tokens bigint CHECK (completion_tokens IS NULL OR completion_tokens >= 0),
      total_tokens bigint CHECK (total_tokens IS NULL OR total_tokens >= 0),
      latency_ms integer NOT NULL CHECK (latency_ms >= 0),
      cost_microunits bigint CHECK (cost_microunits IS NULL OR cost_microunits >= 0),
      pricing_revision text,
      error_code text,
      input_hash text,
      created_at timestamptz NOT NULL DEFAULT clock_timestamp()
    );
    ALTER TABLE ai_usage_ledger ADD COLUMN IF NOT EXISTS project_ref text;
    ALTER TABLE ai_usage_ledger ADD COLUMN IF NOT EXISTS input_hash text;
    ALTER TABLE ai_usage_ledger DROP CONSTRAINT IF EXISTS ai_usage_ledger_status_check;
    ALTER TABLE ai_usage_ledger ADD CONSTRAINT ai_usage_ledger_status_check
      CHECK (status IN ('succeeded', 'streamed', 'upstream_error', 'transport_error', 'budget_exceeded'));
    CREATE INDEX IF NOT EXISTS idx_ai_usage_ledger_project_created
      ON ai_usage_ledger (project_ref, created_at DESC);
  `).then(() => undefined).catch((error: unknown) => {
    schemaReadyByDb.delete(db);
    throw error;
  });
  schemaReadyByDb.set(db, initPromise);
  await initPromise;
}

export async function recordAiUsage(entry: AiUsage, db: SQL = sql): Promise<boolean> {
  try {
    await ensureAiUsageSchema(db);
    await db`
      INSERT INTO ai_usage_ledger (
        request_id, project_ref, provider, model, endpoint, status,
        prompt_tokens, completion_tokens, total_tokens,
        latency_ms, cost_microunits, pricing_revision, error_code, input_hash
      ) VALUES (
        ${entry.requestId},
        ${entry.projectRef ?? null},
        ${entry.provider},
        ${entry.model},
        ${entry.endpoint},
        ${entry.status},
        ${entry.promptTokens ?? null},
        ${entry.completionTokens ?? null},
        ${entry.totalTokens ?? null},
        ${Math.max(0, Math.round(entry.latencyMs))},
        ${entry.costMicrounits ?? null},
        ${entry.pricingRevision ?? null},
        ${entry.errorCode ?? null},
        ${entry.inputHash ?? null}
      )
      ON CONFLICT (request_id) DO NOTHING
    `;
    return true;
  } catch {
    return false;
  }
}

export async function listAiUsage(limit = 100, db: SQL = sql): Promise<unknown[]> {
  const bounded = Number.isSafeInteger(limit) ? Math.min(Math.max(limit, 1), 500) : 100;
  await ensureAiUsageSchema(db);
  return await db`
    SELECT request_id, project_ref, provider, model, endpoint, status,
           prompt_tokens, completion_tokens, total_tokens,
           latency_ms, cost_microunits, pricing_revision, error_code, input_hash, created_at
    FROM ai_usage_ledger
    ORDER BY created_at DESC
    LIMIT ${bounded}
  `;
}

export async function listProjectAiUsage(
  projectRef: string,
  limit = 100,
  db: SQL = sql,
): Promise<unknown[]> {
  const bounded = Number.isSafeInteger(limit) ? Math.min(Math.max(limit, 1), 500) : 100;
  await ensureAiUsageSchema(db);
  return await db`
    SELECT request_id, project_ref, provider, model, endpoint, status,
           prompt_tokens, completion_tokens, total_tokens,
           latency_ms, cost_microunits, pricing_revision, error_code, input_hash, created_at
    FROM ai_usage_ledger
    WHERE project_ref = ${projectRef}
    ORDER BY created_at DESC
    LIMIT ${bounded}
  `;
}

function toWindow(row: Record<string, unknown> | undefined, prefix: "daily" | "monthly"): ProjectAiUsageWindow {
  return {
    requests: Number(row?.[`${prefix}_requests`] ?? 0),
    prompt_tokens: Number(row?.[`${prefix}_prompt_tokens`] ?? 0),
    completion_tokens: Number(row?.[`${prefix}_completion_tokens`] ?? 0),
    total_tokens: Number(row?.[`${prefix}_total_tokens`] ?? 0),
    cost_microunits: Number(row?.[`${prefix}_cost_microunits`] ?? 0),
  };
}

export async function summarizeProjectAiUsage(
  projectRef: string,
  db: SQL = sql,
): Promise<ProjectAiUsageSummary> {
  await ensureAiUsageSchema(db);
  const rows = await db`
    WITH bounds AS (
      SELECT
        date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC' AS day_start,
        date_trunc('month', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC' AS month_start
    )
    SELECT
      COUNT(*) FILTER (WHERE l.created_at >= b.day_start AND l.status IN ('succeeded', 'streamed'))::bigint AS daily_requests,
      COALESCE(SUM(l.prompt_tokens) FILTER (WHERE l.created_at >= b.day_start AND l.status IN ('succeeded', 'streamed')), 0)::bigint AS daily_prompt_tokens,
      COALESCE(SUM(l.completion_tokens) FILTER (WHERE l.created_at >= b.day_start AND l.status IN ('succeeded', 'streamed')), 0)::bigint AS daily_completion_tokens,
      COALESCE(SUM(COALESCE(l.total_tokens, COALESCE(l.prompt_tokens, 0) + COALESCE(l.completion_tokens, 0))) FILTER (WHERE l.created_at >= b.day_start AND l.status IN ('succeeded', 'streamed')), 0)::bigint AS daily_total_tokens,
      COALESCE(SUM(l.cost_microunits) FILTER (WHERE l.created_at >= b.day_start AND l.status IN ('succeeded', 'streamed')), 0)::bigint AS daily_cost_microunits,
      COUNT(*) FILTER (WHERE l.created_at >= b.month_start AND l.status IN ('succeeded', 'streamed'))::bigint AS monthly_requests,
      COALESCE(SUM(l.prompt_tokens) FILTER (WHERE l.created_at >= b.month_start AND l.status IN ('succeeded', 'streamed')), 0)::bigint AS monthly_prompt_tokens,
      COALESCE(SUM(l.completion_tokens) FILTER (WHERE l.created_at >= b.month_start AND l.status IN ('succeeded', 'streamed')), 0)::bigint AS monthly_completion_tokens,
      COALESCE(SUM(COALESCE(l.total_tokens, COALESCE(l.prompt_tokens, 0) + COALESCE(l.completion_tokens, 0))) FILTER (WHERE l.created_at >= b.month_start AND l.status IN ('succeeded', 'streamed')), 0)::bigint AS monthly_total_tokens,
      COALESCE(SUM(l.cost_microunits) FILTER (WHERE l.created_at >= b.month_start AND l.status IN ('succeeded', 'streamed')), 0)::bigint AS monthly_cost_microunits
    FROM ai_usage_ledger l
    CROSS JOIN bounds b
    WHERE l.project_ref = ${projectRef}
      AND l.created_at >= b.month_start
  `;
  const row = (rows[0] as Record<string, unknown> | undefined) ?? {};
  return {
    project_ref: projectRef,
    daily: toWindow(row, "daily"),
    monthly: toWindow(row, "monthly"),
  };
}
