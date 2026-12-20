import { createHash } from "node:crypto";
import {
  DATA_PLANE_SNAPSHOT_SCHEMA,
  parseRustCutoverReceipt,
  type DataPlaneSnapshot,
  type OpaqueKeyDigestEntry,
  type RustCutoverReceipt,
  type SubmitProjectReleaseInput,
  type TenantDataPlaneProjection,
  type TenantServingStatus,
} from "@supacloud/delivery/release-saga-contract";
import { config } from "../config";
import {
  OpsdDataPlaneRuntimeClient,
  OpsdSystemdClient,
  OpsdTenantRuntimeClient,
} from "./rust-opsd-runtime";
export * from "./rust-opsd-runtime";
import {
  applicationRuntimePlan,
  FRONTEND_GATEWAY_DURABILITY_UNKNOWN_CODE,
  OpsdFrontendReleaseClient,
  type ApplicationRuntimeInput,
  type FrontendReleaseGateway,
} from "./rust-opsd-release";
export * from "./rust-opsd-release";

export interface ApplicationGatewayInput {
  runtime: ApplicationRuntimeInput;
  hosts: Readonly<Record<string, readonly string[]>>;
}

export function assertValidApplicationGatewayHosts(input: ApplicationGatewayInput): void {
  const plan = applicationRuntimePlan(input.runtime);
  const targets = plan.targets.filter((t) => t.kind === "http").sort((a, b) => a.name.localeCompare(b.name));
  if (Object.keys(input.hosts).sort().join("\0") !== targets.map((t) => t.name).sort().join("\0")) {
    throw new Error("APPLICATION_GATEWAY_TARGETS_INVALID");
  }
  const seen = new Set<string>();
  for (const target of targets) {
    if (target.port === null) throw new Error("APPLICATION_GATEWAY_TARGETS_INVALID");
    const values = input.hosts[target.name];
    if (!Array.isArray(values) || values.length === 0 || values.length > 32) {
      throw new Error("APPLICATION_GATEWAY_HOSTS_INVALID");
    }
    for (const h of values) {
      if (
        typeof h !== "string"
        || !h
        || h !== h.trim()
        || h !== h.toLowerCase()
        || h.length > 253
        || h.startsWith(".")
        || h.endsWith(".")
        || /^\d{1,3}(?:\.\d{1,3}){3}$/.test(h)
        || h.includes(":")
      ) {
        throw new Error("APPLICATION_GATEWAY_HOSTS_INVALID");
      }
      const labels = h.split(".");
      if (
        labels.length < 2
        || /^\d+$/.test(labels[labels.length - 1] ?? "")
        || !labels.every((l) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(l))
      ) {
        throw new Error("APPLICATION_GATEWAY_HOSTS_INVALID");
      }
      if (seen.has(h)) throw new Error("APPLICATION_GATEWAY_HOST_CONFLICT");
      seen.add(h);
    }
  }
}

function resolvePostrustPort(cfg: Record<string, unknown>): number {
  for (const key of ["postrust_port", "pgrst_port", "postgrest_port", "rest_port"]) {
    const val = cfg[key];
    if (typeof val === "number" && Number.isInteger(val) && val > 0 && val <= 65535) return val;
    if (typeof val === "string" && /^[0-9]+$/.test(val.trim())) {
      const parsed = Number(val.trim());
      if (parsed > 0 && parsed <= 65535) return parsed;
    }
  }
  return 3000;
}

export interface RustOpsPrincipal {
  type: "master" | "admin" | "project";
  id: string;
}

export interface RegisterDevSessionPayload {
  environment_id: string;
  function_slug?: string | null;
  upstream_origin: string;
  ttl_seconds?: number;
}

export interface RustBridgeHttpResponse {
  status: number;
  ok: boolean;
  body: Record<string, unknown>;
}

export interface SyncTenantsToDataPlaneInput {
  generation: number;
  globalMaintenanceQuiesced?: boolean;
  tenants: Record<string, TenantDataPlaneProjection>;
}

export interface SyncTenantsToDataPlaneResult {
  ok: boolean;
  status: number;
  body: Record<string, unknown>;
  snapshot: DataPlaneSnapshot;
  publish: RustBridgeHttpResponse;
  reload: RustBridgeHttpResponse | null;
}

export interface DataPlaneProjectSnapshotRow {
  ref: string;
  status?: string | null;
  config?: unknown;
  publishable_key?: string | null;
  secret_key_hash?: string | null;
  anon_key_hash?: string | null;
  service_role_key_hash?: string | null;
}

export interface DataPlaneReconcileOptions {
  loadProjects?: () => Promise<DataPlaneProjectSnapshotRow[]>;
}

