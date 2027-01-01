/**
 * Lightweight, zero-RxJS, zero-Node out-of-the-box Mini-Program SDK entrypoint
 * (`@supacloud/js/miniprogram`) for WeChat Mini-Programs (`wx`), Mpx, UniApp (`uni`),
 * Taro (`Taro`), QQ, Douyin (`tt`), Alipay (`my`), and Baidu (`swan`).
 */

import {
  applyRealtimeRowPatch,
  bindRealtimeInvalidation,
  comparePgLsn,
  createOfflineCommandOutbox,
  createOptimisticMutationOptions,
  createProcedureClient,
  createQueryAdapter,
  createQueryKey,
  createStorageOutboxStorage,
  defineOptimisticUpdate,
  invalidateByTags,
  type BindRealtimeInvalidationOptions,
  type OfflineCommandEntry,
  type OfflineCommandOutbox,
  type OfflineCommandOutboxOptions,
  type ProcedureSource,
  type ProceduresOf,
  type QueryAdapter,
  type QueryAdapterOptions,
  type RealtimeInvalidationBridge,
  type RealtimeTableInvalidationBinding,
} from "@supacloud/query";
import { SupaCloudApiError } from "./api-error.js";
import { createSupaCloudApiFetch, type SupaCloudApiFetchOptions } from "./api-fetch.js";
import { createSupaCloudOAuthFetch, type SupaCloudOAuthFetchOptions } from "./auth-fetch.js";
import type { FetchTransport } from "./bounded-rpc-fetch.js";
import { SupaCloudImagesClient, buildImageTransformQuery } from "./images.js";
import {
  createMiniProgramAuth,
  type MinimalSupabaseAuthBridge,
  type MiniProgramAuthClient,
} from "./miniprogram/auth.js";
import {
  createCausalLsnTracker,
  createMiniProgramFetch,
  createMiniProgramResponse,
  MiniProgramHeaders,
  type CausalLsnTracker,
  type MiniProgramFetchOptions,
  type MiniProgramFetchTransport,
} from "./miniprogram/fetch.js";
import { installMiniProgramPolyfills } from "./miniprogram/polyfills.js";
import {
  createMiniProgramLock,
  createMiniProgramLockCoordinator,
  createMiniProgramStorage,
  type MiniProgramStorageAdapter,
  type SupabaseAuthLockFunc,
} from "./miniprogram/storage.js";
import {
  createMiniProgramStorageHelper,
  downloadMiniProgramFile,
  uploadMiniProgramFile,
  type MiniProgramStorageHelper,
} from "./miniprogram/storage-transfer.js";
import {
  createMiniProgramAbortController,
  detectMiniProgramHost,
  resolveMiniProgramHost,
  type MiniProgramHostLike,
} from "./miniprogram/types.js";
import {
  bindMiniProgramLifecycle,
  createMiniProgramOnlineSubscriber,
  createMiniProgramWebSocketConstructor,
  createMiniProgramWebSocketFactory,
  MiniProgramRealtimeTransport,
  type MiniProgramWebSocketConstructor,
} from "./miniprogram/websocket.js";
import {
  createFerrisKeyOidcClient,
  createPkceChallenge,
  SupaCloudFerrisKeyOidcClient,
} from "./oidc-client.js";
import { SupaCloudPdfClient, buildPdfRenderQuery } from "./pdf.js";
import {
  createSupaCloudProcedureClient,
  isSupaCloudProcedureError,
  isSupaCloudProcedureErrorCode,
  isSupaCloudProcedureHttpError,
  isSupaCloudProcedureTransportError,
  SupaCloudProcedureError,
} from "./procedure-client.js";
import {
  createRealtimeAdapter,
  type RealtimeChannelConfig,
  type SupaCloudRealtimeAdapter,
  type SupaCloudRealtimeChannel,
} from "./realtime.js";
import {
  StorageShapePersistenceAdapter,
  type StorageShapePersistenceOptions,
} from "./shape-persistence.js";
import type { SupabaseClient } from "./supabase-types.js";
import { SupaCloudShapeStore, SupaCloudSyncClient } from "./sync.js";
import {
  formatPgVector,
  parsePgVector,
  parsePgVectorFloat32,
  toPgVectorArray,
  type PgVectorInput,
} from "./vector.js";
import { SupaCloudVideoClient, buildVideoFrameQuery } from "./video.js";

