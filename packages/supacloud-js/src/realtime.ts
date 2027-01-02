/**
 * Realtime Adapter for SupaCloud.
 *
 * Provides a pluggable RealtimeChannel facade aligned with SupaCloud's native
 * `pgoutput` engine: row-free `table_invalidated` Broadcast ticks, `broadcast`,
 * and `presence`. Legacy `postgres_changes` subscriptions are retired and fail
 * closed at runtime.
 */

export type RealtimeChannelStatus =
  | "CLOSED"
  | "ERRORED"
  | "SUBSCRIBED"
  | "TIMED_OUT";

export type PostgresChangeEvent = "INSERT" | "UPDATE" | "DELETE" | "*";

export interface TableInvalidationTick {
  schema: string;
  table: string;
  op: "INSERT" | "UPDATE" | "DELETE";
  lsn?: string;
  commit_ts_ms?: number;
}

export interface TableInvalidationFilter {
  schema?: string;
  table?: string;
  op?: PostgresChangeEvent;
}

export interface RealtimeBroadcastPayload<T = unknown> {
  type: "broadcast";
  event: string;
  payload: T;
}

export type RealtimePresenceState<T = Record<string, unknown>> = Record<
  string,
  Array<{ presence_ref: string } & T>
>;

export interface RealtimePresenceJoinPayload<T = Record<string, unknown>> {
  key: string;
  currentPresences: Array<{ presence_ref: string } & T>;
  newPresences: Array<{ presence_ref: string } & T>;
}

export interface RealtimePresenceLeavePayload<T = Record<string, unknown>> {
  key: string;
  currentPresences: Array<{ presence_ref: string } & T>;
  leftPresences: Array<{ presence_ref: string } & T>;
}

export type RealtimeCallbackResponse = "ok" | "timed out" | "error";

export interface RealtimeChannelConfig {
  broadcast?: {
    self?: boolean;
    ack?: boolean;
  };
  presence?: {
    key?: string;
  };
}

export interface RealtimeTransportMessage {
  topic: string;
  event: string;
  payload: Record<string, unknown>;
  ref?: string | null;
}

export interface RealtimeTransport {
  readonly requiresJoinHandshake?: boolean;
  connect?(): Promise<void> | void;
  disconnect?(): Promise<void> | void;
  send(message: RealtimeTransportMessage): Promise<void> | void;
  subscribe(
    topic: string,
    onMessage: (message: RealtimeTransportMessage) => void,
  ): () => void;
  isConnected?(): boolean;
}

export interface RealtimeWebSocketLike {
  readonly readyState: number;
  onopen: ((ev: Event) => unknown) | null;
  onmessage: ((ev: MessageEvent) => unknown) | null;
  onerror: ((ev: Event) => unknown) | null;
  onclose: ((ev: CloseEvent) => unknown) | null;
  send(data: string | ArrayBufferLike | Blob | ArrayBufferView): void;
  close(code?: number, reason?: string): void;
}

export type RealtimeWebSocketConstructor = new (
  url: string | URL,
  protocols?: string | string[],
) => RealtimeWebSocketLike;

export interface WebSocketRealtimeTransportOptions {
  url: string;
  apikey?: string;
  headers?: Record<string, string>;
  params?: Record<string, unknown>;
  getAccessToken?: () => Promise<string | null> | string | null;
  WebSocketImpl?: RealtimeWebSocketConstructor;
  heartbeatIntervalMs?: number;
}

