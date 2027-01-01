import { describe, expect, test } from "bun:test";
import { createClient } from "@supabase/supabase-js";
import { createSupaCloudClient } from "./index";
import {
  createMiniProgramAbortController,
  createMiniProgramFetch,
  createMiniProgramLock,
  createMiniProgramStorage,
  createMiniProgramSupaCloudClient,
  createMiniProgramWebSocketConstructor,
  createPkceChallenge,
  detectMiniProgramHost,
  MiniProgramRealtimeTransport,
  StorageShapePersistenceAdapter,
  SupaCloudApiError,
  SupaCloudShapeStore,
  type MiniProgramConnectSocketOptions,
  type MiniProgramDownloadOptions,
  type MiniProgramHostLike,
  type MiniProgramNetworkStatusResult,
  type MiniProgramRequestOptions,
  type MiniProgramSocketTask,
  type MiniProgramUploadOptions,
} from "./miniprogram";
import { encodeBase64Url, encodeUtf8PureJs, encodeUtf8String, sha256PureJs } from "./runtime-compat";

const TEST_ORIGIN = "https://project.example.com";

function makeFerrisKeyJwt(claims: Record<string, unknown>): string {
  const header = encodeBase64Url(encodeUtf8PureJs(JSON.stringify({ alg: "ES256", typ: "JWT" })));
  const payload = encodeBase64Url(encodeUtf8PureJs(JSON.stringify(claims)));
  const sig = encodeBase64Url(encodeUtf8PureJs("ferriskey-es256-signature-stub"));
  return `${header}.${payload}.${sig}`;
}

interface MockSocketRecord {
  url: string;
  headers: Record<string, string>;
  sent: Array<string | ArrayBuffer>;
  closed: boolean;
  triggerOpen: (header?: Record<string, string>) => void;
  triggerMessage: (data: string | ArrayBuffer) => void;
  triggerClose: (code?: number, reason?: string) => void;
  triggerError: (errMsg?: string) => void;
}