export * from "./miniprogram/types.js";
export * from "./miniprogram/storage.js";
export * from "./miniprogram/fetch.js";
export * from "./miniprogram/polyfills.js";
export * from "./miniprogram/websocket.js";
export * from "./miniprogram/storage-transfer.js";
export * from "./miniprogram/auth.js";

export {
  SupaCloudApiError,
  createSupaCloudOAuthFetch,
  createSupaCloudApiFetch,
  createSupaCloudProcedureClient,
  SupaCloudProcedureError,
  isSupaCloudProcedureError,
  isSupaCloudProcedureErrorCode,
  isSupaCloudProcedureHttpError,
  isSupaCloudProcedureTransportError,
  SupaCloudFerrisKeyOidcClient,
  createFerrisKeyOidcClient,
  createPkceChallenge,
  createRealtimeAdapter,
  SupaCloudSyncClient,
  SupaCloudShapeStore,
  StorageShapePersistenceAdapter,
  SupaCloudImagesClient,
  buildImageTransformQuery,
  SupaCloudPdfClient,
  buildPdfRenderQuery,
  SupaCloudVideoClient,
  buildVideoFrameQuery,
  formatPgVector,
  toPgVectorArray,
  parsePgVector,
  parsePgVectorFloat32,
  createProcedureClient,
  createQueryAdapter,
  createQueryKey,
  invalidateByTags,
  bindRealtimeInvalidation,
  applyRealtimeRowPatch,
  comparePgLsn,
  createOptimisticMutationOptions,
  defineOptimisticUpdate,
  createOfflineCommandOutbox,
  createStorageOutboxStorage,
  type FetchTransport,
  type PgVectorInput,
  type SupaCloudOAuthFetchOptions,
  type SupaCloudApiFetchOptions,
  type BindRealtimeInvalidationOptions,
  type RealtimeInvalidationBridge,
  type RealtimeTableInvalidationBinding,
  type OfflineCommandEntry,
  type OfflineCommandOutbox,
  type OfflineCommandOutboxOptions,
  type ProcedureSource,
  type ProceduresOf,
  type QueryAdapter,
  type QueryAdapterOptions,
};

/**
 * Configuration passed into `createSupabaseClient(url, key, options)` when
 * `createMiniProgramSupaCloudClient` wires `@supabase/supabase-js` automatically.
 */
export interface MiniProgramSupabaseAutoConfig {
  auth: {
    storage: MiniProgramStorageAdapter;
    lock?: SupabaseAuthLockFunc;
    autoRefreshToken: boolean;
    persistSession: boolean;
    detectSessionInUrl: false;
  };
  global: {
    fetch: MiniProgramFetchTransport;
    headers: Record<string, string>;
  };
  realtime: {
    transport: MiniProgramWebSocketConstructor;
  };
}

export type MiniProgramSupabaseFactory<TClient = SupabaseClient> = (
  supabaseUrl: string,
  supabaseKey: string,
  options: MiniProgramSupabaseAutoConfig,
) => TClient;

export interface CreateMiniProgramSupaCloudOptions<
  TClient = undefined,
  TApiClient extends ProcedureSource | undefined = undefined,
> {
  /** Base SupaCloud project API URL (`https://api.your-domain.cn`). */
  projectUrl: string;
  /** SupaCloud `projectRef` (1:1 with Zero-Fork FerrisKey realm name). */
  projectRef: string;
  /** Project publishable key (`sb_publishable_*`) or legacy anon key. */
  publishableKey: string;
  /** Optional Management API URL (defaults to `projectUrl`). */
  managementApiUrl?: string;
  /** Optional FerrisKey OIDC public client ID (defaults to `${projectRef}-web`). */
  oidcClientId?: string;
  /** FerrisKey OIDC routing style (`"gateway"` or `"realm"`, defaults to `"realm"`). */
  oidcRouteStyle?: "realm" | "gateway";
  /** Preferred read region (`x-supacloud-prefer-region`). */
  preferRegion?: string;
  /** Storage key prefix in `wx.setStorageSync`. Defaults to `"supacloud:<projectRef>:"`. */
  storageKeyPrefix?: string;
  /** HTTP request timeout in milliseconds. Defaults to `30000`. */
  timeoutMs?: number;
  /** Max concurrent WebSocket connections allowed by Mini-Program container. Defaults to `5`. */
  maxConcurrentSockets?: number;
  /** Automatically track causal WAL LSN (`x-supacloud-min-lsn`). Defaults to `true`. */
  trackCausalLsn?: boolean;
  /** Automatically bind `onAppShow` / `onAppHide` / `onNetworkStatusChange`. Defaults to `true`. */
  autoBindLifecycle?: boolean;
  /**
   * Non-destructively install missing Web globals (`Headers`, `AbortController`,
   * `TextEncoder`, `TextDecoder`, `atob`, `btoa`) required by `@supabase/supabase-js`.
   * Defaults to `true`.
   */
  installPolyfills?: boolean;
  /**
   * Explicitly inject `auth.lock` into `createSupabaseClient`. Defaults to `false`
   * because `@supabase/auth-js@2.120+` coordinates refreshes without an explicit lock.
   */
  useAuthLock?: boolean;
  /** Explicit Mini-Program host (`wx` / `uni` / `Taro`); auto-detected from `globalThis` when omitted. */
  host?: MiniProgramHostLike;
  /** Pass `createClient` from `@supabase/supabase-js` for zero-config session, storage, fetch, and socket wiring. */
  createSupabaseClient?: MiniProgramSupabaseFactory<TClient>;
  /** Or pass a pre-created `@supabase/supabase-js` client instance. */
  supabase?: TClient;
  /** Optional compiler-generated application procedure client (`generated/client.ts`). */
  apiClient?: TApiClient;
  /** Extra HTTP headers merged onto every outgoing request. */
  headers?: MiniProgramFetchOptions["headers"];
}

