import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import {
  cliSessionRepository,
  type CliSessionListItem,
  type CliSessionRecord,
  type CliSessionRepository,
  type CliSessionScope,
} from "../repositories/cli-session.repository";

export const CLI_TOKEN_PREFIX = "sc_cli_";
export const DEVICE_CODE_TTL_SECONDS = 10 * 60;
export const DEVICE_POLL_INTERVAL_SECONDS = 3;

const LOGIN_CODE_TTL_MS = 5 * 60 * 1000;
const CLI_SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const CLI_SESSION_SLIDING_WINDOW_MS = 15 * 24 * 60 * 60 * 1000;
const DEVICE_CODE_TTL_MS = DEVICE_CODE_TTL_SECONDS * 1000;
const PROJECT_REF_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const CODE_CHALLENGE_PATTERN = /^[A-Za-z0-9_-]{43,128}$/;
const CLI_STATE_PATTERN = /^[A-Za-z0-9_-]{16,128}$/;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const USER_CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

export type CliAuthorizeInput = {
  username: string;
  scope: CliSessionScope;
  projectRef?: string | null;
  label?: string;
  codeChallenge: string;
  redirectUri: string;
};

export type CliAuthorizeResult = {
  code: string;
  expiresAt: Date;
};

export type CliCompleteInput = {
  code: string;
  codeVerifier: string;
  redirectUri: string;
  clientIp: string;
  userAgent: string;
};

export type CliCompleteResult =
  | { ok: true; accessToken: string; session: CliSessionRecord }
  | { ok: false; reason: "invalid_or_expired_code" | "verification_failed" };

export type CliDeviceStartInput = {
  label?: string;
  projectRef?: string | null;
};

export type CliDeviceStartResult = {
  deviceCode: string;
  userCode: string;
  expiresAt: Date;
  expiresInSeconds: number;
  intervalSeconds: number;
};

export type CliDeviceDecisionInput = {
  userCode: string;
  decision: "approve" | "deny";
  username: string;
  scope?: CliSessionScope;
  projectRef?: string | null;
};

export type CliDeviceDecisionResult =
  | { ok: true; status: "approved" | "denied"; userCode: string }
  | { ok: false; reason: "invalid_or_expired_code" };

export type CliDevicePollInput = {
  deviceCode: string;
  clientIp: string;
  userAgent: string;
};

export type CliDevicePollResult =
  | { status: "pending"; intervalSeconds: number }
  | { status: "denied" }
  | { status: "expired" }
  | { status: "approved"; accessToken: string; session: CliSessionRecord };

export interface CliSessionService {
  authorize(input: CliAuthorizeInput): Promise<CliAuthorizeResult>;
  complete(input: CliCompleteInput): Promise<CliCompleteResult>;
  verify(token: string): Promise<CliSessionRecord | null>;
  revoke(token: string): Promise<boolean>;
  listSessions(): Promise<CliSessionListItem[]>;
  revokeById(id: string): Promise<boolean>;
  startDeviceAuthorization(input?: CliDeviceStartInput): Promise<CliDeviceStartResult>;
  decideDeviceAuthorization(input: CliDeviceDecisionInput): Promise<CliDeviceDecisionResult>;
  pollDeviceAuthorization(input: CliDevicePollInput): Promise<CliDevicePollResult>;
}

type CliSessionServiceOptions = {
  repository?: CliSessionRepository;
  now?: () => Date;
  randomToken?: () => string;
  randomUserCode?: () => string;
};

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function secureEqual(actual: string, expected: string): boolean {
  const actualHash = createHash("sha256").update(actual).digest();
  const expectedHash = createHash("sha256").update(expected).digest();
  return timingSafeEqual(actualHash, expectedHash);
}

function generateDefaultUserCode(): string {
  const bytes = randomBytes(8);
  let raw = "";
  for (let i = 0; i < 8; i += 1) {
    raw += USER_CODE_ALPHABET[bytes[i]! % USER_CODE_ALPHABET.length];
  }
  return `${raw.slice(0, 4)}-${raw.slice(4)}`;
}

