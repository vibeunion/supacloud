import type { SQL } from "bun";
import { sql, type Project } from "../db";
import { projectRepository } from "../repositories/project.repository";
import { sanitizeStorageTarget } from "./document-render.service";
import { StorageService } from "./storage.service";
import { NotFoundError, ValidationError } from "../utils/errors";

export type CrdtRoomMode = "lww_json" | "binary_base64";

export interface LwwFieldEntry {
  value: unknown;
  clock_ms: number;
  client_id: string;
  deleted?: boolean;
}

export interface CrdtRoomRecord {
  project_ref: string;
  room_id: string;
  mode: CrdtRoomMode;
  latest_seq: number;
  uncompacted_count: number;
  snapshot_seq: number;
  snapshot_payload: unknown;
  storage_bucket: string | null;
  storage_path: string | null;
  updated_at: string;
}

export interface CrdtUpdateRecord {
  seq: number;
  project_ref: string;
  room_id: string;
  client_id: string;
  clock_ms: number;
  payload: unknown;
  created_at: string;
}

export interface CrdtSyncDependencies {
  db?: SQL;
  findProject?: (ref: string) => Promise<Project | null>;
  uploadStorage?: (
    projectRef: string,
    bucket: string,
    path: string,
    data: Uint8Array,
    contentType: string,
  ) => Promise<boolean>;
  now?: () => number;
  gatewayForward?: (path: string, body: unknown) => Promise<void>;
}

const ROOM_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/;

function validateRoomId(raw: string): string {
  const id = raw?.trim();
  if (!id || !ROOM_ID_RE.test(id)) {
    throw new ValidationError("room_id must match ^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$");
  }
  return id;
}

export function mergeLwwState(
  currentRaw: unknown,
  operations: ReadonlyArray<{
    key: string;
    value?: unknown;
    clock_ms: number;
    client_id: string;
    deleted?: boolean;
  }>,
): Record<string, LwwFieldEntry> {
  const state: Record<string, LwwFieldEntry> = {};
  if (currentRaw && typeof currentRaw === "object" && !Array.isArray(currentRaw)) {
    for (const [k, v] of Object.entries(currentRaw as Record<string, unknown>)) {
      if (v && typeof v === "object" && "clock_ms" in v && "client_id" in v) {
        state[k] = { ...(v as LwwFieldEntry) };
      }
    }
  }

  for (const op of operations) {
    const existing = state[op.key];
    const wins = !existing
      || op.clock_ms > existing.clock_ms
      || (op.clock_ms === existing.clock_ms && op.client_id >= existing.client_id);
    if (wins) {
      state[op.key] = {
        value: op.deleted ? null : op.value,
        clock_ms: op.clock_ms,
        client_id: op.client_id,
        ...(op.deleted ? { deleted: true } : {}),
      };
    }
  }
  return state;
}

export function materializeLwwValues(state: Record<string, LwwFieldEntry>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, entry] of Object.entries(state)) {
    if (!entry.deleted) {
      out[k] = entry.value;
    }
  }
  return out;
}

export class RealtimeCrdtService {
  private readonly schemaReadyByDb = new WeakMap<object, Promise<void>>();
  private readonly deps: CrdtSyncDependencies;