export interface MiniProgramApplicationSurface<TApiClient extends ProcedureSource> {
  readonly procedures: ProceduresOf<TApiClient>;
  queryAdapter(options: QueryAdapterOptions): QueryAdapter<TApiClient>;
}

export interface MiniProgramSupaCloudClientBase<TClient = undefined> {
  readonly projectUrl: string;
  readonly projectRef: string;
  readonly publishableKey: string;
  readonly oidcClientId: string;
  readonly host: MiniProgramHostLike;
  readonly storage: MiniProgramStorageAdapter;
  readonly lock: SupabaseAuthLockFunc;
  readonly lsnTracker: CausalLsnTracker;
  readonly fetch: MiniProgramFetchTransport;
  readonly WebSocket: MiniProgramWebSocketConstructor;
  readonly supabase: TClient;
  readonly oidc: SupaCloudFerrisKeyOidcClient;
  readonly miniAuth: MiniProgramAuthClient;
  readonly miniStorage: MiniProgramStorageHelper;
  readonly realtimeTransport: MiniProgramRealtimeTransport;
  readonly realtime: SupaCloudRealtimeAdapter;
  readonly sync: SupaCloudSyncClient;
  readonly images: SupaCloudImagesClient;
  readonly pdf: SupaCloudPdfClient;
  readonly video: SupaCloudVideoClient;
  channel(topic: string, config?: RealtimeChannelConfig): SupaCloudRealtimeChannel;
  createShapePersistence<TRecord extends Record<string, unknown> = Record<string, unknown>>(
    options?: StorageShapePersistenceOptions,
  ): StorageShapePersistenceAdapter<TRecord>;
  createOutbox(
    execute: (entry: OfflineCommandEntry) => Promise<unknown>,
    options?: Omit<OfflineCommandOutboxOptions, "execute" | "storage" | "subscribeOnline">,
  ): OfflineCommandOutbox;
  getAccessToken(): Promise<string | null>;
  dispose(): void;
  withApp<TNextApi extends ProcedureSource>(
    apiClient: TNextApi,
  ): MiniProgramSupaCloudClientWithApp<TClient, TNextApi>;
}

export type MiniProgramSupaCloudClientWithApp<
  TClient,
  TApiClient extends ProcedureSource,
> = MiniProgramSupaCloudClientBase<TClient> & {
  readonly app: MiniProgramApplicationSurface<TApiClient>;
  readonly procedures: ProceduresOf<TApiClient>;
  queryAdapter(options: QueryAdapterOptions): QueryAdapter<TApiClient>;
};

export type MiniProgramSupaCloudClientUnbound<TClient = undefined> =
  MiniProgramSupaCloudClientBase<TClient> & {
    readonly app: undefined;
    readonly procedures: undefined;
  };

export type MiniProgramSupaCloudClient<
  TClient = undefined,
  TApiClient extends ProcedureSource | undefined = undefined,
> = [TApiClient] extends [ProcedureSource]
  ? MiniProgramSupaCloudClientWithApp<TClient, TApiClient>
  : MiniProgramSupaCloudClientUnbound<TClient>;