function toRealtimeWebSocketUrl(
  baseUrl: string,
  apikey?: string,
  params?: Record<string, unknown>,
): string {
  const trimmed = baseUrl.trim().replace(/\/+$/, "");
  const wsBase = trimmed
    .replace(/^https:\/\//i, "wss://")
    .replace(/^http:\/\//i, "ws://");
  const full = wsBase.includes("/realtime/v1/websocket")
    ? wsBase
    : `${wsBase}/realtime/v1/websocket`;
  const urlObj = new URL(full);
  if (apikey && !urlObj.searchParams.has("apikey")) {
    urlObj.searchParams.set("apikey", apikey);
  }
  if (!urlObj.searchParams.has("vsn")) {
    urlObj.searchParams.set("vsn", "1.0.0");
  }
  if (params) {
    for (const [k, v] of Object.entries(params)) {
      if (v !== undefined && v !== null && !urlObj.searchParams.has(k)) {
        urlObj.searchParams.set(k, String(v));
      }
    }
  }
  return urlObj.toString();
}

/**
 * Lazy Phoenix v1 WebSocket transport targeting `/realtime/v1/websocket`
 * (pure-Rust `pgoutput` engine: Broadcast, row-free `table_invalidated`, Presence, CRDT).
 */
export class WebSocketRealtimeTransport implements RealtimeTransport {
  readonly requiresJoinHandshake = true;
  public readonly subscribers = new Map<string, Set<(msg: RealtimeTransportMessage) => void>>();
  public socket: RealtimeWebSocketLike | null = null;
  public connectPromise: Promise<void> | null = null;
  public heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  public refSeq = 0;
  public readonly pendingFrames: string[] = [];
  public readonly options: WebSocketRealtimeTransportOptions;

  constructor(options: WebSocketRealtimeTransportOptions) {
    this.options = options;
  }

  getAccessToken(): Promise<string | null> | string | null {
    return this.options.getAccessToken ? this.options.getAccessToken() : null;
  }

  isConnected(): boolean {
    return this.socket !== null && this.socket.readyState === 1;
  }

  nextRef(): string {
    this.refSeq += 1;
    return String(this.refSeq);
  }

  connect(): Promise<void> {
    if (this.isConnected()) return Promise.resolve();
    if (this.connectPromise) return this.connectPromise;

    const WsCtor =
      this.options.WebSocketImpl ??
      (typeof globalThis.WebSocket === "function"
        ? (globalThis.WebSocket as unknown as RealtimeWebSocketConstructor)
        : undefined);
    if (!WsCtor) {
      return Promise.reject(new Error("WebSocket implementation is not available in this runtime."));
    }

    const wsUrl = toRealtimeWebSocketUrl(
      this.options.url,
      this.options.apikey,
      this.options.params,
    );

    this.connectPromise = new Promise<void>((resolve, reject) => {
      let settled = false;
      const ws = new WsCtor(wsUrl);
      this.socket = ws;

      ws.onopen = () => {
        if (!settled) {
          settled = true;
          this.connectPromise = null;
          this.startHeartbeat();
          this.flushPendingFrames();
          resolve();
        }
      };
      ws.onmessage = (ev) => {
        this.handleRawData(ev.data);
      };
      ws.onerror = () => {
        const err = new Error(`Realtime WebSocket error (${wsUrl})`);
        if (!settled) {
          settled = true;
          this.connectPromise = null;
          this.socket = null;
          reject(err);
        }
      };
      ws.onclose = () => {
        this.stopHeartbeat();
        this.socket = null;
        if (!settled) {
          settled = true;
          this.connectPromise = null;
          reject(new Error(`Realtime WebSocket closed before open (${wsUrl})`));
        }
      };
    });

    return this.connectPromise;
  }

  disconnect(): void {
    this.stopHeartbeat();
    this.pendingFrames.length = 0;
    const sock = this.socket;
    this.socket = null;
    this.connectPromise = null;
    if (sock) {
      try {
        sock.close(1000, "client_disconnect");
      } catch {
        // ignore close race
      }
    }
  }

  async send(message: RealtimeTransportMessage): Promise<void> {
    if (!this.isConnected()) {
      await this.connect();
    }
    const frame = JSON.stringify({
      topic: message.topic,
      event: message.event,
      payload: message.payload,
      ref: message.ref ?? this.nextRef(),
    });
    if (this.isConnected() && this.socket) {
      this.socket.send(frame);
      return;
    }
    if (this.pendingFrames.length < 256) {
      this.pendingFrames.push(frame);
    }
  }

  subscribe(
    topic: string,
    onMessage: (message: RealtimeTransportMessage) => void,
  ): () => void {
    let set = this.subscribers.get(topic);
    if (!set) {
      set = new Set();
      this.subscribers.set(topic, set);
    }
    set.add(onMessage);
    return () => {
      const current = this.subscribers.get(topic);
      if (!current) return;
      current.delete(onMessage);
      if (current.size === 0) {
        this.subscribers.delete(topic);
      }
    };
  }

  private startHeartbeat(): void {
    this.stopHeartbeat();
    const intervalMs = this.options.heartbeatIntervalMs ?? 30_000;
    if (intervalMs <= 0) return;
    this.heartbeatTimer = setInterval(() => {
      if (!this.isConnected() || !this.socket) return;
      try {
        this.socket.send(
          JSON.stringify({
            topic: "phoenix",
            event: "heartbeat",
            payload: {},
            ref: this.nextRef(),
          }),
        );
      } catch {
        // handled by close/error
      }
    }, intervalMs);
    if (typeof this.heartbeatTimer === "object" && this.heartbeatTimer && "unref" in this.heartbeatTimer) {
      (this.heartbeatTimer as { unref(): void }).unref();
    }
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer !== null) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  private flushPendingFrames(): void {
    if (!this.isConnected() || !this.socket || this.pendingFrames.length === 0) return;
    const queued = this.pendingFrames.splice(0);
    for (const frame of queued) {
      try {
        this.socket.send(frame);
      } catch {
        break;
      }
    }
  }

  private handleRawData(data: unknown): void {
    const text = typeof data === "string" ? data : "";
    if (!text) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return;
    }
    let msg: RealtimeTransportMessage | null = null;
    if (Array.isArray(parsed) && parsed.length >= 5) {
      const [, ref, topic, event, payload] = parsed as [unknown, unknown, unknown, unknown, unknown];
      if (typeof topic === "string" && typeof event === "string") {
        msg = {
          topic,
          event,
          payload:
            payload && typeof payload === "object" && !Array.isArray(payload)
              ? (payload as Record<string, unknown>)
              : {},
          ref: typeof ref === "string" ? ref : null,
        };
      }
    } else if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const rec = parsed as Record<string, unknown>;
      if (typeof rec.topic === "string" && typeof rec.event === "string") {
        msg = {
          topic: rec.topic,
          event: rec.event,
          payload:
            rec.payload && typeof rec.payload === "object" && !Array.isArray(rec.payload)
              ? (rec.payload as Record<string, unknown>)
              : {},
          ref: typeof rec.ref === "string" ? rec.ref : null,
        };
      }
    }
    if (!msg) return;
    const targets = this.subscribers.get(msg.topic);
    if (!targets) return;
    for (const cb of targets) {
      try {
        cb(msg);
      } catch {
        // isolate subscriber errors
      }
    }
  }
}

