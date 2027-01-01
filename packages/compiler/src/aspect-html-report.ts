/**
 * `Metalama.Extensions.HtmlWriter` (`2026.1` LTS) Self-Contained Static HTML Woven Pipeline
 * & Side-by-Side Diff Report Generator (`supacloud-compiler aspects --html <report.html>`).
 *
 * Emits a deterministic, zero-JavaScript, zero-CDN, XSS-escaped static HTML5 report combining:
 * 1. Application summary KPI cards & `.mlsym` semantic hash.
 * 2. Reverse `aspectUsageIndex` matrix (`Aspect` -> woven operation targets).
 * 3. Per-operation 8-tier provenance chain, `direct` vs `pipeline` execution badge, and
 *    side-by-side Authored (`before`) vs Woven (`after`) code diff panes.
 * 4. Audited `skipAspects` & `suppressDiagnostics` governance exemption ledger.
 */
import { renderAspectDiffPreview, type AspectDiffEntry } from "./aspect-diff";
import {
  buildAspectIntrospectionManifest,
  queryAspectIntrospectionManifest,
  type AspectIntrospectionTargetEntry,
} from "./aspect-introspection";
import type { ContractValidatorSpec } from "./contract-codegen";
import type { ApplicationGraph } from "./types";

export interface RenderAspectHtmlReportOptions {
  /** Optional title displayed in the HTML document `<title>` and top header. */
  readonly title?: string;
  /** Optional module or operation target filter (`--target`). */
  readonly target?: string;
  /** Optional compiled contract specs forwarded to `buildAspectIntrospectionManifest`. */
  readonly contracts?: readonly ContractValidatorSpec[];
}

function escapeHtml(raw: string): string {
  return raw
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll("\"", "&quot;")
    .replaceAll("'", "&#39;");
}

function targetJoinKey(kind: string, moduleName: string, name: string): string {
  return `${kind}:${moduleName}:${name}`;
}