function extractSupabaseAuthBridge(supabase: unknown): MinimalSupabaseAuthBridge | undefined {
  if (!supabase || typeof supabase !== "object") return undefined;
  const auth = (supabase as { auth?: unknown }).auth;
  if (
    auth &&
    typeof auth === "object" &&
    typeof (auth as { getSession?: unknown }).getSession === "function" &&
    typeof (auth as { setSession?: unknown }).setSession === "function"
  ) {
    return auth as MinimalSupabaseAuthBridge;
  }
  return undefined;
}

/**
 * One-call out-of-the-box SupaCloud SDK initializer for WeChat, Mpx, UniApp, Taro,
 * Alipay, and Douyin Mini-Programs.
 */
export function createMiniProgramSupaCloudClient<
  TClient = undefined,
  TApiClient extends ProcedureSource = ProcedureSource,
>(
  options: CreateMiniProgramSupaCloudOptions<TClient, TApiClient> & { apiClient: TApiClient },
): MiniProgramSupaCloudClientWithApp<TClient, TApiClient>;
export function createMiniProgramSupaCloudClient<TClient = undefined>(
  options: CreateMiniProgramSupaCloudOptions<TClient, undefined> & { apiClient?: undefined },
): MiniProgramSupaCloudClientUnbound<TClient>;
export function createMiniProgramSupaCloudClient<
  TClient = undefined,
  TApiClient extends ProcedureSource | undefined = undefined,