function createMockWechatHost() {
  const kv = new Map<string, unknown>();
  const requests: MiniProgramRequestOptions[] = [];
  const uploads: MiniProgramUploadOptions[] = [];
  const downloads: MiniProgramDownloadOptions[] = [];
  const sockets: MockSocketRecord[] = [];
  const appShowListeners = new Set<(res: unknown) => void>();
  const appHideListeners = new Set<() => void>();
  const netListeners = new Set<(res: MiniProgramNetworkStatusResult) => void>();

  let loginCalls = 0;
  let nextHandler: (req: MiniProgramRequestOptions) => {
    statusCode: number;
    header?: Record<string, string>;
    data: string | ArrayBuffer | Record<string, unknown>;
    chunks?: Uint8Array[];
  } = () => ({
    statusCode: 200,
    header: { "content-type": "application/json" },
    data: JSON.stringify({ ok: true }),
  });

  const host: MiniProgramHostLike = {
    request(options) {
      requests.push(options);
      let aborted = false;
      const chunkListeners: Array<(res: { data: ArrayBuffer }) => void> = [];
      const timer = setTimeout(() => {
        if (aborted) return;
        const reply = nextHandler(options);
        if (options.enableChunked && reply.chunks) {
          for (const chunk of reply.chunks) {
            const copy = new Uint8Array(chunk.byteLength);
            copy.set(chunk);
            for (const listener of chunkListeners) {
              listener({ data: copy.buffer });
            }
          }
        }
        options.success?.({
          statusCode: reply.statusCode,
          header: reply.header ?? { "content-type": "application/json" },
          data: reply.data,
        });
        options.complete?.();
      }, 2);

      return {
        abort() {
          if (aborted) return;
          aborted = true;
          clearTimeout(timer);
          options.fail?.({ errMsg: "request:fail abort" });
          options.complete?.();
        },
        onChunkReceived(cb) {
          chunkListeners.push(cb);
        },
      };
    },

    login(options) {
      loginCalls += 1;
      const seq = loginCalls;
      setTimeout(() => {
        options.success?.({ code: `wx_login_code_${seq}`, errMsg: "login:ok" });
      }, 5);
    },

    checkSession(options) {
      options.success?.();
    },

    getStorageSync(key) {
      return kv.get(key);
    },
    setStorageSync(key, data) {
      kv.set(key, data);
    },
    removeStorageSync(key) {
      kv.delete(key);
    },
    getStorageInfoSync() {
      return { keys: [...kv.keys()], currentSize: kv.size, limitSize: 10240 };
    },

    uploadFile(options) {
      uploads.push(options);
      let aborted = false;
      const progressListeners: Array<
        (evt: { progress: number; totalBytesSent: number; totalBytesExpectedToSend: number }) => void
      > = [];
      const timer = setTimeout(() => {
        if (aborted) return;
        for (const cb of progressListeners) {
          cb({ progress: 50, totalBytesSent: 512, totalBytesExpectedToSend: 1024 });
          cb({ progress: 100, totalBytesSent: 1024, totalBytesExpectedToSend: 1024 });
        }
        options.success?.({
          statusCode: 200,
          data: JSON.stringify({
            Key: `${options.url.split("/object/")[1]}`,
            Id: "obj_mp_01",
          }),
        });
      }, 3);
      return {
        abort() {
          aborted = true;
          clearTimeout(timer);
          options.fail?.({ errMsg: "uploadFile:fail abort" });
        },
        onProgressUpdate(cb) {
          progressListeners.push(cb);
        },
      };
    },

    downloadFile(options) {
      downloads.push(options);
      let aborted = false;
      const progressListeners: Array<
        (evt: { progress: number; totalBytesWritten: number; totalBytesExpectedToWrite: number }) => void
      > = [];
      const timer = setTimeout(() => {
        if (aborted) return;
        for (const cb of progressListeners) {
          cb({ progress: 100, totalBytesWritten: 2048, totalBytesExpectedToWrite: 2048 });
        }
        options.success?.({
          statusCode: 200,
          tempFilePath: "/tmp/mp_downloaded_contract.pdf",
          ...(options.filePath ? { filePath: options.filePath } : {}),
          header: { "content-type": "application/pdf" },
        });
      }, 3);
      return {
        abort() {
          aborted = true;
          clearTimeout(timer);
          options.fail?.({ errMsg: "downloadFile:fail abort" });
        },
        onProgressUpdate(cb) {
          progressListeners.push(cb);
        },
      };
    },

    connectSocket(options: MiniProgramConnectSocketOptions): MiniProgramSocketTask {
      const openCbs: Array<(res: { header?: Record<string, string> }) => void> = [];
      const closeCbs: Array<(res: { code?: number; reason?: string }) => void> = [];
      const errCbs: Array<(err: { errMsg?: string }) => void> = [];
      const msgCbs: Array<(res: { data: string | ArrayBuffer }) => void> = [];

      const rec: MockSocketRecord = {
        url: options.url,
        headers: options.header ?? {},
        sent: [],
        closed: false,
        triggerOpen(header) {
          for (const cb of openCbs) cb({ ...(header ? { header } : {}) });
        },
        triggerMessage(data) {
          for (const cb of msgCbs) cb({ data });
        },
        triggerClose(code = 1000, reason = "") {
          rec.closed = true;
          for (const cb of closeCbs) cb({ code, reason });
        },
        triggerError(errMsg = "socket error") {
          for (const cb of errCbs) cb({ errMsg });
        },
      };
      sockets.push(rec);

      return {
        send({ data, success }) {
          rec.sent.push(data);
          success?.();
        },
        close(closeOpts) {
          if (!rec.closed) {
            rec.triggerClose(closeOpts?.code ?? 1000, closeOpts?.reason ?? "");
          }
          closeOpts?.success?.();
        },
        onOpen(cb) {
          openCbs.push(cb);
        },
        onClose(cb) {
          closeCbs.push(cb);
        },
        onError(cb) {
          errCbs.push(cb);
        },
        onMessage(cb) {
          msgCbs.push(cb);
        },
      };
    },

    onAppShow(cb) {
      appShowListeners.add(cb);
    },
    offAppShow(cb) {
      appShowListeners.delete(cb);
    },
    onAppHide(cb) {
      appHideListeners.add(cb);
    },
    offAppHide(cb) {
      appHideListeners.delete(cb);
    },
    onNetworkStatusChange(cb) {
      netListeners.add(cb);
    },
    offNetworkStatusChange(cb) {
      netListeners.delete(cb);
    },

    requestSubscribeMessage(options) {
      const result: Record<string, string> = {};
      for (const id of options.tmplIds) {
        result[id] = id.includes("ban") ? "ban" : id.includes("reject") ? "reject" : "accept";
      }
      options.success?.(result);
    },
  };

  return {
    host,
    kv,
    requests,
    uploads,
    downloads,
    sockets,
    getLoginCalls: () => loginCalls,
    setHandler: (fn: typeof nextHandler) => {
      nextHandler = fn;
    },
    emitAppShow: () => {
      for (const cb of [...appShowListeners]) cb({});
    },
    emitAppHide: () => {
      for (const cb of [...appHideListeners]) cb();
    },
    emitNetworkChange: (isConnected: boolean, networkType = "wifi") => {
      for (const cb of [...netListeners]) cb({ isConnected, networkType });
    },
  };
}

