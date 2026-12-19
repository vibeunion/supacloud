import { SupaCloudApiError } from "./api-error.js";
import type { FetchTransport } from "./bounded-rpc-fetch.js";

export interface SupaCloudSyncClientOptions {
  managementApiUrl: string;
  projectRef: string;
  realtimeUrl?: string;
  getAccessToken?: () => Promise<string | null> | string | null;
  getSubscriberJwt?: () => Promise<string | null> | string | null;
  capabilityToken?: string;
  transport?: FetchTransport;
  webSocketFactory?: ShapeWebSocketFactory;
}

export interface SupaCloudSyncRequestOptions {
  signal?: AbortSignal;
  transport?: FetchTransport;
  subscriberJwt?: string | null;
}

export interface ShapeSnapshotRow<
  TRecord extends Record<string, unknown> = Record<string, unknown>,
> {
  key: string;
  record: TRecord;
}

export interface ShapeSnapshotPayload<
  TRecord extends Record<string, unknown> = Record<string, unknown>,
> {
  mode: "initial" | "refetch" | string;
  offset: number;
  lsn?: string;
  row_count: number;
  truncated: boolean;
  chunk_index?: number;
  has_more?: boolean;
  next_cursor?: string;
  snapshot_id?: string;
  rls_role?: string;
  rows: Array<ShapeSnapshotRow<TRecord>>;
}

export interface ShapeChangeEvent<
  TRecord extends Record<string, unknown> = Record<string, unknown>,
> {
  offset: number;
  op: "insert" | "update" | "upsert" | "delete" | string;
  key: string;
  record: TRecord;
  ts_ms: number;
}

export interface ShapeSnapshotFrame<
  TRecord extends Record<string, unknown> = Record<string, unknown>,
> extends ShapeSnapshotPayload<TRecord> {
  event: "shape_snapshot";
  shape_key: string;
  must_refetch?: boolean;
  requested_offset?: number;
}

export interface ShapeChangeFrame<
  TRecord extends Record<string, unknown> = Record<string, unknown>,
> {
  event: "shape_change";
  change: ShapeChangeEvent<TRecord>;
}

export interface ShapeUpToDateFrame {
  event: "shape_up_to_date";
  shape_key: string;
  offset: number;
  must_refetch: boolean;
  recovered_via_snapshot?: boolean;
}

export interface ShapeOffsetExpiredFrame {
  event: "shape_offset_expired";
  shape_key: string;
  requested_offset: number;
  next_offset: number;
}

export type ShapeStreamFrame<
  TRecord extends Record<string, unknown> = Record<string, unknown>,
> =
  | ShapeSnapshotFrame<TRecord>
  | ShapeChangeFrame<TRecord>
  | ShapeUpToDateFrame
  | ShapeOffsetExpiredFrame;

export interface RealtimeShapePullResponse<
  TRecord extends Record<string, unknown> = Record<string, unknown>,
> {
  shape_key: string;
  engine?: "realtime";
  next_offset: number;
  min_retained_offset?: number;
  must_refetch?: boolean;
  up_to_date: boolean;
  cache_action?: "replace" | "stage_chunk" | "append";
  recovered_via_snapshot?: boolean;
  snapshot?: ShapeSnapshotPayload<TRecord>;
  changes: Array<ShapeChangeEvent<TRecord>>;
}

export type ShapeStoreUpdateEvent<
  TRecord extends Record<string, unknown> = Record<string, unknown>,
> =
  | {
      kind: "snapshot_chunk_staged";
      chunkIndex: number;
      stagedCount: number;
      offset: number;
    }
  | {
      kind: "snapshot_replaced";
      mode: string;
      offset: number;
      lsn: string | null;
      rlsRole: string | null;
      rowCount: number;
      chunkCount: number;
      recovered: boolean;
    }
  | {
      kind: "delta_applied";
      change: ShapeChangeEvent<TRecord>;
      offset: number;
    }
  | {
      kind: "up_to_date";
      offset: number;
      recoveredViaSnapshot: boolean;
    }
  | {
      kind: "offset_expired";
      requestedOffset: number;
      nextOffset: number;
    };

export interface ShapeStoreState<
  TRecord extends Record<string, unknown> = Record<string, unknown>,
> {
  offset: number;
  lsn: string | null;
  rlsRole: string | null;
  isUpToDate: boolean;
  recoveryCount: number;
  size: number;
  rows: TRecord[];
}

