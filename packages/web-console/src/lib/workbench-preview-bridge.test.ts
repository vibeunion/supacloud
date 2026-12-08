import { expect, test } from "bun:test";
import {
  buildWorkbenchAgentMessages,
  parseAgentFileEdits,
  parsePreviewTelemetryMessage,
  PREVIEW_BRIDGE_MESSAGE_TYPE,
  renderPreviewBridgeScript,
} from "./workbench-preview-bridge";

test("renderPreviewBridgeScript embeds postMessage telemetry hooks and trace header forwarding", () => {
  const script = renderPreviewBridgeScript({
    parentOrigin: "https://console.example.com",
    sessionId: "sess-1",
  });
  expect(script).toContain(PREVIEW_BRIDGE_MESSAGE_TYPE);
  expect(script).toContain("x-supacloud-trace-id");
  expect(script).toContain("window.parent.postMessage");
  expect(script).toContain("unhandledrejection");
});

test("parsePreviewTelemetryMessage validates origin/session and redacts apikey/Bearer leaks", () => {
  const validPayload = {
    type: PREVIEW_BRIDGE_MESSAGE_TYPE,
    sessionId: "sess-1",
    event: {
      kind: "network_error",
      method: "get",
      status: 403,
      url: "https://api.example.com/rest/v1/tasks?apikey=secret_anon_val",
      message: "Authorization: Bearer super-secret-jwt failed",
      traceId: "trace-99",
    },
  };

  expect(
    parsePreviewTelemetryMessage(validPayload, "https://evil.example.com", "https://preview.example.com", "sess-1"),
  ).toBeNull();
  expect(
    parsePreviewTelemetryMessage(validPayload, "https://preview.example.com", "https://preview.example.com", "wrong-sess"),
  ).toBeNull();

  const parsed = parsePreviewTelemetryMessage(
    validPayload,
    "https://preview.example.com",
    "https://preview.example.com",
    "sess-1",
  );
  expect(parsed).not.toBeNull();
  expect(parsed?.method).toBe("GET");
  expect(parsed?.status).toBe(403);
  expect(parsed?.url).toContain("apikey=[REDACTED]");
  expect(parsed?.message).toContain("Bearer [REDACTED]");
  expect(parsed?.traceId).toBe("trace-99");
});

test("buildWorkbenchAgentMessages injects captured preview errors and active checkpoint metadata", () => {
  const messages = buildWorkbenchAgentMessages({
    prompt: "Fix the failing tasks query",
    history: [{ role: "user", content: "Create a tasks page" }],
    previewUrl: "https://preview.example.com",
    activeCheckpoint: {
      id: "wcp_1",
      label: "Turn 1",
      gitTreeSha: "a".repeat(40),
      dbBranchRef: "br_123",
    },
    previewErrors: [
      {
        kind: "network_error",
        method: "GET",
        status: 403,
        url: "/rest/v1/tasks",
        message: "permission denied for table tasks",
        traceId: "tr-1",
        timestamp: "2026-12-08T00:00:00.000Z",
      },
    ],
    sandboxStderr: "TypeError: Cannot read properties of undefined",
  });

  expect(messages).toHaveLength(3);
  expect(messages[0]?.content).toContain("wcp_1");
  expect(messages[0]?.content).toContain("br_123");
  expect(messages[2]?.content).toContain("HTTP 403");
  expect(messages[2]?.content).toContain("traceId=tr-1");
  expect(messages[2]?.content).toContain("Isolated Sandbox stderr");
});

test("parseAgentFileEdits extracts valid relative files and skips traversal/secret paths", () => {
  const md = [
    '```tsx file="src/App.tsx"',
    "export function App() { return <div>ok</div>; }",
    "```",
    '```ts file="../../etc/passwd"',
    "bad",
    "```",
    '```env file=".env.local"',
    "SECRET=1",
    "```",
  ].join("\n");

  const edits = parseAgentFileEdits(md);
  expect(edits).toHaveLength(1);
  expect(edits[0]?.path).toBe("src/App.tsx");
  expect(edits[0]?.language).toBe("tsx");
});