export function normalizeUserCode(raw: string): string | null {
  const cleaned = raw.trim().toUpperCase().replace(/[^A-Z0-9]/g, "");
  if (cleaned.length !== 8) return null;
  for (const ch of cleaned) {
    if (!USER_CODE_ALPHABET.includes(ch)) return null;
  }
  return `${cleaned.slice(0, 4)}-${cleaned.slice(4)}`;
}

export function isCliSessionToken(token: string): boolean {
  return token.startsWith(CLI_TOKEN_PREFIX) && token.length >= CLI_TOKEN_PREFIX.length + 16;
}

export function isValidLoopbackRedirectUri(value: string): boolean {
  if (!value || value.length > 256) return false;
  try {
    const url = new URL(value);
    const port = Number(url.port);
    return url.protocol === "http:"
      && (url.hostname === "127.0.0.1" || url.hostname === "[::1]")
      && Number.isInteger(port)
      && port >= 1024
      && port <= 65535
      && url.pathname === "/callback"
      && !url.username
      && !url.password
      && !url.search
      && !url.hash;
  } catch {
    return false;
  }
}

export function isValidCodeChallenge(value: string): boolean {
  return CODE_CHALLENGE_PATTERN.test(value);
}

export function isValidCliState(value: string): boolean {
  return CLI_STATE_PATTERN.test(value);
}

export function computePkceChallenge(verifier: string): string {
  return createHash("sha256").update(verifier).digest("base64url");
}

function normalizedProjectRef(scope: CliSessionScope, projectRef?: string | null): string | null {
  if (scope === "admin") {
    if (projectRef !== undefined && projectRef !== null && projectRef.trim() !== "") {
      throw new Error("Admin scope cannot target a specific project");
    }
    return null;
  }
  const candidate = (projectRef ?? "").trim();
  if (!PROJECT_REF_PATTERN.test(candidate)) {
    throw new Error("Project scope requires a valid project_ref");
  }
  return candidate;
}

function optionalProjectHint(projectRef?: string | null): string | null {
  const candidate = (projectRef ?? "").trim();
  if (!candidate) return null;
  if (!PROJECT_REF_PATTERN.test(candidate)) {
    throw new Error("Invalid project_ref");
  }
  return candidate;
}

function sanitizedLabel(label?: string): string {
  return (label ?? "").trim().replace(/[\r\n\0]/g, "").slice(0, 128);
}