export interface DataPlaneReconcileReport {
  ok: boolean;
  reachable: boolean;
  generation: number;
  tenantCount: number;
  status: number;
}

export interface GatewayReconcileOptions {
  projectRef?: string | undefined;
  studioDomain?: string | undefined;
  studioPort?: number | undefined;
  clean?: boolean | undefined;
  applicationUpsert?: unknown;
  applicationRemove?: {
    project_ref: string;
    application_id: string;
    environment_id: string;
    activation_id: string;
  } | undefined;
}

export interface GatewayReconcileResult {
  ok: boolean;
  status: number;
  configHash?: string | undefined;
  tenants?: number | undefined;
  frontends?: number | undefined;
  applications?: number | undefined;
  certificates?: number | undefined;
  errorCode?: string | undefined;
  error?: string | undefined;
}

export interface DeployGatewayCertificateInput {
  projectRef: string;
  cert: string;
  key: string;
  domains: string[];
  existingCertificateId?: string | undefined;
}

export interface DeployGatewayCertificateResult {
  ok: boolean;
  certificateId?: string | undefined;
  configHash?: string | undefined;
  error?: string | undefined;
}

export interface ApplicationDeploymentGatewayPort {
  configureApplicationRoute(input: ApplicationGatewayInput): Promise<void>;
  removeApplicationRoute(input: ApplicationGatewayInput): Promise<void>;
  verifyApplicationRoute(input: ApplicationGatewayInput): Promise<void>;
  verifyApplicationRouteAbsent(input: ApplicationGatewayInput): Promise<void>;
}

export interface RustOpsdServiceOptions {
  opsdBaseUrl?: string;
  opsdControlToken?: string | undefined;
  dataGatewayBaseUrl?: string;
  dataGatewayInternalToken?: string | undefined;
  gatewayBaseUrl?: string;
  gatewayAdminToken?: string | undefined;
  timeoutMs?: number;
  fetchImpl?: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
}

const LOOPBACK_HOST = "127.0.0.1";
const DEFAULT_OPSD_PORT = 9110;
const DEFAULT_DATA_GATEWAY_PORT = 9112;
const DEFAULT_GATEWAY_ADMIN_PORT = 2019;

function loopbackOrigin(port: number): string {
  return ["http", `://${LOOPBACK_HOST}:${port}`].join("");
}

export function isCutoverQuiesced(env: NodeJS.ProcessEnv = process.env): boolean {
  const flag = env["SUPACLOUD_CUTOVER_QUIESCED"]?.trim().toLowerCase();
  return flag === "1" || flag === "true";
}

function normalizeBaseUrl(raw: string, fallback: string): string {
  const trimmed = raw.trim();
  return (trimmed.length > 0 ? trimmed : fallback).replace(/\/+$/, "");
}

async function parseJsonSafe(response: Response): Promise<Record<string, unknown>> {
  const text = await response.text();
  if (!text) return {};
  try {
    const parsed: unknown = JSON.parse(text);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return { value: parsed };
  } catch {
    return { error_code: "INVALID_UPSTREAM_JSON", message: "Upstream daemon returned malformed JSON" };
  }
}

function createDurabilityUnknownError(message: string): Error & { code: string } {
  const err = new Error(message) as Error & { code: string };
  err.code = FRONTEND_GATEWAY_DURABILITY_UNKNOWN_CODE;
  return err;
}

export class RustOpsdService {
  private readonly opsdBaseUrl: string;
  private readonly opsdControlToken: string | undefined;
  private readonly dataGatewayBaseUrl: string;
  private readonly dataGatewayInternalToken: string | undefined;
  private readonly explicitGatewayBaseUrl: string | undefined;
  private readonly explicitGatewayAdminToken: string | undefined;
  private readonly timeoutMs: number;
  private readonly fetchImpl: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

  readonly frontendReleaseGateway: FrontendReleaseGateway;
  readonly frontendRelease: OpsdFrontendReleaseClient;
  readonly applicationDeploymentGateway: ApplicationDeploymentGatewayPort;
  readonly systemd: OpsdSystemdClient;
  readonly dataPlaneRuntime: OpsdDataPlaneRuntimeClient;
  readonly tenantRuntime: OpsdTenantRuntimeClient;

