import type { OfflineCommandOutbox } from "@supacloud/query";
import type { RealtimeTransport, RealtimeTransportMessage } from "../realtime.js";
import { decodeUtf8Bytes } from "../runtime-compat.js";
import type { MinimalShapeWebSocket, ShapeWebSocketFactory } from "../sync.js";
import {
  resolveMiniProgramHost,
  type MiniProgramHostLike,
  type MiniProgramNetworkStatusResult,
  type MiniProgramSocketTask,
} from "./types.js";

export interface MiniProgramWebSocketPoolOptions {
  /** Mini-Program host (`wx` / `uni` / `Taro`). Auto-detected from `globalThis` when omitted. */
  host?: MiniProgramHostLike;
  /**
   * Maximum concurrent open `SocketTask` instances allowed by the Mini-Program OS container.
   * WeChat Mini-Programs enforce a hard ceiling of `5` concurrent WebSocket connections.
   * Defaults to `5`.
   */
  maxConcurrentSockets?: number;
  /** Extra headers attached during `wx.connectSocket` handshake (e.g. `x-supacloud-project-ref`). */
  headers?: Record<string, string>;
  /** Connection timeout in milliseconds. Defaults to `15000`. */
  timeoutMs?: number;
}

export interface MiniProgramWebSocketLike {
  readonly CONNECTING: 0;
  readonly OPEN: 1;
  readonly CLOSING: 2;
  readonly CLOSED: 3;
  readonly url: string;
  readonly protocol: string;
  readonly bufferedAmount: number;
  binaryType: "arraybuffer" | "blob";
  readonly readyState: number;
  onopen: ((ev: Event) => unknown) | null;
  onmessage: ((ev: MessageEvent) => unknown) | null;
  onerror: ((ev: Event) => unknown) | null;
  onclose: ((ev: CloseEvent) => unknown) | null;
  send(data: string | ArrayBufferLike | Blob | ArrayBufferView): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: string, listener: EventListener): void;
  removeEventListener(type: string, listener: EventListener): void;
}

export interface MiniProgramWebSocketConstructor {
  new (url: string | URL, protocols?: string | string[]): MiniProgramWebSocketLike;
  readonly CONNECTING: 0;
  readonly OPEN: 1;
  readonly CLOSING: 2;
  readonly CLOSED: 3;
  readonly activeCount: () => number;
}

/**
 * Builds a W3C `WebSocket`-compatible constructor backed by `wx.connectSocket` (`SocketTask`)
 * with WeChat's 5-connection concurrency guard. Ready for `@supabase/supabase-js`
 * (`realtime: { transport: MiniProgramWebSocket }`) and `SupaCloudSyncClient`.
 */