  constructor(deps: CrdtSyncDependencies = {}) {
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
      CREATE TABLE IF NOT EXISTS project_crdt_rooms (
        project_ref text NOT NULL,
        room_id text NOT NULL,
        mode text NOT NULL DEFAULT 'lww_json' CHECK (mode IN ('lww_json', 'binary_base64')),
        latest_seq integer NOT NULL DEFAULT 0,
        uncompacted_count integer NOT NULL DEFAULT 0,
        snapshot_seq integer NOT NULL DEFAULT 0,
        snapshot_payload jsonb NOT NULL DEFAULT '{}'::jsonb,
        storage_bucket text,
        storage_path text,
        updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        PRIMARY KEY (project_ref, room_id)
      );

      CREATE TABLE IF NOT EXISTS project_crdt_updates (
        project_ref text NOT NULL,
        room_id text NOT NULL,
        seq integer NOT NULL,
        client_id text NOT NULL,
        clock_ms bigint NOT NULL,
        payload jsonb NOT NULL,
        created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        PRIMARY KEY (project_ref, room_id, seq)
      );
      CREATE INDEX IF NOT EXISTS idx_proj_crdt_updates_since
        ON project_crdt_updates (project_ref, room_id, seq ASC);
    `).then(() => undefined).catch((err: unknown) => {
      this.schemaReadyByDb.delete(this.db);
      throw err;
    });
    this.schemaReadyByDb.set(this.db, init);
    await init;
  }

  private mapRoomRow(row: Record<string, unknown>): CrdtRoomRecord {
    return {
      project_ref: String(row["project_ref"]),
      room_id: String(row["room_id"]),
      mode: row["mode"] === "binary_base64" ? "binary_base64" : "lww_json",
      latest_seq: Number(row["latest_seq"] ?? 0),
      uncompacted_count: Number(row["uncompacted_count"] ?? 0),
      snapshot_seq: Number(row["snapshot_seq"] ?? 0),
      snapshot_payload: row["snapshot_payload"] ?? {},
      storage_bucket: typeof row["storage_bucket"] === "string" ? row["storage_bucket"] : null,
      storage_path: typeof row["storage_path"] === "string" ? row["storage_path"] : null,
      updated_at: new Date((row["updated_at"] as string | number | Date) ?? Date.now()).toISOString(),
    };
  }

  async listRooms(projectRef: string, limit = 50): Promise<CrdtRoomRecord[]> {
    await this.getProjectOrThrow(projectRef);
    await this.ensureSchema();
    const bounded = Math.max(1, Math.min(200, Math.trunc(limit)));
    const rows = await this.db`
      SELECT *
      FROM project_crdt_rooms
      WHERE project_ref = ${projectRef}
      ORDER BY updated_at DESC
      LIMIT ${bounded}
    `;
    return (rows as unknown as Array<Record<string, unknown>>).map((r) => this.mapRoomRow(r));
  }

  async getRoomState(
    projectRef: string,
    roomIdRaw: string,
    sinceSeq = 0,
  ): Promise<{
    room: CrdtRoomRecord;
    materialized?: Record<string, unknown>;
    updates: CrdtUpdateRecord[];
  }> {
    await this.getProjectOrThrow(projectRef);
    await this.ensureSchema();
    const roomId = validateRoomId(roomIdRaw);

    const roomRows = await this.db`
      SELECT *
      FROM project_crdt_rooms
      WHERE project_ref = ${projectRef} AND room_id = ${roomId}
      LIMIT 1
    `;
    const roomRow = roomRows[0] as Record<string, unknown> | undefined;
    const room: CrdtRoomRecord = roomRow
      ? this.mapRoomRow(roomRow)
      : {
          project_ref: projectRef,
          room_id: roomId,
          mode: "lww_json",
          latest_seq: 0,
          uncompacted_count: 0,
          snapshot_seq: 0,
          snapshot_payload: {},
          storage_bucket: null,
          storage_path: null,
          updated_at: new Date(this.nowMs()).toISOString(),
        };

    const updateRows = await this.db`
      SELECT *
      FROM project_crdt_updates
      WHERE project_ref = ${projectRef} AND room_id = ${roomId} AND seq > ${Math.max(0, Math.trunc(sinceSeq))}
      ORDER BY seq ASC
    `;

    const updates: CrdtUpdateRecord[] = (updateRows as unknown as Array<Record<string, unknown>>).map((u) => ({
      seq: Number(u["seq"] ?? 0),
      project_ref: String(u["project_ref"]),
      room_id: String(u["room_id"]),
      client_id: String(u["client_id"]),
      clock_ms: Number(u["clock_ms"] ?? 0),
      payload: u["payload"],
      created_at: new Date((u["created_at"] as string | number | Date) ?? Date.now()).toISOString(),
    }));

    let materialized: Record<string, unknown> | undefined;
    if (room.mode === "lww_json") {
      materialized = materializeLwwValues(
        (room.snapshot_payload as Record<string, LwwFieldEntry>) ?? {},
      );
    }

    return {
      room,
      ...(materialized !== undefined ? { materialized } : {}),
      updates,
    };
  }

  async applyUpdate(
    projectRef: string,
    roomIdRaw: string,
    input: {
      mode?: CrdtRoomMode;
      client_id: string;
      clock_ms?: number;
      operations?: Array<{ key: string; value?: unknown; clock_ms?: number; deleted?: boolean }>;
      update_base64?: string;
    },
  ): Promise<{
    room: CrdtRoomRecord;
    seq: number;
    materialized?: Record<string, unknown>;
  }> {
    await this.getProjectOrThrow(projectRef);
    await this.ensureSchema();
    const roomId = validateRoomId(roomIdRaw);
    const clientId = input.client_id?.trim();
    if (!clientId) throw new ValidationError("client_id is required");

    const nowMs = this.nowMs();
    const baseClock = input.clock_ms !== undefined ? Math.trunc(input.clock_ms) : nowMs;
    const requestedMode: CrdtRoomMode = input.mode ?? (input.update_base64 ? "binary_base64" : "lww_json");

    if (requestedMode === "binary_base64" && (!input.update_base64 || !input.update_base64.trim())) {
      throw new ValidationError("binary_base64 room update requires non-empty update_base64");
    }
    if (requestedMode === "lww_json" && (!Array.isArray(input.operations) || input.operations.length === 0)) {
      throw new ValidationError("lww_json room update requires non-empty operations array");
    }

    const existingRows = await this.db`
      SELECT * FROM project_crdt_rooms
      WHERE project_ref = ${projectRef} AND room_id = ${roomId}
      LIMIT 1
    `;
    const existingRow = existingRows[0] as Record<string, unknown> | undefined;
    const mode: CrdtRoomMode = existingRow
      ? (existingRow["mode"] === "binary_base64" ? "binary_base64" : "lww_json")
      : requestedMode;

    if (existingRow && mode !== requestedMode) {
      throw new ValidationError(`CRDT room '${roomId}' is locked to mode '${mode}'`);
    }

    const nextSeq = Number(existingRow?.["latest_seq"] ?? 0) + 1;
    const uncompactedCount = Number(existingRow?.["uncompacted_count"] ?? 0) + 1;
    let nextSnapshot = existingRow?.["snapshot_payload"]
      ?? (mode === "binary_base64" ? { chunks_base64: [] as string[] } : {});

    let updatePayload: unknown;
    if (mode === "lww_json") {
      const ops = (input.operations ?? []).map((op) => ({
        key: op.key,
        value: op.value,
        clock_ms: op.clock_ms !== undefined ? Math.trunc(op.clock_ms) : baseClock,
        client_id: clientId,
        deleted: Boolean(op.deleted),
      }));
      nextSnapshot = mergeLwwState(nextSnapshot, ops);
      updatePayload = ops;
    } else {
      const chunk = String(input.update_base64).trim();
      const prevChunks = Array.isArray((nextSnapshot as Record<string, unknown>)["chunks_base64"])
        ? [...((nextSnapshot as Record<string, unknown>)["chunks_base64"] as string[])]
        : [];
      prevChunks.push(chunk);
      nextSnapshot = { chunks_base64: prevChunks };
      updatePayload = { update_base64: chunk };
    }

    const upserted = await this.db`
      INSERT INTO project_crdt_rooms (
        project_ref, room_id, mode, latest_seq, uncompacted_count, snapshot_seq, snapshot_payload, updated_at
      )
      VALUES (
        ${projectRef}, ${roomId}, ${mode}, ${nextSeq}, ${uncompactedCount}, ${nextSeq},
        ${JSON.stringify(nextSnapshot)}::text::jsonb, NOW()
      )
      ON CONFLICT (project_ref, room_id)
      DO UPDATE SET
        latest_seq = EXCLUDED.latest_seq,
        uncompacted_count = EXCLUDED.uncompacted_count,
        snapshot_seq = EXCLUDED.snapshot_seq,
        snapshot_payload = EXCLUDED.snapshot_payload,
        updated_at = NOW()
      RETURNING *
    `;

    await this.db`
      INSERT INTO project_crdt_updates (project_ref, room_id, seq, client_id, clock_ms, payload)
      VALUES (${projectRef}, ${roomId}, ${nextSeq}, ${clientId}, ${baseClock}, ${JSON.stringify(updatePayload)}::text::jsonb)
    `;

    const room = this.mapRoomRow((upserted[0] as Record<string, unknown>) ?? {});
    const forwardBody = {
      mode,
      client_id: clientId,
      clock_ms: baseClock,
      ...(mode === "lww_json"
        ? { operations: input.operations }
        : { update_base64: input.update_base64 }),
    };
    await this.forwardToGateway(`/api/tenants/${encodeURIComponent(projectRef)}/crdt/rooms/${encodeURIComponent(roomId)}/updates`, forwardBody);
    return {
      room,
      seq: nextSeq,
      ...(mode === "lww_json"
        ? { materialized: materializeLwwValues(nextSnapshot as Record<string, LwwFieldEntry>) }
        : {}),
    };
  }

  private async forwardToGateway(path: string, body: unknown): Promise<void> {
    if (this.deps.gatewayForward) {
      await this.deps.gatewayForward(path, body).catch(() => undefined);
      return;
    }
    const baseUrl = process.env.SUPACLOUD_REALTIME_GATEWAY_URL?.trim();
    const token = process.env.REALTIME_CONTROL_TOKEN?.trim();
    if (!baseUrl || !token) return;
    try {
      await fetch(`${baseUrl.replace(/\/+$/, "")}${path}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${token}`,
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(2_000),
      });
    } catch {
      // Best-effort live fan-out bridge; durable PostgreSQL write already succeeded.
    }
  }

  async compactAndSnapshot(
    projectRef: string,
    roomIdRaw: string,
    options: { save_to_storage?: { bucket: string; path: string }; prune_updates?: boolean } = {},
  ): Promise<{ room: CrdtRoomRecord; pruned_updates: number; storage?: { bucket: string; path: string; uploaded: boolean } }> {
    await this.getProjectOrThrow(projectRef);
    await this.ensureSchema();
    const roomId = validateRoomId(roomIdRaw);

    const rows = await this.db`
      SELECT * FROM project_crdt_rooms
      WHERE project_ref = ${projectRef} AND room_id = ${roomId}
      LIMIT 1
    `;
    const row = rows[0] as Record<string, unknown> | undefined;
    if (!row) throw new NotFoundError("CRDT room", roomId);

    const room = this.mapRoomRow(row);
    let storageRes: { bucket: string; path: string; uploaded: boolean } | undefined;
    let bucket = room.storage_bucket;
    let objPath = room.storage_path;

    if (options.save_to_storage) {
      const target = sanitizeStorageTarget(options.save_to_storage.bucket, options.save_to_storage.path);
      const encoded = Buffer.from(
        JSON.stringify({
          project_ref: projectRef,
          room_id: roomId,
          mode: room.mode,
          snapshot_seq: room.latest_seq,
          snapshot_payload: room.snapshot_payload,
        }),
        "utf8",
      );
      const ok = this.deps.uploadStorage
        ? await this.deps.uploadStorage(projectRef, target.bucket, target.path, new Uint8Array(encoded), "application/json")
        : await StorageService.uploadFile(projectRef, target.bucket, target.path, encoded, "application/json");
      bucket = target.bucket;
      objPath = target.path;
      storageRes = { bucket: target.bucket, path: target.path, uploaded: ok };
    }

    let pruned = 0;
    if (options.prune_updates !== false && room.latest_seq > 0) {
      const deleted = (await this.db`
        DELETE FROM project_crdt_updates
        WHERE project_ref = ${projectRef} AND room_id = ${roomId} AND seq < ${room.latest_seq}
        RETURNING seq
      `) as unknown as Array<Record<string, unknown>>;
      pruned = deleted.length;
    }

    const updatedRows = await this.db`
      UPDATE project_crdt_rooms
      SET
        snapshot_seq = latest_seq,
        uncompacted_count = 0,
        storage_bucket = ${bucket},
        storage_path = ${objPath},
        updated_at = NOW()
      WHERE project_ref = ${projectRef} AND room_id = ${roomId}
      RETURNING *
    `;

    return {
      room: this.mapRoomRow((updatedRows[0] as Record<string, unknown>) ?? row),
      pruned_updates: pruned,
      ...(storageRes ? { storage: storageRes } : {}),
    };
  }

  async compactDueRooms(minUncompacted = 25, limit = 20): Promise<{ rooms_compacted: number }> {
    try {
      await this.ensureSchema();
      const bounded = Math.max(1, Math.min(100, Math.trunc(limit)));
      const rows = await this.db`
        SELECT project_ref, room_id
        FROM project_crdt_rooms
        WHERE uncompacted_count >= ${Math.max(1, Math.trunc(minUncompacted))}
        ORDER BY uncompacted_count DESC
        LIMIT ${bounded}
      `;
      let compacted = 0;
      for (const row of rows as unknown as Array<Record<string, unknown>>) {
        try {
          await this.compactAndSnapshot(String(row["project_ref"]), String(row["room_id"]));
          compacted += 1;
        } catch {
          // continue others
        }
      }
      return { rooms_compacted: compacted };
    } catch {
      return { rooms_compacted: 0 };
    }
  }

  async deleteRoom(projectRef: string, roomIdRaw: string): Promise<{ deleted: boolean; room_id: string }> {
    await this.getProjectOrThrow(projectRef);
    await this.ensureSchema();
    const roomId = validateRoomId(roomIdRaw);
    await this.db`
      DELETE FROM project_crdt_updates
      WHERE project_ref = ${projectRef} AND room_id = ${roomId}
    `;
    const rows = await this.db`
      DELETE FROM project_crdt_rooms
      WHERE project_ref = ${projectRef} AND room_id = ${roomId}
      RETURNING room_id
    `;
    if (rows.length === 0) throw new NotFoundError("CRDT room", roomId);
    return { deleted: true, room_id: roomId };
  }
}

export const realtimeCrdtService = new RealtimeCrdtService();
