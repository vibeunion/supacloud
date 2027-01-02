import { resolveFetchTransport, throwIfAborted } from "./runtime-compat.js";
import { SupaCloudApiError } from "./api-error.js";
import type { FetchTransport } from "./bounded-rpc-fetch.js";

export interface SupaCloudCrdtClientOptions {
  managementApiUrl: string;
  projectRef: string;
  getAccessToken?: () => Promise<string | null> | string | null;
  capabilityToken?: string;
  transport?: FetchTransport;
}

export interface SupaCloudCrdtRequestOptions {
  signal?: AbortSignal;
  transport?: FetchTransport;
}

export class SupaCloudCrdtClient {
  private readonly baseUrl: string;

  constructor(private readonly options: SupaCloudCrdtClientOptions) {
    this.baseUrl = options.managementApiUrl.replace(/\/+$/, "");
  }

  private async request<T>(
    subpath: string,
    method: "GET" | "POST" | "DELETE",
    body?: unknown,
    requestOptions?: SupaCloudCrdtRequestOptions,
  ): Promise<T> {
    const signal = requestOptions?.signal;
    throwIfAborted(signal);
    const transport = resolveFetchTransport(requestOptions?.transport ?? this.options.transport);

    const headers: Record<string, string> = {};
    if (this.options.capabilityToken) {
      headers["x-supacloud-capability"] = this.options.capabilityToken;
    } else if (this.options.getAccessToken) {
      const token = await this.options.getAccessToken();
      if (!token) throw new Error("No SupaCloud management API access token available.");
      headers["authorization"] = `Bearer ${token}`;
    } else {
      throw new Error("SupaCloudCrdtClient requires getAccessToken or capabilityToken");
    }
    if (body !== undefined) headers["content-type"] = "application/json";

    const url = `${this.baseUrl}/v1/projects/${encodeURIComponent(this.options.projectRef)}/crdt${subpath}`;
    const response = await transport(url, {
      method,
      headers,
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      ...(signal ? { signal } : {}),
    });

    const text = await response.text().catch(() => "");
    let parsed: unknown = text;
    try {
      parsed = text ? JSON.parse(text) : undefined;
    } catch {
      // ignore
    }

    if (!response.ok) {
      const rec = parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : {};
      throw new SupaCloudApiError(
        typeof rec.message === "string" ? rec.message : `SupaCloud CRDT request failed (${response.status})`,
        response.status,
        parsed,
      );
    }
    return parsed as T;
  }

  listRooms(query?: { limit?: number }, options?: SupaCloudCrdtRequestOptions): Promise<{ project_ref: string; rooms: unknown[] }> {
    const qs = query?.limit !== undefined ? `?limit=${encodeURIComponent(String(query.limit))}` : "";
    return this.request(`/rooms${qs}`, "GET", undefined, options);
  }

  getRoom(
    roomId: string,
    query?: { since_seq?: number },
    options?: SupaCloudCrdtRequestOptions,
  ): Promise<Record<string, unknown>> {
    const qs = query?.since_seq !== undefined ? `?since_seq=${encodeURIComponent(String(query.since_seq))}` : "";
    return this.request(`/rooms/${encodeURIComponent(roomId)}${qs}`, "GET", undefined, options);
  }

  applyUpdate(
    roomId: string,
    input: {
      mode?: "lww_json" | "binary_base64";
      client_id: string;
      clock_ms?: number;
      operations?: Array<{ key: string; value?: unknown; clock_ms?: number; deleted?: boolean }>;
      update_base64?: string;
    },
    options?: SupaCloudCrdtRequestOptions,
  ): Promise<Record<string, unknown>> {
    return this.request(`/rooms/${encodeURIComponent(roomId)}/updates`, "POST", input, options);
  }

  snapshot(
    roomId: string,
    input?: { save_to_storage?: { bucket: string; path: string }; prune_updates?: boolean },
    options?: SupaCloudCrdtRequestOptions,
  ): Promise<Record<string, unknown>> {
    return this.request(`/rooms/${encodeURIComponent(roomId)}/snapshot`, "POST", input ?? {}, options);
  }

  deleteRoom(roomId: string, options?: SupaCloudCrdtRequestOptions): Promise<Record<string, unknown>> {
    return this.request(`/rooms/${encodeURIComponent(roomId)}`, "DELETE", undefined, options);
  }

