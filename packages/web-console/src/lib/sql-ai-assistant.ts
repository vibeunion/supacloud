import { createParser } from "eventsource-parser";
import type { TraceGroup } from "./trace-waterfall";

export type SqlAiPreset =
  | "generate"
  | "fix_error"
  | "rls_policy"
  | "suggest_indexes"
  | "diagnose_trace";

export interface SqlAiMessage {
  readonly role: "system" | "user" | "assistant";
  readonly content: string;
}

export interface BuildSqlAssistantInput {
  readonly preset: SqlAiPreset;
  readonly prompt: string;
  readonly currentSql: string;
  readonly lastError?: string | null;
  readonly schemaSummary?: string;
  readonly extraContext?: string | null;
  readonly history?: readonly SqlAiMessage[];
}

const PRESET_INSTRUCTIONS: Record<SqlAiPreset, string> = {
  generate:
    "Write clean, production-ready PostgreSQL 18 SQL satisfying the user request. Prefer parameterized/safe DDL and explicit schema qualification (e.g. public.table).",
  fix_error:
    "Diagnose the PostgreSQL error against the provided SQL, briefly explain the root cause, and provide the corrected SQL inside a ```sql code block.",
  rls_policy:
    "Author or audit PostgreSQL Row Level Security (RLS) policies for Supabase/Postrust roles (`anon`, `authenticated`, `service_role`) using `auth.uid()` / `auth.jwt()`. Also note any recommended B-tree indexes for predicate columns.",
  suggest_indexes:
    "Analyze the provided SQL or table schema and recommend `CREATE INDEX CONCURRENTLY IF NOT EXISTS ...` statements targeting WHERE, JOIN, ORDER BY, and RLS filter predicates.",
  diagnose_trace:
    "Analyze the distributed OpenTelemetry trace spans across API Gateway, Edge Functions, Durable Commands, PGMQ workers, and PostgreSQL. Pinpoint the slowest spans, cascading errors, or missing DB indexes, and provide actionable remediation steps (and SQL fixes in ```sql if applicable).",
};

export function buildSqlAssistantMessages(input: BuildSqlAssistantInput): SqlAiMessage[] {
  const systemParts = [
    "You are SupaCloud SQL, RLS & Trace Diagnostics Assistant for PostgreSQL 18 (Postrust + GoTrue).",
    PRESET_INSTRUCTIONS[input.preset],
    "Always wrap any runnable SQL in a single ```sql ... ``` fenced block.",
  ];

  const userParts: string[] = [];
  if (input.schemaSummary?.trim()) {
    userParts.push(`Schema context:\n${input.schemaSummary.trim()}`);
  }
  if (input.currentSql.trim()) {
    userParts.push(`Current editor SQL:\n\`\`\`sql\n${input.currentSql.trim()}\n\`\`\``);
  }
  if (input.lastError?.trim()) {
    userParts.push(`Last execution error:\n${input.lastError.trim()}`);
  }
  if (input.extraContext?.trim()) {
    userParts.push(`Additional diagnostic context:\n${input.extraContext.trim()}`);
  }
  if (input.prompt.trim()) {
    userParts.push(`Task:\n${input.prompt.trim()}`);
  }

  const priorTurns = (input.history ?? []).filter(
    (msg) => (msg.role === "user" || msg.role === "assistant") && msg.content.trim().length > 0,
  );

  return [
    { role: "system", content: systemParts.join(" ") },
    ...priorTurns,
    { role: "user", content: userParts.join("\n\n") || PRESET_INSTRUCTIONS[input.preset] },
  ];
}

export function extractSqlFromAiResponse(text: string): string {
  const sqlFence = text.match(/```(?:sql|postgresql|postgres)?\s*\r?\n([\s\S]*?)```/i);
  if (sqlFence?.[1]?.trim()) {
    return sqlFence[1].trim();
  }
  return text.trim();
}

export interface SseChatDelta {
  readonly content: string;
  readonly done: boolean;
}

export interface SseChatStreamParser {
  /** Feeds a streaming text chunk (supporting multi-line `data:` frames, SSE comments, and partial chunks). */
  feed(chunk: string): SseChatDelta;
  /** Flushes any unterminated trailing SSE event frame at EOF and resets parser state. */
  flush(): SseChatDelta;
  /** Resets internal parser state without flushing. */
  reset(): void;
}

function decodeSseChatEventPayload(rawData: string): SseChatDelta {
  const payloadText = rawData.trim();
  if (!payloadText) {
    return { content: "", done: false };
  }
  if (payloadText === "[DONE]") {
    return { content: "", done: true };
  }
  try {
    const parsed = JSON.parse(payloadText) as {
      choices?: Array<{
        delta?: { content?: unknown };
        message?: { content?: unknown };
      }>;
    };
    const choice = parsed.choices?.[0];
    const deltaContent = typeof choice?.delta?.content === "string"
      ? choice.delta.content
      : typeof choice?.message?.content === "string"
        ? choice.message.content
        : "";
    return { content: deltaContent, done: false };
  } catch {
    return { content: "", done: false };
  }
}

