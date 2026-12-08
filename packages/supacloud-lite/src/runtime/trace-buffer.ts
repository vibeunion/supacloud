import type { RlsDiagnostic } from './rls-explain.js'

export type LiteTraceLayer =
  | 'http'
  | 'rest'
  | 'graphql'
  | 'function'
  | 'auth'
  | 'storage'
  | 'realtime'
  | 'command'
  | 'sql'

export interface LiteTraceSpan {
  traceId: string
  spanId: string
  parentSpanId?: string | null
  name: string
  layer: LiteTraceLayer
  method?: string
  path?: string
  status: number
  startTimeMs: number
  endTimeMs: number
  durationMs: number
  rlsDiagnostic?: RlsDiagnostic
}

const TRACEPARENT_RE = /^00-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/i

export function parseLiteTraceparent(header: string | null | undefined): {
  traceId: string
  spanId: string
  sampled: boolean
} | null {
  if (!header) return null
  const match = header.trim().match(TRACEPARENT_RE)
  if (!match) return null
  const traceId = match[1]!.toLowerCase()
  const spanId = match[2]!.toLowerCase()
  if (/^0+$/.test(traceId) || /^0+$/.test(spanId)) return null
  return {
    traceId,
    spanId,
    sampled: (Number.parseInt(match[3]!, 16) & 1) === 1,
  }
}

function randomHex(byteCount: number): string {
  const bytes = crypto.getRandomValues(new Uint8Array(byteCount))
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
}

export function createLiteTraceId(): string {
  return randomHex(16)
}

export function createLiteSpanId(): string {
  return randomHex(8)
}

export function detectLiteLayer(path: string): LiteTraceLayer {
  if (path.startsWith('/rest/v1')) return 'rest'
  if (path === '/graphql/v1' || path === '/graphql/v1/') return 'graphql'
  if (path.startsWith('/functions/v1')) return 'function'
  if (path.startsWith('/auth/v1')) return 'auth'
  if (path.startsWith('/storage/v1')) return 'storage'
  if (path.startsWith('/realtime/v1')) return 'realtime'
  return 'http'
}

export class TraceBuffer {
  private readonly spans: LiteTraceSpan[] = []

  constructor(private readonly maxEntries = 500) {}

  push(span: LiteTraceSpan): void {
    if (this.spans.length >= this.maxEntries) {
      this.spans.shift()
    }
    this.spans.push(span)
  }

  list(filter: { traceId?: string; limit?: number } = {}): LiteTraceSpan[] {
    const filtered = filter.traceId
      ? this.spans.filter((s) => s.traceId === filter.traceId)
      : this.spans
    const limit = filter.limit && filter.limit > 0 ? filter.limit : 200
    return filtered.slice(-limit).reverse()
  }

  clear(): void {
    this.spans.length = 0
  }

  get size(): number {
    return this.spans.length
  }
}