export function createCliSessionService(
  options: CliSessionServiceOptions = {},
): CliSessionService {
  const repository = options.repository ?? cliSessionRepository;
  const now = options.now ?? (() => new Date());
  const randomToken = options.randomToken ?? (() => randomBytes(32).toString("base64url"));
  const randomUserCode = options.randomUserCode ?? generateDefaultUserCode;

  return {
    async authorize(input) {
      if (!isValidLoopbackRedirectUri(input.redirectUri)) {
        throw new Error("Invalid loopback redirect_uri");
      }
      if (!isValidCodeChallenge(input.codeChallenge)) {
        throw new Error("Invalid code_challenge");
      }
      const projectRef = normalizedProjectRef(input.scope, input.projectRef);
      const code = randomToken();
      const expiresAt = new Date(now().getTime() + LOGIN_CODE_TTL_MS);
      await repository.createLoginCode({
        codeHash: sha256(code),
        username: input.username,
        scope: input.scope,
        projectRef,
        label: sanitizedLabel(input.label),
        codeChallenge: input.codeChallenge,
        redirectUri: input.redirectUri,
        expiresAt,
      });
      return { code, expiresAt };
    },

    async complete(input) {
      if (
        !input.code
        || input.codeVerifier.length < 32
        || input.codeVerifier.length > 128
        || !isValidLoopbackRedirectUri(input.redirectUri)
      ) {
        return { ok: false, reason: "verification_failed" };
      }

      const record = await repository.consumeLoginCode(sha256(input.code));
      if (!record) {
        return { ok: false, reason: "invalid_or_expired_code" };
      }

      const computedChallenge = computePkceChallenge(input.codeVerifier);
      if (
        !secureEqual(record.redirectUri, input.redirectUri)
        || !secureEqual(computedChallenge, record.codeChallenge)
      ) {
        return { ok: false, reason: "verification_failed" };
      }

      const accessToken = `${CLI_TOKEN_PREFIX}${randomToken()}`;
      const expiresAt = new Date(now().getTime() + CLI_SESSION_TTL_MS);
      const session = await repository.createSession({
        username: record.username,
        scope: record.scope,
        projectRef: record.projectRef,
        label: record.label,
        tokenHash: sha256(accessToken),
        expiresAt,
        ipHash: sha256(input.clientIp),
        userAgent: input.userAgent.slice(0, 512),
      });
      return { ok: true, accessToken, session };
    },

    async verify(token) {
      if (!isCliSessionToken(token)) return null;
      const nowMs = now().getTime();
      return repository.findActiveByTokenHash(sha256(token), {
        renewIfBefore: new Date(nowMs + CLI_SESSION_SLIDING_WINDOW_MS),
        newExpiresAt: new Date(nowMs + CLI_SESSION_TTL_MS),
      });
    },

    async revoke(token) {
      if (!isCliSessionToken(token)) return false;
      return repository.revokeByTokenHash(sha256(token));
    },

    async listSessions() {
      return repository.listSessions();
    },

    async revokeById(id) {
      if (!UUID_PATTERN.test(id.trim())) return false;
      return repository.revokeById(id.trim());
    },

    async startDeviceAuthorization(input = {}) {
      const deviceCode = randomToken();
      const rawUserCode = randomUserCode();
      const userCode = normalizeUserCode(rawUserCode);
      if (!userCode) {
        throw new Error("Generated user code did not match expected format");
      }
      const projectRef = optionalProjectHint(input.projectRef);
      const expiresAt = new Date(now().getTime() + DEVICE_CODE_TTL_MS);
      await repository.createDeviceCode({
        deviceCodeHash: sha256(deviceCode),
        userCode,
        label: sanitizedLabel(input.label),
        projectRef,
        expiresAt,
      });
      return {
        deviceCode,
        userCode,
        expiresAt,
        expiresInSeconds: DEVICE_CODE_TTL_SECONDS,
        intervalSeconds: DEVICE_POLL_INTERVAL_SECONDS,
      };
    },

    async decideDeviceAuthorization(input) {
      const userCode = normalizeUserCode(input.userCode);
      if (!userCode) {
        return { ok: false, reason: "invalid_or_expired_code" };
      }

      let scope: CliSessionScope | null = null;
      let projectRef: string | null = null;
      if (input.decision === "approve") {
        scope = input.scope ?? "admin";
        projectRef = normalizedProjectRef(scope, input.projectRef);
      }

      const updated = await repository.decideDeviceCode({
        userCode,
        decision: input.decision,
        username: input.username,
        scope,
        projectRef,
      });
      if (!updated) {
        return { ok: false, reason: "invalid_or_expired_code" };
      }
      return {
        ok: true,
        status: input.decision === "approve" ? "approved" : "denied",
        userCode,
      };
    },

    async pollDeviceAuthorization(input) {
      if (!input.deviceCode || input.deviceCode.length < 16 || input.deviceCode.length > 256) {
        return { status: "expired" };
      }

      const deviceHash = sha256(input.deviceCode);
      const record = await repository.findDeviceCodeByHash(deviceHash);
      if (!record || record.expiresAt.getTime() <= now().getTime()) {
        return { status: "expired" };
      }

      if (record.status === "pending") {
        return { status: "pending", intervalSeconds: DEVICE_POLL_INTERVAL_SECONDS };
      }

      if (record.status === "denied") {
        await repository.consumeDeniedDeviceCode(deviceHash);
        return { status: "denied" };
      }

      if (record.status !== "approved") {
        return { status: "expired" };
      }

      const consumed = await repository.consumeApprovedDeviceCode(deviceHash);
      if (!consumed || !consumed.username || !consumed.scope) {
        return { status: "expired" };
      }

      const accessToken = `${CLI_TOKEN_PREFIX}${randomToken()}`;
      const expiresAt = new Date(now().getTime() + CLI_SESSION_TTL_MS);
      const session = await repository.createSession({
        username: consumed.username,
        scope: consumed.scope,
        projectRef: consumed.projectRef,
        label: consumed.label,
        tokenHash: sha256(accessToken),
        expiresAt,
        ipHash: sha256(input.clientIp),
        userAgent: input.userAgent.slice(0, 512),
      });
      return { status: "approved", accessToken, session };
    },
  };
}

export const cliSessionService = createCliSessionService();