  /**
   * Connects a CRDT room to a Realtime channel for live awareness + incremental updates
   * while reusing this client's durable HTTP persistence endpoints.
   */
  connectRoom(
    roomId: string,
    options: SupaCloudCrdtRoomConnectionOptions,
  ): SupaCloudCrdtRoomConnection {
    const clientId =
      options.clientId ??
      (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
        ? crypto.randomUUID()
        : `crdt_${Math.random().toString(36).slice(2, 10)}`);
    const awareness = options.awareness ?? new SupaCloudCrdtAwareness(clientId);
    const channel = options.channel;
    const unsubs: Array<() => void> = [];
    const updateListeners = new Set<(payload: SupaCloudCrdtRoomUpdateEvent) => void>();

    if (typeof channel.on === "function") {
      channel.on("broadcast", { event: "crdt_update" }, (msg) => {
        const raw = msg.payload;
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
        const rec = raw as Record<string, unknown>;
        if (rec.client_id === clientId) return;
        const event: SupaCloudCrdtRoomUpdateEvent = {
          roomId,
          clientId: typeof rec.client_id === "string" ? rec.client_id : "",
          ...(typeof rec.mode === "string" ? { mode: rec.mode as "lww_json" | "binary_base64" } : {}),
          ...(Array.isArray(rec.operations)
            ? { operations: rec.operations as SupaCloudCrdtOperation[] }
            : {}),
          ...(typeof rec.update_base64 === "string" ? { update_base64: rec.update_base64 } : {}),
          ...(typeof rec.seq === "number" ? { seq: rec.seq } : {}),
        };
        for (const listener of updateListeners) {
          listener(event);
        }
      });
      channel.on("broadcast", { event: "crdt_awareness" }, (msg) => {
        const raw = msg.payload;
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
        const rec = raw as Record<string, unknown>;
        if (typeof rec.client_id !== "string" || rec.client_id === clientId) return;
        const clock = typeof rec.clock === "number" ? rec.clock : Date.now();
        const state =
          rec.state === null
            ? null
            : rec.state && typeof rec.state === "object" && !Array.isArray(rec.state)
              ? (rec.state as Record<string, unknown>)
              : null;
        awareness.applyRemoteUpdate({ clientId: rec.client_id, clock, state });
      });
    }

    unsubs.push(
      awareness.onLocalChange((update) => {
        void channel.send({
          type: "broadcast",
          event: "crdt_awareness",
          payload: {
            client_id: update.clientId,
            clock: update.clock,
            state: update.state,
          },
        });
      }),
    );

    return {
      roomId,
      clientId,
      awareness,
      subscribe(onUpdate) {
        updateListeners.add(onUpdate);
        return () => {
          updateListeners.delete(onUpdate);
        };
      },
      async fetchState(sinceSeq?: number, requestOptions?: SupaCloudCrdtRequestOptions) {
        return this.client.getRoom(
          roomId,
          sinceSeq !== undefined ? { since_seq: sinceSeq } : undefined,
          requestOptions,
        );
      },
      async applyUpdate(input, requestOptions) {
        const payload = { ...input, client_id: input.client_id ?? clientId };
        const result = await this.client.applyUpdate(roomId, payload, requestOptions);
        await channel.send({
          type: "broadcast",
          event: "crdt_update",
          payload: {
            ...payload,
            ...(typeof result.seq === "number" ? { seq: result.seq } : {}),
          },
        });
        return result;
      },
      async snapshot(input, requestOptions) {
        return this.client.snapshot(roomId, input, requestOptions);
      },
      async close() {
        for (const unsub of unsubs.splice(0)) {
          unsub();
        }
        updateListeners.clear();
        awareness.setLocalState(null);
      },
      client: this,
    };
  }
}

export interface SupaCloudCrdtOperation {
  key: string;
  value?: unknown;
  clock_ms?: number;
  deleted?: boolean;
}

export interface SupaCloudCrdtAwarenessUpdate {
  clientId: string;
  clock: number;
  state: Record<string, unknown> | null;
}

export interface SupaCloudCrdtRoomUpdateEvent {
  roomId: string;
  clientId: string;
  mode?: "lww_json" | "binary_base64";
  operations?: SupaCloudCrdtOperation[];
  update_base64?: string;
  seq?: number;
}

