export interface LiteStudioUiOptions {
  apiBaseUrl?: string
}

/**
 * Self-contained loopback-only HTML dashboard for `supacloud-lite dev --studio`.
 * All dynamic data is rendered with `textContent` / DOM builders to avoid XSS.
 */
export function renderLiteStudioHtml(options: LiteStudioUiOptions = {}): string {
  const base = (options.apiBaseUrl ?? '').replace(/\/+$/, '')
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>SupaCloud Lite · Local Studio</title>
  <style>
    :root {
      color-scheme: dark;
      --bg: #090d16;
      --surface: #111827;
      --surface-2: #0f172a;
      --border: #1e293b;
      --text: #f1f5f9;
      --muted: #94a3b8;
      --brand: #10b981;
      --accent: #38bdf8;
      --danger: #ef4444;
      --warn: #f59e0b;
    }
    * { box-sizing: border-box; }
    body { margin: 0; font-family: ui-sans-serif, system-ui, -apple-system, sans-serif; background: var(--bg); color: var(--text); }
    .shell { max-width: 1280px; margin: 0 auto; padding: 20px; }
    header { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 12px; border-bottom: 1px solid var(--border); padding-bottom: 16px; margin-bottom: 16px; }
    h1 { margin: 0; font-size: 18px; display: flex; align-items: center; gap: 10px; }
    .pill { font-size: 11px; padding: 2px 8px; border-radius: 999px; border: 1px solid #065f46; background: #022c22; color: #34d399; font-family: ui-monospace, monospace; }
    nav { display: flex; flex-wrap: wrap; gap: 8px; margin-bottom: 16px; }
    .tab-btn { background: var(--surface); color: var(--muted); border: 1px solid var(--border); border-radius: 8px; padding: 8px 14px; font-size: 13px; font-weight: 500; cursor: pointer; }
    .tab-btn.active { background: #064e3b; color: #ecfdf5; border-color: var(--brand); }
    .panel { display: none; }
    .panel.active { display: block; }
    .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 12px; margin-bottom: 16px; }
    .card { background: var(--surface); border: 1px solid var(--border); border-radius: 10px; padding: 14px; }
    .card-title { font-size: 11px; text-transform: uppercase; letter-spacing: 0.05em; color: var(--muted); margin-bottom: 6px; }
    .card-val { font-size: 20px; font-weight: 700; font-family: ui-monospace, monospace; }
    .btn { background: var(--surface-2); color: var(--text); border: 1px solid var(--border); border-radius: 8px; padding: 7px 12px; font-size: 12px; cursor: pointer; }
    .btn:hover { border-color: var(--brand); }
    .btn-primary { background: #059669; border-color: #10b981; color: #fff; font-weight: 600; }
    .sql-layout { display: grid; grid-template-columns: 240px 1fr; gap: 14px; }
    @media (max-width: 820px) { .sql-layout { grid-template-columns: 1fr; } }
    textarea { width: 100%; min-height: 110px; background: var(--surface-2); color: var(--text); border: 1px solid var(--border); border-radius: 8px; padding: 10px; font-family: ui-monospace, monospace; font-size: 12px; resize: vertical; }
    table { width: 100%; border-collapse: collapse; font-size: 12px; font-family: ui-monospace, monospace; }
    th, td { border-bottom: 1px solid var(--border); padding: 7px 9px; text-align: left; vertical-align: top; }
    th { color: var(--muted); background: var(--surface-2); position: sticky; top: 0; }
    .table-wrap { max-height: 360px; overflow: auto; border: 1px solid var(--border); border-radius: 8px; margin-top: 10px; }
    .table-item { width: 100%; text-align: left; background: transparent; color: var(--text); border: 1px solid transparent; border-radius: 6px; padding: 6px 8px; font-family: ui-monospace, monospace; font-size: 12px; cursor: pointer; display: flex; justify-content: space-between; }
    .table-item:hover { background: var(--surface-2); border-color: var(--border); }
    .mono { font-family: ui-monospace, monospace; font-size: 12px; }
    .muted { color: var(--muted); font-size: 12px; }
    .err { color: #fca5a5; background: #450a0a; border: 1px solid #7f1d1d; border-radius: 8px; padding: 10px; font-size: 12px; font-family: ui-monospace, monospace; margin-top: 8px; }
    .trace-group { background: var(--surface); border: 1px solid var(--border); border-radius: 10px; padding: 12px; margin-bottom: 12px; }
    .trace-row { display: grid; grid-template-columns: 220px 1fr 72px; gap: 10px; align-items: center; padding: 4px 0; font-size: 12px; }
    .trace-track { position: relative; height: 12px; background: var(--surface-2); border-radius: 4px; overflow: hidden; }
    .trace-bar { position: absolute; top: 2px; height: 8px; border-radius: 3px; min-width: 4px; }
  </style>
</head>
<body>
  <div class="shell">
    <header>
      <div>
        <h1>SupaCloud Lite · Local Studio <span class="pill">loopback-only</span></h1>
        <div class="muted">Zero-Docker AppHost workbench · Overview, SQL, Traces &amp; Durable Command Ledger</div>
      </div>
      <div style="display:flex; gap:8px;">
        <button id="btn-refresh" class="btn" type="button">Refresh</button>
      </div>
    </header>

    <nav role="tablist">
      <button class="tab-btn active" data-tab="overview" type="button">Overview &amp; Auth</button>
      <button class="tab-btn" data-tab="sql" type="button">Tables &amp; SQL Runner</button>
      <button class="tab-btn" data-tab="traces" type="button">Trace Waterfall</button>
      <button class="tab-btn" data-tab="ledger" type="button">Command Receipts Ledger</button>
      <button class="tab-btn" data-tab="services" type="button">AppHost Services</button>
    </nav>

    <section id="tab-overview" class="panel active">
      <div class="grid" id="overview-cards"></div>
      <div class="card" style="margin-bottom:14px;">
        <div class="card-title">Registered Edge Functions</div>
        <div id="overview-functions" class="mono muted">Loading…</div>
      </div>
      <div class="card">
        <div class="card-title">Recent Runtime Logs</div>
        <div class="table-wrap" id="overview-logs"></div>
      </div>
    </section>

    <section id="tab-sql" class="panel">
      <div class="sql-layout">
        <div class="card">
          <div class="card-title">Public Tables</div>
          <div id="tables-list" class="muted">Loading…</div>
        </div>
        <div class="card">
          <div class="card-title">SQL Runner</div>
          <textarea id="sql-input" spellcheck="false">SELECT table_name, table_type FROM information_schema.tables WHERE table_schema = 'public' ORDER BY table_name;</textarea>
          <div style="display:flex; justify-content:space-between; align-items:center; margin-top:8px;">
            <span id="sql-meta" class="muted"></span>
            <button id="btn-run-sql" class="btn btn-primary" type="button">Run SQL</button>
          </div>
          <div id="sql-error"></div>
          <div id="sql-results" class="table-wrap"></div>
        </div>
      </div>
    </section>

    <section id="tab-traces" class="panel">
      <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:10px;">
        <span class="muted">W3C traceparent spans captured in-process</span>
        <button id="btn-clear-traces" class="btn" type="button">Clear Traces</button>
      </div>
      <div id="traces-root" class="muted">Loading…</div>
    </section>

    <section id="tab-ledger" class="panel">
      <div class="grid" id="ledger-summary"></div>
      <div class="card">
        <div class="card-title">supacloud_commands.execution_receipts (+ execution_audit)</div>
        <div id="ledger-body" class="table-wrap"></div>
      </div>
    </section>

    <section id="tab-services" class="panel">
      <div class="card">
        <div class="card-title">Local AppHost Managed Processes</div>
        <div id="services-root" class="muted">Loading…</div>
      </div>
    </section>
  </div>

  <script>
    (function () {
      const BASE = ${JSON.stringify(base)};
      let currentTab = 'overview';

      function clearNode(node) {
        while (node.firstChild) node.removeChild(node.firstChild);
      }
      function el(tag, attrs, text) {
        const node = document.createElement(tag);
        if (attrs) {
          for (const [k, v] of Object.entries(attrs)) {
            if (k === 'className') node.className = v;
            else node.setAttribute(k, String(v));
          }
        }
        if (text !== undefined && text !== null) node.textContent = String(text);
        return node;
      }

      document.querySelectorAll('.tab-btn').forEach((btn) => {
        btn.addEventListener('click', () => {
          currentTab = btn.getAttribute('data-tab') || 'overview';
          document.querySelectorAll('.tab-btn').forEach((b) => b.classList.toggle('active', b === btn));
          document.querySelectorAll('.panel').forEach((p) => p.classList.toggle('active', p.id === 'tab-' + currentTab));
          refreshCurrent();
        });
      });

      function renderTable(container, rows) {
        clearNode(container);
        if (!Array.isArray(rows) || rows.length === 0) {
          container.appendChild(el('div', { className: 'muted', style: 'padding:12px;' }, 'No rows returned.'));
          return;
        }
        const cols = Array.from(new Set(rows.flatMap((r) => (r && typeof r === 'object' ? Object.keys(r) : []))));
        const tbl = el('table');
        const thead = el('thead');
        const hr = el('tr');
        cols.forEach((c) => hr.appendChild(el('th', null, c)));
        thead.appendChild(hr);
        tbl.appendChild(thead);
        const tbody = el('tbody');
        rows.forEach((row) => {
          const tr = el('tr');
          cols.forEach((c) => {
            const val = row[c];
            const txt = val === null || val === undefined ? 'NULL' : typeof val === 'object' ? JSON.stringify(val) : String(val);
            tr.appendChild(el('td', null, txt));
          });
          tbody.appendChild(tr);
        });
        tbl.appendChild(tbody);
        container.appendChild(tbl);
      }

      async function loadOverview() {
        const res = await fetch(BASE + '/_supacloud/studio/api/overview');
        const data = await res.json();
        const cards = document.getElementById('overview-cards');
        clearNode(cards);
        const items = [
          ['Status', data.status || 'healthy'],
          ['Host', data.host || '127.0.0.1'],
          ['Anon Key Preview', data.anon_key_preview || '—'],
          ['Functions', String((data.functions || []).length)],
          ['Trace Spans', String(data.trace_count ?? 0)],
        ];
        items.forEach(([label, value]) => {
          const c = el('div', { className: 'card' });
          c.appendChild(el('div', { className: 'card-title' }, label));
          c.appendChild(el('div', { className: 'card-val', style: 'font-size:15px;word-break:break-all;' }, value));
          cards.appendChild(c);
        });
        const fnRoot = document.getElementById('overview-functions');
        fnRoot.textContent = (data.functions && data.functions.length) ? data.functions.join(', ') : 'No functions registered';
        renderTable(document.getElementById('overview-logs'), data.recent_logs || []);
      }

      async function loadTables() {
        const res = await fetch(BASE + '/_supacloud/studio/api/tables');
        const data = await res.json();
        const root = document.getElementById('tables-list');
        clearNode(root);
        const tables = data.tables || [];
        if (!tables.length) {
          root.appendChild(el('div', { className: 'muted' }, 'No public tables yet.'));
          return;
        }
        tables.forEach((t) => {
          const tableName = t.table || t.name;
          const btn = el('button', { className: 'table-item', type: 'button' });
          btn.appendChild(el('span', null, 'public.' + tableName));
          btn.appendChild(el('span', { className: 'muted' }, String(t.rows ?? 0) + ' rows · ' + String(t.size || '0 B')));
          btn.addEventListener('click', () => {
            document.getElementById('sql-input').value = 'SELECT * FROM "public"."' + String(tableName).replaceAll('"', '""') + '" LIMIT 50;';
            void runSql();
          });
          root.appendChild(btn);
        });
      }

      async function runSql() {
        const sqlText = document.getElementById('sql-input').value;
        const errRoot = document.getElementById('sql-error');
        clearNode(errRoot);
        const res = await fetch(BASE + '/_supacloud/studio/api/sql', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ sql: sqlText }),
        });
        const data = await res.json();
        if (!res.ok) {
          errRoot.appendChild(el('div', { className: 'err' }, data.error || 'SQL execution failed'));
          return;
        }
        document.getElementById('sql-meta').textContent = String(data.rowCount ?? 0) + ' row(s) · ' + String(data.durationMs ?? 0) + ' ms';
        renderTable(document.getElementById('sql-results'), data.rows || []);
        void loadTables();
      }

      const LAYER_COLORS = { http: '#64748b', rest: '#3b82f6', auth: '#6366f1', storage: '#ec4899', functions: '#8b5cf6', graphql: '#06b6d4' };
      async function loadTraces() {
        const res = await fetch(BASE + '/_supacloud/traces');
        const data = await res.json();
        const root = document.getElementById('traces-root');
        clearNode(root);
        const spans = data.traces || [];
        if (!spans.length) {
          root.appendChild(el('div', { className: 'card muted' }, 'No spans captured yet. Send requests to REST/Auth/Functions first.'));
          return;
        }
        const byTrace = new Map();
        spans.forEach((s) => {
          if (!byTrace.has(s.traceId)) byTrace.set(s.traceId, []);
          byTrace.get(s.traceId).push(s);
        });
        byTrace.forEach((group, tid) => {
          group.sort((a, b) => a.startTimeMs - b.startTimeMs);
          const minStart = Math.min.apply(null, group.map((x) => x.startTimeMs));
          const maxEnd = Math.max.apply(null, group.map((x) => x.endTimeMs));
          const total = Math.max(0.1, maxEnd - minStart);
          const box = el('div', { className: 'trace-group' });
          box.appendChild(el('div', { className: 'mono muted', style: 'margin-bottom:8px;' }, 'trace_id=' + tid + ' · ' + total.toFixed(2) + ' ms'));
          group.forEach((s) => {
            const row = el('div', { className: 'trace-row' });
            row.appendChild(el('div', { className: 'mono', style: 'overflow:hidden;text-overflow:ellipsis;white-space:nowrap;' }, '[' + s.layer + '] ' + s.name));
            const track = el('div', { className: 'track trace-track' });
            const left = Math.max(0, Math.min(98, ((s.startTimeMs - minStart) / total) * 100));
            const width = Math.max(2, Math.min(100 - left, (s.durationMs / total) * 100));
            const bar = el('div', {
              className: 'trace-bar',
              style: 'left:' + left.toFixed(1) + '%;width:' + width.toFixed(1) + '%;background:' + (s.status >= 500 ? 'var(--danger)' : (LAYER_COLORS[s.layer] || 'var(--accent)')) + ';',
            });
            track.appendChild(bar);
            row.appendChild(track);
            row.appendChild(el('div', { className: 'mono', style: 'text-align:right;' }, s.durationMs.toFixed(2) + ' ms'));
            box.appendChild(row);
          });
          root.appendChild(box);
        });
      }

      async function loadLedger() {
        const res = await fetch(BASE + '/_supacloud/studio/api/command-ledger');
        const data = await res.json();
        const summary = document.getElementById('ledger-summary');
        clearNode(summary);
        const s = data.summary || { total: 0, confirmed: 0, rejected: 0, pending: 0, unknown: 0 };
        [['Total', s.total], ['Confirmed', s.confirmed], ['Rejected', s.rejected], ['Pending', s.pending]].forEach(([k, v]) => {
          const c = el('div', { className: 'card' });
          c.appendChild(el('div', { className: 'card-title' }, k));
          c.appendChild(el('div', { className: 'card-val' }, String(v ?? 0)));
          summary.appendChild(c);
        });
        const body = document.getElementById('ledger-body');
        if (!data.installed) {
          clearNode(body);
          body.appendChild(el('div', { className: 'muted', style: 'padding:12px;' }, 'Durable Command ledger schema (supacloud_commands.execution_receipts) is not installed in this database yet.'));
          return;
        }
        renderTable(body, data.items || []);
      }

      async function loadServices() {
        const res = await fetch(BASE + '/_supacloud/studio/api/services');
        const data = await res.json();
        const root = document.getElementById('services-root');
        clearNode(root);
        const services = data.services || [];
        if (!services.length) {
          root.appendChild(el('div', { className: 'muted', style: 'padding:12px;' }, 'No AppHost child processes configured. Pass --apphost or add supacloud.apphost.json.'));
          return;
        }
        services.forEach((svc) => {
          const card = el('div', { className: 'trace-group' });
          const top = el('div', { style: 'display:flex;justify-content:space-between;align-items:center;gap:8px;margin-bottom:8px;' });
          top.appendChild(el('div', { className: 'mono' }, svc.name + ' · [' + svc.status + '] · pid=' + (svc.pid ?? '—') + ' · restarts=' + svc.restarts));
          const btn = el('button', { className: 'btn', type: 'button' }, 'Restart');
          btn.addEventListener('click', async () => {
            await fetch(BASE + '/_supacloud/studio/api/services/' + encodeURIComponent(svc.name) + '/restart', { method: 'POST' });
            void loadServices();
          });
          top.appendChild(btn);
          card.appendChild(top);
          if (svc.recentLogs && svc.recentLogs.length) {
            const pre = el('pre', { className: 'mono muted', style: 'margin:0;max-height:140px;overflow:auto;white-space:pre-wrap;' }, svc.recentLogs.slice(-15).join('\n'));
            card.appendChild(pre);
          }
          root.appendChild(card);
        });
      }

      function refreshCurrent() {
        if (currentTab === 'overview') void loadOverview();
        else if (currentTab === 'sql') { void loadTables(); }
        else if (currentTab === 'traces') void loadTraces();
        else if (currentTab === 'ledger') void loadLedger();
        else if (currentTab === 'services') void loadServices();
      }

      document.getElementById('btn-refresh').addEventListener('click', refreshCurrent);
      document.getElementById('btn-run-sql').addEventListener('click', () => { void runSql(); });
      document.getElementById('btn-clear-traces').addEventListener('click', async () => {
        await fetch(BASE + '/_supacloud/traces', { method: 'DELETE' });
        void loadTraces();
      });
      refreshCurrent();
    })();
  </script>
</body>
</html>`
}
