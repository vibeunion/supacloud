export interface FunctionTemplate {
  id: string;
  slug: string;
  titleKey: string;
  descKey: string;
  category: "http" | "data" | "webhook" | "cron" | "command";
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
];