export function renderAspectHtmlReport(
  graph: ApplicationGraph,
  options: RenderAspectHtmlReportOptions = {},
): string {
  const title = options.title ?? "SupaCloud Static Aspect Weaving & Diff Report";
  const manifest = buildAspectIntrospectionManifest(
    graph,
    options.contracts ? { contracts: options.contracts } : {},
  );
  const targets: readonly AspectIntrospectionTargetEntry[] = options.target
    ? queryAspectIntrospectionManifest(manifest, { target: options.target })
    : manifest.targets;

  const diffReport = renderAspectDiffPreview(
    graph,
    options.target !== undefined ? { target: options.target } : {},
  );
  const diffByKey = new Map<string, AspectDiffEntry>();
  for (const entry of diffReport.entries) {
    diffByKey.set(targetJoinKey(entry.kind, entry.module, entry.operation), entry);
  }

  const usageRows = Object.entries(manifest.aspectUsageIndex)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(
      ([aspectName, boundTargets]) =>
        `<tr>
          <td class="mono fw">${escapeHtml(aspectName)}</td>
          <td class="num">${String(boundTargets.length)}</td>
          <td>${boundTargets.map((t) => `<span class="chip">${escapeHtml(t)}</span>`).join(" ")}</td>
        </tr>`,
    )
    .join("\n");

  const exemptionRows: string[] = [];
  for (const mod of manifest.modules) {
    for (const sup of mod.suppressDiagnostics) {
      exemptionRows.push(
        `<tr>
          <td><span class="badge warn">suppressDiagnostics</span></td>
          <td class="mono">${escapeHtml(mod.name)} (Module)</td>
          <td class="mono">${escapeHtml(sup.code)}${sup.target ? ` (${escapeHtml(sup.target)})` : ""}</td>
          <td>${escapeHtml(sup.reason)}</td>
        </tr>`,
      );
    }
  }
  for (const t of targets) {
    const scopeLabel = `${t.module}.${t.name} (${t.kind})`;
    for (const skip of t.skipAspects) {
      exemptionRows.push(
        `<tr>
          <td><span class="badge skip">skipAspects</span></td>
          <td class="mono">${escapeHtml(scopeLabel)}</td>
          <td class="mono">${escapeHtml(skip.name)}</td>
          <td>${escapeHtml(skip.reason)}</td>
        </tr>`,
      );
    }
    for (const sup of t.suppressDiagnostics) {
      exemptionRows.push(
        `<tr>
          <td><span class="badge warn">suppressDiagnostics</span></td>
          <td class="mono">${escapeHtml(scopeLabel)}</td>
          <td class="mono">${escapeHtml(sup.code)}${sup.target ? ` (${escapeHtml(sup.target)})` : ""}</td>
          <td>${escapeHtml(sup.reason)}</td>
        </tr>`,
      );
    }
  }

  const targetCards = targets
    .map((t) => {
      const diff =
        diffByKey.get(targetJoinKey(t.kind, t.module, t.name))
        ?? diffReport.entries.find(
          (d) =>
            d.module === t.module
            && d.kind === t.kind
            && (d.operation === t.name || (t.routePath !== undefined && d.operation.includes(t.routePath))),
        );
      const modeLabel = t.executionMode ?? diff?.executionMode ?? "direct";
      const modeClass = modeLabel === "direct" ? "direct" : "pipeline";
      const routeTitle =
        t.kind === "route" && t.httpMethod && t.routePath
          ? `${t.httpMethod} ${t.routePath} (${t.name})`
          : t.name;

      const provenanceHtml =
        t.aspects.length === 0
          ? `<p class="muted">Zero aspects woven — executes via direct monomorphic fast-path.</p>`
          : `<table class="prov-table">
              <thead>
                <tr>
                  <th>#</th>
                  <th>Aspect</th>
                  <th>Provenance</th>
                  <th>Role / Effect</th>
                  <th>Fabric / Policy</th>
                  <th>Merged Options</th>
                </tr>
              </thead>
              <tbody>
                ${t.aspects
                  .map(
                    (a) => `<tr>
                      <td class="num">${String(a.orderIndex)}</td>
                      <td class="mono fw">${escapeHtml(a.name)}</td>
                      <td><span class="badge prov">${escapeHtml(a.declaredBy)}</span></td>
                      <td class="mono">${escapeHtml(a.role ?? "-")}${a.effectKind ? ` / ${escapeHtml(a.effectKind)}` : ""}</td>
                      <td class="mono">${escapeHtml(a.fabricId ?? a.policyId ?? a.requiredBy ?? "-")}</td>
                      <td class="mono">${escapeHtml(a.factoryArgs !== undefined && a.factoryArgs.length > 0 ? JSON.stringify(a.factoryArgs.length === 1 ? a.factoryArgs[0] : a.factoryArgs) : "-")}</td>
                    </tr>`,
                  )
                  .join("\n")}
              </tbody>
            </table>`;

      const diffHtml = diff
        ? `<div class="token-bar">
             <span>Token Delta: <strong>+${String(diff.tokenDiff.addedTokens)}</strong> / <strong>-${String(diff.tokenDiff.removedTokens)}</strong> / ${String(diff.tokenDiff.unchangedTokens)} unchanged</span>
             <span class="mono">${escapeHtml(t.file)}${t.line !== undefined ? `:${String(t.line)}` : ""}</span>
           </div>
           <div class="diff-grid">
             <div class="pane">
               <div class="pane-head">Authored Boundary (Before Weaving)</div>
               <pre><code>${escapeHtml(diff.before)}</code></pre>
             </div>
             <div class="pane">
               <div class="pane-head">Static AOT Woven Pipeline (After Weaving)</div>
               <pre><code>${escapeHtml(diff.after)}</code></pre>
             </div>
           </div>`
        : "";

      return `<article class="op-card" data-kind="${escapeHtml(t.kind)}" data-module="${escapeHtml(t.module)}">
        <header class="op-head">
          <div>
            <span class="badge kind">${escapeHtml(t.kind.toUpperCase())}</span>
            <strong class="op-title">${escapeHtml(t.module)} :: ${escapeHtml(routeTitle)}</strong>
          </div>
          <div class="badges">
            <span class="badge ${modeClass}">${escapeHtml(modeLabel)}</span>
            ${t.compiledCacheKey ? `<span class="badge cache">compiledCacheKey</span>` : ""}
            ${t.contractsCount > 0 ? `<span class="badge contract">contracts:${String(t.contractsCount)}</span>` : ""}
          </div>
        </header>
        ${provenanceHtml}
        ${diffHtml}
      </article>`;
    })
    .join("\n");

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(title)}</title>
  <style>
    :root {
      --bg: #f8fafc;
      --surface: #ffffff;
      --border: #e2e8f0;
      --text: #0f172a;
      --muted: #475569;
      --accent: #1d4ed8;
      --direct-bg: #dcfce7;
      --direct-fg: #166534;
      --pipe-bg: #e0e7ff;
      --pipe-fg: #3730a3;
      --warn-bg: #fef3c7;
      --warn-fg: #92400e;
      --code-bg: #0f172a;
      --code-fg: #e2e8f0;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      padding: 24px;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      background: var(--bg);
      color: var(--text);
      line-height: 1.5;
    }
    .container { max-width: 1360px; margin: 0 auto; }
    header.hero {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 12px;
      padding: 20px 24px;
      margin-bottom: 20px;
      display: flex;
      justify-content: space-between;
      align-items: center;
      flex-wrap: wrap;
      gap: 12px;
    }
    h1 { margin: 0; font-size: 20px; }
    h2 { font-size: 16px; margin: 24px 0 12px; }
    .mono { font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace; font-size: 12.5px; }
    .fw { font-weight: 600; }
    .muted { color: var(--muted); font-size: 13px; margin: 8px 0; }
    .kpi-grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(170px, 1fr));
      gap: 12px;
      margin-bottom: 24px;
    }
    .kpi {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 14px 16px;
    }
    .kpi-label { font-size: 12px; color: var(--muted); text-transform: uppercase; letter-spacing: 0.04em; }
    .kpi-val { font-size: 24px; font-weight: 700; margin-top: 4px; }
    table {
      width: 100%;
      border-collapse: collapse;
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 10px;
      overflow: hidden;
      font-size: 13px;
    }
    th, td { padding: 8px 12px; border-bottom: 1px solid var(--border); text-align: left; vertical-align: top; }
    th { background: #f1f5f9; font-weight: 600; color: var(--muted); font-size: 12px; }
    td.num { text-align: right; font-variant-numeric: tabular-nums; width: 56px; }
    .chip {
      display: inline-block;
      background: #f1f5f9;
      border: 1px solid var(--border);
      border-radius: 6px;
      padding: 1px 7px;
      margin: 1px 2px;
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 11.5px;
    }
    .badge {
      display: inline-block;
      border-radius: 999px;
      padding: 2px 9px;
      font-size: 11.5px;
      font-weight: 600;
    }
    .badge.direct { background: var(--direct-bg); color: var(--direct-fg); }
    .badge.pipeline { background: var(--pipe-bg); color: var(--pipe-fg); }
    .badge.kind { background: #e2e8f0; color: #1e293b; margin-right: 8px; }
    .badge.prov { background: #eff6ff; color: var(--accent); }
    .badge.cache { background: #ecfeff; color: #155e75; }
    .badge.contract { background: #fdf4ff; color: #86198f; }
    .badge.warn, .badge.skip { background: var(--warn-bg); color: var(--warn-fg); }
    .op-card {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 12px;
      padding: 16px 20px;
      margin-bottom: 16px;
    }
    .op-head {
      display: flex;
      justify-content: space-between;
      align-items: center;
      flex-wrap: wrap;
      gap: 8px;
      margin-bottom: 12px;
    }
    .op-title { font-size: 15px; }
    .badges { display: flex; gap: 6px; flex-wrap: wrap; }
    .prov-table { margin-bottom: 12px; }
    .token-bar {
      display: flex;
      justify-content: space-between;
      font-size: 12px;
      color: var(--muted);
      margin: 10px 0 8px;
    }
    .diff-grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(360px, 1fr));
      gap: 12px;
    }
    .pane {
      border: 1px solid #334155;
      border-radius: 8px;
      overflow: hidden;
      background: var(--code-bg);
      color: var(--code-fg);
    }
    .pane-head {
      background: #1e293b;
      padding: 6px 12px;
      font-size: 11.5px;
      font-weight: 600;
      color: #94a3b8;
      border-bottom: 1px solid #334155;
    }
    pre {
      margin: 0;
      padding: 12px;
      overflow-x: auto;
      font-size: 12px;
      line-height: 1.45;
    }
  </style>
</head>
<body>
  <div class="container">
    <header class="hero">
      <div>
        <h1>${escapeHtml(title)}</h1>
        <div class="muted">Zero-Reflection Static AOT Boundary Weaving · Semantic Hash: <span class="mono">${escapeHtml(manifest.semanticHash)}</span>${options.target ? ` · Filter: <span class="mono">${escapeHtml(options.target)}</span>` : ""}</div>
      </div>
      <span class="badge prov">@supacloud/compiler · ${escapeHtml(manifest.schema)}</span>
    </header>

    <section class="kpi-grid">
      <div class="kpi"><div class="kpi-label">Modules</div><div class="kpi-val">${String(manifest.summary.modules)}</div></div>
      <div class="kpi"><div class="kpi-label">Operations</div><div class="kpi-val">${String(targets.length)}</div></div>
      <div class="kpi"><div class="kpi-label">Woven Bindings</div><div class="kpi-val">${String(manifest.summary.wovenAspectBindings)}</div></div>
      <div class="kpi"><div class="kpi-label">Direct Fast-Path</div><div class="kpi-val">${String(manifest.summary.directRoutes)}</div></div>
      <div class="kpi"><div class="kpi-label">Pipeline Routes</div><div class="kpi-val">${String(manifest.summary.pipelineRoutes)}</div></div>
      <div class="kpi"><div class="kpi-label">Active Exemptions</div><div class="kpi-val">${String(exemptionRows.length)}</div></div>
    </section>

    <section>
      <h2>Reverse Aspect Usage Index</h2>
      ${
        usageRows.length > 0
          ? `<table>
              <thead><tr><th>Aspect Symbol</th><th class="num">Count</th><th>Bound Operations</th></tr></thead>
              <tbody>${usageRows}</tbody>
            </table>`
          : `<p class="muted">No aspects bound across matched operations.</p>`
      }
    </section>

    <section>
      <h2>Operation Weaving Provenance &amp; Side-by-Side Pipeline Diff</h2>
      ${targetCards || `<p class="muted">No operations matched filter.</p>`}
    </section>

    <section>
      <h2>Audited Governance Exemptions Ledger</h2>
      ${
        exemptionRows.length > 0
          ? `<table>
              <thead><tr><th>Kind</th><th>Boundary</th><th>Code / Aspect</th><th>Audit Reason</th></tr></thead>
              <tbody>${exemptionRows.join("\n")}</tbody>
            </table>`
          : `<p class="muted">Zero active diagnostic suppressions or aspect skips.</p>`
      }
    </section>
  </div>
</body>
</html>
`;
}
