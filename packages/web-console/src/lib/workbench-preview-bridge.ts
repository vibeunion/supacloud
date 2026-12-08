export const PREVIEW_BRIDGE_MESSAGE_TYPE = "supacloud:preview-telemetry:v1";

export type PreviewTelemetryKind =
  | "console_error"
  | "console_warn"
  | "runtime_exception"
  | "unhandled_rejection"
  | "network_error";

export interface PreviewTelemetryEvent {
  readonly id?: string;
  readonly kind: PreviewTelemetryKind;
  readonly message: string;
  readonly stack?: string;
  readonly url?: string;
  readonly method?: string;
  readonly status?: number;
  readonly traceId?: string;
  readonly timestamp: string;
}

export interface WorkbenchChatMessage {
  readonly role: "user" | "assistant";
  readonly content: string;
  readonly checkpointId?: string;
  readonly appliedFiles?: string[];
}

export interface ParsedAgentFileEdit {
  readonly path: string;
  readonly language: string;
  readonly content: string;
}

export interface WorkbenchActiveCheckpointInfo {
  readonly id: string;
  readonly label: string;
  readonly gitTreeSha: string;
  readonly dbBranchRef: string | null;
}

const VALID_KINDS = new Set<PreviewTelemetryKind>([
  "console_error",
  "console_warn",
  "runtime_exception",
  "unhandled_rejection",
  "network_error",
]);