export function renderLiteTraceWaterfallHtml(tracesApiPath = '/_supacloud/traces'): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>SupaCloud Lite · Trace Waterfall</title>
  <style>
    :root { color-scheme: dark; --bg: #0b101b; --card: #121a2b; --border: #24304a; --text: #e2e8f0; --muted: #94a3b8; }
    * { box-sizing: border-box; }
    body { margin: 0; font-family: ui-sans-serif, system-ui, -apple-system, sans-serif; background: var(--bg); color: var(--text); padding: 24px; }
    header { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center; gap: 12px; margin-bottom: 20px; }
    h1 { margin: 0; font-size: 18px; }
    .sub { color: var(--muted); font-size: 13px; margin-top: 4px; }
    .actions { display: flex; gap: 8px; }
    button { background: var(--card); color: var(--text); border: 1px solid var(--border); border-radius: 8px; padding: 7px 12px; font-size: 12px; cursor: pointer; }
    button:hover { border-color: #3b82f6; }
    .group { background: var(--card); border: 1px solid var(--border); border-radius: 10px; padding: 14px; margin-bottom: 14px; }
    .group-hdr { display: flex; justify-content: space-between; font-size: 12px; margin-bottom: 10px; color: var(--muted); font-family: ui-monospace, monospace; }
    .row { display: grid; grid-template-columns: 240px 1fr 78px; align-items: center; gap: 10px; padding: 4px 0; font-size: 12px; }
    .label { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; font-family: ui-monospace, monospace; }
    .track { position: relative; height: 14px; background: #0f172a; border-radius: 4px; overflow: hidden; }
    .bar { position: absolute; top: 2px; height: 10px; border-radius: 3px; min-width: 4px; }
    .http { background: #3b82f6; } .rest { background: #10b981; } .graphql { background: #8b5cf6; }
    .function { background: #f59e0b; } .auth { background: #06b6d4; } .storage { background: #ec4899; }
    .command { background: #f97316; } .sql { background: #6366f1; } .realtime { background: #14b8a6; }
    .dur { text-align: right; font-family: ui-monospace, monospace; color: var(--muted); }
    .empty { border: 1px dashed var(--border); border-radius: 10px; padding: 36px; text-align: center; color: var(--muted); font-size: 13px; }
  </style>
</head>
<body>
  <header>
    <div>
      <h1>SupaCloud Lite · Trace Waterfall</h1>
      <div class="sub">Zero-Docker local end-to-end request waterfall across HTTP, REST, GraphQL, Auth, Storage, Functions &amp; SQL.</div>
    </div>
    <div class="actions">
      <button id="refreshBtn" type="button">Refresh</button>
      <button id="clearBtn" type="button">Clear</button>
    </div>
  </header>
  <main id="root"></main>
  <script>
    const API = ${JSON.stringify(tracesApiPath)};
    const root = document.getElementById('root');
    async function load() {
      const res = await fetch(API);
      const data = await res.json();
      const spans = Array.isArray(data.traces) ? data.traces : [];
      if (!spans.length) {
        root.innerHTML = '<div class="empty">No traces recorded yet. Send requests to /rest/v1, /graphql/v1, /functions/v1, or /auth/v1.</div>';
        return;
      }
      const byTrace = new Map();
      for (const s of spans) {
        if (!byTrace.has(s.traceId)) byTrace.set(s.traceId, []);
        byTrace.get(s.traceId).push(s);
      }
      root.innerHTML = '';
      for (const [traceId, list] of byTrace.entries()) {
        list.sort((a, b) => a.startTimeMs - b.startTimeMs);
        const minStart = Math.min(...list.map(s => s.startTimeMs));
        const maxEnd = Math.max(...list.map(s => s.endTimeMs), minStart + 1);
        const total = Math.max(1, maxEnd - minStart);
        const card = document.createElement('section');
        card.className = 'group';
        const hdr = document.createElement('div');
        hdr.className = 'group-hdr';
        hdr.textContent = 'traceId=' + traceId + ' · ' + list.length + ' span(s) · ' + total.toFixed(1) + ' ms';
        card.appendChild(hdr);
        for (const s of list) {
          const left = ((s.startTimeMs - minStart) / total) * 100;
          const width = Math.max(1.5, (Math.max(0.1, s.durationMs) / total) * 100);
          const row = document.createElement('div');
          row.className = 'row';
          const lbl = document.createElement('div');
          lbl.className = 'label';
          lbl.textContent = (s.parentSpanId ? '  ↳ ' : '') + '[' + s.layer + '] ' + s.name + ' (' + s.status + ')';
          const track = document.createElement('div');
          track.className = 'track';
          const bar = document.createElement('div');
          bar.className = 'bar ' + s.layer;
          bar.style.left = left.toFixed(2) + '%';
          bar.style.width = Math.min(100 - left, width).toFixed(2) + '%';
          track.appendChild(bar);
          const dur = document.createElement('div');
          dur.className = 'dur';
          dur.textContent = s.durationMs.toFixed(1) + 'ms';
          row.append(lbl, track, dur);
          card.appendChild(row);
        }
        root.appendChild(card);
      }
    }
    document.getElementById('refreshBtn').onclick = () => void load();
    document.getElementById('clearBtn').onclick = async () => { await fetch(API, { method: 'DELETE' }); await load(); };
    void load();
  </script>
</body>
</html>`
}

/**
 * Browser-safe parser ingesting OTLP JSON (`POST /v1/traces`) batches into {@link TraceBuffer}.
 */
export function ingestOtlpJsonToTraceBuffer(payload: unknown, traceBuffer: TraceBuffer): number {
  if (!payload || typeof payload !== 'object') return 0
  const root = payload as { resourceSpans?: unknown[] }
  if (!Array.isArray(root.resourceSpans)) return 0
  let accepted = 0

  for (const rs of root.resourceSpans) {
    if (!rs || typeof rs !== 'object') continue
    const rsObj = rs as {
      resource?: { attributes?: Array<{ key?: string; value?: { stringValue?: string } }> }
      scopeSpans?: unknown[]
    }
    const serviceAttr =
      rsObj.resource?.attributes?.find((a) => a.key === 'service.name')?.value?.stringValue ?? 'apphost'
    for (const ss of rsObj.scopeSpans ?? []) {
      if (!ss || typeof ss !== 'object') continue
      const ssObj = ss as { spans?: unknown[] }
      for (const sp of ssObj.spans ?? []) {
        if (!sp || typeof sp !== 'object') continue
        const s = sp as {
          traceId?: string
          spanId?: string
          parentSpanId?: string
          name?: string
          startTimeUnixNano?: string | number
          endTimeUnixNano?: string | number
          status?: { code?: number }
        }
        if (typeof s.traceId !== 'string' || typeof s.spanId !== 'string') continue
        const startMs = s.startTimeUnixNano ? Number(BigInt(String(s.startTimeUnixNano)) / 1_000_000n) : Date.now()
        const endMs = s.endTimeUnixNano ? Number(BigInt(String(s.endTimeUnixNano)) / 1_000_000n) : startMs + 1
        traceBuffer.push({
          traceId: s.traceId,
          spanId: s.spanId,
          parentSpanId: s.parentSpanId ?? null,
          name: `[${serviceAttr}] ${s.name ?? 'span'}`,
          layer: 'http',
          method: 'OTLP',
          path: s.name ?? 'span',
          status: s.status?.code === 2 ? 500 : 200,
          startTimeMs: startMs,
          endTimeMs: endMs,
          durationMs: Math.max(0.05, endMs - startMs),
        })
        accepted += 1
      }
    }
  }
  return accepted
}