  constructor(options: RustOpsdServiceOptions = {}) {
    this.opsdBaseUrl = normalizeBaseUrl(
      options.opsdBaseUrl ?? process.env["SUPACLOUD_OPSD_URL"] ?? "",
      loopbackOrigin(DEFAULT_OPSD_PORT),
    );
    this.opsdControlToken =
      options.opsdControlToken ?? process.env["OPSD_CONTROL_TOKEN"]?.trim() ?? undefined;
    this.dataGatewayBaseUrl = normalizeBaseUrl(
      options.dataGatewayBaseUrl ?? process.env["SUPACLOUD_DATA_GATEWAY_URL"] ?? "",
      loopbackOrigin(DEFAULT_DATA_GATEWAY_PORT),
    );
    this.dataGatewayInternalToken =
      options.dataGatewayInternalToken
      ?? process.env["DATA_GATEWAY_INTERNAL_TOKEN"]?.trim()
      ?? undefined;
    this.explicitGatewayBaseUrl = options.gatewayBaseUrl
      ? normalizeBaseUrl(options.gatewayBaseUrl, loopbackOrigin(DEFAULT_GATEWAY_ADMIN_PORT))
      : undefined;
    this.explicitGatewayAdminToken = options.gatewayAdminToken;
    this.timeoutMs = options.timeoutMs ?? 60_000;
    this.fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init));

    const requestOpsd = (
      subPath: string,
      method: "GET" | "POST",
      body?: unknown,
    ) => {
      const clean = subPath.startsWith("/") ? subPath : `/${subPath}`;
      return this.requestJson(`${this.opsdBaseUrl}${clean}`, {
        method,
        headers: this.opsdHeaders(),
        ...(method === "POST" ? { body: JSON.stringify(body ?? {}) } : {}),
      });
    };
    this.systemd = new OpsdSystemdClient(requestOpsd);
    this.dataPlaneRuntime = new OpsdDataPlaneRuntimeClient(requestOpsd);
    this.tenantRuntime = new OpsdTenantRuntimeClient(
      requestOpsd,
      this.systemd,
      this.dataPlaneRuntime,
    );
    this.frontendRelease = new OpsdFrontendReleaseClient({
      requester: requestOpsd,
      strictHttp: Boolean(options.fetchImpl || options.opsdBaseUrl),
      onActivated: () => this.scheduleBackgroundReconcile(),
    });

    this.frontendReleaseGateway = {
      configureFrontendRoute: async (route) => {
        const res = await this.reconcileGateway({ projectRef: route.projectRef });
        if (!res.ok) {
          if (res.errorCode === FRONTEND_GATEWAY_DURABILITY_UNKNOWN_CODE) {
            throw createDurabilityUnknownError(res.error ?? "Gateway durability could not be proven");
          }
          throw new Error(res.error ?? `Edge gateway reconcile failed (${res.status})`);
        }
      },
      removeFrontendRoute: async (projectRef) => {
        const res = await this.reconcileGateway({ projectRef });
        if (!res.ok) {
          if (res.errorCode === FRONTEND_GATEWAY_DURABILITY_UNKNOWN_CODE) {
            throw createDurabilityUnknownError(res.error ?? "Gateway durability could not be proven");
          }
          throw new Error(res.error ?? `Edge gateway reconcile failed (${res.status})`);
        }
      },
      readFrontendStaticRoot: (projectRef, deploymentId) =>
        this.readFrontendGatewayStaticRoot(projectRef, deploymentId),
    };

    this.applicationDeploymentGateway = {
      configureApplicationRoute: async (input) => {
        const res = await this.reconcileGateway({
          projectRef: input.runtime.release.project_ref,
          applicationUpsert: input,
        });
        if (!res.ok) {
          throw new Error(res.error ?? `Application route reconcile failed (${res.status})`);
        }
      },
      removeApplicationRoute: async (input) => {
        const res = await this.reconcileGateway({
          projectRef: input.runtime.release.project_ref,
          applicationRemove: {
            project_ref: input.runtime.release.project_ref,
            application_id: input.runtime.release.application_id,
            environment_id: input.runtime.environmentId,
            activation_id: input.runtime.activationId,
          },
        });
        if (!res.ok) {
          throw new Error(res.error ?? `Application route removal failed (${res.status})`);
        }
      },
      verifyApplicationRoute: (input) => this.verifyApplicationGatewayRoute(input),
      verifyApplicationRouteAbsent: (input) => this.verifyApplicationGatewayRouteAbsent(input),
    };
  }

  private resolveGatewayBaseUrl(): string {
    return (
      this.explicitGatewayBaseUrl
      ?? normalizeBaseUrl(
        config.gatewayAdminUrl,
        loopbackOrigin(DEFAULT_GATEWAY_ADMIN_PORT),
      )
    );
  }

  private gatewayHeaders(contentTypeJson: boolean): Record<string, string> {
    const headers: Record<string, string> = {};
    if (contentTypeJson) {
      headers["content-type"] = "application/json";
    }
    const token = (this.explicitGatewayAdminToken ?? config.gatewayAdminToken)?.trim();
    if (token) {
      headers["authorization"] = `Bearer ${token}`;
    }
    return headers;
  }

  private opsdHeaders(principal?: RustOpsPrincipal): Record<string, string> {
    const headers: Record<string, string> = {
      "content-type": "application/json",
    };
    if (this.opsdControlToken) {
      headers["authorization"] = `Bearer ${this.opsdControlToken}`;
    }
    if (principal) {
      headers["x-supacloud-principal-type"] = principal.type;
      headers["x-supacloud-principal-id"] = principal.id;
    }
    return headers;
  }

  private dataGatewayHeaders(contentTypeJson: boolean): Record<string, string> {
    const headers: Record<string, string> = {};
    if (contentTypeJson) {
      headers["content-type"] = "application/json";
    }
    if (this.dataGatewayInternalToken) {
      headers["authorization"] = `Bearer ${this.dataGatewayInternalToken}`;
    }
    return headers;
  }

  private async requestJson(
    url: string,
    init: RequestInit,
  ): Promise<RustBridgeHttpResponse> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const response = await this.fetchImpl(url, {
        ...init,
        signal: controller.signal,
      });
      const body = await parseJsonSafe(response);
      return {
        status: response.status,
        ok: response.ok,
        body,
      };
    } catch (error: unknown) {
      return {
        status: 503,
        ok: false,
        body: {
          ok: false,
          error_code: "RUST_DAEMON_UNREACHABLE",
          message: error instanceof Error ? error.message : String(error),
        },
      };
    } finally {
      clearTimeout(timer);
    }
  }

  async checkGatewayHealth(): Promise<{
    ok: boolean;
    status: number;
    configHash?: string | undefined;
    error?: string | undefined;
  }> {
    const resp = await this.requestJson(`${this.resolveGatewayBaseUrl()}/health`, {
      method: "GET",
      headers: this.gatewayHeaders(false),
    });
    return {
      ok: resp.ok,
      status: resp.status,
      configHash: typeof resp.body["config_hash"] === "string" ? resp.body["config_hash"] : undefined,
      error: resp.ok
        ? undefined
        : String(resp.body["error"] ?? resp.body["message"] ?? `HTTP ${resp.status}`),
    };
  }

  async waitForGatewayReady(
    options: { maxAttempts?: number; intervalMs?: number } = {},
  ): Promise<{ ready: boolean; attempts: number; error?: string | undefined }> {
    const maxAttempts = Math.max(1, options.maxAttempts ?? 60);
    const intervalMs = Math.max(0, options.intervalMs ?? 1000);
    let lastError: string | undefined;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      const probe = await this.checkGatewayHealth();
      if (probe.ok) {
        return { ready: true, attempts: attempt };
      }
      lastError = probe.error;
      if (attempt < maxAttempts && intervalMs > 0) {
        await Bun.sleep(intervalMs);
      }
    }
    return {
      ready: false,
      attempts: maxAttempts,
      error: lastError ?? "supacloud-edge-gateway Admin API did not become ready",
    };
  }

  async reconcileGateway(
    options: GatewayReconcileOptions = {},
  ): Promise<GatewayReconcileResult> {
    const payload: Record<string, unknown> = {};
    if (options.projectRef !== undefined) payload["project_ref"] = options.projectRef;
    if (options.studioDomain !== undefined) payload["studio_domain"] = options.studioDomain;
    if (options.studioPort !== undefined) payload["studio_port"] = options.studioPort;
    if (options.clean !== undefined) payload["clean"] = options.clean;
    if (options.applicationUpsert !== undefined) {
      payload["application_upsert"] = options.applicationUpsert;
    }
    if (options.applicationRemove !== undefined) {
      payload["application_remove"] = options.applicationRemove;
    }

    const resp = await this.requestJson(`${this.resolveGatewayBaseUrl()}/api/v1/reconcile`, {
      method: "POST",
      headers: this.gatewayHeaders(true),
      body: JSON.stringify(payload),
    });

    const errorCode =
      typeof resp.body["error_code"] === "string" ? resp.body["error_code"] : undefined;
    const errorMsg =
      typeof resp.body["error"] === "string"
        ? resp.body["error"]
        : typeof resp.body["message"] === "string"
          ? resp.body["message"]
          : undefined;

    return {
      ok: resp.ok && resp.body["ok"] !== false,
      status: resp.status,
      configHash: typeof resp.body["config_hash"] === "string" ? resp.body["config_hash"] : undefined,
      tenants: typeof resp.body["tenants"] === "number" ? resp.body["tenants"] : undefined,
      frontends: typeof resp.body["frontends"] === "number" ? resp.body["frontends"] : undefined,
      applications: typeof resp.body["applications"] === "number" ? resp.body["applications"] : undefined,
      certificates: typeof resp.body["certificates"] === "number" ? resp.body["certificates"] : undefined,
      errorCode,
      error: resp.ok ? undefined : (errorMsg ?? `HTTP ${resp.status}`),
    };
  }

  scheduleGatewaySync(projectRef?: string): void {
    const isTestEnv =
      process.env.NODE_ENV === "test"
      || process.env["BUN_ENV"] === "test";
    if (isTestEnv && process.env["SUPACLOUD_FORCE_OPSD_HOOKS"] !== "1") {
      return;
    }
    void (async () => {
      try {
        const { sql } = await import("../db");
        const payload = projectRef ?? "";
        await sql`SELECT pg_notify('supacloud_gateway_sync', ${payload})`;
      } catch {
        // Fallback to direct loopback RPC if PG notify is unavailable
      }
      await this.reconcileGateway(projectRef ? { projectRef } : {});
    })().catch(() => undefined);
  }

  async readFrontendGatewayStaticRoot(
    projectRef: string,
    deploymentId: string,
  ): Promise<string | null> {
    const url = `${this.resolveGatewayBaseUrl()}/api/v1/frontends/${encodeURIComponent(projectRef)}/${encodeURIComponent(deploymentId)}`;
    const resp = await this.requestJson(url, {
      method: "GET",
      headers: this.gatewayHeaders(false),
    });
    if (!resp.ok) {
      throw new Error(
        String(resp.body["error"] ?? resp.body["message"] ?? `Frontend gateway readback failed (${resp.status})`),
      );
    }
    const root = resp.body["static_root"];
    if (root === null || root === undefined) return null;
    if (typeof root === "string") return root;
    throw new Error("Invalid static_root returned by supacloud-edge-gateway");
  }

  async verifyApplicationGatewayRoute(input: ApplicationGatewayInput): Promise<void> {
    const resp = await this.requestJson(
      `${this.resolveGatewayBaseUrl()}/api/v1/applications/verify`,
      {
        method: "POST",
        headers: this.gatewayHeaders(true),
        body: JSON.stringify(input),
      },
    );
    if (!resp.ok || resp.body["ok"] !== true) {
      throw new Error(
        String(resp.body["error"] ?? resp.body["message"] ?? "APPLICATION_GATEWAY_VERIFY_FAILED"),
      );
    }
  }

  async verifyApplicationGatewayRouteAbsent(input: ApplicationGatewayInput): Promise<void> {
    const resp = await this.requestJson(
      `${this.resolveGatewayBaseUrl()}/api/v1/applications/verify-absent`,
      {
        method: "POST",
        headers: this.gatewayHeaders(true),
        body: JSON.stringify(input),
      },
    );
    if (!resp.ok || resp.body["ok"] !== true) {
      throw new Error(
        String(resp.body["error"] ?? resp.body["message"] ?? "APPLICATION_GATEWAY_STILL_ROUTED"),
      );
    }
  }

  async forwardProjectGateway(
    projectRef: string,
    subPath: string,
    method: "GET" | "POST" | "PUT" | "DELETE",
    body?: unknown,
  ): Promise<RustBridgeHttpResponse> {
    const cleanSub = subPath.replace(/^\/+/, "");
    const url = `${this.resolveGatewayBaseUrl()}/api/v1/projects/${encodeURIComponent(projectRef)}/gateway/${cleanSub}`;
    const hasBody = body !== undefined && method !== "GET";
    return this.requestJson(url, {
      method,
      headers: this.gatewayHeaders(hasBody),
      ...(hasBody ? { body: JSON.stringify(body) } : {}),
    });
  }

  async issueProjectCertificate(
    projectRef: string,
    options: Record<string, unknown> = {},
  ): Promise<{
    success: boolean;
    settings?: Record<string, unknown> | undefined;
    output?: string | undefined;
    error?: string | undefined;
  }> {
    const resp = await this.forwardProjectGateway(projectRef, "certificate/issue", "POST", options);
    if (!resp.ok || resp.body["success"] === false) {
      return {
        success: false,
        output: typeof resp.body["output"] === "string" ? resp.body["output"] : undefined,
        error: String(resp.body["message"] ?? resp.body["error"] ?? `Certificate issuance failed (${resp.status})`),
      };
    }
    return {
      success: true,
      settings:
        resp.body["settings"] && typeof resp.body["settings"] === "object"
          ? (resp.body["settings"] as Record<string, unknown>)
          : undefined,
      output: typeof resp.body["output"] === "string" ? resp.body["output"] : undefined,
    };
  }

  async deployGatewayCertificate(
    input: DeployGatewayCertificateInput,
  ): Promise<DeployGatewayCertificateResult> {
    const resp = await this.requestJson(
      `${this.resolveGatewayBaseUrl()}/api/v1/certificates/deploy`,
      {
        method: "POST",
        headers: this.gatewayHeaders(true),
        body: JSON.stringify({
          project_ref: input.projectRef,
          cert: input.cert,
          key: input.key,
          domains: input.domains,
          ...(input.existingCertificateId === undefined
            ? {}
            : { existing_certificate_id: input.existingCertificateId }),
        }),
      },
    );
    if (!resp.ok || resp.body["ok"] !== true) {
      return {
        ok: false,
        error: String(resp.body["error"] ?? resp.body["message"] ?? `Certificate deploy failed (${resp.status})`),
      };
    }
    return {
      ok: true,
      certificateId:
        typeof resp.body["certificate_id"] === "string" ? resp.body["certificate_id"] : undefined,
      configHash:
        typeof resp.body["config_hash"] === "string" ? resp.body["config_hash"] : undefined,
    };
  }

  async submitProjectRelease(
    projectRef: string,
    input: SubmitProjectReleaseInput,
    principal: RustOpsPrincipal,
  ): Promise<RustBridgeHttpResponse> {
    const url = `${this.opsdBaseUrl}/v1/projects/${encodeURIComponent(projectRef)}/releases`;
    return this.requestJson(url, {
      method: "POST",
      headers: this.opsdHeaders(principal),
      body: JSON.stringify(input),
    });
  }

  async getProjectReleaseStatus(
    projectRef: string,
    mutationId: string,
  ): Promise<RustBridgeHttpResponse> {
    const url = `${this.opsdBaseUrl}/v1/projects/${encodeURIComponent(projectRef)}/releases/${encodeURIComponent(mutationId)}`;
    return this.requestJson(url, {
      method: "GET",
      headers: this.opsdHeaders(),
    });
  }

  async gcProjectFunctionGenerations(projectRef: string): Promise<RustBridgeHttpResponse> {
    const url = `${this.opsdBaseUrl}/v1/projects/${encodeURIComponent(projectRef)}/gc`;
    return this.requestJson(url, {
      method: "POST",
      headers: this.opsdHeaders(),
    });
  }

  async streamProjectTail(
    projectRef: string,
    query: { slug?: string | undefined; minStatus?: number | undefined } = {},
  ): Promise<Response> {
    const params = new URLSearchParams();
    if (query.slug) params.set("slug", query.slug);
    if (query.minStatus !== undefined) params.set("min_status", String(query.minStatus));
    const qs = params.toString();
    const url = `${this.dataGatewayBaseUrl}/v1/projects/${encodeURIComponent(projectRef)}/tail${qs ? `?${qs}` : ""}`;
    try {
      const upstream = await this.fetchImpl(url, {
        method: "GET",
        headers: this.dataGatewayHeaders(false),
      });
      return new Response(upstream.body, {
        status: upstream.status,
        headers: {
          "content-type":
            upstream.headers.get("content-type") ?? "text/event-stream; charset=utf-8",
          "cache-control": "no-cache",
        },
      });
    } catch (error: unknown) {
      return new Response(
        JSON.stringify({
          error_code: "RUST_DATA_GATEWAY_UNREACHABLE",
          message: error instanceof Error ? error.message : String(error),
        }),
        {
          status: 503,
          headers: { "content-type": "application/json" },
        },
      );
    }
  }

  async createDevSession(
    projectRef: string,
    payload: RegisterDevSessionPayload,
  ): Promise<RustBridgeHttpResponse> {
    const url = `${this.dataGatewayBaseUrl}/v1/projects/${encodeURIComponent(projectRef)}/dev-sessions`;
    return this.requestJson(url, {
      method: "POST",
      headers: this.dataGatewayHeaders(true),
      body: JSON.stringify(payload),
    });
  }

  async heartbeatDevSession(
    projectRef: string,
    sessionId: string,
  ): Promise<RustBridgeHttpResponse> {
    const url = `${this.dataGatewayBaseUrl}/v1/projects/${encodeURIComponent(projectRef)}/dev-sessions/${encodeURIComponent(sessionId)}/heartbeat`;
    return this.requestJson(url, {
      method: "POST",
      headers: this.dataGatewayHeaders(true),
    });
  }

  async revokeDevSession(
    projectRef: string,
    sessionId: string,
  ): Promise<RustBridgeHttpResponse> {
    const url = `${this.dataGatewayBaseUrl}/v1/projects/${encodeURIComponent(projectRef)}/dev-sessions/${encodeURIComponent(sessionId)}`;
    return this.requestJson(url, {
      method: "DELETE",
      headers: this.dataGatewayHeaders(false),
    });
  }

  async publishDataPlaneSnapshot(snapshot: DataPlaneSnapshot): Promise<RustBridgeHttpResponse> {
    const url = `${this.opsdBaseUrl}/v1/ops/snapshot/publish`;
    return this.requestJson(url, {
      method: "POST",
      headers: this.opsdHeaders(),
      body: JSON.stringify(snapshot),
    });
  }

  async reloadDataGatewaySnapshot(): Promise<RustBridgeHttpResponse> {
    const url = `${this.dataGatewayBaseUrl}/internal/snapshot/reload`;
    return this.requestJson(url, {
      method: "POST",
      headers: this.dataGatewayHeaders(false),
    });
  }

  private lastGeneration = 0;
  private reconcileInFlight: Promise<DataPlaneReconcileReport> | null = null;

  async reloadPostrustSchema(
    projectRef: string,
    expectedSurface?: Record<string, unknown>,
  ): Promise<RustBridgeHttpResponse> {
    const url = `${this.opsdBaseUrl}/v1/projects/${encodeURIComponent(projectRef)}/postrust/reload`;
    return this.requestJson(url, {
      method: "POST",
      headers: this.opsdHeaders(),
      body: expectedSurface ? JSON.stringify(expectedSurface) : "",
    });
  }

  schedulePostrustReload(projectRef: string): void {
    const isTestEnv =
      process.env.NODE_ENV === "test"
      || process.env["BUN_ENV"] === "test";
    if (isTestEnv && process.env["SUPACLOUD_FORCE_OPSD_HOOKS"] !== "1") {
      return;
    }
    void this.reloadPostrustSchema(projectRef).catch(() => undefined);
  }

  scheduleBackgroundReconcile(): void {
    const isTestEnv =
      process.env.NODE_ENV === "test"
      || process.env["BUN_ENV"] === "test";
    if (isTestEnv && process.env["SUPACLOUD_FORCE_OPSD_HOOKS"] !== "1") {
      return;
    }
    void this.reconcileTenantsFromDatabase().catch(() => undefined);
    this.scheduleGatewaySync();
  }

  async syncTenantsToDataPlane(
    input: SyncTenantsToDataPlaneInput,
  ): Promise<SyncTenantsToDataPlaneResult> {
    const snapshot: DataPlaneSnapshot = {
      schema: DATA_PLANE_SNAPSHOT_SCHEMA,
      generation: input.generation,
      issuedAt: new Date().toISOString(),
      globalMaintenanceQuiesced: input.globalMaintenanceQuiesced === true,
      tenants: input.tenants,
      signatureHmacSha256: "0".repeat(64),
    };
    const publish = await this.publishDataPlaneSnapshot(snapshot);
    if (!publish.ok) {
      return {
        ok: false,
        status: publish.status,
        body: publish.body,
        snapshot,
        publish,
        reload: null,
      };
    }
    const reload = await this.reloadDataGatewaySnapshot();
    return {
      ok: reload.ok,
      status: reload.status,
      body: reload.body,
      snapshot,
      publish,
      reload,
    };
  }

  async reconcileTenantsFromDatabase(
    options: DataPlaneReconcileOptions = {},
  ): Promise<DataPlaneReconcileReport> {
    if (!options.loadProjects && this.reconcileInFlight) {
      return this.reconcileInFlight;
    }
    const task = (async (): Promise<DataPlaneReconcileReport> => {
      const rows: DataPlaneProjectSnapshotRow[] = options.loadProjects
        ? await options.loadProjects()
        : await (async () => {
            const { sql } = await import("../db");
            return await sql<DataPlaneProjectSnapshotRow[]>`
              SELECT ref, status, config, publishable_key, secret_key_hash,
                     anon_key_hash, service_role_key_hash
              FROM projects
              WHERE deleted_at IS NULL
              ORDER BY ref
            `;
          })();

      const tenants: Record<string, TenantDataPlaneProjection> = {};
      for (const row of rows) {
        if (!row.ref || typeof row.ref !== "string") continue;
        const normalizedStatus = (row.status ?? "active").toLowerCase();
        const servingStatus: TenantServingStatus =
          normalizedStatus === "paused" || normalizedStatus === "inactive"
            ? "paused"
            : "active";
        const cfgRecord =
          row.config && typeof row.config === "object" && !Array.isArray(row.config)
            ? (row.config as Record<string, unknown>)
            : {};
        const postrustPort = resolvePostrustPort(cfgRecord);
        const opaqueKeys: OpaqueKeyDigestEntry[] = [];
        if (typeof row.publishable_key === "string" && row.publishable_key.length > 0) {
          opaqueKeys.push({
            keyId: "publishable",
            digestSha256: createHash("sha256").update(row.publishable_key, "utf8").digest("hex"),
            role: "anon",
          });
        }
        if (typeof row.secret_key_hash === "string" && /^[0-9a-f]{64}$/i.test(row.secret_key_hash)) {
          opaqueKeys.push({
            keyId: "secret",
            digestSha256: row.secret_key_hash.toLowerCase(),
            role: "service_role",
          });
        }
        if (typeof row.anon_key_hash === "string" && /^[0-9a-f]{64}$/i.test(row.anon_key_hash)) {
          opaqueKeys.push({
            keyId: "anon",
            digestSha256: row.anon_key_hash.toLowerCase(),
            role: "anon",
          });
        }
        if (
          typeof row.service_role_key_hash === "string"
          && /^[0-9a-f]{64}$/i.test(row.service_role_key_hash)
        ) {
          opaqueKeys.push({
            keyId: "service_role",
            digestSha256: row.service_role_key_hash.toLowerCase(),
            role: "service_role",
          });
        }
        const rawBg = cfgRecord["background_routes"];
        const backgroundRoutes: Record<string, string[]> = {};
        if (rawBg && typeof rawBg === "object" && !Array.isArray(rawBg)) {
          for (const [slug, patterns] of Object.entries(rawBg as Record<string, unknown>)) {
            if (Array.isArray(patterns)) {
              backgroundRoutes[slug] = patterns.filter(
                (item): item is string => typeof item === "string" && item.length > 0,
              );
            }
          }
        }
        tenants[row.ref] = {
          projectRef: row.ref,
          status: servingStatus,
          postrustPort,
          rateLimitRps: 200,
          storageMaxObjectBytes: 1024 * 1024 * 1024,
          opaqueKeys,
          jwksPublicKeys: [],
          backgroundRoutes,
          activeFunctionReleaseId: null,
          activeFrontendReleaseId: null,
        };
      }

      const nextGen = Math.max(Date.now(), this.lastGeneration + 1);
      this.lastGeneration = nextGen;
      const outcome = await this.syncTenantsToDataPlane({
        generation: nextGen,
        globalMaintenanceQuiesced: isCutoverQuiesced(),
        tenants,
      });
      return {
        ok: outcome.ok,
        reachable: outcome.status !== 503,
        generation: nextGen,
        tenantCount: Object.keys(tenants).length,
        status: outcome.status,
      };
    })();

    if (!options.loadProjects) {
      this.reconcileInFlight = task.finally(() => {
        if (this.reconcileInFlight === task) this.reconcileInFlight = null;
      });
      return this.reconcileInFlight;
    }
    return task;
  }

  async cutoverPreflight(): Promise<RustBridgeHttpResponse> {
    return this.requestJson(`${this.opsdBaseUrl}/v1/ops/cutover/preflight`, {
      method: "GET",
      headers: this.opsdHeaders(),
    });
  }

  async executePlannedDowntimeCutover(): Promise<
    { ok: true; receipt: RustCutoverReceipt } | { ok: false; status: number; body: Record<string, unknown> }
  > {
    const response = await this.requestJson(`${this.opsdBaseUrl}/v1/ops/cutover/execute`, {
      method: "POST",
      headers: this.opsdHeaders(),
    });
    if (!response.ok || response.status !== 200) {
      return { ok: false, status: response.status, body: response.body };
    }
    const receipt = parseRustCutoverReceipt(response.body);
    return { ok: true, receipt };
  }
}

export const rustOpsdService = new RustOpsdService();

export const frontendReleaseService = rustOpsdService.frontendRelease;
export const tenantRuntimeService = rustOpsdService.tenantRuntime;
export const dataPlaneRuntimeService = rustOpsdService.dataPlaneRuntime;
export function installManagedSystemdUnit(
  unitName: string,
  content: string,
): Promise<void> {
  return rustOpsdService.systemd.installUnit(unitName, content);
}

export function removeManagedSystemdUnit(
  unitName: string,
): Promise<void> {
  return rustOpsdService.systemd.removeUnit(unitName);
}
