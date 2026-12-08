const CLI_STATE_PATTERN = /^[A-Za-z0-9_-]{16,128}$/;
const CODE_CHALLENGE_PATTERN = /^[A-Za-z0-9_-]{43,128}$/;
const PROJECT_REF_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const USER_CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

export type CliPreferredScope = "admin" | "project" | "";

export interface CliLoginRequest {
  redirectUri: string;
  state: string;
  codeChallenge: string;
  projectRef: string;
  preferredScope: CliPreferredScope;
  label: string;
  callbackOrigin: string;
}

export interface CliDeviceRequest {
  userCode: string;
  projectRef: string;
  preferredScope: CliPreferredScope;
}

export type CliLoginParseResult =
  | { ok: true; value: CliLoginRequest }
  | { ok: false; error: string };

function parsePreferredScope(raw: string | null): CliPreferredScope {
  const normalized = (raw ?? "").trim().toLowerCase();
  if (normalized === "admin" || normalized === "project") return normalized;
  return "";
}

export function normalizeCliUserCode(raw: string): string | null {
  const cleaned = raw.trim().toUpperCase().replace(/[^A-Z0-9]/g, "");
  if (cleaned.length !== 8) return null;
  for (const ch of cleaned) {
    if (!USER_CODE_ALPHABET.includes(ch)) return null;
  }
  return `${cleaned.slice(0, 4)}-${cleaned.slice(4)}`;
}

export function parseCliDeviceParams(search: string): CliDeviceRequest | null {
  const params = new URLSearchParams(search);
  const rawUserCode = (params.get("user_code") ?? "").trim();
  const rawProjectRef = (params.get("project_ref") ?? "").trim();
  const userCode = rawUserCode ? (normalizeCliUserCode(rawUserCode) ?? "") : "";
  const projectRef = rawProjectRef && PROJECT_REF_PATTERN.test(rawProjectRef) ? rawProjectRef : "";
  const preferredScope = parsePreferredScope(params.get("scope"));
  if (params.has("redirect_uri") || params.has("state") || params.has("code_challenge")) {
    return null;
  }
  return { userCode, projectRef, preferredScope };
}

export function parseCliLoginParams(search: string): CliLoginParseResult {
  const params = new URLSearchParams(search);
  const redirectUri = (params.get("redirect_uri") ?? "").trim();
  const state = (params.get("state") ?? "").trim();
  const codeChallenge = (params.get("code_challenge") ?? "").trim();
  const rawProjectRef = (params.get("project_ref") ?? "").trim();
  const rawLabel = (params.get("label") ?? "").trim();
  const preferredScope = parsePreferredScope(params.get("scope"));

  if (!redirectUri || redirectUri.length > 256) {
    return { ok: false, error: "Missing or invalid redirect_uri" };
  }

  let parsedRedirect: URL;
  try {
    parsedRedirect = new URL(redirectUri);
  } catch {
    return { ok: false, error: "Invalid redirect_uri" };
  }

  const port = Number(parsedRedirect.port);
  const validLoopback =
    parsedRedirect.protocol === "http:"
    && (parsedRedirect.hostname === "127.0.0.1" || parsedRedirect.hostname === "[::1]")
    && Number.isInteger(port)
    && port >= 1024
    && port <= 65535
    && parsedRedirect.pathname === "/callback"
    && !parsedRedirect.username
    && !parsedRedirect.password
    && !parsedRedirect.search
    && !parsedRedirect.hash;

  if (!validLoopback) {
    return { ok: false, error: "redirect_uri must be a loopback http://127.0.0.1:<port>/callback URL" };
  }

  if (!CLI_STATE_PATTERN.test(state)) {
    return { ok: false, error: "Missing or invalid state parameter" };
  }

  if (!CODE_CHALLENGE_PATTERN.test(codeChallenge)) {
    return { ok: false, error: "Missing or invalid code_challenge parameter" };
  }

  const projectRef = rawProjectRef && PROJECT_REF_PATTERN.test(rawProjectRef) ? rawProjectRef : "";
  const label = rawLabel.replace(/[\r\n\0]/g, "").slice(0, 128);

  return {
    ok: true,
    value: {
      redirectUri: parsedRedirect.toString(),
      state,
      codeChallenge,
      projectRef,
      preferredScope,
      label,
      callbackOrigin: parsedRedirect.origin,
    },
  };
}

export function safePostLoginRedirect(search: string): string | null {
  const params = new URLSearchParams(search);
  const next = params.get("next");
  if (!next) return null;
  if (!next.startsWith("/cli-login") || next.startsWith("//")) return null;
  if (/[\r\n\\]/.test(next)) return null;
  return next;
}

export function buildCliDenyRedirect(redirectUri: string, state: string): string {
  const target = new URL(redirectUri);
  target.searchParams.set("error", "access_denied");
  target.searchParams.set("state", state);
  return target.toString();
}