function redactBridgeText(raw: string, maxLen = 2048): string {
  return raw
    .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, "Bearer [REDACTED]")
    .replace(/([?&](?:apikey|token|access_token|secret)=)[^&#\s]+/gi, "$1[REDACTED]")
    .replace(/eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, "[REDACTED_JWT]")
    .slice(0, maxLen);
}

export function renderPreviewBridgeScript(options: {
  parentOrigin: string;
  sessionId: string;
}): string {
  const safeOrigin = JSON.stringify(options.parentOrigin);
  const safeSession = JSON.stringify(options.sessionId);
  const safeType = JSON.stringify(PREVIEW_BRIDGE_MESSAGE_TYPE);

  return `<script>
(function(){
  if (window.__supacloudPreviewBridgeInstalled) return;
  window.__supacloudPreviewBridgeInstalled = true;
  var PARENT_ORIGIN = ${safeOrigin};
  var SESSION_ID = ${safeSession};
  var MSG_TYPE = ${safeType};
  function send(ev){
    try {
      if (window.parent && window.parent !== window) {
        window.parent.postMessage({ type: MSG_TYPE, sessionId: SESSION_ID, event: ev }, PARENT_ORIGIN);
      }
    } catch (_) {}
  }
  function fmtArgs(args){
    return Array.prototype.slice.call(args).map(function(a){
      if (typeof a === "string") return a;
      if (a instanceof Error) return a.message + (a.stack ? "\\n" + a.stack : "");
      try { return JSON.stringify(a); } catch (_) { return String(a); }
    }).join(" ");
  }
  var origError = console.error;
  console.error = function(){
    send({ kind: "console_error", message: fmtArgs(arguments), timestamp: new Date().toISOString() });
    return origError.apply(console, arguments);
  };
  var origWarn = console.warn;
  console.warn = function(){
    send({ kind: "console_warn", message: fmtArgs(arguments), timestamp: new Date().toISOString() });
    return origWarn.apply(console, arguments);
  };
  window.addEventListener("error", function(e){
    send({
      kind: "runtime_exception",
      message: e && e.message ? String(e.message) : "Uncaught runtime error",
      stack: e && e.error && e.error.stack ? String(e.error.stack) : undefined,
      url: e && e.filename ? String(e.filename) : undefined,
      timestamp: new Date().toISOString()
    });
  });
  window.addEventListener("unhandledrejection", function(e){
    var r = e ? e.reason : null;
    send({
      kind: "unhandled_rejection",
      message: r instanceof Error ? r.message : String(r || "Unhandled promise rejection"),
      stack: r instanceof Error ? r.stack : undefined,
      timestamp: new Date().toISOString()
    });
  });
  if (typeof window.fetch === "function") {
    var origFetch = window.fetch.bind(window);
    window.fetch = function(input, init){
      var reqUrl = typeof input === "string" ? input : (input && input.url ? input.url : "");
      var method = (init && init.method) || (typeof input !== "string" && input && input.method) || "GET";
      return origFetch(input, init).then(function(res){
        if (res && res.status >= 400) {
          var traceId = res.headers ? res.headers.get("x-supacloud-trace-id") : undefined;
          send({
            kind: "network_error",
            method: String(method).toUpperCase(),
            status: res.status,
            url: reqUrl,
            message: String(method).toUpperCase() + " " + reqUrl + " -> HTTP " + res.status,
            traceId: traceId || undefined,
            timestamp: new Date().toISOString()
          });
        }
        return res;
      }, function(err){
        send({
          kind: "network_error",
          method: String(method).toUpperCase(),
          url: reqUrl,
          message: String(method).toUpperCase() + " " + reqUrl + " failed: " + (err && err.message ? err.message : String(err)),
          timestamp: new Date().toISOString()
        });
        throw err;
      });
    };
  }
})();
</script>`;
}

export function parsePreviewTelemetryMessage(
  data: unknown,
  origin: string,
  expectedOrigin: string,
  sessionId: string,
): PreviewTelemetryEvent | null {
  if (expectedOrigin !== "*" && origin !== expectedOrigin) {
    return null;
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    return null;
  }
  const envelope = data as { type?: unknown; sessionId?: unknown; event?: unknown };
  if (envelope.type !== PREVIEW_BRIDGE_MESSAGE_TYPE || envelope.sessionId !== sessionId) {
    return null;
  }
  if (!envelope.event || typeof envelope.event !== "object" || Array.isArray(envelope.event)) {
    return null;
  }
  const ev = envelope.event as Record<string, unknown>;
  if (typeof ev.kind !== "string" || !VALID_KINDS.has(ev.kind as PreviewTelemetryKind)) {
    return null;
  }
  if (typeof ev.message !== "string" || !ev.message.trim()) {
    return null;
  }

  return {
    kind: ev.kind as PreviewTelemetryKind,
    message: redactBridgeText(ev.message),
    ...(typeof ev.stack === "string" && ev.stack ? { stack: redactBridgeText(ev.stack) } : {}),
    ...(typeof ev.url === "string" && ev.url ? { url: redactBridgeText(ev.url, 512) } : {}),
    ...(typeof ev.method === "string" && ev.method ? { method: ev.method.slice(0, 16).toUpperCase() } : {}),
    ...(typeof ev.status === "number" && Number.isFinite(ev.status) ? { status: Math.trunc(ev.status) } : {}),
    ...(typeof ev.traceId === "string" && ev.traceId ? { traceId: ev.traceId.slice(0, 64) } : {}),
    timestamp: typeof ev.timestamp === "string" && ev.timestamp ? ev.timestamp : new Date().toISOString(),
  };
}

export function buildWorkbenchAgentMessages(input: {
  prompt: string;
  history: readonly WorkbenchChatMessage[];
  previewErrors: readonly PreviewTelemetryEvent[];
  sandboxStderr?: string | null;
  activeCheckpoint?: WorkbenchActiveCheckpointInfo | null;
  previewUrl?: string | null;
}): Array<{ role: "system" | "user" | "assistant"; content: string }> {
  const systemLines = [
    "You are the SupaCloud AI Workbench Engineer.",
    "Output concise explanations and code edits using fenced blocks with explicit relative file paths, e.g. ```tsx file=\"src/App.tsx\".",
    "Never put service_role keys in frontend code. Keep RLS enabled on every public table.",
  ];
  if (input.previewUrl) {
    systemLines.push(`Active live preview URL: ${input.previewUrl}`);
  }
  if (input.activeCheckpoint) {
    systemLines.push(
      `Active checkpoint: ${input.activeCheckpoint.id} (${input.activeCheckpoint.label}, tree=${input.activeCheckpoint.gitTreeSha.slice(0, 10)}, dbBranch=${input.activeCheckpoint.dbBranchRef ?? "none"})`,
    );
  }

  const contextSections: string[] = [];
  if (input.previewErrors.length > 0) {
    const formatted = input.previewErrors.slice(0, 15).map((ev, idx) => {
      const parts = [`${idx + 1}. [${ev.kind}]`];
      if (ev.status !== undefined) parts.push(`HTTP ${ev.status}`);
      if (ev.method && ev.url) parts.push(`${ev.method} ${ev.url}`);
      parts.push(ev.message);
      if (ev.traceId) parts.push(`(traceId=${ev.traceId})`);
      if (ev.stack) parts.push(`Stack: ${ev.stack.slice(0, 400)}`);
      return parts.join(" ");
    });
    contextSections.push(`Live Browser Preview Errors (${input.previewErrors.length}):\n${formatted.join("\n")}`);
  }
  if (input.sandboxStderr && input.sandboxStderr.trim()) {
    contextSections.push(`Latest Isolated Sandbox stderr:\n${redactBridgeText(input.sandboxStderr, 2000)}`);
  }

  const userContent = contextSections.length > 0
    ? `${input.prompt.trim()}\n\n---\n${contextSections.join("\n\n")}`
    : input.prompt.trim();

  return [
    { role: "system", content: systemLines.join("\n") },
    ...input.history.map((msg) => ({ role: msg.role, content: msg.content })),
    { role: "user", content: userContent },
  ];
}

function isSafeRelativeFilePath(candidate: string): boolean {
  const trimmed = candidate.trim();
  if (!trimmed || trimmed.length > 200) return false;
  if (trimmed.startsWith("/") || trimmed.includes("\\") || trimmed.includes("\0")) return false;
  const parts = trimmed.split("/");
  if (parts.some((p) => p === "" || p === "." || p === "..")) return false;
  if (parts.some((p) => p === ".git" || p === "node_modules" || p.startsWith(".env"))) return false;
  return /^[A-Za-z0-9_./-]+$/.test(trimmed);
}

export function parseAgentFileEdits(markdown: string): ParsedAgentFileEdit[] {
  const edits: ParsedAgentFileEdit[] = [];
  const fenceRe = /```([a-zA-Z0-9_-]*)\s+file=["']([^"']+)["'][^\r\n]*\r?\n([\s\S]*?)```/g;
  for (const match of markdown.matchAll(fenceRe)) {
    const language = (match[1] || "txt").trim();
    const path = (match[2] || "").trim();
    const content = match[3] ?? "";
    if (!isSafeRelativeFilePath(path)) continue;
    edits.push({ path, language, content });
  }
  return edits;
}
