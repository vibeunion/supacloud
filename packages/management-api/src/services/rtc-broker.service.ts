import { createHmac, randomUUID } from "node:crypto";
import type { SQL } from "bun";
import { sql, type Project } from "../db";
import { projectRepository } from "../repositories/project.repository";
import { mediaSecurityPipelineService } from "./media-security-pipeline.service";
import {
  projectControlSecretsService,
  readManagedControlSecret,
} from "./project-control-secrets.service";
import { NotFoundError, ValidationError } from "../utils/errors";
import { normalizeProjectConfig } from "../utils/project-config";

export interface ProjectRtcConfig {
  enabled: boolean;
  turn_urls: string[];
  livekit_url: string | null;
  livekit_api_key: string | null;
  default_turn_ttl_sec: number;
  default_token_ttl_sec: number;
}

export interface ProjectRtcConfigPatch {
  enabled?: boolean;
  turn_urls?: string[];
  turn_shared_secret?: string;
  livekit_url?: string | null;
  livekit_api_key?: string | null;
  livekit_api_secret?: string;
  default_turn_ttl_sec?: number;
  default_token_ttl_sec?: number;
}

export interface RtcRecordingRecord {
  id: string;
  project_ref: string;
  room_name: string;
  bucket: string;
  path: string;
  search_collection: string | null;
  media_job_id: string | null;
  duration_sec: number | null;
  created_at: string;
}

export interface RtcBrokerDependencies {
  db?: SQL;
  findProject?: (ref: string) => Promise<Project | null>;
  updateProjectConfig?: (ref: string, config: Record<string, unknown>) => Promise<Project | null>;
  upsertSecret?: (projectRef: string, name: string, value: string) => Promise<unknown>;
  readSecret?: (projectRef: string, name: string) => Promise<string | null>;
  hasSecret?: (projectRef: string, name: string) => Promise<boolean>;
  submitMediaJob?: (
    projectRef: string,
    input: { bucket: string; path: string; operations: Array<Record<string, unknown>> },
  ) => Promise<{ id: string }>;
  now?: () => number;
}

function normalizeRtcConfig(raw: unknown): ProjectRtcConfig {
  const rec = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const turnUrls = Array.isArray(rec["turn_urls"])
    ? (rec["turn_urls"] as unknown[]).filter((u): u is string => typeof u === "string" && u.trim().length > 0)
    : [];
  const turnTtl = typeof rec["default_turn_ttl_sec"] === "number" && Number.isFinite(rec["default_turn_ttl_sec"])
    ? Math.max(60, Math.min(86400, Math.trunc(rec["default_turn_ttl_sec"])))
    : 3600;
  const tokTtl = typeof rec["default_token_ttl_sec"] === "number" && Number.isFinite(rec["default_token_ttl_sec"])
    ? Math.max(60, Math.min(86400, Math.trunc(rec["default_token_ttl_sec"])))
    : 3600;

  return {
    enabled: rec["enabled"] !== false,
    turn_urls: turnUrls,
    livekit_url: typeof rec["livekit_url"] === "string" ? rec["livekit_url"] : null,
    livekit_api_key: typeof rec["livekit_api_key"] === "string" ? rec["livekit_api_key"] : null,
    default_turn_ttl_sec: turnTtl,
    default_token_ttl_sec: tokTtl,
  };
}

export function signHs256Jwt(payload: Record<string, unknown>, secret: string): string {
  const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" }), "utf8").toString("base64url");
  const body = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const sig = createHmac("sha256", secret).update(`${header}.${body}`).digest("base64url");
  return `${header}.${body}.${sig}`;
}

export function buildCoturnRestCredentials(
  userId: string,
  sharedSecret: string,
  ttlSec: number,
  nowMs = Date.now(),
): { username: string; credential: string; ttl_sec: number; expires_at: string } {
  const expirySec = Math.floor(nowMs / 1000) + ttlSec;
  const username = `${expirySec}:${userId}`;
  const credential = createHmac("sha1", sharedSecret).update(username).digest("base64");
  return {
    username,
    credential,
    ttl_sec: ttlSec,
    expires_at: new Date(expirySec * 1000).toISOString(),
  };
}