/**
 * Local-first materialized Shape cache that atomically stages single- or multi-chunk
 * `shape_snapshot` streams, automatically replaces stale local cache state on initial
 * subscribe (`offset = 0`) and expired-cursor recovery (`mode = "refetch"` /
 * `recovered_via_snapshot = true`), and applies post-snapshot WAL-aligned deltas.
 */
export class SupaCloudShapeStore<
  TRecord extends Record<string, unknown> = Record<string, unknown>,
> {
  private rows = new Map<string, TRecord>();
  private currentOffset = 0;
  private currentLsn: string | null = null;
  private currentRlsRole: string | null = null;
  private upToDate = false;
  private recoveries = 0;

  private stagingRows: Map<string, TRecord> | null = null;
  private stagingMode = "initial";
  private stagingOffset = 0;
  private stagingLsn: string | null = null;
  private stagingRlsRole: string | null = null;
  private stagingChunks = 0;
  private stagingMustRefetch = false;
  private countedCurrentRecovery = false;

  private readonly listeners = new Set<
    (event: ShapeStoreUpdateEvent<TRecord>, state: ShapeStoreState<TRecord>) => void
  >();

  constructor(initial?: { rows?: Array<ShapeSnapshotRow<TRecord>>; offset?: number; lsn?: string }) {
    if (initial?.rows) {
      for (const item of initial.rows) {
        if (item.key) this.rows.set(item.key, item.record);
      }
    }
    if (typeof initial?.offset === "number" && initial.offset >= 0) {
      this.currentOffset = Math.trunc(initial.offset);
    }
    if (initial?.lsn) {
      this.currentLsn = initial.lsn;
    }
  }

  get offset(): number {
    return this.currentOffset;
  }

  get lsn(): string | null {
    return this.currentLsn;
  }

  get rlsRole(): string | null {
    return this.currentRlsRole;
  }

  get isUpToDate(): boolean {
    return this.upToDate;
  }

  get recoveryCount(): number {
    return this.recoveries;
  }

  get size(): number {
    return this.rows.size;
  }

  get(key: string): TRecord | undefined {
    return this.rows.get(key);
  }

  has(key: string): boolean {
    return this.rows.has(key);
  }

  values(): TRecord[] {
    return Array.from(this.rows.values());
  }

  entries(): Array<[string, TRecord]> {
    return Array.from(this.rows.entries());
  }

  snapshotState(): ShapeStoreState<TRecord> {
    return {
      offset: this.currentOffset,
      lsn: this.currentLsn,
      rlsRole: this.currentRlsRole,
      isUpToDate: this.upToDate,
      recoveryCount: this.recoveries,
      size: this.rows.size,
      rows: this.values(),
    };
  }

  subscribe(
    listener: (event: ShapeStoreUpdateEvent<TRecord>, state: ShapeStoreState<TRecord>) => void,
  ): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(event: ShapeStoreUpdateEvent<TRecord>): void {
    const state = this.snapshotState();
    for (const cb of this.listeners) {
      cb(event, state);
    }
  }

  /**
   * Processes a `shape_snapshot` payload (single frame or multi-chunk continuation).
   * Multi-chunk streams remain isolated in a staging map until `has_more` is false,
   * then atomically swap the live cache so subscribers never see partial/empty state.
   */
  applySnapshotPayload(
    snapshot: ShapeSnapshotPayload<TRecord>,
    options: { mustRefetch?: boolean } = {},
  ): void {
    const chunkIndex = snapshot.chunk_index ?? 0;
    if (chunkIndex === 0 || this.stagingRows === null) {
      this.stagingRows = new Map<string, TRecord>();
      this.stagingMode = snapshot.mode || "initial";
      this.stagingOffset = snapshot.offset;
      this.stagingLsn = snapshot.lsn ?? null;
      this.stagingRlsRole = snapshot.rls_role ?? null;
      this.stagingChunks = 0;
      this.stagingMustRefetch = Boolean(options.mustRefetch || snapshot.mode === "refetch");
      this.upToDate = false;
    }

    for (const item of snapshot.rows) {
      if (item.key) {
        this.stagingRows.set(item.key, item.record);
      }
    }
    this.stagingChunks += 1;
    if (snapshot.lsn) this.stagingLsn = snapshot.lsn;
    if (snapshot.rls_role) this.stagingRlsRole = snapshot.rls_role;

    if (snapshot.has_more) {
      this.emit({
        kind: "snapshot_chunk_staged",
        chunkIndex,
        stagedCount: this.stagingRows.size,
        offset: this.stagingOffset,
      });
      return;
    }

    // Final chunk: atomically swap materialized map and reset offset to snapshot cutover!
    const committedRows = this.stagingRows;
    const mode = this.stagingMode;
    const snapOffset = snapshot.offset ?? this.stagingOffset;
    const snapLsn = this.stagingLsn;
    const snapRlsRole = this.stagingRlsRole;
    const chunkCount = this.stagingChunks;
    const recovered = this.stagingMustRefetch;

    this.stagingRows = null;
    this.rows = committedRows;
    this.currentOffset = snapOffset;
    this.currentLsn = snapLsn;
    this.currentRlsRole = snapRlsRole;
    if (recovered) {
      this.recoveries += 1;
      this.countedCurrentRecovery = true;
    } else {
      this.countedCurrentRecovery = false;
    }

    this.emit({
      kind: "snapshot_replaced",
      mode,
      offset: this.currentOffset,
      lsn: this.currentLsn,
      rlsRole: this.currentRlsRole,
      rowCount: this.rows.size,
      chunkCount,
      recovered,
    });
  }

  /**
   * Applies an incremental `shape_change` delta strictly when `change.offset > currentOffset`.
   */
  applyChange(change: ShapeChangeEvent<TRecord>): boolean {
    if (change.offset <= this.currentOffset) {
      return false;
    }
    const op = change.op.toLowerCase();
    if (op === "delete") {
      this.rows.delete(change.key);
    } else if (change.key) {
      this.rows.set(change.key, change.record);
    }
    this.currentOffset = change.offset;
    this.emit({
      kind: "delta_applied",
      change,
      offset: this.currentOffset,
    });
    return true;
  }

  /**
   * Applies an HTTP `pullRealtime` or `pullSnapshot` response envelope.
   */
  applyPullResponse(response: RealtimeShapePullResponse<TRecord>): void {
    if (response.snapshot) {
      this.applySnapshotPayload(response.snapshot, {
        mustRefetch: Boolean(response.must_refetch || response.recovered_via_snapshot),
      });
    }
    if (!response.snapshot?.has_more) {
      for (const change of response.changes) {
        this.applyChange(change);
      }
      if (response.up_to_date) {
        this.upToDate = true;
        if (response.next_offset > this.currentOffset) {
          this.currentOffset = response.next_offset;
        }
        const recovered = Boolean(response.recovered_via_snapshot);
        if (recovered && !this.countedCurrentRecovery) {
          this.recoveries += 1;
        }
        this.countedCurrentRecovery = false;
        this.emit({
          kind: "up_to_date",
          offset: this.currentOffset,
          recoveredViaSnapshot: recovered,
        });
      }
    }
  }

  /**
   * Applies any parsed WebSocket `ShapeStreamFrame` emitted by `/realtime/v1/shapes/{tenant}/{shape}`.
   */
  applyStreamFrame(frame: ShapeStreamFrame<TRecord>): void {
    switch (frame.event) {
      case "shape_snapshot":
        this.applySnapshotPayload(frame, { mustRefetch: Boolean(frame.must_refetch) });
        break;
      case "shape_change":
        this.applyChange(frame.change);
        break;
      case "shape_up_to_date": {
        this.upToDate = true;
        if (frame.offset > this.currentOffset) {
          this.currentOffset = frame.offset;
        }
        const recovered = Boolean(frame.recovered_via_snapshot);
        if (recovered && !this.countedCurrentRecovery) {
          this.recoveries += 1;
        }
        this.countedCurrentRecovery = false;
        this.emit({
          kind: "up_to_date",
          offset: this.currentOffset,
          recoveredViaSnapshot: recovered,
        });
        break;
      }
      case "shape_offset_expired":
        this.upToDate = false;
        this.emit({
          kind: "offset_expired",
          requestedOffset: frame.requested_offset,
          nextOffset: frame.next_offset,
        });
        break;
    }
  }
}