export function createSseChatStreamParser(): SseChatStreamParser {
  let stepContent = "";
  let done = false;

  const parser = createParser({
    onEvent(event) {
      if (done) return;
      const decoded = decodeSseChatEventPayload(event.data);
      if (decoded.content) {
        stepContent += decoded.content;
      }
      if (decoded.done) {
        done = true;
      }
    },
  });

  return {
    feed(chunk: string): SseChatDelta {
      if (done) return { content: "", done: true };
      stepContent = "";
      parser.feed(chunk);
      return { content: stepContent, done };
    },
    flush(): SseChatDelta {
      if (done) {
        parser.reset();
        return { content: "", done: true };
      }
      stepContent = "";
      parser.feed("\n\n");
      const result: SseChatDelta = { content: stepContent, done };
      parser.reset();
      return result;
    },
    reset(): void {
      stepContent = "";
      done = false;
      parser.reset();
    },
  };
}

function isReadableStream(
  source: ReadableStream<Uint8Array | string> | AsyncIterable<Uint8Array | string>,
): source is ReadableStream<Uint8Array | string> {
  return typeof (source as ReadableStream<Uint8Array | string>).getReader === "function";
}

/**
 * Consumes an SSE chat completion `ReadableStream<Uint8Array | string>` or `AsyncIterable`
 * via `eventsource-parser`, handling arbitrary byte/chunk boundaries and multi-line `data:` frames.
 */
export async function consumeSseChatStream(
  stream: ReadableStream<Uint8Array | string> | AsyncIterable<Uint8Array | string>,
  onDelta?: (delta: string, accumulated: string) => void,
): Promise<string> {
  const sseParser = createSseChatStreamParser();
  const decoder = new TextDecoder();
  let accumulated = "";

  const handleChunk = (rawChunk: Uint8Array | string): boolean => {
    const text = typeof rawChunk === "string" ? rawChunk : decoder.decode(rawChunk, { stream: true });
    const step = sseParser.feed(text);
    if (step.content) {
      accumulated += step.content;
      onDelta?.(step.content, accumulated);
    }
    return step.done;
  };

  let finishedEarly = false;
  if (isReadableStream(stream)) {
    const reader = stream.getReader();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (value !== undefined && handleChunk(value)) {
          finishedEarly = true;
          break;
        }
        if (done) break;
      }
    } finally {
      reader.releaseLock();
    }
  } else {
    for await (const chunk of stream) {
      if (handleChunk(chunk)) {
        finishedEarly = true;
        break;
      }
    }
  }

  if (!finishedEarly) {
    const tailText = decoder.decode();
    if (tailText) {
      const tailStep = sseParser.feed(tailText);
      if (tailStep.content) {
        accumulated += tailStep.content;
        onDelta?.(tailStep.content, accumulated);
      }
      finishedEarly = tailStep.done;
    }
    if (!finishedEarly) {
      const flushed = sseParser.flush();
      if (flushed.content) {
        accumulated += flushed.content;
        onDelta?.(flushed.content, accumulated);
      }
    }
  }

  return accumulated;
}

export function parseSseChatDelta(lineOrFrame: string): { content: string; done: boolean } {
  const normalized = lineOrFrame.includes("\n")
    ? lineOrFrame.replace(/^[ \t]+(?=(?:data|event|id|retry):|:)/gm, "")
    : lineOrFrame.trim();
  if (!normalized) {
    return { content: "", done: false };
  }
  const streamParser = createSseChatStreamParser();
  const fed = streamParser.feed(`${normalized}\n\n`);
  return { content: fed.content, done: fed.done };
}

export function formatTraceForAiDiagnosis(group: TraceGroup): string {
  const lines = [
    `Trace ID: ${group.traceId}`,
    `Started At: ${group.startedAt}`,
    `Total Duration: ${group.totalDurationMs} ms`,
    `Span Count: ${group.spanCount}`,
    `Has Errors: ${group.hasErrors ? "yes" : "no"}`,
    `Services: ${group.services.join(" -> ")}`,
    "Spans (chronological):",
  ];
  for (const span of group.spans.slice(0, 20)) {
    const msg = span.rawMessage.replace(/\s+/g, " ").slice(0, 200);
    lines.push(
      `- [+${span.offsetMs}ms, ${span.durationMs}ms] [${span.service}/${span.lane}] (${span.severity}) ${span.name}: ${msg}`,
    );
  }
  return lines.join("\n");
}