async function withMiniProgramBareSandbox<T>(
  wxHost: MiniProgramHostLike,
  work: () => Promise<T>,
): Promise<T> {
  const g = globalThis as Record<string, unknown>;
  const saved = {
    fetch: g["fetch"],
    Request: g["Request"],
    Response: g["Response"],
    Headers: g["Headers"],
    WebSocket: g["WebSocket"],
    AbortController: g["AbortController"],
    TextEncoder: g["TextEncoder"],
    TextDecoder: g["TextDecoder"],
    atob: g["atob"],
    btoa: g["btoa"],
    wx: g["wx"],
  };
  const origCrypto = globalThis.crypto;
  const strippedCrypto = {
    getRandomValues: (buf: Uint8Array) => origCrypto.getRandomValues(buf),
  };

  g["fetch"] = undefined;
  g["Request"] = undefined;
  g["Response"] = undefined;
  g["Headers"] = undefined;
  g["WebSocket"] = undefined;
  g["AbortController"] = undefined;
  g["TextEncoder"] = undefined;
  g["TextDecoder"] = undefined;
  g["atob"] = undefined;
  g["btoa"] = undefined;
  g["wx"] = wxHost;
  Object.defineProperty(globalThis, "crypto", {
    value: strippedCrypto,
    configurable: true,
    writable: true,
  });

  try {
    return await work();
  } finally {
    g["fetch"] = saved.fetch;
    g["Request"] = saved.Request;
    g["Response"] = saved.Response;
    g["Headers"] = saved.Headers;
    g["WebSocket"] = saved.WebSocket;
    g["AbortController"] = saved.AbortController;
    g["TextEncoder"] = saved.TextEncoder;
    g["TextDecoder"] = saved.TextDecoder;
    g["atob"] = saved.atob;
    g["btoa"] = saved.btoa;
    if (saved.wx === undefined) delete g["wx"];
    else g["wx"] = saved.wx;
    Object.defineProperty(globalThis, "crypto", {
      value: origCrypto,
      configurable: true,
      writable: true,
    });
  }
}