export interface MinimalShapeWebSocket {
  onmessage: ((event: { data: unknown }) => void) | null;
  onerror: ((event: unknown) => void) | null;
  onclose: ((event: { code?: number; reason?: string }) => void) | null;
  close(code?: number, reason?: string): void;
}

export type ShapeWebSocketFactory = (url: string) => MinimalShapeWebSocket;

export interface SubscribeShapeStreamOptions<
  TRecord extends Record<string, unknown> = Record<string, unknown>,
> {
  store?: SupaCloudShapeStore<TRecord>;
  apikey?: string;
  realtimeUrl?: string;
  snapshot?: "auto" | "always" | "never";
  snapshotLimit?: number;
  chunkSize?: number;
  webSocketFactory?: ShapeWebSocketFactory;
  autoHealExpiredOffset?: boolean;
  onUpdate?: (event: ShapeStoreUpdateEvent<TRecord>, state: ShapeStoreState<TRecord>) => void;
  onError?: (error: Error) => void;
  onCheckpoint?: (offset: number, lsn: string | null) => Promise<void> | void;
}

export interface ShapeStreamSubscription<
  TRecord extends Record<string, unknown> = Record<string, unknown>,
> {
  readonly store: SupaCloudShapeStore<TRecord>;
  close(): void;
}

