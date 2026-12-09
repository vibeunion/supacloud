/**
 * Log Drains routes.
 *
 * Stores drain config under `projects.config.log_drains` and exposes a tiny
 * best-effort forwarder the platform can call when it has captured log events.
 * Mirrors the task-events webhook route shape so the web console and CLI can
 * list/create/update/delete drains against a single, persistent REST surface.
 */
import { Elysia, status, t } from "elysia";
import * as authMiddleware from "../middleware/auth";
import { projectRepository } from "../repositories/project.repository";
import { mergeProjectConfig, normalizeProjectConfig } from "../utils/project-config";
import { logger } from "../utils/logger";
import { egressProxyService, EgressPolicyError } from "../services/egress-proxy.service";
import {
  isOutboundUrlSafe,
  validateOutboundHttpUrl,
} from "../utils/outbound-http";

export type LogDrainType = "webhook" | "datadog" | "loki" | "elasticsearch";

export interface LogDrainConfig {
  id: string;
  name: string;
  type: LogDrainType;
  url: string;
  token?: string;
  enabled: boolean;
}

const ALLOWED_TYPES: ReadonlySet<LogDrainType> = new Set([
  "webhook",
  "datadog",
  "loki",
  "elasticsearch",
]);

const MAX_DRAINS_PER_PROJECT = 10;

export function validateLogDrainUrl(urlValue: string): { ok: true; url: string } | { ok: false; error: string } {
  return validateOutboundHttpUrl(urlValue);
}

export async function isLogDrainUrlSafeForFetch(urlValue: string): Promise<boolean> {
  return isOutboundUrlSafe(urlValue);
}

function isLogDrainConfig(value: unknown): value is LogDrainConfig {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const drain = value as Record<string, unknown>;
  return (
    typeof drain["id"] === "string" &&
    typeof drain["name"] === "string" &&
    typeof drain["type"] === "string" &&
    ALLOWED_TYPES.has(drain["type"] as LogDrainType) &&
    typeof drain["url"] === "string" &&
    typeof drain["enabled"] === "boolean"
  );
}

function readDrains(projectConfig: unknown): LogDrainConfig[] {
  const config = normalizeProjectConfig(projectConfig as Record<string, unknown> | null | undefined);
  const raw = config["log_drains"];
  if (!Array.isArray(raw)) return [];
  return raw.filter(isLogDrainConfig);
}

function sanitizeDrain(drain: LogDrainConfig): LogDrainConfig {
  const token = typeof drain.token === "string" && drain.token.trim().length > 0 ? drain.token.trim() : undefined;
  return {
    id: drain.id,
    name: drain.name.slice(0, 120),
    type: drain.type,
    url: drain.url,
    ...(token === undefined ? {} : { token }),
    enabled: drain.enabled,
  };
}