export interface SupaCloudCrdtRealtimeChannelLike {
  on(
    type: "broadcast",
    filter: { event: string },
    callback: (payload: { type: "broadcast"; event: string; payload: unknown }) => void,
  ): unknown;
  send(args: { type: "broadcast"; event: string; payload: unknown }): Promise<unknown> | unknown;
}

export interface SupaCloudCrdtRoomConnectionOptions {
  channel: SupaCloudCrdtRealtimeChannelLike;
  clientId?: string;
  awareness?: SupaCloudCrdtAwareness;
}

export interface SupaCloudCrdtRoomConnection {
  readonly roomId: string;
  readonly clientId: string;
  readonly awareness: SupaCloudCrdtAwareness;
  readonly client: SupaCloudCrdtClient;
  subscribe(onUpdate: (event: SupaCloudCrdtRoomUpdateEvent) => void): () => void;
  fetchState(sinceSeq?: number, requestOptions?: SupaCloudCrdtRequestOptions): Promise<Record<string, unknown>>;
  applyUpdate(
    input: {
      mode?: "lww_json" | "binary_base64";
      client_id?: string;
      clock_ms?: number;
      operations?: SupaCloudCrdtOperation[];
      update_base64?: string;
    },
    requestOptions?: SupaCloudCrdtRequestOptions,
  ): Promise<Record<string, unknown>>;
  snapshot(
    input?: { save_to_storage?: { bucket: string; path: string }; prune_updates?: boolean },
    requestOptions?: SupaCloudCrdtRequestOptions,
  ): Promise<Record<string, unknown>>;
  close(): Promise<void>;
}

/**
 * Lightweight Lamport-clocked CRDT awareness state container for cursors, selections,
 * and active collaborators inside a SupaCloud CRDT room.
 */
export class SupaCloudCrdtAwareness {
  readonly clientId: string;
  private localClock = 0;
  private readonly peers = new Map<string, { clock: number; state: Record<string, unknown> }>();
  private readonly changeListeners = new Set<(states: Map<string, Record<string, unknown>>) => void>();
  private readonly localListeners = new Set<(update: SupaCloudCrdtAwarenessUpdate) => void>();

  constructor(clientId: string) {
    this.clientId = clientId;
  }

  setLocalState(state: Record<string, unknown> | null): SupaCloudCrdtAwarenessUpdate {
    this.localClock += 1;
    const update: SupaCloudCrdtAwarenessUpdate = {
      clientId: this.clientId,
      clock: this.localClock,
      state: state ? { ...state } : null,
    };
    if (update.state === null) {
      this.peers.delete(this.clientId);
    } else {
      this.peers.set(this.clientId, { clock: update.clock, state: update.state });
    }
    for (const listener of this.localListeners) {
      listener(update);
    }
    this.emitChange();
    return update;
  }

  getLocalState(): Record<string, unknown> | null {
    const entry = this.peers.get(this.clientId);
    return entry ? { ...entry.state } : null;
  }

  getStates(): Map<string, Record<string, unknown>> {
    const out = new Map<string, Record<string, unknown>>();
    for (const [id, entry] of this.peers) {
      out.set(id, { ...entry.state });
    }
    return out;
  }

  applyRemoteUpdate(update: SupaCloudCrdtAwarenessUpdate): boolean {
    const current = this.peers.get(update.clientId);
    if (current && update.clock <= current.clock) {
      return false;
    }
    if (update.clock > this.localClock) {
      this.localClock = update.clock;
    }
    if (update.state === null) {
      this.peers.delete(update.clientId);
    } else {
      this.peers.set(update.clientId, { clock: update.clock, state: { ...update.state } });
    }
    this.emitChange();
    return true;
  }

  onChange(listener: (states: Map<string, Record<string, unknown>>) => void): () => void {
    this.changeListeners.add(listener);
    return () => {
      this.changeListeners.delete(listener);
    };
  }

  onLocalChange(listener: (update: SupaCloudCrdtAwarenessUpdate) => void): () => void {
    this.localListeners.add(listener);
    return () => {
      this.localListeners.delete(listener);
    };
  }

  private emitChange(): void {
    const snapshot = this.getStates();
    for (const listener of this.changeListeners) {
      listener(snapshot);
    }
  }
}