function toWebSocketBaseUrl(rawUrl: string): string {
  const trimmed = rawUrl.replace(/\/+$/, "");
  if (trimmed.startsWith("https://")) return `wss://${trimmed.slice("https://".length)}`;
  if (trimmed.startsWith("http://")) return `ws://${trimmed.slice("http://".length)}`;
  return trimmed;
}

export class SupaCloudSyncClient {
  private readonly baseUrl: string;

  constructor(private readonly options: SupaCloudSyncClientOptions) {
    this.baseUrl = options.managementApiUrl.replace(/\/+$/, "");
  }

  private async resolveSubscriberJwt(
    requestOptions?: SupaCloudSyncRequestOptions,
  ): Promise<string | null> {
    if (requestOptions?.subscriberJwt !== undefined) {
      return requestOptions.subscriberJwt;
    }
    if (this.options.getSubscriberJwt) {
      return (await this.options.getSubscriberJwt()) ?? null;
    }
    return null;
  }

  private async request<T>(
    subpath: string,
    method: "GET" | "POST" | "PUT" | "DELETE",
    body?: unknown,
    requestOptions?: SupaCloudSyncRequestOptions,
    preferBearer = false,
  ): Promise<T> {
    const signal = requestOptions?.signal;
    signal?.throwIfAborted();
    const transport =
      requestOptions?.transport ??
      this.options.transport ??
      globalThis.fetch.bind(globalThis);

    const headers: Record<string, string> = {};
    if (!preferBearer && this.options.capabilityToken) {
      headers["x-supacloud-capability"] = this.options.capabilityToken;
    } else if (this.options.getAccessToken) {
      const token = await this.options.getAccessToken();
      if (!token) throw new Error("No SupaCloud management API access token available.");
      headers["authorization"] = `Bearer ${token}`;
    } else if (this.options.capabilityToken) {
      headers["x-supacloud-capability"] = this.options.capabilityToken;
    } else {
      throw new Error("SupaCloudSyncClient requires getAccessToken or capabilityToken");
    }

    const subJwt = await this.resolveSubscriberJwt(requestOptions);
    if (subJwt) {
      headers["x-subscriber-jwt"] = subJwt;
    }
    if (body !== undefined) headers["content-type"] = "application/json";

    const url = `${this.baseUrl}/v1/projects/${encodeURIComponent(this.options.projectRef)}/sync${subpath}`;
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
      // ignore non-json
    }