export class RtcBrokerService {
  private readonly schemaReadyByDb = new WeakMap<object, Promise<void>>();
  private readonly deps: RtcBrokerDependencies;

  constructor(deps: RtcBrokerDependencies = {}) {
    this.deps = deps;
  }

  private get db(): SQL {
    return this.deps.db ?? sql;
  }

  private nowMs(): number {
    return this.deps.now ? this.deps.now() : Date.now();
  }

  private async getProjectOrThrow(projectRef: string): Promise<Project> {
    const project = this.deps.findProject
      ? await this.deps.findProject(projectRef)
      : await projectRepository.findByRef(projectRef);
    if (!project) throw new NotFoundError("Project", projectRef);
    return project;
  }

  async ensureSchema(): Promise<void> {
    const existing = this.schemaReadyByDb.get(this.db);
    if (existing) {
      await existing;
      return;
    }
    const init = this.db.unsafe(`
      CREATE TABLE IF NOT EXISTS project_rtc_recordings (
        id text PRIMARY KEY,
        project_ref text NOT NULL,
        room_name text NOT NULL,
        bucket text NOT NULL,
        path text NOT NULL,
        search_collection text,
        media_job_id text,
        duration_sec integer,
        created_at timestamptz NOT NULL DEFAULT clock_timestamp()
      );
      CREATE INDEX IF NOT EXISTS idx_proj_rtc_recordings_lookup
        ON project_rtc_recordings (project_ref, created_at DESC);
    `).then(() => undefined).catch((err: unknown) => {
      this.schemaReadyByDb.delete(this.db);
      throw err;
    });
    this.schemaReadyByDb.set(this.db, init);
    await init;
  }

  private async upsertSecret(projectRef: string, name: string, value: string): Promise<void> {
    if (this.deps.upsertSecret) {
      await this.deps.upsertSecret(projectRef, name, value);
      return;
    }
    await projectControlSecretsService.upsert(projectRef, "rtc", name, value);
  }

  private async readSecret(projectRef: string, name: string): Promise<string | null> {
    if (this.deps.readSecret) {
      return await this.deps.readSecret(projectRef, name);
    }
    return await readManagedControlSecret(this.db, { projectRef, scope: "rtc", name });
  }

  private async hasSecret(projectRef: string, name: string): Promise<boolean> {
    if (this.deps.hasSecret) {
      return await this.deps.hasSecret(projectRef, name);
    }
    const st = await projectControlSecretsService.getStatus(projectRef, "rtc", name);
    return st.configured;
  }

  async getConfig(projectRef: string): Promise<{
    project_ref: string;
    config: ProjectRtcConfig;
    secrets: { turn_shared_secret_configured: boolean; livekit_api_secret_configured: boolean };
  }> {
    const project = await this.getProjectOrThrow(projectRef);
    const rtc = normalizeRtcConfig(normalizeProjectConfig(project.config)["rtc"]);
    const [turnConfigured, lkConfigured] = await Promise.all([
      this.hasSecret(projectRef, "turn_shared_secret"),
      this.hasSecret(projectRef, "livekit_api_secret"),
    ]);
    return {
      project_ref: projectRef,
      config: rtc,
      secrets: {
        turn_shared_secret_configured: turnConfigured,
        livekit_api_secret_configured: lkConfigured,
      },
    };
  }

