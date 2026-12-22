/**
 * Typed Bun.js governance hook & shadow evaluation kit for SupaCloud's Rust
 * `supacloud-ai-gateway` data plane.
 *
 * The Rust data plane keeps hot-path streaming, circuit breaking, TPM/RPM
 * enforcement, and protocol translation at zero-hop native speed, while
 * optionally calling out to Bun handlers over loopback/UDS for pluggable
 * governance policies (PII redaction, semantic guardrails, custom routing,
 * usage billing webhooks, and async shadow evaluation).
 */

export interface AiPreRequestHookInput {
  requestId: string;
  projectRef: string;
  virtualKeyId?: string | null;
  endpoint: string;
  model: string;
  stream: boolean;
  payload: Record<string, unknown>;
}

export type AiPreRequestDecision =
  | { action: "allow" }
  | {
      action: "deny";
      status?: number;
      code?: string;
      message: string;
    }
  | {
      action: "mutate";
      payload?: Record<string, unknown>;
      overrideModel?: string;
      overrideUpstreamId?: string;
    };

export interface AiPostResponseHookInput {
  requestId: string;
  projectRef: string;
  virtualKeyId?: string | null;
  providerId: string;
  model: string;
  status: number;
  durationMs: number;
  promptTokens: number;
  completionTokens: number;
  responsePreview?: string | null;
}

export interface AiUsageEventPayload {
  requestId: string;
  projectRef: string;
  virtualKeyId?: string | null;
  providerId: string;
  providerKind: string;
  endpoint: string;
  model: string;
  promptTokens: number;
  completionTokens: number;
  cachedTokens: number;
  totalTokens: number;
  ttftMs?: number | null;
  durationMs: number;
  status: number;
  stream: boolean;
  aborted: boolean;
  shadow: boolean;
  timestampMs: number;
}

export interface AiShadowReportPayload {
  requestId: string;
  projectRef: string;
  primaryUpstreamId: string;
  shadowUpstreamId: string;
  model: string;
  primaryStatus: number;
  shadowStatus: number;
  primaryLatencyMs: number;
  shadowLatencyMs: number;
  error?: string | null;
}

export interface AiGatewayHookHandlers {
  /** Optional shared secret checked against `x-supacloud-internal-auth` / `Authorization: Bearer`. */
  internalToken?: string;
  onPreRequest?: (
    input: AiPreRequestHookInput,
  ) => Promise<AiPreRequestDecision> | AiPreRequestDecision;
  onPostResponse?: (input: AiPostResponseHookInput) => Promise<void> | void;
  onUsageBatch?: (events: AiUsageEventPayload[]) => Promise<void> | void;
  onShadowReport?: (report: AiShadowReportPayload) => Promise<void> | void;
}

function timingSafeEqualString(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  let diff = 0;
  for (let i = 0; i < bufA.length; i += 1) {
    diff |= (bufA[i] ?? 0) ^ (bufB[i] ?? 0);
  }
  return diff === 0;
}

function verifyInternalHookToken(req: Request, expected?: string): boolean {
  if (!expected) return true;
  const headerVal = req.headers.get("x-supacloud-internal-auth")?.trim();
  if (headerVal && timingSafeEqualString(headerVal, expected)) {
    return true;
  }
  const auth = req.headers.get("authorization")?.trim();
  if (auth?.toLowerCase().startsWith("bearer ")) {
    const token = auth.slice(7).trim();
    if (token && timingSafeEqualString(token, expected)) {
      return true;
    }
  }
  return false;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

/**
 * Creates a standard Fetch handler mounting:
 * - `POST <prefix>/pre-request`
 * - `POST <prefix>/post-response`
 * - `POST <prefix>/usage`
 * - `POST <prefix>/shadow`
 */
export function createAiGatewayHookHandler(
  handlers: AiGatewayHookHandlers,
  options?: { prefix?: string },
): (req: Request) => Promise<Response> {
  const prefix = (options?.prefix ?? "/internal/ai-hooks").replace(/\/+$/, "");

  return async (req: Request): Promise<Response> => {
    if (req.method !== "POST") {
      return jsonResponse({ error: "Method Not Allowed" }, 405);
    }
    if (!verifyInternalHookToken(req, handlers.internalToken)) {
      return jsonResponse({ error: "Unauthorized" }, 401);
    }

    const pathname = new URL(req.url).pathname.replace(/\/+$/, "");
    let body: unknown;
    try {
      body = await req.json();
    } catch {
      return jsonResponse({ error: "Invalid JSON payload" }, 400);
    }

    if (pathname === `${prefix}/pre-request`) {
      if (!handlers.onPreRequest) {
        return jsonResponse({ action: "allow" });
      }
      const decision = await handlers.onPreRequest(body as AiPreRequestHookInput);
      return jsonResponse(decision);
    }

    if (pathname === `${prefix}/post-response`) {
      if (handlers.onPostResponse) {
        await handlers.onPostResponse(body as AiPostResponseHookInput);
      }
      return jsonResponse({ ok: true });
    }

    if (pathname === `${prefix}/usage`) {
      const payload = body as { events?: AiUsageEventPayload[] };
      const events = Array.isArray(payload?.events) ? payload.events : [];
      if (handlers.onUsageBatch && events.length > 0) {
        await handlers.onUsageBatch(events);
      }
      return jsonResponse({ ok: true, accepted: events.length });
    }

    if (pathname === `${prefix}/shadow`) {
      if (handlers.onShadowReport) {
        await handlers.onShadowReport(body as AiShadowReportPayload);
      }
      return jsonResponse({ ok: true });
    }

    return jsonResponse({ error: "Not Found" }, 404);
  };
}
