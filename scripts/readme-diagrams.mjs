import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const root = fileURLToPath(new URL('../', import.meta.url));
export const assetDir = 'docs/assets/readme';
export const benchmarkSnapshotRelPath = 'docs/benchmarks/framework-comparison-latest.json';
export const locales = ['en', 'zh-CN', 'es-ES'];
export const names = ['overview', 'build-runtime', 'project-storage', 'framework-benchmark'];
export const escapeXml = (text) =>
  String(text).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[c]);

export function validateLabels(labels) {
  const signature = (value) => {
    if (Array.isArray(value)) return value.map(signature);
    if (value && typeof value === 'object') {
      return Object.fromEntries(
        Object.keys(value)
          .sort()
          .map((k) => [k, signature(value[k])]),
      );
    }
    if (typeof value !== 'string' || !value.trim()) throw new Error('Expected non-empty text');
    return 'text';
  };
  if (JSON.stringify(Object.keys(labels).sort()) !== JSON.stringify([...locales].sort())) {
    throw new Error('Expected en, zh-CN and es-ES');
  }
  for (const locale of locales) {
    if (JSON.stringify(Object.keys(labels[locale]).sort()) !== JSON.stringify([...names].sort())) {
      throw new Error('Unexpected diagram names');
    }
  }
  if (JSON.stringify(signature(labels.en)) !== JSON.stringify(signature(labels['zh-CN']))) {
    throw new Error('Locale structure mismatch');
  }
  if (JSON.stringify(signature(labels.en)) !== JSON.stringify(signature(labels['es-ES']))) {
    throw new Error('Spanish locale structure mismatch');
  }
  for (const locale of locales) {
    for (const name of names) {
      const t = labels[locale][name];
      for (const key of ['title', 'description', 'subtitle', 'note']) {
        if (typeof t[key] !== 'string') throw new Error(`Missing ${key}`);
      }
      const count = { overview: 3, 'build-runtime': 6, 'project-storage': 5, 'framework-benchmark': 2 }[name];
      if (!Array.isArray(t.cards) || t.cards.length !== count) throw new Error('Wrong card count');
      for (const card of t.cards) {
        if (!Array.isArray(card) || card.length < 2 || card.length > 5 || !card.every((s) => typeof s === 'string')) {
          throw new Error('Invalid card');
        }
      }
    }
  }
}

function loadBenchmarkSnapshot(repo = root) {
  const candidate = resolve(repo, benchmarkSnapshotRelPath);
  const path = existsSync(candidate) ? candidate : resolve(root, benchmarkSnapshotRelPath);
  return JSON.parse(readFileSync(path, 'utf8'));
}

