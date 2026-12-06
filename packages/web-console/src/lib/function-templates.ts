export interface FunctionTemplate {
  id: string;
  slug: string;
  titleKey: string;
  descKey: string;
  category: "http" | "data" | "webhook" | "cron" | "command" | "ai" | "queue";
  cliHint?: string;
  code: string;
}

export const FUNCTION_TEMPLATES: readonly FunctionTemplate[] = [
  {
    id: "hello-world",
    slug: "hello-world",
    titleKey: "Functions.template_hello_title",
    descKey: "Functions.template_hello_desc",
    category: "http",
    code: `export default async function handler(req: Request): Promise<Response> {
  const { name = "SupaCloud" } = await req.json().catch(() => ({}));
  return Response.json({ message: \`Hello \${name}!\` });
}
`,
  },
  {
    id: "supabase-rls-proxy",
    slug: "rls-items",
    titleKey: "Functions.template_rls_title",
    descKey: "Functions.template_rls_desc",
    category: "data",
    code: `import { createClient } from "@supabase/supabase-js";

export default async function handler(req: Request): Promise<Response> {
  const supabase = createClient(
    Deno.env.get("SUPABASE_URL") ?? "",
    Deno.env.get("SUPABASE_ANON_KEY") ?? "",
    {
      global: {
        headers: { Authorization: req.headers.get("Authorization") ?? "" },
      },
    },
  );
  const { data, error } = await supabase.from("items").select("*").limit(20);
  if (error) return Response.json({ error: error.message }, { status: 400 });
  return Response.json({ items: data });
}
`,
  },
  {
    id: "webhook-hmac",
    slug: "verify-webhook",
    titleKey: "Functions.template_webhook_title",
    descKey: "Functions.template_webhook_desc",
    category: "webhook",
    code: `const encoder = new TextEncoder();

export default async function handler(req: Request): Promise<Response> {
  const secret = Deno.env.get("WEBHOOK_SECRET") ?? "";
  const signature = req.headers.get("x-signature-256") ?? "";
  const rawBody = await req.text();
  if (!secret || !signature.startsWith("sha256=")) {
    return Response.json({ error: "Missing signature" }, { status: 401 });
  }
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const digest = await crypto.subtle.sign("HMAC", key, encoder.encode(rawBody));
  const expected = "sha256=" + [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
  if (expected !== signature) {
    return Response.json({ error: "Invalid signature" }, { status: 401 });
  }
  return Response.json({ accepted: true, bytes: rawBody.length });
}
`,
  },
  {
    id: "scheduled-job",
    slug: "nightly-cleanup",
    titleKey: "Functions.template_cron_title",
    descKey: "Functions.template_cron_desc",
    category: "cron",
    code: `export default async function handler(req: Request): Promise<Response> {
  if (req.signal.aborted) {
    return Response.json({ cancelled: true }, { status: 499 });
  }
  const startedAt = new Date().toISOString();
  // Keep long-running maintenance jobs cancellable via req.signal
  return Response.json({ status: "completed", startedAt });
}
`,
  },
  {
    id: "compiler-command-bridge",
    slug: "governed-command",
    titleKey: "Functions.template_command_title",
    descKey: "Functions.template_command_desc",
    category: "command",
    cliHint: "bunx @supacloud/cli app init my-app --template model-command",
    code: `// For durable model-backed commands in @supacloud/compiler,
// scaffold a trusted application with:
//   bunx @supacloud/cli app init my-app --template model-command
// Inside a trusted Edge Function deployment, reuse the declared
// request-scoped database binding rather than forwarding to a separate service.
export default async function handler(req: Request): Promise<Response> {
  const payload = await req.json().catch(() => ({}));
  return Response.json({ received: true, keys: Object.keys(payload) });
}
`,
  },
  {
    id: "ai-rag-pgvector",
    slug: "rag-search",
    titleKey: "Functions.template_rag_title",
    descKey: "Functions.template_rag_desc",
    category: "ai",
    code: `import { createClient } from "@supabase/supabase-js";

export default async function handler(req: Request): Promise<Response> {
  const { query = "", matchCount = 5 } = await req.json().catch(() => ({}));
  if (!query || typeof query !== "string") {
    return Response.json({ error: "Missing query string" }, { status: 400 });
  }
  const embedBase = Deno.env.get("AI_API_BASE") ?? "https://api.openai.com/v1";
  const embedKey = Deno.env.get("AI_API_KEY") ?? "";
  if (!embedKey) {
    return Response.json({ error: "AI_API_KEY is not configured" }, { status: 503 });
  }
  const embedRes = await fetch(\`\${embedBase.replace(/\\/+$/, "")}/embeddings\`, {
    method: "POST",
    headers: { Authorization: \`Bearer \${embedKey}\`, "Content-Type": "application/json" },
    body: JSON.stringify({ model: Deno.env.get("AI_EMBED_MODEL") ?? "text-embedding-3-small", input: query }),
    signal: req.signal,
  });
  if (!embedRes.ok) {
    return Response.json({ error: \`Embedding request failed: \${embedRes.status}\` }, { status: 502 });
  }
  const embedJson = (await embedRes.json()) as { data?: Array<{ embedding?: number[] }> };
  const embedding = embedJson.data?.[0]?.embedding;
  if (!Array.isArray(embedding)) {
    return Response.json({ error: "Invalid embedding response" }, { status: 502 });
  }
  const supabase = createClient(
    Deno.env.get("SUPABASE_URL") ?? "",
    Deno.env.get("SUPABASE_ANON_KEY") ?? "",
    { global: { headers: { Authorization: req.headers.get("Authorization") ?? "" } } },
  );
  const { data, error } = await supabase.rpc("match_documents", {
    query_embedding: embedding,
    match_count: matchCount,
  });
  if (error) return Response.json({ error: error.message }, { status: 400 });
  return Response.json({ matches: data ?? [] });
}
`,
  },
  {
    id: "pgmq-command-worker",
    slug: "pgmq-worker",
    titleKey: "Functions.template_pgmq_title",
    descKey: "Functions.template_pgmq_desc",
    category: "queue",
    code: `export default async function handler(req: Request): Promise<Response> {
  if (req.signal.aborted) {
    return Response.json({ cancelled: true }, { status: 499 });
  }
  const traceparent = req.headers.get("traceparent") ?? "";
  const idempotencyKey = req.headers.get("idempotency-key") ?? "";
  const message = (await req.json().catch(() => ({}))) as {
    msg_id?: number;
    operation_key?: string;
    payload?: Record<string, unknown>;
  };
  const opKey = message.operation_key || idempotencyKey || String(message.msg_id ?? crypto.randomUUID());
  return Response.json(
    {
      processed: true,
      operation_key: opKey,
      traceparent: traceparent || null,
      received_keys: Object.keys(message.payload ?? message),
    },
    { headers: traceparent ? { traceparent } : undefined },
  );
}
`,
  },
];