    if (!response.ok) {
      const rec =
        parsed && typeof parsed === "object" && !Array.isArray(parsed)
          ? (parsed as Record<string, unknown>)
          : {};
      const errMsg =
        typeof rec["message"] === "string"
          ? rec["message"]
          : typeof rec["error"] === "string"
            ? rec["error"]
            : `SupaCloud sync request failed (${response.status})`;
      throw new SupaCloudApiError(errMsg, response.status, parsed);
    }
    return parsed as T;
  }

  createShapeStore<
    TRecord extends Record<string, unknown> = Record<string, unknown>,
  >(initial?: {
    rows?: Array<ShapeSnapshotRow<TRecord>>;
    offset?: number;
    lsn?: string;
  }): SupaCloudShapeStore<TRecord> {
    return new SupaCloudShapeStore<TRecord>(initial);
  }

  listShapes(
    options?: SupaCloudSyncRequestOptions,
  ): Promise<{ project_ref: string; shapes: unknown[] }> {
    return this.request("/shapes", "GET", undefined, options);
  }

  upsertShape(
    shapeKey: string,
    input: {
      schema_name?: string;
      table_name: string;
      columns?: string[];
      cursor_column: string;
      deleted_column?: string | null;
      filter_column?: string | null;
      max_batch_size?: number;
    },
    options?: SupaCloudSyncRequestOptions,
  ): Promise<Record<string, unknown>> {
    return this.request(`/shapes/${encodeURIComponent(shapeKey)}`, "PUT", input, options, true);
  }

  deleteShape(
    shapeKey: string,
    options?: SupaCloudSyncRequestOptions,
  ): Promise<Record<string, unknown>> {
    return this.request(
      `/shapes/${encodeURIComponent(shapeKey)}`,
      "DELETE",
      undefined,
      options,
      true,
    );
  }

  pull(
    shapeKey: string,
    input?: { since_cursor?: string | null; filter_value?: string | null; limit?: number },
    options?: SupaCloudSyncRequestOptions,
  ): Promise<Record<string, unknown>> {
    return this.request(
      `/shapes/${encodeURIComponent(shapeKey)}/pull`,
      "POST",
      input ?? {},
      options,
    );
  }

  /**
   * Fetches one page of a WAL-LSN-aligned, RLS-isolated table snapshot via Management API.
   */
  pullSnapshot<
    TRecord extends Record<string, unknown> = Record<string, unknown>,
  >(
    shapeKey: string,
    query: {
      limit?: number;
      cursor?: string | null;
      snapshot_id?: string | null;
      chunk_index?: number;
      filter_value?: string | null;
    } = {},
    options?: SupaCloudSyncRequestOptions,
  ): Promise<RealtimeShapePullResponse<TRecord>> {
    const params = new URLSearchParams();
    if (query.limit !== undefined) params.set("limit", String(Math.trunc(query.limit)));
    if (query.cursor) params.set("cursor", query.cursor);
    if (query.snapshot_id) params.set("snapshot_id", query.snapshot_id);
    if (query.chunk_index !== undefined) {
      params.set("chunk_index", String(Math.trunc(query.chunk_index)));
    }
    if (query.filter_value) params.set("filter_value", query.filter_value);
    const qs = params.toString();
    return this.request<RealtimeShapePullResponse<TRecord>>(
      `/shapes/${encodeURIComponent(shapeKey)}/snapshot${qs ? `?${qs}` : ""}`,
      "GET",
      undefined,
      options,
    );
  }

  /**
   * Pulls a WAL-LSN-aligned initial snapshot (`since_offset = 0`), automatic
   * `must_refetch` recovery snapshot, or incremental delta batch via `engine: "realtime"`.
   */
  pullRealtime<
    TRecord extends Record<string, unknown> = Record<string, unknown>,
  >(
    shapeKey: string,
    input: {
      since_offset?: number;
      filter_value?: string | null;
      limit?: number;
      snapshot?: "auto" | "always" | "never";
      snapshot_limit?: number;
      snapshot_cursor?: string | null;
      snapshot_id?: string | null;
    } = {},
    options?: SupaCloudSyncRequestOptions,
  ): Promise<RealtimeShapePullResponse<TRecord>> {
    return this.request<RealtimeShapePullResponse<TRecord>>(
      `/shapes/${encodeURIComponent(shapeKey)}/pull`,
      "POST",
      {
        engine: "realtime",
        ...input,
      },
      options,
    );
  }

  /**
   * Drains all keyset-paginated exported `REPEATABLE READ` snapshot pages (`cursor` +
   * `snapshot_id`) into `store`, atomically replacing its local cache and applying
   * any post-snapshot WAL changes.
   */
  async hydrateShapeStore<
    TRecord extends Record<string, unknown> = Record<string, unknown>,
  >(
    shapeKey: string,
    store: SupaCloudShapeStore<TRecord> = new SupaCloudShapeStore<TRecord>(),
    options: SupaCloudSyncRequestOptions & {
      pageSize?: number;
      maxPages?: number;
      filterValue?: string | null;
      clientId?: string;
    } = {},
  ): Promise<SupaCloudShapeStore<TRecord>> {
    const pageSize = Math.max(1, Math.trunc(options.pageSize ?? 1000));
    const maxPages = Math.max(1, Math.trunc(options.maxPages ?? 200));

    let cursor: string | null = null;
    let snapshotId: string | null = null;
    let chunkIndex = 0;

    while (chunkIndex < maxPages) {
      options.signal?.throwIfAborted();
      const page: RealtimeShapePullResponse<TRecord> = await this.pullSnapshot<TRecord>(
        shapeKey,
        {
          limit: pageSize,
          cursor,
          snapshot_id: snapshotId,
          chunk_index: chunkIndex,
          filter_value: options.filterValue ?? null,
        },
        options,
      );
      store.applyPullResponse(page);
      chunkIndex += 1;

      const snap = page.snapshot;
      if (!snap?.has_more || !snap.next_cursor || !snap.snapshot_id) {
        break;
      }
      cursor = snap.next_cursor;
      snapshotId = snap.snapshot_id;
    }

    if (options.clientId) {
      await this.ackCheckpoint(
        {
          client_id: options.clientId,
          shape_key: shapeKey,
          last_cursor: String(store.offset),
        },
        options,
      );
    }

    return store;
  }

  /**
   * Opens a live `/realtime/v1/shapes/{projectRef}/{shapeKey}` WebSocket stream and
   * wires single/multi-chunk `shape_snapshot`, `shape_change`, and `recovered_via_snapshot`
   * frames directly into a `SupaCloudShapeStore` local cache.
   */
  async subscribeShapeStream<
    TRecord extends Record<string, unknown> = Record<string, unknown>,
  >(
    shapeKey: string,
    options: SubscribeShapeStreamOptions<TRecord> = {},
  ): Promise<ShapeStreamSubscription<TRecord>> {
    const store = options.store ?? new SupaCloudShapeStore<TRecord>();
    const unsubListener = options.onUpdate ? store.subscribe(options.onUpdate) : null;

    const token =
      options.apikey ??
      (await this.resolveSubscriberJwt()) ??
      (this.options.getAccessToken ? await this.options.getAccessToken() : null);
    if (!token) {
      unsubListener?.();
      throw new Error("subscribeShapeStream requires apikey, getSubscriberJwt, or getAccessToken");
    }

    const wsBase = toWebSocketBaseUrl(
      options.realtimeUrl ?? this.options.realtimeUrl ?? this.baseUrl,
    );
    const params = new URLSearchParams();
    params.set("apikey", token);
    params.set("offset", String(store.offset));
    if (options.snapshot) params.set("snapshot", options.snapshot);
    if (options.snapshotLimit !== undefined) {
      params.set("snapshot_limit", String(Math.max(1, Math.trunc(options.snapshotLimit))));
    }
    if (options.chunkSize !== undefined) {
      params.set("chunk_size", String(Math.max(1, Math.trunc(options.chunkSize))));
    }

    const wsUrl = `${wsBase}/realtime/v1/shapes/${encodeURIComponent(this.options.projectRef)}/${encodeURIComponent(shapeKey)}?${params.toString()}`;
    const factory: ShapeWebSocketFactory =
      options.webSocketFactory ??
      this.options.webSocketFactory ??
      ((url: string) => {
        const WsCtor = globalThis.WebSocket;
        if (!WsCtor) {
          throw new Error("No global WebSocket constructor available; pass webSocketFactory");
        }
        return new WsCtor(url) as unknown as MinimalShapeWebSocket;
      });

    const socket = factory(wsUrl);
    let closed = false;

    socket.onmessage = (evt: { data: unknown }) => {
      if (closed) return;
      try {
        const text = typeof evt.data === "string" ? evt.data : String(evt.data);
        const frame = JSON.parse(text) as ShapeStreamFrame<TRecord>;
        store.applyStreamFrame(frame);

        if (frame.event === "shape_up_to_date" && options.onCheckpoint) {
          void Promise.resolve(options.onCheckpoint(store.offset, store.lsn)).catch((err: unknown) =>
            options.onError?.(err instanceof Error ? err : new Error(String(err))),
          );
        } else if (
          frame.event === "shape_offset_expired" &&
          options.autoHealExpiredOffset !== false
        ) {
          void this.hydrateShapeStore<TRecord>(shapeKey, store, {
            subscriberJwt: token,
            ...(options.chunkSize !== undefined ? { pageSize: options.chunkSize } : {}),
          }).catch((err: unknown) =>
            options.onError?.(err instanceof Error ? err : new Error(String(err))),
          );
        }
      } catch (err: unknown) {
        options.onError?.(err instanceof Error ? err : new Error(String(err)));
      }
    };

    socket.onerror = (evt: unknown) => {
      if (!closed) {
        options.onError?.(
          evt instanceof Error ? evt : new Error("Shape stream WebSocket error"),
        );
      }
    };

    return {
      store,
      close: () => {
        if (closed) return;
        closed = true;
        unsubListener?.();
        try {
          socket.close();
        } catch {
          // ignore close race
        }
      },
    };
  }

  ackCheckpoint(
    input: { client_id: string; shape_key: string; last_cursor: string },
    options?: SupaCloudSyncRequestOptions,
  ): Promise<Record<string, unknown>> {
    return this.request("/checkpoints", "POST", input, options);
  }
}