export const logDrainRoutes = new Elysia({ prefix: "/v1/projects/:ref/log-drains" })
  .onBeforeHandle(async ({ params, request }) => {
    const authError = await authMiddleware.requireProjectOrAdminAuth(request, params.ref);
    if (authError) return status(authError.status, authError.body);
  })
  .get("", {
    detail: { tags: ["log-drains"], summary: "List configured log drains" },
  }, async ({ params }) => {
    const project = await projectRepository.findByRef(params.ref);
    if (!project) {
      return status(404, { error: "Project not found" });
    }

    const drains = readDrains(project.config).map((drain) => ({
      ...drain,
      has_token: !!drain.token,
      token: drain.token ? "********" : undefined,
    }));

    return { project_ref: params.ref, drains };
  })
  .post("", {
    body: t.Object({
      name: t.String(),
      type: t.Union([t.Literal("webhook"), t.Literal("datadog"), t.Literal("loki"), t.Literal("elasticsearch")]),
      url: t.String(),
      token: t.Optional(t.String()),
    }),
    detail: { tags: ["log-drains"], summary: "Create a log drain" },
  }, async ({ params, body }) => {
    const input = body as { name: string; type: LogDrainType; url: string; token?: string };

    if (!input.name?.trim()) {
      return status(400, { error: "name is required" });
    }
    if (!ALLOWED_TYPES.has(input.type)) {
      return status(400, { error: `type must be one of: ${[...ALLOWED_TYPES].join(", ")}` });
    }
    const urlResult = validateLogDrainUrl(input.url || "");
    if (!urlResult.ok) {
      return status(400, { error: urlResult.error });
    }

    const project = await projectRepository.findByRef(params.ref);
    if (!project) {
      return status(404, { error: "Project not found" });
    }

    const existing = readDrains(project.config);
    if (existing.length >= MAX_DRAINS_PER_PROJECT) {
      return status(400, { error: `A project can have at most ${MAX_DRAINS_PER_PROJECT} log drains` });
    }

    const newDrain = sanitizeDrain({
      id: crypto.randomUUID(),
      name: input.name.trim(),
      type: input.type,
      url: urlResult.url,
      ...(input.token?.trim() ? { token: input.token.trim() } : {}),
      enabled: true,
    });

    const updated = await projectRepository.updateConfig(
      params.ref,
      mergeProjectConfig(project.config, {
        log_drains: [...existing, newDrain],
      }),
    );

    if (!updated) {
      return status(404, { error: "Project not found" });
    }

    return {
      created: true,
      project_ref: params.ref,
      drain: { ...newDrain, has_token: !!newDrain.token, token: newDrain.token ? "********" : undefined },
    };
  })
  .patch("/:drainId", {
    body: t.Object({
      name: t.Optional(t.String()),
      url: t.Optional(t.String()),
      token: t.Optional(t.String()),
      enabled: t.Optional(t.Boolean()),
    }),
    detail: { tags: ["log-drains"], summary: "Update a log drain" },
  }, async ({ params, body }) => {
    const input = body as Partial<Pick<LogDrainConfig, "name" | "url" | "token" | "enabled">>;

    const project = await projectRepository.findByRef(params.ref);
    if (!project) {
      return status(404, { error: "Project not found" });
    }

    const drains = readDrains(project.config);
    const target = drains.find((drain) => drain.id === params.drainId);
    if (!target) {
      return status(404, { error: "Log drain not found" });
    }

    const nextUrl = input.url === undefined ? target.url : validateLogDrainUrl(input.url);
    if (nextUrl !== target.url && typeof nextUrl !== "string" && !nextUrl.ok) {
      return status(400, { error: nextUrl.error });
    }

    const token = input.token === undefined ? target.token : input.token.trim() || undefined;
    const updatedDrain: LogDrainConfig = {
      ...target,
      name: input.name !== undefined ? input.name.trim().slice(0, 120) : target.name,
      url: typeof nextUrl === "string" ? nextUrl : nextUrl.url,
      enabled: input.enabled !== undefined ? !!input.enabled : target.enabled,
      // Empty token clears the secret; missing key keeps the previous one.
      ...(token === undefined ? {} : { token }),
    };
    if (token === undefined) delete updatedDrain.token;

    const next = drains.map((drain) => (drain.id === target.id ? updatedDrain : drain));
    const updated = await projectRepository.updateConfig(
      params.ref,
      mergeProjectConfig(project.config, { log_drains: next }),
    );

    if (!updated) {
      return status(404, { error: "Project not found" });
    }

    return {
      updated: true,
      project_ref: params.ref,
      drain: { ...updatedDrain, has_token: !!updatedDrain.token, token: updatedDrain.token ? "********" : undefined },
    };
  })
  .delete("/:drainId", {
    detail: { tags: ["log-drains"], summary: "Delete a log drain" },
  }, async ({ params }) => {
    const project = await projectRepository.findByRef(params.ref);
    if (!project) {
      return status(404, { error: "Project not found" });
    }

    const drains = readDrains(project.config);
    const next = drains.filter((drain) => drain.id !== params.drainId);
    if (next.length === drains.length) {
      return status(404, { error: "Log drain not found" });
    }

    const updated = await projectRepository.updateConfig(
      params.ref,
      mergeProjectConfig(project.config, { log_drains: next }),
    );
    if (!updated) {
      return status(404, { error: "Project not found" });
    }

    return { deleted: true, project_ref: params.ref, drain_id: params.drainId };
  });

/**
 * Best-effort forward a single log event to every enabled drain for a project.
 * Fire-and-forget: callers must not depend on the delivery outcome and the
 * forwarder swallows errors so log forwarding never blocks request handling.
 */
export async function forwardLogEvent(
  projectRef: string,
  event: { timestamp: string; source: string; severity: string; message: string; metadata?: Record<string, unknown> },
): Promise<void> {
  let drains: LogDrainConfig[] = [];
  try {
    const project = await projectRepository.findByRef(projectRef);
    if (!project) return;
    drains = readDrains(project.config).filter((drain) => drain.enabled);
  } catch (err) {
    logger.debug("[log-drains] failed to load drains", { projectRef, error: err instanceof Error ? err.message : String(err) });
    return;
  }

  if (drains.length === 0) return;

  const basePayload = JSON.stringify(event);

  await Promise.allSettled(
    drains.map(async (drain) => {
      try {
        const headers: Record<string, string> = { "content-type": "application/json" };
        if (drain.token) {
          if (drain.type === "datadog") {
            headers["dd-api-key"] = drain.token;
          } else {
            headers["authorization"] = `Bearer ${drain.token}`;
          }
        }

        await egressProxyService.fetch(
          projectRef,
          "log_drain",
          drain.url,
          {
            method: "POST",
            headers,
            body: basePayload,
          },
          { timeoutMs: 5000 },
        );
      } catch (err) {
        if (err instanceof EgressPolicyError) {
          logger.warn("[log-drains] blocked by project egress policy", {
            projectRef,
            drainId: drain.id,
            code: err.code,
          });
          return;
        }
        logger.debug("[log-drains] failed to forward", {
          projectRef,
          drainId: drain.id,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }),
  );
}
