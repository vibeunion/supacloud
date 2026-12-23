import { SQL } from "bun";
import { readdir } from "node:fs/promises";

export class SafeHtml {
  constructor(readonly raw: string) {}
}

function escapePart(val: unknown): string {
  if (val === null || val === undefined || typeof val === "boolean") return "";
  if (val instanceof SafeHtml) return val.raw;
  if (Array.isArray(val)) return val.map(escapePart).join("");
  return Bun.escapeHTML(String(val));
}

export function html(strings: TemplateStringsArray, ...values: unknown[]): SafeHtml {
  let out = strings[0] ?? "";
  for (let i = 0; i < values.length; i += 1) {
    out += escapePart(values[i]) + (strings[i + 1] ?? "");
  }
  return new SafeHtml(out);
}

let cachedSql: SQL | null = null;
let cachedDsn = "";

function getStudioSql(): SQL {
  const dsn = (process.env["DATABASE_URL"] ?? "").trim();
  if (!dsn) throw new Error("DATABASE_URL is not configured");
  if (cachedSql && cachedDsn === dsn) return cachedSql;
  if (dsn.startsWith("postgres://") || dsn.startsWith("postgresql://")) {
    cachedSql = new SQL(dsn);
  } else {
    const kv: Record<string, string> = {};
    for (const part of dsn.split(/\s+/)) {
      const eq = part.indexOf("=");
      if (eq > 0) kv[part.slice(0, eq)] = part.slice(eq + 1);
    }
    const host = kv["host"] ?? "127.0.0.1";
    const port = kv["port"] ?? "5432";
    const username = kv["user"] ?? "postgres";
    const database = kv["dbname"] ?? "postgres";
    cachedSql = host.startsWith("/")
      ? new SQL({ adapter: "postgres", path: `${host}/.s.PGSQL.${port}`, username, database })
      : new SQL({ adapter: "postgres", hostname: host, port: Number(port), username, database });
  }
  cachedDsn = dsn;
  return cachedSql;
}

function quoteIdent(ident: string): string {
  return `"${ident.replace(/"/g, '""')}"`;
}

function formatCell(val: unknown): string {
  if (val === null || val === undefined) return "NULL";
  if (val instanceof Date) return val.toISOString();
  if (typeof val === "object") return JSON.stringify(val);
  return String(val);
}