/**
 * In-memory transport for testing, embedded runtimes, and local event dispatch.
 */
export class MemoryRealtimeTransport implements RealtimeTransport {
  public subscribers = new Map<string, Set<(msg: RealtimeTransportMessage) => void>>();
  public connected = true;

  connect(): void {
    this.connected = true;
  }

  disconnect(): void {
    this.connected = false;
  }

  isConnected(): boolean {
    return this.connected;
  }

  send(message: RealtimeTransportMessage): void {
    if (!this.connected) return;
    const targets = this.subscribers.get(message.topic);
    if (!targets) return;
    for (const callback of targets) {
      try {
        callback(message);
      } catch {
        // preserve other subscribers
      }
    }
  }

  subscribe(
    topic: string,
    onMessage: (message: RealtimeTransportMessage) => void,
  ): () => void {
    let set = this.subscribers.get(topic);
    if (!set) {
      set = new Set();
      this.subscribers.set(topic, set);
    }
    set.add(onMessage);

    return () => {
      const current = this.subscribers.get(topic);
      if (current) {
        current.delete(onMessage);
        if (current.size === 0) {
          this.subscribers.delete(topic);
        }
      }
    };
  }

  clear(): void {
    this.subscribers.clear();
  }
}

/**
 * A standard-compliant RealtimeChannel adapter aligned with native `pgoutput`.
 */
export class SupaCloudRealtimeChannel {
  readonly topic: string;
  public readonly config: RealtimeChannelConfig;
  public readonly transport: RealtimeTransport;
  public channelStatus: RealtimeChannelStatus = "CLOSED";

  public statusCallbacks: Array<(status: RealtimeChannelStatus, err?: Error) => void> = [];
  public broadcastCallbacks: Array<{
    event: string;
    callback: (payload: RealtimeBroadcastPayload) => void;
  }> = [];
  public presenceCallbacks: Array<{
    event: "sync" | "join" | "leave";
    callback: (payload: unknown) => void;
  }> = [];