  async updateConfig(projectRef: string, patch: ProjectRtcConfigPatch) {
    const project = await this.getProjectOrThrow(projectRef);
    const fullConfig = normalizeProjectConfig(project.config);
    const current = normalizeRtcConfig(fullConfig["rtc"]);

    if (patch.turn_shared_secret !== undefined && patch.turn_shared_secret.trim()) {
      await this.upsertSecret(projectRef, "turn_shared_secret", patch.turn_shared_secret.trim());
    }
    if (patch.livekit_api_secret !== undefined && patch.livekit_api_secret.trim()) {
      await this.upsertSecret(projectRef, "livekit_api_secret", patch.livekit_api_secret.trim());
    }

    const next = normalizeRtcConfig({
      enabled: patch.enabled ?? current.enabled,
      turn_urls: patch.turn_urls ?? current.turn_urls,
      livekit_url: patch.livekit_url !== undefined ? patch.livekit_url : current.livekit_url,
      livekit_api_key: patch.livekit_api_key !== undefined ? patch.livekit_api_key : current.livekit_api_key,
      default_turn_ttl_sec: patch.default_turn_ttl_sec ?? current.default_turn_ttl_sec,
      default_token_ttl_sec: patch.default_token_ttl_sec ?? current.default_token_ttl_sec,
    });

    const nextFull = { ...fullConfig, rtc: next };
    if (this.deps.updateProjectConfig) {
      await this.deps.updateProjectConfig(projectRef, nextFull);
    } else {
      await projectRepository.updateConfig(projectRef, nextFull);
    }
    return await this.getConfig(projectRef);
  }

  async issueTurnCredentials(
    projectRef: string,
    input: { user_id: string; ttl_sec?: number },
  ): Promise<{
    urls: string[];
    username: string;
    credential: string;
    ttl_sec: number;
    expires_at: string;
  }> {
    const project = await this.getProjectOrThrow(projectRef);
    const rtc = normalizeRtcConfig(normalizeProjectConfig(project.config)["rtc"]);
    if (!rtc.enabled) throw new ValidationError("RTC capability is disabled for this project");
    const secret = await this.readSecret(projectRef, "turn_shared_secret");
    if (!secret) {
      throw new ValidationError("TURN shared secret is not configured for this project");
    }
    const uid = input.user_id?.trim();
    if (!uid) throw new ValidationError("user_id is required");
    const ttl = input.ttl_sec !== undefined
      ? Math.max(60, Math.min(86400, Math.trunc(input.ttl_sec)))
      : rtc.default_turn_ttl_sec;
    const creds = buildCoturnRestCredentials(uid, secret, ttl, this.nowMs());
    return {
      urls: rtc.turn_urls,
      ...creds,
    };
  }

  async issueRoomToken(
    projectRef: string,
    input: {
      room_name: string;
      participant_identity: string;
      participant_name?: string;
      ttl_sec?: number;
      can_publish?: boolean;
      can_subscribe?: boolean;
      can_publish_data?: boolean;
    },
  ): Promise<{
    url: string | null;
    token: string;
    room_name: string;
    participant_identity: string;
    expires_at: string;
  }> {
    const project = await this.getProjectOrThrow(projectRef);
    const rtc = normalizeRtcConfig(normalizeProjectConfig(project.config)["rtc"]);
    if (!rtc.enabled) throw new ValidationError("RTC capability is disabled for this project");
    const apiKey = rtc.livekit_api_key?.trim();
    const apiSecret = await this.readSecret(projectRef, "livekit_api_secret");
    if (!apiKey || !apiSecret) {
      throw new ValidationError("LiveKit API key and secret must be configured for this project");
    }
    const room = input.room_name?.trim();
    const identity = input.participant_identity?.trim();
    if (!room || !identity) throw new ValidationError("room_name and participant_identity are required");

    const nowSec = Math.floor(this.nowMs() / 1000);
    const ttl = input.ttl_sec !== undefined
      ? Math.max(60, Math.min(86400, Math.trunc(input.ttl_sec)))
      : rtc.default_token_ttl_sec;
    const exp = nowSec + ttl;

    const token = signHs256Jwt(
      {
        iss: apiKey,
        sub: identity,
        name: input.participant_name?.trim() || identity,
        nbf: nowSec,
        exp,
        jti: randomUUID(),
        video: {
          roomJoin: true,
          room,
          canPublish: input.can_publish !== false,
          canSubscribe: input.can_subscribe !== false,
          canPublishData: input.can_publish_data !== false,
        },
      },
      apiSecret,
    );

    return {
      url: rtc.livekit_url,
      token,
      room_name: room,
      participant_identity: identity,
      expires_at: new Date(exp * 1000).toISOString(),
    };
  }