const STUDIO_CSS = new SafeHtml(`
:root{color-scheme:light dark;--bg:#fafafa;--card:#fff;--fg:#111827;--muted:#6b7280;--line:#e5e7eb;--acc:#2563eb;--acc-bg:#eff6ff;--ok:#15803d;--err:#b91c1c}
@media(prefers-color-scheme:dark){:root{--bg:#0d1117;--card:#161b22;--fg:#e5e7eb;--muted:#9ca3af;--line:#30363d;--acc:#58a6ff;--acc-bg:#172a46;--ok:#4ade80;--err:#f87171}}
*{box-sizing:border-box}body{margin:0;font:13px/1.45 ui-sans-serif,system-ui,-apple-system,sans-serif;background:var(--bg);color:var(--fg)}
a{color:inherit;text-decoration:none}code,pre,textarea,.mono{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12px}
header{display:flex;align-items:center;justify-content:space-between;padding:10px 16px;background:var(--card);border-bottom:1px solid var(--line);gap:12px;flex-wrap:wrap}
.brand{display:flex;align-items:center;gap:8px;font-weight:600;font-size:14px}
.pill{padding:2px 7px;border-radius:999px;border:1px solid var(--line);font-size:11px;color:var(--muted)}
.pill.ok{color:var(--ok);border-color:currentColor}
nav{display:flex;gap:4px}nav a{padding:5px 11px;border-radius:6px;color:var(--muted);font-weight:500}
nav a.active{background:var(--acc-bg);color:var(--acc)}
.layout{display:grid;grid-template-columns:220px 1fr;min-height:calc(100vh - 49px)}
aside{border-right:1px solid var(--line);background:var(--card);padding:10px;overflow-y:auto}
.side-title{font-size:11px;font-weight:600;text-transform:uppercase;color:var(--muted);margin:6px 6px 8px}
.tlink{display:flex;justify-content:space-between;align-items:center;padding:6px 8px;border-radius:6px;margin-bottom:2px}
.tlink.active{background:var(--acc-bg);color:var(--acc);font-weight:600}
main{padding:16px;overflow-x:auto}.card{background:var(--card);border:1px solid var(--line);border-radius:8px;padding:12px;margin-bottom:14px}
.toolbar{display:flex;justify-content:space-between;align-items:center;margin-bottom:10px;gap:8px;flex-wrap:wrap}
table{width:100%;border-collapse:collapse;font-size:12px}th,td{text-align:left;padding:6px 9px;border-bottom:1px solid var(--line);max-width:340px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
th{color:var(--muted);font-weight:600;background:var(--bg)}.null{color:var(--muted);font-style:italic}
textarea{width:100%;min-height:110px;padding:9px;border-radius:6px;border:1px solid var(--line);background:var(--bg);color:var(--fg);resize:vertical}
button,.btn{padding:6px 12px;border-radius:6px;border:1px solid var(--line);background:var(--card);color:var(--fg);cursor:pointer;font-size:12px;font-weight:500}
button.primary{background:var(--acc);color:#fff;border-color:var(--acc)}.err{color:var(--err);padding:10px;border:1px solid currentColor;border-radius:6px;margin-bottom:12px;white-space:pre-wrap}
.kv{display:grid;grid-template-columns:130px 1fr;gap:6px 10px;align-items:center}input.ro{width:100%;padding:4px 8px;border:1px solid var(--line);border-radius:5px;background:var(--bg);color:var(--fg)}
@media(max-width:760px){.layout{grid-template-columns:1fr}aside{border-right:0;border-bottom:1px solid var(--line)}}
`);

function renderGrid(rows: Record<string, unknown>[]): SafeHtml {
  if (rows.length === 0) return html`<div class="pill">0 rows</div>`;
  const cols = Object.keys(rows[0] ?? {});
  return html`
    <div style="overflow-x:auto">
      <table>
        <thead><tr>${cols.map((c) => html`<th>${c}</th>`)}</tr></thead>
        <tbody>
          ${rows.map(
            (r) => html`<tr>${cols.map((c) => {
              const v = r[c];
              const cls = v === null || v === undefined ? "null mono" : "mono";
              return html`<td class="${cls}">${formatCell(v)}</td>`;
            })}</tr>`,
          )}
        </tbody>
      </table>
    </div>
  `;
}

async function listFunctions(dir: string): Promise<string[]> {
  try {
    const entries = await readdir(dir, { withFileTypes: true });
    return entries
      .filter((e) => !e.name.startsWith("."))
      .map((e) => e.name.replace(/\.(ts|js|mjs)$/, ""))
      .sort();
  } catch {
    return [];
  }
}