  public presences: RealtimePresenceState = {};
  public presenceKey: string;
  public localPresenceRef: string;
  public transportUnsubscribe: (() => void) | null = null;
  public subscriptionTimer: ReturnType<typeof setTimeout> | null = null;
  public pendingJoinRef: string | null = null;
  public joinRefSeq = 0;

  constructor(
    topic: string,
    transport: RealtimeTransport,
    config: RealtimeChannelConfig = {},
  ) {
    this.topic = topic;
    this.transport = transport;
    this.config = config;
    this.presenceKey =
      config.presence?.key ??
      (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
        ? crypto.randomUUID()
        : `sub_${Math.random().toString(36).substring(2, 10)}`);
    this.localPresenceRef =
      typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
        ? crypto.randomUUID()
        : `ref_${Math.random().toString(36).substring(2, 10)}`;
  }

  get state(): RealtimeChannelStatus {
    return this.channelStatus;
  }

  /**
   * Register a filtered listener for row-free `table_invalidated` Broadcast ticks.
   */
  onTableInvalidated(
    filter: TableInvalidationFilter,
    callback: (tick: TableInvalidationTick) => void,
  ): this {
    return this.on("broadcast", { event: "table_invalidated" }, (envelope) => {
      const candidate = envelope.payload;
      if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) return;
      const raw = candidate as Record<string, unknown>;
      const schema = raw.schema;
      const table = raw.table;
      const op = raw.op;
      if (typeof schema !== "string" || typeof table !== "string" || typeof op !== "string") return;
      const upperOp = op.toUpperCase();
      if (upperOp !== "INSERT" && upperOp !== "UPDATE" && upperOp !== "DELETE") return;
      if (filter.schema && filter.schema !== "*" && filter.schema.toLowerCase() !== schema.toLowerCase()) {
        return;
      }
      if (filter.table && filter.table !== "*" && filter.table.toLowerCase() !== table.toLowerCase()) {
        return;
      }
      if (filter.op && filter.op !== "*" && filter.op.toUpperCase() !== upperOp) {
        return;
      }
      callback({
        schema,
        table,
        op: upperOp,
        ...(typeof raw.lsn === "string" ? { lsn: raw.lsn } : {}),
        ...(typeof raw.commit_ts_ms === "number" ? { commit_ts_ms: raw.commit_ts_ms } : {}),
      });
    });
  }

  /**
   * Register an event listener for broadcast or presence.
   * Calling with `"postgres_changes"` fails closed because `postgres_changes` is retired.
   */
  on(
    type: "broadcast",
    filter: { event: string },
    callback: (payload: RealtimeBroadcastPayload) => void,
  ): this;
  on(
    type: "presence",
    filter: { event: "sync" | "join" | "leave" },
    callback: (payload: unknown) => void,
  ): this;
  on(
    type: string,
    filter: { event?: string },
    callback: (payload: never) => void,
  ): this {
    if (type === "postgres_changes") {
      throw new Error(
        "postgres_changes has been retired in SupaCloud Realtime; subscribe to broadcast event 'table_invalidated' or Shapes (/realtime/v1/shapes) instead.",
      );
    } else if (type === "broadcast") {
      const evt = String(filter.event ?? "*");
      this.broadcastCallbacks.push({
        event: evt,
        callback: callback as (payload: RealtimeBroadcastPayload) => void,
      });
    } else if (type === "presence") {
      const evt = (filter.event as "sync" | "join" | "leave") ?? "sync";
      this.presenceCallbacks.push({
        event: evt,
        callback: callback as (payload: unknown) => void,
      });
    }
    return this;
  }

  /**
   * Subscribe to the channel.
   */
  subscribe(
    callback?: (status: RealtimeChannelStatus, err?: Error) => void,
    timeoutMs: number = 10000,
  ): this {
    if (callback) {
      this.statusCallbacks.push(callback);
    }

    if (this.channelStatus === "SUBSCRIBED") {
      if (callback) callback("SUBSCRIBED");
      return this;
    }

    // Attach timeout guard
    if (timeoutMs > 0) {
      this.subscriptionTimer = setTimeout(() => {
        if (this.channelStatus !== "SUBSCRIBED" && this.channelStatus !== "CLOSED") {
          this.pendingJoinRef = null;
          this.emitStatus("TIMED_OUT", new Error(`Subscription timed out after ${timeoutMs}ms`));
        }
      }, timeoutMs);
    }

    // Subscribe to messages on transport before sending phx_join so replies cannot race
    if (!this.transportUnsubscribe) {
      this.transportUnsubscribe = this.transport.subscribe(this.topic, (message) => {
        this.handleIncomingMessage(message);
      });
    }

    if (this.transport.requiresJoinHandshake) {
      this.joinRefSeq += 1;
      const joinRef = `join_${this.joinRefSeq}`;
      this.pendingJoinRef = joinRef;
      const wsTransport = this.transport as WebSocketRealtimeTransport;
      const connectPromise = this.transport.connect
        ? Promise.resolve(this.transport.connect())
        : Promise.resolve();
      void connectPromise
        .then(async () => {
          if (this.pendingJoinRef !== joinRef) return;
          const accessToken =
            typeof wsTransport.getAccessToken === "function"
              ? await wsTransport.getAccessToken()
              : null;
          if (this.pendingJoinRef !== joinRef) return;
          await this.transport.send({
            topic: this.topic,
            event: "phx_join",
            payload: {
              config: {
                broadcast: {
                  self: this.config.broadcast?.self ?? false,
                  ack: this.config.broadcast?.ack ?? false,
                },
                presence: {
                  key: this.config.presence?.key ?? "",
                },
              },
              ...(accessToken ? { access_token: accessToken } : {}),
            },
            ref: joinRef,
          });
        })
        .catch((err) => {
          if (this.pendingJoinRef === joinRef) {
            this.pendingJoinRef = null;
            if (this.subscriptionTimer) {
              clearTimeout(this.subscriptionTimer);
              this.subscriptionTimer = null;
            }
            this.emitStatus("ERRORED", err instanceof Error ? err : new Error(String(err)));
          }
        });
      return this;
    }

    if (this.transport.connect) {
      void Promise.resolve(this.transport.connect()).catch((err) => {
        this.emitStatus("ERRORED", err instanceof Error ? err : new Error(String(err)));
      });
    }

    // Immediate sync SUBSCRIBED for MemoryRealtimeTransport and non-handshake adapters
    if (this.subscriptionTimer) {
      clearTimeout(this.subscriptionTimer);
      this.subscriptionTimer = null;
    }
    this.emitStatus("SUBSCRIBED");

    return this;
  }

  /**
   * Unsubscribe and cleanup all handlers.
   */
  async unsubscribe(): Promise<RealtimeCallbackResponse> {
    if (this.subscriptionTimer) {
      clearTimeout(this.subscriptionTimer);
      this.subscriptionTimer = null;
    }
    this.pendingJoinRef = null;

    if (this.transport.requiresJoinHandshake && this.channelStatus === "SUBSCRIBED") {
      try {
        await this.transport.send({
          topic: this.topic,
          event: "phx_leave",
          payload: {},
        });
      } catch {
        // ignore close race
      }
    }

    if (this.transportUnsubscribe) {
      this.transportUnsubscribe();
      this.transportUnsubscribe = null;
    }

    // Untrack local presence
    await this.untrack();

    this.emitStatus("CLOSED");
    return "ok";
  }

  /**
   * Broadcast a payload to all clients subscribed to this channel.
   */
  async send(args: {
    type: "broadcast";
    event: string;
    payload: unknown;
  }): Promise<RealtimeCallbackResponse> {
    if (this.channelStatus === "CLOSED") {
      return "error";
    }

    const message: RealtimeTransportMessage = {
      topic: this.topic,
      event: "broadcast",
      payload: {
        type: "broadcast",
        event: args.event,
        payload: args.payload,
        __sender: this.localPresenceRef,
      },
    };

    try {
      await this.transport.send(message);
      return "ok";
    } catch {
      return "error";
    }
  }

  /**
   * Track state on this channel for Presence.
   */
  async track(payload: Record<string, unknown>): Promise<RealtimeCallbackResponse> {
    if (this.channelStatus === "CLOSED") return "error";

    const entry = {
      presence_ref: this.localPresenceRef,
      ...payload,
    };

    const message: RealtimeTransportMessage = {
      topic: this.topic,
      event: "presence_join",
      payload: {
        key: this.presenceKey,
        current: [entry],
      },
    };

    try {
      await this.transport.send(message);

      // Apply locally
      const prev = this.presences[this.presenceKey] ?? [];
      const updated = [
        ...prev.filter((p) => p.presence_ref !== this.localPresenceRef),
        entry,
      ];
      this.presences[this.presenceKey] = updated;

      this.dispatchPresence("join", {
        key: this.presenceKey,
        currentPresences: updated,
        newPresences: [entry],
      });
      this.dispatchPresence("sync", this.presences);

      return "ok";
    } catch {
      return "error";
    }
  }

  /**
   * Stop tracking presence on this channel.
   */
  async untrack(): Promise<RealtimeCallbackResponse> {
    const prev = this.presences[this.presenceKey];
    if (!prev || prev.length === 0) return "ok";

    const left = prev.filter((p) => p.presence_ref === this.localPresenceRef);
    if (left.length === 0) return "ok";

    const remaining = prev.filter((p) => p.presence_ref !== this.localPresenceRef);
    if (remaining.length === 0) {
      delete this.presences[this.presenceKey];
    } else {
      this.presences[this.presenceKey] = remaining;
    }

    const message: RealtimeTransportMessage = {
      topic: this.topic,
      event: "presence_leave",
      payload: {
        key: this.presenceKey,
        left,
      },
    };

    try {
      await this.transport.send(message);
    } catch {
      // ignore send error on unregister
    }

    this.dispatchPresence("leave", {
      key: this.presenceKey,
      currentPresences: remaining,
      leftPresences: left,
    });
    this.dispatchPresence("sync", this.presences);

    return "ok";
  }

  /**
   * Get the current presence state.
   */
  presenceState<T = Record<string, unknown>>(): RealtimePresenceState<T> {
    return this.presences as RealtimePresenceState<T>;
  }

  public emitStatus(status: RealtimeChannelStatus, err?: Error): void {
    this.channelStatus = status;
    for (const cb of this.statusCallbacks) {
      try {
        cb(status, err);
      } catch {
        // preserve other listeners
      }
    }
  }

  public handleIncomingMessage(message: RealtimeTransportMessage): void {
    const { event, payload, ref } = message;

    if (event === "phx_reply" && ref && this.pendingJoinRef && ref === this.pendingJoinRef) {
      this.pendingJoinRef = null;
      if (this.subscriptionTimer) {
        clearTimeout(this.subscriptionTimer);
        this.subscriptionTimer = null;
      }
      const status = typeof payload.status === "string" ? payload.status : "";
      if (status === "ok") {
        this.emitStatus("SUBSCRIBED");
      } else {
        const resp =
          payload.response && typeof payload.response === "object" && !Array.isArray(payload.response)
            ? (payload.response as Record<string, unknown>)
            : {};
        const reason = typeof resp.reason === "string" ? resp.reason : `phx_join rejected (${status || "error"})`;
        this.emitStatus("ERRORED", new Error(reason));
      }
      return;
    }

    if (event === "presence_state") {
      const next: RealtimePresenceState = {};
      for (const [key, entry] of Object.entries(payload)) {
        if (Array.isArray(entry)) {
          next[key] = entry as Array<{ presence_ref: string } & Record<string, unknown>>;
        } else if (entry && typeof entry === "object" && Array.isArray((entry as { metas?: unknown }).metas)) {
          next[key] = (entry as { metas: Array<{ presence_ref: string } & Record<string, unknown>> }).metas;
        }
      }
      this.presences = next;
      this.dispatchPresence("sync", this.presences);
      return;
    }

    if (event === "presence_diff") {
      const joins =
        payload.joins && typeof payload.joins === "object" && !Array.isArray(payload.joins)
          ? (payload.joins as Record<string, { metas?: Array<{ presence_ref: string }> }>)
          : {};
      const leaves =
        payload.leaves && typeof payload.leaves === "object" && !Array.isArray(payload.leaves)
          ? (payload.leaves as Record<string, { metas?: Array<{ presence_ref: string }> }>)
          : {};
      for (const [key, entry] of Object.entries(joins)) {
        const incoming = Array.isArray(entry?.metas) ? entry.metas : [];
        const prev = this.presences[key] ?? [];
        const updated = [
          ...prev.filter((p) => !incoming.some((i) => i.presence_ref === p.presence_ref)),
          ...incoming,
        ];
        this.presences[key] = updated;
        this.dispatchPresence("join", { key, currentPresences: updated, newPresences: incoming });
      }
      for (const [key, entry] of Object.entries(leaves)) {
        const left = Array.isArray(entry?.metas) ? entry.metas : [];
        const prev = this.presences[key] ?? [];
        const remaining = prev.filter((p) => !left.some((l) => l.presence_ref === p.presence_ref));
        if (remaining.length === 0) {
          delete this.presences[key];
        } else {
          this.presences[key] = remaining;
        }
        this.dispatchPresence("leave", { key, currentPresences: remaining, leftPresences: left });
      }
      this.dispatchPresence("sync", this.presences);
      return;
    }

    if (event === "broadcast") {
      const sender = payload.__sender;
      if (sender === this.localPresenceRef && !this.config.broadcast?.self) {
        return; // skip self broadcast if self is disabled
      }
      const bPayload = (payload.payload !== undefined ? payload.payload : payload) as Record<string, unknown>;
      const bEvent = String(payload.event ?? "*");
      this.dispatchBroadcast(bEvent, bPayload);
    } else if (event === "presence_join") {
      const key = String(payload.key ?? "");
      const incoming = (payload.current as Array<{ presence_ref: string }>) ?? [];
      const prev = this.presences[key] ?? [];
      const updated = [
        ...prev.filter((p) => !incoming.some((i) => i.presence_ref === p.presence_ref)),
        ...incoming,
      ];
      this.presences[key] = updated;

      this.dispatchPresence("join", {
        key,
        currentPresences: updated,
        newPresences: incoming,
      });
      this.dispatchPresence("sync", this.presences);
    } else if (event === "presence_leave") {
      const key = String(payload.key ?? "");
      const left = (payload.left as Array<{ presence_ref: string }>) ?? [];
      const prev = this.presences[key] ?? [];
      const remaining = prev.filter((p) => !left.some((l) => l.presence_ref === p.presence_ref));

      if (remaining.length === 0) {
        delete this.presences[key];
      } else {
        this.presences[key] = remaining;
      }

      this.dispatchPresence("leave", {
        key,
        currentPresences: remaining,
        leftPresences: left,
      });
      this.dispatchPresence("sync", this.presences);
    }
  }

  public dispatchBroadcast(event: string, payload: unknown): void {
    for (const listener of this.broadcastCallbacks) {
      if (listener.event === "*" || listener.event === event) {
        try {
          listener.callback({
            type: "broadcast",
            event,
            payload,
          });
        } catch {
          // preserve other listeners
        }
      }
    }
  }

  public dispatchPresence(event: "sync" | "join" | "leave", payload: unknown): void {
    for (const listener of this.presenceCallbacks) {
      if (listener.event === event) {
        try {
          listener.callback(payload);
        } catch {
          // preserve other listeners
        }
      }
    }
  }
}

/**
 * Options to configure a Realtime Adapter instance.
 */
export interface RealtimeAdapterOptions {
  transport?: RealtimeTransport;
  projectRef?: string;
  defaultTimeoutMs?: number;
}

export interface SupaCloudRealtimeAdapter {
  channel(topic: string, config?: RealtimeChannelConfig): SupaCloudRealtimeChannel;
  readonly transport: RealtimeTransport;
}

/**
 * Creates a standard Realtime Adapter factory conforming to supabase-js conventions.
 */
export function createRealtimeAdapter(
  options: RealtimeAdapterOptions = {},
): SupaCloudRealtimeAdapter {
  const transport = options.transport ?? new MemoryRealtimeTransport();

  return {
    channel(topic: string, config?: RealtimeChannelConfig): SupaCloudRealtimeChannel {
      return new SupaCloudRealtimeChannel(topic, transport, config);
    },
    get transport(): RealtimeTransport {
      return transport;
    },
  };
}