>(
  options: CreateMiniProgramSupaCloudOptions<TClient, TApiClient>,
): unknown {
  const projectUrl = options.projectUrl.trim().replace(/\/+$/, "");
  const projectRef = options.projectRef.trim();
  const publishableKey = options.publishableKey.trim();
  if (!projectUrl || !projectRef || !publishableKey) {
    throw new TypeError(
      "createMiniProgramSupaCloudClient requires non-empty projectUrl, projectRef, and publishableKey",
    );
  }

  if (options.installPolyfills !== false) {
    installMiniProgramPolyfills();
  }

  const host = resolveMiniProgramHost(options.host);
  const managementApiUrl = (options.managementApiUrl?.trim() || projectUrl).replace(/\/+$/, "");
  const oidcClientId = options.oidcClientId?.trim() || `${projectRef}-web`;
  const storage = createMiniProgramStorage({
    host,
    keyPrefix: options.storageKeyPrefix ?? `supacloud:${projectRef}:`,
  });
  const lock = createMiniProgramLock();
  const lsnTracker = createCausalLsnTracker();

  const mpFetch = createMiniProgramFetch({
    host,
    projectRef,
    apikey: publishableKey,
    ...(options.preferRegion ? { preferRegion: options.preferRegion } : {}),
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    trackCausalLsn: options.trackCausalLsn !== false,
    lsnTracker,
    ...(options.headers ? { headers: options.headers } : {}),
    oauthRefresh: {
      clientId: oidcClientId,
      realm: projectRef,
    },
  });

  const WebSocketCtor = createMiniProgramWebSocketConstructor({
    host,
    ...(options.maxConcurrentSockets !== undefined
      ? { maxConcurrentSockets: options.maxConcurrentSockets }
      : {}),
    headers: { "x-supacloud-project-ref": projectRef },
  });

  const globalHeaders: Record<string, string> = {
    "x-supacloud-project-ref": projectRef,
    ...(options.preferRegion ? { "x-supacloud-prefer-region": options.preferRegion } : {}),
  };

  const supabase = (
    options.supabase !== undefined
      ? options.supabase
      : options.createSupabaseClient
        ? options.createSupabaseClient(projectUrl, publishableKey, {
            auth: {
              storage,
              ...(options.useAuthLock ? { lock } : {}),
              autoRefreshToken: true,
              persistSession: true,
              detectSessionInUrl: false,
            },
            global: {
              fetch: mpFetch,
              headers: globalHeaders,
            },
            realtime: {
              transport: WebSocketCtor,
            },
          })
        : undefined
  ) as TClient;

  const supabaseAuth = extractSupabaseAuthBridge(supabase);

  const oidc = new SupaCloudFerrisKeyOidcClient({
    baseUrl: projectUrl,
    realm: projectRef,
    clientId: oidcClientId,
    routeStyle: options.oidcRouteStyle ?? "realm",
    apikey: publishableKey,
    fetch: mpFetch,
  });

  const miniAuth = createMiniProgramAuth({
    oidc,
    host,
    storage,
    ...(supabaseAuth ? { supabaseAuth } : {}),
  });

  const getAccessToken = async (): Promise<string | null> => {
    const ferriskeyToken = await miniAuth.getAccessToken();
    if (ferriskeyToken) return ferriskeyToken;
    if (supabaseAuth) {
      const { data } = await supabaseAuth.getSession();
      if (data?.session?.access_token) return data.session.access_token;
    }
    return null;
  };

  const miniStorage = createMiniProgramStorageHelper({
    projectUrl,
    apikey: publishableKey,
    projectRef,
    getAccessToken,
    host,
  });

  const realtimeTransport = new MiniProgramRealtimeTransport({
    projectUrl,
    apikey: publishableKey,
    projectRef,
    getAccessToken,
    host,
    webSocketCtor: WebSocketCtor,
  });

  const realtime = createRealtimeAdapter({
    transport: realtimeTransport,
    projectRef,
  });

  const sync = new SupaCloudSyncClient({
    managementApiUrl,
    projectRef,
    realtimeUrl: projectUrl,
    getAccessToken,
    getSubscriberJwt: getAccessToken,
    transport: mpFetch,
    webSocketFactory: (url: string) =>
      new WebSocketCtor(url) as unknown as import("./sync.js").MinimalShapeWebSocket,
  });

  const mediaOpts = {
    managementApiUrl,
    projectRef,
    storageBaseUrl: projectUrl,
    apikey: publishableKey,
    getAccessToken,
    transport: mpFetch,
  };
  const images = new SupaCloudImagesClient(mediaOpts);
  const pdf = new SupaCloudPdfClient(mediaOpts);
  const video = new SupaCloudVideoClient(mediaOpts);

  let activeOutbox: OfflineCommandOutbox | undefined;
  const unbindLifecycle =
    options.autoBindLifecycle === false
      ? () => {}
      : bindMiniProgramLifecycle({
          host,
          ...(supabaseAuth
            ? {
                supabaseAuth: supabaseAuth as {
                  startAutoRefresh?(): Promise<void> | void;
                  stopAutoRefresh?(): Promise<void> | void;
                },
              }
            : {}),
          realtimeTransport,
          onResume: async () => {
            if (activeOutbox) {
              await activeOutbox.flush();
            }
          },
        });

  const buildBase = (): MiniProgramSupaCloudClientBase<TClient> => ({
    projectUrl,
    projectRef,
    publishableKey,
    oidcClientId,
    host,
    storage,
    lock,
    lsnTracker,
    fetch: mpFetch,
    WebSocket: WebSocketCtor,
    supabase,
    oidc,
    miniAuth,
    miniStorage,
    realtimeTransport,
    realtime,
    sync,
    images,
    pdf,
    video,
    channel: (topic: string, config?: RealtimeChannelConfig) =>
      realtime.channel(topic, config),
    createShapePersistence: <TRecord extends Record<string, unknown> = Record<string, unknown>>(
      persistOpts?: StorageShapePersistenceOptions,
    ) => new StorageShapePersistenceAdapter<TRecord>(storage, persistOpts),
    createOutbox: (
      execute: (entry: OfflineCommandEntry) => Promise<unknown>,
      outboxOpts?: Omit<OfflineCommandOutboxOptions, "execute" | "storage" | "subscribeOnline">,
    ) => {
      const outbox = createOfflineCommandOutbox({
        ...outboxOpts,
        storage: createStorageOutboxStorage({ storage }),
        subscribeOnline: createMiniProgramOnlineSubscriber(host),
        execute,
      });
      activeOutbox = outbox;
      return outbox;
    },
    getAccessToken,
    dispose: () => {
      unbindLifecycle();
      realtimeTransport.disconnect();
    },
    withApp: <TBound extends ProcedureSource>(
      nextApi: TBound,
    ): MiniProgramSupaCloudClientWithApp<TClient, TBound> => {
      const appSurface: MiniProgramApplicationSurface<TBound> = {
        procedures: createProcedureClient(nextApi),
        queryAdapter: (adapterOpts: QueryAdapterOptions) =>
          createQueryAdapter(nextApi, adapterOpts),
      };
      return {
        ...buildBase(),
        app: appSurface,
        procedures: appSurface.procedures,
        queryAdapter: appSurface.queryAdapter,
      };
    },
  });

  const base = buildBase();
  if (options.apiClient !== undefined) {
    return base.withApp(options.apiClient);
  }
  return {
    ...base,
    app: undefined,
    procedures: undefined,
  };
}