export async function handleStudioRequest(req: Request, functionsDir: string): Promise<Response> {
  const url = new URL(req.url);
  const isSqlPost = req.method === "POST" && url.pathname.endsWith("/sql");
  const tab = isSqlPost ? "sql" : (url.searchParams.get("tab") ?? "tables");
  const projectRef = process.env["SUPACLOUD_PROJECT_REF"] ?? "local";
  const apiUrl = process.env["SUPABASE_URL"] ?? `${url.protocol}//${url.host}`;
  const anonKey = process.env["SUPABASE_ANON_KEY"] ?? "";

  let errorMsg = "";
  let bodyContent = html``;
  let sidebar: SafeHtml | null = null;

  try {
    const db = getStudioSql();
    if (tab === "tables") {
      const tables = (await db`
        SELECT n.nspname AS schema, c.relname AS name, c.relrowsecurity AS rls
        FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE c.relkind IN ('r', 'p')
          AND n.nspname IN ('public', 'storage')
          AND c.relname NOT LIKE 'schema_migrations%'
        ORDER BY (n.nspname = 'public') DESC, n.nspname, c.relname
      `) as Array<{ schema: string; name: string; rls: boolean }>;

      const reqSchema = url.searchParams.get("schema") ?? tables[0]?.schema ?? "public";
      const reqTable = url.searchParams.get("table") ?? tables[0]?.name ?? "";
      const selected = tables.find((t) => t.schema === reqSchema && t.name === reqTable) ?? tables[0];
      const offset = Math.max(0, Number(url.searchParams.get("offset") ?? "0") || 0);

      sidebar = html`
        <aside>
          <div class="side-title">Tables (${tables.length})</div>
          ${tables.map((t) => {
            const active = selected && t.schema === selected.schema && t.name === selected.name;
            const href = `/_studio?tab=tables&schema=${encodeURIComponent(t.schema)}&table=${encodeURIComponent(t.name)}`;
            return html`
              <a class="${active ? "tlink active" : "tlink"}" href="${href}">
                <span class="mono">${t.schema === "public" ? t.name : `${t.schema}.${t.name}`}</span>
                <span class="${t.rls ? "pill ok" : "pill"}">${t.rls ? "RLS" : "off"}</span>
              </a>
            `;
          })}
        </aside>
      `;

      if (!selected) {
        bodyContent = html`<div class="card">当前尚无业务表，可通过迁移或 SQL 标签页建表。</div>`;
      } else {
        const fq = `${quoteIdent(selected.schema)}.${quoteIdent(selected.name)}`;
        const cols = (await db`
          SELECT column_name, data_type
          FROM information_schema.columns
          WHERE table_schema = ${selected.schema} AND table_name = ${selected.name}
          ORDER BY ordinal_position
        `) as Array<{ column_name: string; data_type: string }>;
        const countRes = (await db.unsafe(`SELECT count(*)::int AS total FROM ${fq}`)) as Array<{ total: number }>;
        const total = countRes[0]?.total ?? 0;
        const rows = (await db.unsafe(`SELECT * FROM ${fq} LIMIT 50 OFFSET ${offset}`)) as Record<string, unknown>[];
        const baseHref = `/_studio?tab=tables&schema=${encodeURIComponent(selected.schema)}&table=${encodeURIComponent(selected.name)}`;

        bodyContent = html`
          <div class="card">
            <div class="toolbar">
              <div>
                <strong class="mono">${selected.schema}.${selected.name}</strong>
                <span class="pill">${total} rows</span>
                <span class="${selected.rls ? "pill ok" : "pill"}">${selected.rls ? "RLS ON" : "RLS OFF"}</span>
              </div>
              <div style="display:flex;gap:6px">
                ${offset > 0 ? html`<a class="btn" href="${baseHref}&offset=${Math.max(0, offset - 50)}">Prev 50</a>` : ""}
                ${offset + 50 < total ? html`<a class="btn" href="${baseHref}&offset=${offset + 50}">Next 50</a>` : ""}
              </div>
            </div>
            <div style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:10px">
              ${cols.map((c) => html`<span class="pill mono">${c.column_name}: ${c.data_type}</span>`)}
            </div>
            ${renderGrid(rows)}
          </div>
        `;
      }
    } else if (tab === "sql") {
      let queryText = url.searchParams.get("q") ?? "SELECT current_database(), current_user, version();";
      if (isSqlPost) {
        const ct = req.headers.get("content-type") ?? "";
        if (ct.includes("application/json")) {
          const j = (await req.json()) as { sql?: string };
          queryText = j.sql ?? "";
        } else {
          const form = await req.formData();
          queryText = String(form.get("sql") ?? "");
        }
      }
      let sqlResult = html``;
      if (isSqlPost || url.searchParams.has("q")) {
        const t0 = performance.now();
        try {
          const res = (await db.unsafe(queryText)) as Record<string, unknown>[];
          const ms = (performance.now() - t0).toFixed(2);
          const list = Array.isArray(res) ? res : [];
          sqlResult = html`
            <div class="card">
              <div class="toolbar">
                <strong>Result</strong>
                <span class="pill ok">${list.length} rows · ${ms} ms</span>
              </div>
              ${renderGrid(list)}
            </div>
          `;
        } catch (err: unknown) {
          errorMsg = err instanceof Error ? err.message : String(err);
        }
      }
      bodyContent = html`
        <form class="card" method="POST" action="/_studio/sql">
          <div class="toolbar">
            <strong>SQL Runner</strong>
            <button class="primary" type="submit">Run Query</button>
          </div>
          <textarea name="sql">${queryText}</textarea>
        </form>
        ${sqlResult}
      `;
    } else if (tab === "auth") {
      const users = (await db`
        SELECT id::text, email, role, email_confirmed_at, created_at
        FROM auth.users ORDER BY created_at DESC LIMIT 100
      `) as Record<string, unknown>[];
      bodyContent = html`
        <div class="card kv">
          <span class="pill">SUPABASE_URL</span>
          <input class="ro mono" readonly value="${apiUrl}">
          <span class="pill">ANON_KEY</span>
          <input class="ro mono" readonly value="${anonKey}">
        </div>
        <div class="card">
          <div class="toolbar"><strong>auth.users</strong><span class="pill">${users.length}</span></div>
          ${renderGrid(users)}
        </div>
      `;
    } else {
      const buckets = (await db`
        SELECT b.id, b.name, b.public, count(o.id)::int AS objects, b.created_at
        FROM storage.buckets b LEFT JOIN storage.objects o ON o.bucket_id = b.id
        GROUP BY b.id ORDER BY b.created_at DESC
      `) as Record<string, unknown>[];
      const migs = (await db`
        SELECT version, name, applied_at FROM _supacloud.schema_migrations ORDER BY version DESC
      `) as Record<string, unknown>[];
      const fns = await listFunctions(functionsDir);
      bodyContent = html`
        <div class="card">
          <div class="toolbar"><strong>Edge Functions</strong><span class="pill">Bun ${Bun.version}</span></div>
          <div style="display:flex;gap:6px;flex-wrap:wrap">
            ${fns.length > 0 ? fns.map((f) => html`<span class="pill mono">/functions/v1/${f}</span>`) : html`<span class="pill">none</span>`}
          </div>
        </div>
        <div class="card">
          <div class="toolbar"><strong>storage.buckets</strong><span class="pill">${buckets.length}</span></div>
          ${renderGrid(buckets)}
        </div>
        <div class="card">
          <div class="toolbar"><strong>schema_migrations</strong><span class="pill">${migs.length}</span></div>
          ${renderGrid(migs)}
        </div>
      `;
    }
  } catch (err: unknown) {
    errorMsg = err instanceof Error ? err.message : String(err);
  }

  const doc = html`<!DOCTYPE html><html lang="zh-CN">
    <head>
      <meta charset="utf-8">
      <meta name="viewport" content="width=device-width,initial-scale=1">
      <title>SupaCloud Studio · ${projectRef}</title>
      <style>${STUDIO_CSS}</style>
    </head>
    <body>
      <header>
        <div class="brand">
          <span>SupaCloud Studio</span>
          <span class="pill mono">${projectRef}</span>
          <span class="pill ok">passwordless</span>
        </div>
        <nav>
          <a class="${tab === "tables" ? "active" : ""}" href="/_studio?tab=tables">Tables</a>
          <a class="${tab === "sql" ? "active" : ""}" href="/_studio?tab=sql">SQL</a>
          <a class="${tab === "auth" ? "active" : ""}" href="/_studio?tab=auth">Auth</a>
          <a class="${tab === "storage" ? "active" : ""}" href="/_studio?tab=storage">Storage & Runtime</a>
        </nav>
      </header>
      <div class="${sidebar ? "layout" : ""}">
        ${sidebar ?? ""}
        <main>
          ${errorMsg ? html`<div class="err mono">${errorMsg}</div>` : ""}
          ${bodyContent}
        </main>
      </div>
    </body>
  </html>`;

  return new Response(doc.raw, {
    status: 200,
    headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
  });
}