export function createMiniProgramWebSocketConstructor(
  options: MiniProgramWebSocketPoolOptions = {},
): MiniProgramWebSocketConstructor {
  const host = resolveMiniProgramHost(options.host);
  if (typeof host.connectSocket !== "function") {
    throw new Error("Mini-Program host does not implement connectSocket(options)");
  }
  const maxSockets = Math.max(1, Math.trunc(options.maxConcurrentSockets ?? 5));
  const activeTasks = new Set<MiniProgramSocketTask>();

  class MiniProgramWebSocketImpl implements MiniProgramWebSocketLike {
    static readonly CONNECTING = 0 as const;
    static readonly OPEN = 1 as const;
    static readonly CLOSING = 2 as const;
    static readonly CLOSED = 3 as const;

    readonly CONNECTING = 0 as const;
    readonly OPEN = 1 as const;
    readonly CLOSING = 2 as const;
    readonly CLOSED = 3 as const;

    readonly url: string;
    readonly protocol: string;
    readonly bufferedAmount = 0;
    binaryType: "arraybuffer" | "blob" = "arraybuffer";
    private state = 0;
    private readonly task: MiniProgramSocketTask;
    private readonly listeners = new Map<string, Set<EventListener>>();

    onopen: ((ev: Event) => unknown) | null = null;
    onmessage: ((ev: MessageEvent) => unknown) | null = null;
    onerror: ((ev: Event) => unknown) | null = null;
    onclose: ((ev: CloseEvent) => unknown) | null = null;

    constructor(url: string | URL, protocols?: string | string[]) {
      if (activeTasks.size >= maxSockets) {
        throw new Error(
          `Mini-Program WebSocket concurrency limit (${maxSockets}) reached; share a single Realtime transport or close idle sockets before opening a new one.`,
        );
      }
      this.url = typeof url === "string" ? url : url.toString();
      const protoList =
        typeof protocols === "string"
          ? [protocols]
          : Array.isArray(protocols)
            ? protocols.filter((p) => typeof p === "string" && p.length > 0)
            : [];
      this.protocol = protoList[0] ?? "";

      const task = host.connectSocket!({
        url: this.url,
        ...(options.headers ? { header: { ...options.headers } } : {}),
        ...(protoList.length > 0 ? { protocols: protoList } : {}),
        ...(options.timeoutMs !== undefined ? { timeout: options.timeoutMs } : {}),
        multiple: true,
      });
      this.task = task;
      activeTasks.add(task);

      task.onOpen((res) => {
        if (this.state !== 0) return;
        this.state = 1;
        const evt = { type: "open", ...(res?.header ? { header: res.header } : {}) } as unknown as Event;
        this.onopen?.(evt);
        this.emit("open", evt);
      });

      task.onMessage((res) => {
        if (this.state === 3) return;
        const evt = { type: "message", data: res.data } as unknown as MessageEvent;
        this.onmessage?.(evt);
        this.emit("message", evt);
      });

      task.onError((err) => {
        const evt = {
          type: "error",
          message: err?.errMsg ?? "Mini-Program SocketTask error",
        } as unknown as Event;
        this.onerror?.(evt);
        this.emit("error", evt);
      });

      task.onClose((res) => {
        activeTasks.delete(task);
        this.state = 3;
        const evt = {
          type: "close",
          code: res?.code ?? 1000,
          reason: res?.reason ?? "",
          wasClean: (res?.code ?? 1000) === 1000,
        } as unknown as CloseEvent;
        this.onclose?.(evt);
        this.emit("close", evt);
      });
    }

    get readyState(): number {
      return this.state;
    }

    private emit(type: string, event: Event): void {
      const set = this.listeners.get(type);
      if (!set) return;
      for (const listener of [...set]) {
        try {
          listener(event);
        } catch {
          // isolate listener errors
        }
      }
    }

    addEventListener(type: string, listener: EventListener): void {
      let set = this.listeners.get(type);
      if (!set) {
        set = new Set();
        this.listeners.set(type, set);
      }
      set.add(listener);
    }

    removeEventListener(type: string, listener: EventListener): void {
      this.listeners.get(type)?.delete(listener);
    }

    send(data: string | ArrayBufferLike | Blob | ArrayBufferView): void {
      if (this.state !== 1) {
        throw new Error("MiniProgramWebSocket is not in OPEN state");
      }
      if (typeof data === "object" && data !== null && "arrayBuffer" in data && typeof data.arrayBuffer === "function") {
        void data.arrayBuffer().then((buf) => {
          if (this.state === 1) this.task.send({ data: buf });
        });
        return;
      }
      let payload: string | ArrayBuffer;
      if (typeof data === "string") {
        payload = data;
      } else if (data instanceof ArrayBuffer) {
        payload = data;
      } else if (ArrayBuffer.isView(data)) {
        const copy = new Uint8Array(data.byteLength);
        copy.set(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
        payload = copy.buffer;
      } else {
        const view = new Uint8Array(data as ArrayBufferLike);
        const copy = new Uint8Array(view.byteLength);
        copy.set(view);
        payload = copy.buffer;
      }
      this.task.send({ data: payload });
    }

    close(code = 1000, reason = ""): void {
      if (this.state === 2 || this.state === 3) return;
      this.state = 2;
      activeTasks.delete(this.task);
      try {
        this.task.close({ code, reason });
      } finally {
        this.state = 3;
      }
    }
  }

  return Object.assign(MiniProgramWebSocketImpl, {
    activeCount: () => activeTasks.size,
  }) as unknown as MiniProgramWebSocketConstructor;
}

/**
 * Creates a {@link ShapeWebSocketFactory} for `SupaCloudSyncClient.subscribeShapeStream`
 * backed by `wx.connectSocket`.
 */
export function createMiniProgramWebSocketFactory(
  options: MiniProgramWebSocketPoolOptions = {},
): ShapeWebSocketFactory {
  const WsCtor = createMiniProgramWebSocketConstructor(options);
  return (url: string) => new WsCtor(url) as unknown as MinimalShapeWebSocket;
}

export interface MiniProgramRealtimeTransportOptions {
  /** Base project URL (`https://api.example.com` or `wss://api.example.com`). */
  projectUrl: string;
  /** Project publishable key (`sb_publishable_*`) or anon key. */
  apikey: string;
  /** SupaCloud `projectRef` forwarded in handshake headers. */
  projectRef?: string;
  /** Dynamic user JWT resolver (`access_token`) sent on join & `access_token` refresh frames. */
  getAccessToken?: () => Promise<string | null> | string | null;
  /** Mini-Program host (`wx` / `uni` / `Taro`). */
  host?: MiniProgramHostLike;
  /** Custom WebSocket constructor (created via `createMiniProgramWebSocketConstructor` when omitted). */
  webSocketCtor?: MiniProgramWebSocketConstructor;
  /** Phoenix heartbeat interval in milliseconds. Defaults to `25000`. */
  heartbeatIntervalMs?: number;
  /** Base reconnect backoff in milliseconds. Defaults to `1000`. */
  reconnectBaseDelayMs?: number;
  /** Maximum reconnect backoff in milliseconds. Defaults to `15000`. */
  reconnectMaxDelayMs?: number;
}

function toRealtimeWsEndpoint(projectUrl: string, apikey: string): string {
  const clean = projectUrl.trim().replace(/\/+$/, "");
  const wsOrigin = clean.startsWith("https://")
    ? `wss://${clean.slice("https://".length)}`
    : clean.startsWith("http://")
      ? `ws://${clean.slice("http://".length)}`
      : clean;
  const params = new URLSearchParams({ apikey, vsn: "1.0.0" });
  return `${wsOrigin}/realtime/v1/websocket?${params.toString()}`;
}

function normalizeRealtimeTopic(topic: string): string {
  return topic.startsWith("realtime:") ? topic : `realtime:${topic}`;
}

/**
 * Single-socket multiplexed Phoenix/SupaCloud `RealtimeTransport` over `wx.connectSocket`.
 * Supports `broadcast`, `presence`, and `pgoutput` `table_invalidated` ticks across unlimited
 * logical channels while consuming at most 1 of WeChat's 5 WebSocket slots.
 */
export class MiniProgramRealtimeTransport implements RealtimeTransport {
  private readonly WsCtor: MiniProgramWebSocketConstructor;
  private readonly wsEndpoint: string;
  private readonly heartbeatMs: number;
  private readonly baseDelayMs: number;
  private readonly maxDelayMs: number;

  private socket: MiniProgramWebSocketLike | null = null;
  private connected = false;
  private manuallyClosed = false;
  private refSeq = 0;
  private reconnectAttempts = 0;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private pendingFrames: string[] = [];
  private joinedWireTopics = new Set<string>();
  private readonly subscribers = new Map<
    string,
    Set<(message: RealtimeTransportMessage) => void>
  >();

  constructor(private readonly options: MiniProgramRealtimeTransportOptions) {
    this.WsCtor =
      options.webSocketCtor ??
      createMiniProgramWebSocketConstructor({
        ...(options.host ? { host: options.host } : {}),
        ...(options.projectRef
          ? { headers: { "x-supacloud-project-ref": options.projectRef } }
          : {}),
      });
    this.wsEndpoint = toRealtimeWsEndpoint(options.projectUrl, options.apikey);
    this.heartbeatMs = Math.max(5000, options.heartbeatIntervalMs ?? 25_000);
    this.baseDelayMs = Math.max(200, options.reconnectBaseDelayMs ?? 1000);
    this.maxDelayMs = Math.max(this.baseDelayMs, options.reconnectMaxDelayMs ?? 15_000);
  }

  private nextRef(): string {
    this.refSeq += 1;
    return String(this.refSeq);
  }

  isConnected(): boolean {
    return this.connected && this.socket?.readyState === 1;
  }

  async connect(): Promise<void> {
    this.manuallyClosed = false;
    if (this.socket && (this.socket.readyState === 0 || this.socket.readyState === 1)) {
      return;
    }
    this.clearReconnectTimer();

    const ws = new this.WsCtor(this.wsEndpoint);
    this.socket = ws;

    ws.onopen = () => {
      if (this.socket !== ws) return;
      this.connected = true;
      this.reconnectAttempts = 0;
      this.startHeartbeat();
      void this.rejoinAllTopics().then(() => {
        this.flushPendingFrames();
      });
    };

    ws.onmessage = (evt) => {
      this.handleRawFrame(evt.data);
    };

    ws.onclose = () => {
      if (this.socket !== ws) return;
      this.connected = false;
      this.socket = null;
      this.joinedWireTopics.clear();
      this.stopHeartbeat();
      if (!this.manuallyClosed && this.subscribers.size > 0) {
        this.scheduleReconnect();
      }
    };

    ws.onerror = () => {
      // Handled uniformly by subsequent onclose backoff
    };
  }

  disconnect(): void {
    this.manuallyClosed = true;
    this.connected = false;
    this.clearReconnectTimer();
    this.stopHeartbeat();
    this.pendingFrames = [];
    this.joinedWireTopics.clear();
    const current = this.socket;
    this.socket = null;
    current?.close(1000, "client_disconnect");
  }

  /**
   * Immediate reconnect trigger for `wx.onAppShow` or `wx.onNetworkStatusChange`.
   */
  async reconnectNow(): Promise<void> {
    if (this.subscribers.size === 0) return;
    this.manuallyClosed = false;
    this.reconnectAttempts = 0;
    this.clearReconnectTimer();
    if (!this.isConnected()) {
      const stale = this.socket;
      this.socket = null;
      stale?.close(1000, "app_resume_reconnect");
      await this.connect();
    } else {
      await this.pushAccessTokenRefresh();
    }
  }

  async pushAccessTokenRefresh(): Promise<void> {
    if (!this.isConnected() || !this.options.getAccessToken) return;
    const token = await this.options.getAccessToken();
    if (!token) return;
    for (const wireTopic of this.joinedWireTopics) {
      this.sendWireFrame({
        topic: wireTopic,
        event: "access_token",
        payload: { access_token: token },
        ref: this.nextRef(),
      });
    }
  }

  async send(message: RealtimeTransportMessage): Promise<void> {
    const wireTopic = normalizeRealtimeTopic(message.topic);
    const frame = JSON.stringify({
      topic: wireTopic,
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
    if (!this.manuallyClosed) {
      await this.connect();
    }
  }

  subscribe(
    topic: string,
    onMessage: (message: RealtimeTransportMessage) => void,
  ): () => void {
    const wireTopic = normalizeRealtimeTopic(topic);
    let set = this.subscribers.get(wireTopic);
    if (!set) {
      set = new Set();
      this.subscribers.set(wireTopic, set);
    }
    set.add(onMessage);

    if (this.isConnected()) {
      void this.joinTopic(wireTopic);
    } else if (!this.manuallyClosed) {
      void this.connect();
    }

    return () => {
      const current = this.subscribers.get(wireTopic);
      if (!current) return;
      current.delete(onMessage);
      if (current.size === 0) {
        this.subscribers.delete(wireTopic);
        if (this.joinedWireTopics.delete(wireTopic) && this.isConnected()) {
          this.sendWireFrame({
            topic: wireTopic,
            event: "phx_leave",
            payload: {},
            ref: this.nextRef(),
          });
        }
      }
    };
  }

  private async joinTopic(wireTopic: string): Promise<void> {
    if (!this.isConnected() || this.joinedWireTopics.has(wireTopic)) return;
    this.joinedWireTopics.add(wireTopic);
    const token = this.options.getAccessToken ? await this.options.getAccessToken() : null;
    this.sendWireFrame({
      topic: wireTopic,
      event: "phx_join",
      payload: {
        config: {
          broadcast: { ack: false, self: false },
          presence: { key: "" },
        },
        ...(token ? { access_token: token } : {}),
      },
      ref: this.nextRef(),
    });
  }

  private async rejoinAllTopics(): Promise<void> {
    for (const wireTopic of this.subscribers.keys()) {
      await this.joinTopic(wireTopic);
    }
  }

  private sendWireFrame(frame: {
    topic: string;
    event: string;
    payload: Record<string, unknown>;
    ref: string;
  }): void {
    if (!this.isConnected() || !this.socket) return;
    try {
      this.socket.send(JSON.stringify(frame));
    } catch {
      // socket closing race handled by onclose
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

  private handleRawFrame(raw: unknown): void {
    let text: string;
    if (typeof raw === "string") {
      text = raw;
    } else if (raw instanceof ArrayBuffer) {
      text = decodeUtf8Bytes(new Uint8Array(raw));
    } else if (ArrayBuffer.isView(raw)) {
      text = decodeUtf8Bytes(new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength));
    } else {
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
    const rec = parsed as Record<string, unknown>;
    const wireTopic = typeof rec["topic"] === "string" ? rec["topic"] : "";
    const event = typeof rec["event"] === "string" ? rec["event"] : "";
    const payload =
      rec["payload"] && typeof rec["payload"] === "object" && !Array.isArray(rec["payload"])
        ? (rec["payload"] as Record<string, unknown>)
        : {};
    if (!wireTopic || !event || event === "phx_reply" || event === "phx_close") return;

    const listeners = this.subscribers.get(wireTopic);
    if (!listeners || listeners.size === 0) return;
    const logicalTopic = wireTopic.startsWith("realtime:")
      ? wireTopic.slice("realtime:".length)
      : wireTopic;
    const delivered: RealtimeTransportMessage = {
      topic: logicalTopic,
      event,
      payload,
      ref: typeof rec["ref"] === "string" ? rec["ref"] : null,
    };
    for (const cb of [...listeners]) {
      try {
        cb(delivered);
      } catch {
        // isolate subscriber errors
      }
    }
  }

  private startHeartbeat(): void {
    this.stopHeartbeat();
    this.heartbeatTimer = setInterval(() => {
      this.sendWireFrame({
        topic: "phoenix",
        event: "heartbeat",
        payload: {},
        ref: this.nextRef(),
      });
    }, this.heartbeatMs);
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer !== null) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  private scheduleReconnect(): void {
    this.clearReconnectTimer();
    const delay = Math.min(this.maxDelayMs, this.baseDelayMs * 2 ** this.reconnectAttempts);
    this.reconnectAttempts += 1;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (!this.manuallyClosed && this.subscribers.size > 0) {
        void this.connect();
      }
    }, delay);
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }
}

export interface BindMiniProgramLifecycleOptions {
  /** Mini-Program host (`wx` / `uni` / `Taro`). */
  host?: MiniProgramHostLike;
  /** Optional `supabase.auth` handle to toggle `startAutoRefresh` / `stopAutoRefresh`. */
  supabaseAuth?: {
    startAutoRefresh?(): Promise<void> | void;
    stopAutoRefresh?(): Promise<void> | void;
  };
  /** Optional multiplexed Realtime transport reconnected on foreground/online transition. */
  realtimeTransport?: MiniProgramRealtimeTransport;
  /** Optional `@supacloud/query` offline command outbox flushed on foreground/online transition. */
  outbox?: Pick<OfflineCommandOutbox, "flush">;
  /** Optional custom callback (for example `sync.syncShapeRealtime(...)`) triggered on resume. */
  onResume?: () => Promise<void> | void;
  /** Optional callback triggered when the Mini-Program enters background. */
  onBackground?: () => Promise<void> | void;
}

/**
 * Coordinates Mini-Program foreground/background (`onAppShow` / `onAppHide`) and
 * network recovery (`onNetworkStatusChange`) across Auth token refresh, Realtime WebSockets,
 * Shapes cursor catch-up, and Offline Command Outbox replay. Returns an `unbind()` cleanup function.
 */
export function bindMiniProgramLifecycle(
  options: BindMiniProgramLifecycleOptions = {},
): () => void {
  const host = resolveMiniProgramHost(options.host);
  let disposed = false;

  const triggerResume = () => {
    if (disposed) return;
    void Promise.resolve(options.supabaseAuth?.startAutoRefresh?.()).catch(() => {});
    if (options.realtimeTransport) {
      void options.realtimeTransport.reconnectNow().catch(() => {});
    }
    if (options.outbox) {
      void options.outbox.flush().catch(() => {});
    }
    if (options.onResume) {
      void Promise.resolve(options.onResume()).catch(() => {});
    }
  };

  const onShow = () => {
    triggerResume();
  };

  const onHide = () => {
    if (disposed) return;
    void Promise.resolve(options.supabaseAuth?.stopAutoRefresh?.()).catch(() => {});
    if (options.onBackground) {
      void Promise.resolve(options.onBackground()).catch(() => {});
    }
  };

  const onNetChange = (res: MiniProgramNetworkStatusResult) => {
    if (disposed || !res?.isConnected) return;
    triggerResume();
  };

  host.onAppShow?.(onShow);
  host.onAppHide?.(onHide);
  host.onNetworkStatusChange?.(onNetChange);

  return () => {
    if (disposed) return;
    disposed = true;
    host.offAppShow?.(onShow);
    host.offAppHide?.(onHide);
    host.offNetworkStatusChange?.(onNetChange);
  };
}

/**
 * Creates a `subscribeOnline` callback suitable for `createOfflineCommandOutbox({ subscribeOnline })`
 * wired to `wx.onNetworkStatusChange` and `wx.onAppShow`.
 */
export function createMiniProgramOnlineSubscriber(
  explicitHost?: MiniProgramHostLike,
): (onOnline: () => void) => () => void {
  const host = resolveMiniProgramHost(explicitHost);
  return (onOnline: () => void) => {
    const netHandler = (res: MiniProgramNetworkStatusResult) => {
      if (res?.isConnected) onOnline();
    };
    const showHandler = () => {
      onOnline();
    };
    host.onNetworkStatusChange?.(netHandler);
    host.onAppShow?.(showHandler);
    return () => {
      host.offNetworkStatusChange?.(netHandler);
      host.offAppShow?.(showHandler);
    };
  };
}