function formatInt(value) {
  return Math.round(value).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

function isCjkCode(code) {
  return (
    (code >= 0x2e80 && code <= 0x9fff) ||
    (code >= 0xf900 && code <= 0xfaff) ||
    (code >= 0x3000 && code <= 0x303f) ||
    (code >= 0xff00 && code <= 0xffef)
  );
}

// Conservative glyph advance estimate across Helvetica/Inter/Arial/PingFang/Noto Sans CJK.
export function estimateTextWidth(str, fontSize, bold = false, letterSpacing = 0) {
  let width = 0;
  for (const ch of String(str)) {
    const code = ch.codePointAt(0) ?? 0;
    if (isCjkCode(code)) {
      width += fontSize * 1.02;
    } else if ("iIl1|!.,:;'` ".includes(ch)) {
      width += fontSize * (bold ? 0.33 : 0.3);
    } else if ('()[]{}fjt-'.includes(ch)) {
      width += fontSize * (bold ? 0.39 : 0.36);
    } else if ('mwMW@%'.includes(ch)) {
      width += fontSize * (bold ? 0.88 : 0.84);
    } else if (ch >= 'A' && ch <= 'Z') {
      width += fontSize * (bold ? 0.72 : 0.68);
    } else if (ch >= '0' && ch <= '9') {
      width += fontSize * 0.58;
    } else {
      width += fontSize * (bold ? 0.58 : 0.55);
    }
    width += letterSpacing;
  }
  return width;
}

function tokenizeForWrap(text) {
  const normalized = String(text).replace(/\s+/g, ' ').trim();
  const rawTokens = [];
  let i = 0;
  while (i < normalized.length) {
    const ch = normalized[i];
    const code = ch.codePointAt(0) ?? 0;
    if (ch === ' ') {
      rawTokens.push(' ');
      i += 1;
    } else if (isCjkCode(code)) {
      rawTokens.push(ch);
      i += 1;
    } else {
      let end = i + 1;
      while (end < normalized.length && normalized[end] !== ' ' && !isCjkCode(normalized.codePointAt(end) ?? 0)) {
        end += 1;
      }
      rawTokens.push(normalized.slice(i, end));
      i = end;
    }
  }

  // Attach CJK opening/closing punctuation so lines never start with closing marks.
  const closingMarks = new Set([',', '.', ':', ';', '，', '。', '、', '：', '；', '）', '》', '」', '”', '!', '?', '！', '？']);
  const openingMarks = new Set(['（', '《', '「', '“']);
  const merged = [];
  for (let idx = 0; idx < rawTokens.length; idx += 1) {
    let tok = rawTokens[idx];
    while (openingMarks.has(tok) && idx + 1 < rawTokens.length && rawTokens[idx + 1] !== ' ') {
      idx += 1;
      tok += rawTokens[idx];
    }
    if (closingMarks.has(tok) && merged.length > 0 && merged[merged.length - 1] !== ' ') {
      merged[merged.length - 1] += tok;
    } else {
      merged.push(tok);
    }
  }
  return merged;
}

export function wrapTextLines(text, maxWidthPx, fontSize, bold = false) {
  const clean = String(text).replace(/\s+/g, ' ').trim();
  if (estimateTextWidth(clean, fontSize, bold) <= maxWidthPx) {
    return [clean];
  }

  const tokens = tokenizeForWrap(clean);

  // Check if a balanced 2-line split fits within maxWidthPx without orphan words.
  let bestSplit = null;
  let bestScore = Infinity;
  for (let splitIdx = 1; splitIdx < tokens.length; splitIdx += 1) {
    const left = tokens.slice(0, splitIdx).join('').trim();
    const right = tokens.slice(splitIdx).join('').trim();
    if (!left || !right) continue;
    const lw = estimateTextWidth(left, fontSize, bold);
    const rw = estimateTextWidth(right, fontSize, bold);
    if (lw <= maxWidthPx && rw <= maxWidthPx) {
      // Prefer line 1 slightly longer than line 2 while avoiding tiny trailing widows.
      const total = lw + rw;
      const targetLeft = total * 0.58;
      const widowPenalty = rw < total * 0.24 ? 180 : 0;
      const shortFirstPenalty = lw < rw ? (rw - lw) * 1.4 : 0;
      const score = Math.abs(lw - targetLeft) + widowPenalty + shortFirstPenalty;
      if (score < bestScore) {
        bestScore = score;
        bestSplit = [left, right];
      }
    }
  }
  if (bestSplit) return bestSplit;

  // Fallback greedy multi-line wrap for 3+ lines.
  const lines = [];
  let current = '';
  for (const tok of tokens) {
    if (!current && tok === ' ') continue;
    const next = current + tok;
    if (current && estimateTextWidth(next.trimEnd(), fontSize, bold) > maxWidthPx) {
      lines.push(current.trim());
      current = tok === ' ' ? '' : tok;
    } else {
      current = next;
    }
  }
  if (current.trim()) lines.push(current.trim());
  return lines;
}

export function renderDiagram(name, locale, labels, repo = root) {
  validateLabels(labels);
  if (!names.includes(name) || !locales.includes(locale)) throw new Error('Unknown diagram or locale');
  const t = labels[locale][name];
  const snapshot = name === 'framework-benchmark' ? loadBenchmarkSnapshot(repo) : null;
  let extraHeight = 0;
  let orderedBenchmarkAdapters = [];
  if (name === 'framework-benchmark' && snapshot) {
    const jsonBody = snapshot.scenarios?.['json-body'] ?? {};
    orderedBenchmarkAdapters = [...(snapshot.adapters ?? [])]
      .filter((adapter) => jsonBody[adapter.id])
      .sort((left, right) => jsonBody[right.id].rps - jsonBody[left.id].rps);
    extraHeight = Math.max(0, orderedBenchmarkAdapters.length - 9) * 42;
  }
  const height = {
    overview: 744,
    'build-runtime': 776,
    'project-storage': 772,
    'framework-benchmark': 908 + extraHeight,
  }[name];

  const uiFont = '-apple-system,BlinkMacSystemFont,"Segoe UI",Inter,Roboto,"PingFang SC","Hiragino Sans GB","Noto Sans CJK SC","Microsoft YaHei",Arial,sans-serif';
  const monoFont = '"JetBrains Mono",ui-monospace,SFMono-Regular,Menlo,Consolas,monospace';

  const styleRules = [
    `text{font-family:${uiFont};fill:#0F172A}`,
    '.brand{font-size:12px;font-weight:700;fill:#0F766E;letter-spacing:1.2px}',
    '.title{font-size:30px;font-weight:700;fill:#0F172A}',
    '.subtitle{font-size:15.5px;fill:#475569}',
    '.lane{font-size:12px;font-weight:700;fill:#0F766E;letter-spacing:0.7px}',
    '.heading{font-size:18px;font-weight:700;fill:#0F172A}',
    '.heading-acc{font-size:18px;font-weight:700;fill:#064E3B}',
    '.heading-sm{font-size:16.5px;font-weight:700;fill:#0F172A}',
    '.heading-sm-acc{font-size:16.5px;font-weight:700;fill:#064E3B}',
    '.body{font-size:14.5px;fill:#334155}',
    '.body-sm{font-size:13.5px;fill:#334155}',
    '.note{font-size:13.5px;fill:#64748B}',
  ];

  if (name === 'framework-benchmark') {
    styleRules.push(
      '.colhdr{font-size:11px;font-weight:700;fill:#64748B;letter-spacing:0.6px}',
      '.colhdr-r{font-size:11px;font-weight:700;fill:#64748B;letter-spacing:0.6px;text-anchor:end}',
      '.colhdr-c{font-size:11px;font-weight:700;fill:#64748B;letter-spacing:0.6px;text-anchor:middle}',
      `.tick{font-family:${monoFont};font-size:11.5px;fill:#64748B;text-anchor:middle}`,
      `.rank{font-family:${monoFont};font-size:12px;font-weight:700;fill:#475569;text-anchor:middle}`,
      `.rank-hi{font-family:${monoFont};font-size:12px;font-weight:700;fill:#FFFFFF;text-anchor:middle}`,
      '.barlbl{font-size:14.5px;font-weight:600;fill:#1E293B}',
      '.barlbl-hi{font-size:14.5px;font-weight:700;fill:#064E3B}',
      `.rps{font-family:${monoFont};font-size:13.5px;font-weight:700;fill:#1E293B;text-anchor:end}`,
      `.rps-hi{font-family:${monoFont};font-size:13.5px;font-weight:700;fill:#0F766E;text-anchor:end}`,
      `.p95{font-family:${monoFont};font-size:12px;font-weight:600;fill:#475569;text-anchor:middle}`,
      `.p95-hi{font-family:${monoFont};font-size:12px;font-weight:700;fill:#0F766E;text-anchor:middle}`,
    );
  }

  const defs = [
    '<defs>',
    '<linearGradient id="canvasBg" x1="0%" y1="0%" x2="0%" y2="100%"><stop offset="0%" stop-color="#FFFFFF"/><stop offset="100%" stop-color="#F8FAFC"/></linearGradient>',
    '<linearGradient id="accentCardBg" x1="0%" y1="0%" x2="100%" y2="100%"><stop offset="0%" stop-color="#F0FDFA"/><stop offset="100%" stop-color="#ECFDF5"/></linearGradient>',
    '<linearGradient id="supaBar" x1="0%" y1="0%" x2="100%" y2="0%"><stop offset="0%" stop-color="#10B981"/><stop offset="100%" stop-color="#0F766E"/></linearGradient>',
    '<linearGradient id="baseBar" x1="0%" y1="0%" x2="100%" y2="0%"><stop offset="0%" stop-color="#94A3B8"/><stop offset="100%" stop-color="#64748B"/></linearGradient>',
    '<filter id="cardShadow" x="-3%" y="-3%" width="106%" height="110%"><feDropShadow dx="0" dy="2" stdDeviation="3" flood-color="#0F172A" flood-opacity="0.04"/></filter>',
    '<marker id="arrow" markerWidth="8" markerHeight="8" refX="7" refY="4" orient="auto"><path d="M0 0.5 L7.5 4 L0 7.5 Z" fill="#64748B"/></marker>',
  ];

  const body = [
    `<rect width="1200" height="${height}" fill="#FFFFFF"/>`,
    `<rect x="1" y="1" width="1198" height="${height - 2}" rx="20" fill="url(#canvasBg)" stroke="#E2E8F0" stroke-width="1.5"/>`,
  ];

  let clipCounter = 0;
  const text = (x, y, value, cls = 'body') => {
    body.push(`<text x="${x}" y="${y}" class="${cls}">${escapeXml(value)}</text>`);
  };
  const wrappedText = (x, y, lines, cls, lineHeight) => {
    if (lines.length === 1) {
      text(x, y, lines[0], cls);
      return;
    }
    const spans = lines
      .map((line, idx) => `<tspan x="${x}" dy="${idx === 0 ? 0 : lineHeight}">${escapeXml(line)}</tspan>`)
      .join('');
    body.push(`<text x="${x}" y="${y}" class="${cls}">${spans}</text>`);
  };

  const laneBar = (x, y, w, label) => {
    body.push(`<rect x="${x}" y="${y}" width="${w}" height="32" rx="9" fill="#F1F5F9" stroke="#E2E8F0"/>`);
    body.push(`<rect x="${x + 10}" y="${y + 8}" width="4" height="16" rx="2" fill="#0D9488"/>`);
    text(x + 24, y + 21, label, 'lane');
  };

  const card = (x, y, w, h, lines, accent = false) => {
    clipCounter += 1;
    const clipId = `card-clip-${clipCounter}`;
    defs.push(`<clipPath id="${clipId}"><rect x="${x + 8}" y="${y + 6}" width="${w - 16}" height="${h - 12}" rx="12"/></clipPath>`);

    const compact = w < 420;
    const headingCls = compact ? (accent ? 'heading-sm-acc' : 'heading-sm') : accent ? 'heading-acc' : 'heading';
    const bodyCls = compact ? 'body-sm' : 'body';
    const bodySize = compact ? 13.5 : 14.5;
    const lineHeight = compact ? 18 : 20;
    const maxTextWidth = w - 62;

    body.push(
      `<rect data-card="1" x="${x}" y="${y}" width="${w}" height="${h}" rx="16" fill="${accent ? 'url(#accentCardBg)' : '#FFFFFF'}" stroke="${accent ? '#99F6E4' : '#CBD5E1'}" stroke-width="1.2" filter="url(#cardShadow)"/>`,
    );
    body.push(`<rect x="${x + 20}" y="${y + 16}" width="4" height="20" rx="2" fill="${accent ? '#0D9488' : '#64748B'}"/>`);
    body.push(
      `<line x1="${x + 20}" y1="${y + 48}" x2="${x + w - 20}" y2="${y + 48}" stroke="${accent ? '#CCFBF1' : '#E2E8F0'}" stroke-width="1"/>`,
    );

    body.push(`<g clip-path="url(#${clipId})">`);
    text(x + 34, y + 32, lines[0], headingCls);
    const bullets = lines.slice(1);
    const slotStep = Math.floor((h - 62) / Math.max(1, bullets.length));
    bullets.forEach((line, i) => {
      const slotY = y + 72 + i * slotStep;
      body.push(`<circle cx="${x + 25}" cy="${slotY - 5}" r="3" fill="${accent ? '#0D9488' : '#94A3B8'}"/>`);
      const wrapped = wrapTextLines(line, maxTextWidth, bodySize, false);
      wrappedText(x + 38, slotY, wrapped, bodyCls, lineHeight);
    });
    body.push('</g>');
  };

  const arrow = (d) =>
    body.push(`<path d="${d}" fill="none" stroke="#64748B" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" marker-end="url(#arrow)"/>`);

  // Header badge, title, and subtitle
  body.push('<rect x="48" y="26" width="132" height="26" rx="13" fill="#ECFDF5" stroke="#A7F3D0"/>');
  body.push('<circle cx="64" cy="39" r="4" fill="#0D9488"/>');
  text(76, 43, 'SUPACLOUD', 'brand');
  text(48, 86, t.title, 'title');
  wrappedText(48, 116, wrapTextLines(t.subtitle, 1096, 15.5, false), 'subtitle', 21);

  if (name === 'overview') {
    card(48, 146, 1104, 198, t.cards[0], true);
    laneBar(48, 366, 1104, t.lane);
    card(48, 414, 536, 266, t.cards[1], false);
    card(616, 414, 536, 266, t.cards[2], false);
  } else if (name === 'build-runtime') {
    laneBar(48, 142, 460, t.compileLane);
    for (let i = 0; i < 3; i += 1) {
      card(48 + i * 382, 188, 340, 206, t.cards[i], i === 1);
    }
    laneBar(48, 422, 460, t.runtimeLane);
    for (let i = 0; i < 3; i += 1) {
      card(48 + i * 382, 468, 340, 206, t.cards[3 + i], i === 0);
    }
    arrow('M388 291 H422');
    arrow('M770 291 H804');
    arrow('M982 394 V460');
    arrow('M812 571 H778');
    arrow('M430 571 H396');
  } else if (name === 'project-storage') {
    card(48, 294, 312, 212, t.cards[0], false);
    card(414, 282, 324, 236, t.cards[1], true);
    for (let i = 0; i < 3; i += 1) {
      card(804, 150 + i * 186, 348, 160, t.cards[2 + i], false);
    }
    arrow('M360 400 H406');
    // Separate project routes, deliberately no backend-to-backend/failover edges.
    arrow('M738 400 H770 V230 H796');
    arrow('M738 400 H770 V416 H796');
    arrow('M738 400 H770 V602 H796');
    body.push('<circle cx="770" cy="400" r="3.5" fill="#0D9488"/>');
  } else {
    const jsonBody = snapshot.scenarios['json-body'] ?? {};
    const ordered = orderedBenchmarkAdapters;
    const maxRps = Math.max(1, ...ordered.map((adapter) => jsonBody[adapter.id].rps));
    const step = maxRps > 120000 ? 40000 : maxRps > 60000 ? 20000 : 10000;
    const scaleMax = Math.max(step * 4, Math.ceil(maxRps / step) * step);

    laneBar(48, 138, 1104, t.lane);
    body.push(
      `<rect data-card="1" x="48" y="184" width="1104" height="${436 + extraHeight}" rx="16" fill="#FFFFFF" stroke="#CBD5E1" stroke-width="1.2" filter="url(#cardShadow)"/>`,
    );

    const colHeaders = {
      en: ['FRAMEWORK / HOST', 'MEDIAN RPS', 'TAIL LATENCY'],
      'zh-CN': ['框架 / 宿主形态', '吞吐中位数', 'P95 尾延迟'],
      'es-ES': ['FRAMEWORK / HOST', 'MEDIANA RPS', 'LATENCIA P95'],
    }[locale];
    text(74, 210, colHeaders[0], 'colhdr');
    text(994, 210, colHeaders[1], 'colhdr-r');
    text(1066, 210, colHeaders[2], 'colhdr-c');

    const barX = 368;
    const plotWidth = 496;
    const tickCount = 4;
    for (let ti = 0; ti <= tickCount; ti += 1) {
      const gx = Math.round(barX + (ti / tickCount) * plotWidth);
      const val = Math.round(((ti / tickCount) * scaleMax) / 1000);
      const label = ti === 0 ? '0' : `${val}k`;
      text(gx, 210, label, 'tick');
      body.push(
        `<line x1="${gx}" y1="220" x2="${gx}" y2="${606 + extraHeight}" stroke="#E2E8F0" stroke-width="1" stroke-dasharray="${ti === 0 ? 'none' : '3 3'}"/>`,
      );
    }
    body.push('<line x1="64" y1="220" x2="1136" y2="220" stroke="#F1F5F9" stroke-width="1"/>');

    ordered.forEach((adapter, index) => {
      const metrics = jsonBody[adapter.id];
      const rowY = 228 + index * 42;
      const hi = Boolean(adapter.isSupaCloud);
      const rowFill = hi ? '#F0FDFA' : index % 2 === 1 ? '#F8FAFC' : 'none';
      const rowStroke = hi ? '#99F6E4' : 'none';
      body.push(`<rect x="64" y="${rowY}" width="1072" height="36" rx="9" fill="${rowFill}" stroke="${rowStroke}"/>`);

      body.push(`<rect x="74" y="${rowY + 7}" width="24" height="22" rx="6" fill="${hi ? '#0D9488' : '#E2E8F0'}"/>`);
      text(86, rowY + 22, String(index + 1), hi ? 'rank-hi' : 'rank');

      text(108, rowY + 23, adapter.shortLabel, hi ? 'barlbl-hi' : 'barlbl');

      const barWidth = Math.max(10, Math.round((metrics.rps / scaleMax) * plotWidth));
      body.push(`<rect x="${barX}" y="${rowY + 9}" width="${plotWidth}" height="18" rx="6" fill="${hi ? '#CCFBF1' : '#EEF2F6'}"/>`);
      body.push(
        `<rect x="${barX}" y="${rowY + 9}" width="${barWidth}" height="18" rx="6" fill="${hi ? 'url(#supaBar)' : 'url(#baseBar)'}"/>`,
      );

      text(994, rowY + 23, `${formatInt(metrics.rps)} req/s`, hi ? 'rps-hi' : 'rps');
      body.push(
        `<rect x="1008" y="${rowY + 7}" width="116" height="22" rx="6" fill="${hi ? '#ECFDF5' : '#F1F5F9'}" stroke="${hi ? '#99F6E4' : '#E2E8F0'}"/>`,
      );
      text(1066, rowY + 22, `P95 ${metrics.p95Ms.toFixed(2)} ms`, hi ? 'p95-hi' : 'p95');
    });

    card(48, 636 + extraHeight, 536, 216, t.cards[0], true);
    card(616, 636 + extraHeight, 536, 216, t.cards[1], false);
  }

  body.push(`<circle cx="54" cy="${height - 27}" r="3" fill="#94A3B8"/>`);
  text(66, height - 22, t.note, 'note');

  defs.push('</defs>');

  const out = [
    '<!-- Generated by scripts/readme-diagrams.mjs; edit labels.json and the shared renderer. -->',
    `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="${height}" viewBox="0 0 1200 ${height}" role="img" aria-labelledby="title description" xml:lang="${locale}">`,
    `<title id="title">${escapeXml(t.title)}</title><desc id="description">${escapeXml(t.description)}</desc>`,
    defs.join(''),
    `<style>${styleRules.join('')}</style>`,
    ...body,
  ];
  return `${out.join('\n')}\n</svg>\n`;
}

export function generate(check = false, repo = root) {
  const labels = JSON.parse(readFileSync(resolve(repo, assetDir, 'labels.json'), 'utf8'));
  for (const name of names) {
    for (const locale of locales) {
      const path = resolve(repo, assetDir, `${name}.${locale}.svg`);
      const expected = renderDiagram(name, locale, labels, repo);
      if (check) {
        if (readFileSync(path, 'utf8') !== expected) throw new Error(`Stale diagram: ${path}`);
      } else {
        writeFileSync(path, expected);
      }
    }
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.slice(2).some((arg) => arg !== '--check')) {
    throw new Error('Usage: node scripts/readme-diagrams.mjs [--check]');
  }
  generate(process.argv.includes('--check'));
  console.log(`README diagrams: ${names.length * locales.length} ${process.argv.includes('--check') ? 'verified' : 'generated'}`);
}