describe("@supacloud/js/miniprogram out-of-the-box suite", () => {
  test("runs end-to-end in a stripped Mini-Program JSCore sandbox without fetch/Request/Response/Headers/WebSocket/atob/btoa/crypto.subtle", async () => {
    const mock = createMockWechatHost();

    // Known NIST SHA-256("abc") vector check on pure-JS fallback
    const abcDigest = sha256PureJs(encodeUtf8String("abc"));
    const abcHex = [...abcDigest].map((b) => b.toString(16).padStart(2, "0")).join("");
    expect(abcHex).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");

    const expSec = Math.floor(Date.now() / 1000) + 3600;
    const jwtTok1 = makeFerrisKeyJwt({
      sub: "550e8400-e29b-41d4-a716-446655440000",
      exp: expSec,
      role: "authenticated",
      email: "oMini001@wechat.supacloud.local",
    });
    const jwtRefreshed2 = makeFerrisKeyJwt({
      sub: "550e8400-e29b-41d4-a716-446655440000",
      exp: expSec + 3600,
      role: "authenticated",
      phone_number: "+8613800138000",
    });

    mock.setHandler((req) => {
      if (req.url.endsWith("/auth/v1/wechat/miniprogram")) {
        const body = JSON.parse(String(req.data)) as Record<string, unknown>;
        return {
          statusCode: 200,
          header: { "content-type": "application/json", "x-supacloud-lsn": "0/16B3748" },
          data: JSON.stringify({
            access_token: jwtTok1,
            refresh_token: "fk_rt_1",
            token_type: "Bearer",
            expires_in: 3600,
            user: {
              id: "550e8400-e29b-41d4-a716-446655440000",
              phone: body["phone_code"] ? "+8613800138000" : null,
              user_metadata: body["user_info"] ?? {},
            },
            wechat: {
              provider: "wechat_miniprogram",
              openid: "oMini001",
              phone_bound: Boolean(body["phone_code"]),
              engine: "ferriskey",
            },
          }),
        };
      }
      if (req.url.endsWith("/auth/v1/user")) {
        // Zero-Fork FerrisKey OIDC /userinfo returns `sub` (no legacy GoTrue `id`)
        return {
          statusCode: 200,
          header: { "content-type": "application/json" },
          data: JSON.stringify({
            sub: "550e8400-e29b-41d4-a716-446655440000",
            email: "oMini001@wechat.supacloud.local",
            phone_number: "+8613800138000",
            name: "小程序用户",
          }),
        };
      }
      if (req.url.endsWith("/realms/proj_1/protocol/openid-connect/token")) {
        // Zero-Fork FerrisKey OIDC /token returns OIDC tokens without a `user` field
        return {
          statusCode: 200,
          header: { "content-type": "application/json" },
          data: JSON.stringify({
            access_token: jwtRefreshed2,
            refresh_token: "fk_rt_2",
            token_type: "Bearer",
            expires_in: 3600,
          }),
        };
      }
      if (req.url.includes("/rest/v1/daily_menus")) {
        return {
          statusCode: 200,
          header: { "content-type": "application/json" },
          data: JSON.stringify([{ id: "m1", dish_name: "红烧肉" }]),
        };
      }
      return {
        statusCode: 200,
        header: { "content-type": "application/json" },
        data: JSON.stringify({ ok: true }),
      };
    });

    await withMiniProgramBareSandbox(mock.host, async () => {
      expect(globalThis.fetch).toBeUndefined();
      expect(globalThis.Request).toBeUndefined();
      expect(globalThis.Response).toBeUndefined();
      expect(globalThis.Headers).toBeUndefined();
      expect(globalThis.WebSocket).toBeUndefined();
      expect(globalThis.AbortController).toBeUndefined();
      expect(globalThis.TextEncoder).toBeUndefined();
      expect(globalThis.TextDecoder).toBeUndefined();
      expect(globalThis.atob).toBeUndefined();
      expect(globalThis.btoa).toBeUndefined();
      expect(globalThis.crypto.subtle).toBeUndefined();

      const detected = detectMiniProgramHost();
      expect(detected?.platform).toBe("wechat");

      // Pure-JS PKCE works even BEFORE any global polyfills are installed!
      const pkce = await createPkceChallenge(32);
      expect(pkce.codeChallengeMethod).toBe("S256");
      expect(pkce.codeVerifier.length).toBeGreaterThanOrEqual(43);
      expect(pkce.codeChallenge.length).toBe(43);

      const mp = createMiniProgramSupaCloudClient({
        projectUrl: TEST_ORIGIN,
        projectRef: "proj_1",
        publishableKey: "sb_publishable_proj_test",
        createSupabaseClient: createClient,
      });

      // Verify non-destructive polyfills rescued missing globals for @supabase/postgrest-js & auth-js
      expect(typeof globalThis.Headers).toBe("function");
      expect(typeof globalThis.AbortController).toBe("function");
      expect(typeof globalThis.TextEncoder).toBe("function");
      expect(typeof globalThis.TextDecoder).toBe("function");
      expect(typeof globalThis.atob).toBe("function");
      expect(typeof globalThis.btoa).toBe("function");

      // 1. 5 concurrent signIn() calls deduplicate into a single wx.login() call!
      const results = await Promise.all([
        mp.miniAuth.signIn(),
        mp.miniAuth.signIn(),
        mp.miniAuth.signIn(),
        mp.miniAuth.signIn(),
        mp.miniAuth.signIn(),
      ]);
      expect(mock.getLoginCalls()).toBe(1);
      expect(results[0]?.access_token).toBe(jwtTok1);
      expect(results[0]?.wechat?.engine).toBe("ferriskey");

      // Session was persisted into wx.setStorageSync AND FerrisKey /userinfo `sub -> id` succeeded!
      const activeToken = await mp.getAccessToken();
      expect(activeToken).toBe(jwtTok1);
      const { data: userRes } = await mp.supabase!.auth.getUser();
      expect(userRes.user?.id).toBe("550e8400-e29b-41d4-a716-446655440000");

      // Standalone zero-supabase-js FerrisKey Mini-Program client reads persisted session from wx storage
      const standaloneMp = createMiniProgramSupaCloudClient({
        projectUrl: TEST_ORIGIN,
        projectRef: "proj_1",
        publishableKey: "sb_publishable_proj_test",
      });
      expect(await standaloneMp.getAccessToken()).toBe(jwtTok1);
      standaloneMp.dispose();

      // 2. Subsequent Postrust REST query automatically carries causal x-supacloud-min-lsn & x-supacloud-project-ref
      const { data: menus, error: menuErr } = await mp.supabase!.from("daily_menus").select("*");
      expect(menuErr).toBeNull();
      expect(menus).toEqual([{ id: "m1", dish_name: "红烧肉" }]);
      const menuReq = mock.requests.find((r) => r.url.includes("/rest/v1/daily_menus"))!;
      expect(menuReq.header?.["x-supacloud-project-ref"]).toBe("proj_1");
      expect(menuReq.header?.["x-supacloud-min-lsn"]).toBe("0/16B3748");

      // 3. PR #3722 Zero-Fork FerrisKey refresh_token rewrite + OIDC JWT `user` synthesis!
      const refreshRes = await mp.fetch(
        `${TEST_ORIGIN}/auth/v1/token?grant_type=refresh_token`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            apikey: "sb_publishable_proj_test",
            authorization: "Bearer stale_token",
            "x-project-ref": "retired_header",
          },
          body: JSON.stringify({ refresh_token: "fk_rt_1" }),
        },
      );
      expect(refreshRes.ok).toBe(true);
      const refreshJson = (await refreshRes.json()) as {
        access_token: string;
        user?: { id?: string; phone?: string };
      };
      expect(refreshJson.access_token).toBe(jwtRefreshed2);
      expect(refreshJson.user?.id).toBe("550e8400-e29b-41d4-a716-446655440000");
      expect(refreshJson.user?.phone).toBe("+8613800138000");

      const fkReq = mock.requests.find((r) =>
        r.url.endsWith("/realms/proj_1/protocol/openid-connect/token"),
      )!;
      expect(fkReq).toBeDefined();
      expect(fkReq.header?.["content-type"]).toBe("application/x-www-form-urlencoded");
      expect(fkReq.header?.["authorization"]).toBeUndefined();
      expect(fkReq.header?.["x-project-ref"]).toBeUndefined();
      expect(fkReq.header?.["x-supacloud-project-ref"]).toBe("proj_1");
      expect(String(fkReq.data)).toContain("grant_type=refresh_token");
      expect(String(fkReq.data)).toContain("client_id=proj_1-web");
      expect(String(fkReq.data)).toContain("refresh_token=fk_rt_1");

      // 4. <button open-type="getPhoneNumber"> user denial vs verified binding
      let deniedCode = "";
      try {
        await mp.miniAuth.bindPhoneNumber({
          errMsg: "getPhoneNumber:fail user deny",
          errno: 1400001,
        });
      } catch (err) {
        if (err instanceof SupaCloudApiError) {
          deniedCode = err.code ?? "";
        }
      }
      expect(deniedCode).toBe("WECHAT_PHONE_AUTH_DENIED");

      const bound = await mp.miniAuth.bindPhoneNumber({
        errMsg: "getPhoneNumber:ok",
        code: "wx_phone_button_code_99",
      });
      expect(bound.wechat?.phone_bound).toBe(true);
      expect(bound.user?.["phone"]).toBe("+8613800138000");

      // 5. Subscribe messages classification
      const subResult = await mp.miniAuth.requestSubscribeMessages([
        "tmpl_order_accept",
        "tmpl_promo_reject",
        "tmpl_spam_ban",
      ]);
      expect(subResult.accepted).toEqual(["tmpl_order_accept"]);
      expect(subResult.rejected).toEqual(["tmpl_promo_reject"]);
      expect(subResult.banned).toEqual(["tmpl_spam_ban"]);

      // 6. Direct wx.uploadFile & wx.downloadFile with progress and auth headers
      const progressSteps: number[] = [];
      const uploaded = await mp.miniStorage.upload({
        bucket: "canteen-receipts",
        path: "2027/01/receipt-01.jpg",
        filePath: "/tmp/camera_01.jpg",
        upsert: true,
        onProgress: (p) => progressSteps.push(p.progress),
      });
      expect(uploaded.id).toBe("obj_mp_01");
      expect(progressSteps).toEqual([50, 100]);
      expect(mock.uploads[0]?.header?.["x-upsert"]).toBe("true");
      expect(mock.uploads[0]?.header?.["authorization"]).toContain("Bearer ");
      expect(mock.uploads[0]?.header?.["x-supacloud-project-ref"]).toBe("proj_1");

      const downloaded = await mp.miniStorage.download({
        bucket: "canteen-receipts",
        path: "2027/01/statement.pdf",
      });
      expect(downloaded.tempFilePath).toBe("/tmp/mp_downloaded_contract.pdf");
      expect(mock.downloads[0]?.header?.["authorization"]).toContain("Bearer ");

      mp.dispose();
    });
  });

  test("enforces 5-socket WeChat limit, multiplexes Realtime channels on 1 socket, and recovers Shapes + Outbox on foreground/online", async () => {
    const mock = createMockWechatHost();
    const wsOrigin = TEST_ORIGIN.replace("https://", "wss://");

    // 1. 5-Socket concurrency guard
    const WsCtor = createMiniProgramWebSocketConstructor({
      host: mock.host,
      maxConcurrentSockets: 5,
    });
    const opened = Array.from({ length: 5 }, (_, idx) => new WsCtor(`${wsOrigin}/ws/${idx}`));
    expect(WsCtor.activeCount()).toBe(5);
    expect(() => new WsCtor(`${wsOrigin}/ws/overflow`)).toThrow(
      /concurrency limit \(5\)/,
    );
    opened[0]!.close();
    expect(WsCtor.activeCount()).toBe(4);
    const sixth = new WsCtor(`${wsOrigin}/ws/reused`);
    expect(WsCtor.activeCount()).toBe(5);
    for (const s of [...opened, sixth]) s.close();
    expect(WsCtor.activeCount()).toBe(0);

    // 2. Single-socket multiplexed RealtimeTransport + pgoutput table_invalidated + onAppShow recovery
    const transport = new MiniProgramRealtimeTransport({
      projectUrl: TEST_ORIGIN,
      apikey: "sb_publishable_proj",
      projectRef: "proj_1",
      getAccessToken: () => "jwt_live_1",
      host: mock.host,
    });

    const receivedTicks: Array<{ schema: string; table: string; op: string; lsn?: string }> = [];
    const mp = createMiniProgramSupaCloudClient({
      projectUrl: TEST_ORIGIN,
      projectRef: "proj_1",
      publishableKey: "sb_publishable_proj",
      host: mock.host,
    });

    const ch1 = mp.channel("orders-feed");
    const ch2 = mp.channel("menus-feed");
    ch1
      .onTableInvalidated({ schema: "public", table: "orders" }, (tick) => {
        receivedTicks.push(tick);
      })
      .subscribe();
    ch2.on("broadcast", { event: "ping" }, () => {}).subscribe();

    // Both logical channels share ONE underlying wx.connectSocket connection!
    expect(mp.WebSocket.activeCount()).toBe(1);
    const activeSocket = mock.sockets[mock.sockets.length - 1]!;
    activeSocket.triggerOpen();
    await new Promise((r) => setTimeout(r, 10));

    // Deliver native pgoutput table_invalidated frame
    activeSocket.triggerMessage(
      JSON.stringify({
        topic: "realtime:orders-feed",
        event: "broadcast",
        payload: {
          type: "broadcast",
          event: "table_invalidated",
          payload: {
            schema: "public",
            table: "orders",
            op: "INSERT",
            lsn: "0/1800A00",
          },
        },
        ref: "10",
      }),
    );
    expect(receivedTicks).toEqual([
      { schema: "public", table: "orders", op: "INSERT", lsn: "0/1800A00" },
    ]);

    // Simulate WeChat background suspension closing socket, then foreground onAppShow auto-reconnect
    activeSocket.triggerClose(1006, "wechat_background_suspend");
    expect(mp.WebSocket.activeCount()).toBe(0);

    // 3. Offline command outbox queued while offline flushes automatically on network/foreground recovery!
    const flushedCommands: string[] = [];
    const outbox = mp.createOutbox(async (entry) => {
      flushedCommands.push(`${entry.command}:${entry.idempotencyKey}`);
      return { ok: true };
    });
    const stopSync = outbox.startOnlineSync();
    await outbox.enqueue({
      command: "canteen.placeOrder",
      payload: { dishId: "d_1" },
      idempotencyKey: "idem_mp_order_01",
    });
    expect((await outbox.list()).length).toBe(1);

    // Trigger Mini-Program foreground / network reconnect
    mock.emitNetworkChange(true, "5g");
    await new Promise((r) => setTimeout(r, 25));

    expect(flushedCommands).toEqual(["canteen.placeOrder:idem_mp_order_01"]);
    expect((await outbox.list()).length).toBe(0);
    expect(mp.WebSocket.activeCount()).toBe(1);

    // 4. StorageShapePersistenceAdapter cold-start hydration over wx.getStorageSync (zero IndexedDB)
    const shapeAdapter = mp.createShapePersistence<{ id: string; title: string }>();
    const store1 = new SupaCloudShapeStore<{ id: string; title: string }>();
    await store1.attachPersistence("daily_menus_v1", shapeAdapter);
    store1.applySnapshotPayload({
      mode: "initial",
      offset: 42,
      lsn: "0/1900000",
      row_count: 2,
      truncated: false,
      has_more: false,
      rows: [
        { key: "m1", record: { id: "m1", title: "宫保鸡丁" } },
        { key: "m2", record: { id: "m2", title: "清蒸鲈鱼" } },
      ],
    });
    store1.applyChange({
      offset: 43,
      op: "update",
      key: "m2",
      record: { id: "m2", title: "清蒸鲈鱼（少盐）" },
      ts_ms: Date.now(),
    });
    await store1.flushPersistence();

    const coldStore = new SupaCloudShapeStore<{ id: string; title: string }>();
    await coldStore.attachPersistence("daily_menus_v1", new StorageShapePersistenceAdapter(mp.storage));
    expect(coldStore.offset).toBe(43);
    expect(coldStore.lsn).toBe("0/1900000");
    expect(coldStore.get("m2")?.title).toBe("清蒸鲈鱼（少盐）");

    stopSync();
    transport.disconnect();
    mp.dispose();
  });

  test("supports FIFO Mini-Program lock, AbortController cancellation, chunked streaming, and root createSupaCloudClient transport forwarding", async () => {
    const mock = createMockWechatHost();

    // 1. FIFO lock serialization
    const lock = createMiniProgramLock();
    const order: string[] = [];
    await Promise.all([
      lock("token-refresh", 5000, async () => {
        order.push("start-1");
        await new Promise((r) => setTimeout(r, 15));
        order.push("end-1");
      }),
      lock("token-refresh", 5000, async () => {
        order.push("start-2");
        order.push("end-2");
      }),
    ]);
    expect(order).toEqual(["start-1", "end-1", "start-2", "end-2"]);

    // 2. Chunked streaming + AbortSignal cancellation
    mock.setHandler((req) => {
      if (req.url.endsWith("/v1/projects/proj_1/tasks/task_01")) {
        return {
          statusCode: 200,
          header: { "content-type": "application/json" },
          data: JSON.stringify({
            id: "task_01",
            project_ref: "proj_1",
            status: "succeeded",
            result: { settled_cents: 12800 },
          }),
        };
      }
      if (req.url.includes("/render/pdf/pages/")) {
        return {
          statusCode: 200,
          header: { "content-type": "application/json" },
          data: JSON.stringify({
            total_pages: 1,
            dpi: 150,
            content_type: "image/webp",
            pages: [
              {
                page: 1,
                content_type: "image/webp",
                byte_length: 4,
                data_base64: "AQIDBA==",
              },
            ],
          }),
        };
      }
      return {
        statusCode: 200,
        header: { "content-type": "text/event-stream" },
        data: "",
        chunks: [encodeUtf8String("data: chunk1\n\n"), encodeUtf8String("data: chunk2\n\n")],
      };
    });

    const chunkedFetch = createMiniProgramFetch({
      host: mock.host,
      projectRef: "proj_1",
      enableChunked: true,
    });
    const streamResp = await chunkedFetch(`${TEST_ORIGIN}/ai/stream`, { method: "POST" });
    expect(await streamResp.text()).toBe("data: chunk1\n\ndata: chunk2\n\n");

    // Abort cancellation
    const ctrl = createMiniProgramAbortController();
    ctrl.abort();
    let abortedCaught = false;
    try {
      await chunkedFetch(`${TEST_ORIGIN}/aborted`, { signal: ctrl.signal });
    } catch {
      abortedCaught = true;
    }
    expect(abortedCaught).toBe(true);

    // 3. Root createSupaCloudClient({ fetch: mpFetch }) works with globalThis.fetch stripped!
    const mpStorage = createMiniProgramStorage({ host: mock.host });
    const mpFetch = createMiniProgramFetch({
      host: mock.host,
      projectRef: "proj_1",
      apikey: "sb_publishable_proj",
    });
    const supabase = createClient(TEST_ORIGIN, "sb_publishable_proj", {
      auth: {
        storage: mpStorage,
        persistSession: false,
        autoRefreshToken: false,
        detectSessionInUrl: false,
      },
      global: { fetch: mpFetch },
    });

    await withMiniProgramBareSandbox(mock.host, async () => {
      const rootClient = createSupaCloudClient({
        supabase,
        managementApiUrl: TEST_ORIGIN,
        projectRef: "proj_1",
        fetch: mpFetch,
        oidcClientId: "proj_1-miniprogram",
        getAccessToken: () => "es256_root_tok",
      });

      expect(rootClient.auth.oidc.clientId).toBe("proj_1-miniprogram");
      const task = await rootClient.tasks.get("task_01");
      expect(task.status).toBe("succeeded");

      // Pure-JS Base64 PDF batch decoding works with globalThis.atob === undefined!
      const batch = await rootClient.pdf.renderObjectPages("contracts", "a.pdf", [1]);
      expect([...batch.pages[0]!.bytes]).toEqual([1, 2, 3, 4]);
    });
  });
});