  async ingestRecording(
    projectRef: string,
    input: {
      room_name: string;
      bucket: string;
      path: string;
      search_collection?: string;
      duration_sec?: number;
      language?: string;
    },
  ): Promise<RtcRecordingRecord> {
    await this.getProjectOrThrow(projectRef);
    await this.ensureSchema();
    const roomName = input.room_name?.trim();
    const bucket = input.bucket?.trim();
    const objPath = input.path?.trim();
    if (!roomName || !bucket || !objPath) {
      throw new ValidationError("room_name, bucket, and path are required");
    }

    let mediaJobId: string | null = null;
    if (input.search_collection?.trim()) {
      const submitter = this.deps.submitMediaJob
        ? this.deps.submitMediaJob
        : (ref: string, jobInput: { bucket: string; path: string; operations: Array<Record<string, unknown>> }) =>
            mediaSecurityPipelineService.submitJob(ref, jobInput as never);
      const job = await submitter(projectRef, {
        bucket,
        path: objPath,
        operations: [
          {
            type: "audio_transcribe",
            search_collection: input.search_collection.trim(),
            ...(input.language ? { language: input.language } : {}),
          },
        ],
      });
      mediaJobId = job.id;
    }

    const id = randomUUID();
    const createdAt = new Date(this.nowMs()).toISOString();
    await this.db`
      INSERT INTO project_rtc_recordings (
        id, project_ref, room_name, bucket, path, search_collection, media_job_id, duration_sec, created_at
      )
      VALUES (
        ${id}, ${projectRef}, ${roomName}, ${bucket}, ${objPath},
        ${input.search_collection?.trim() ?? null}, ${mediaJobId},
        ${input.duration_sec !== undefined ? Math.trunc(input.duration_sec) : null},
        ${createdAt}::timestamptz
      )
    `;

    return {
      id,
      project_ref: projectRef,
      room_name: roomName,
      bucket,
      path: objPath,
      search_collection: input.search_collection?.trim() ?? null,
      media_job_id: mediaJobId,
      duration_sec: input.duration_sec !== undefined ? Math.trunc(input.duration_sec) : null,
      created_at: createdAt,
    };
  }

  async listRecordings(projectRef: string, limit = 30): Promise<RtcRecordingRecord[]> {
    await this.getProjectOrThrow(projectRef);
    await this.ensureSchema();
    const bounded = Math.max(1, Math.min(200, Math.trunc(limit)));
    const rows = await this.db`
      SELECT * FROM project_rtc_recordings
      WHERE project_ref = ${projectRef}
      ORDER BY created_at DESC
      LIMIT ${bounded}
    `;
    return (rows as unknown as Array<Record<string, unknown>>).map((row) => ({
      id: String(row["id"]),
      project_ref: String(row["project_ref"]),
      room_name: String(row["room_name"]),
      bucket: String(row["bucket"]),
      path: String(row["path"]),
      search_collection: typeof row["search_collection"] === "string" ? row["search_collection"] : null,
      media_job_id: typeof row["media_job_id"] === "string" ? row["media_job_id"] : null,
      duration_sec: row["duration_sec"] !== null && row["duration_sec"] !== undefined ? Number(row["duration_sec"]) : null,
      created_at: new Date((row["created_at"] as string | number | Date) ?? Date.now()).toISOString(),
    }));
  }
}

export const rtcBrokerService = new RtcBrokerService();
