import { describe, expect, test } from "bun:test";
import {
  AuthError,
  createClient,
  FunctionsFetchError,
  FunctionsHttpError,
  FunctionsRelayError,
  type QueryData,
} from "./index";
import { createMiniProgramSupaCloudClient, type MiniProgramHostApi } from "./miniprogram";

type TestDatabase = {
  public: {
    Tables: {
      orders: {
        Row: { id: string; status: string; total_cents: number; secret_note: string | null };
        Insert: { id?: string; status: string; total_cents: number; secret_note?: string | null };
        Update: { status?: string; total_cents?: number; secret_note?: string | null };
        Relationships: [];
      };
    };
    Views: {};
    Functions: {
      sum_orders: {
        Args: { p_status: string };
        Returns: number;
      };
    };
    Enums: {};
    CompositeTypes: {};
  };
};

function makeFakeJwt(payload: Record<string, unknown>): string {
  const b64url = (obj: unknown) =>
    Buffer.from(JSON.stringify(obj), "utf8")
      .toString("base64")
      .replace(/\+/g, "-")
      .replace(/\//g, "_")
      .replace(/=+$/, "");
  return `${b64url({ alg: "ES256", typ: "JWT" })}.${b64url(payload)}.sig`;
}

describe("built-in zero-dependency SupaCloudDataClient & Mini-Program data plane", () => {
  test("executes typed Postrust queries, RPCs, causal LSN forwarding, Storage, Functions, and Zero-Fork FerrisKey OIDC auth", async () => {
    const seenRequests: Array<{ url: string; method: string; headers: Headers; bodyText: string }> = [];
    const nowSec = Math.floor(Date.now() / 1000);
    const freshJwt = makeFakeJwt({
      sub: "11111111-1111-4111-8111-111111111111",
      iss: "https://api.supacloud.example/realms/proj_canteen",
      email: "chef@seagoo.cn",
      role: "authenticated",
      exp: nowSec + 3600,
    });

    const db = createClient<TestDatabase>("https://api.supacloud.example", "sb_publishable_demo", {
      realm: "proj_canteen",
      auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
      global: {
        fetch: async (input, init) => {
          const req = new Request(input, init);
          const bodyText = req.method === "GET" || req.method === "HEAD" ? "" : await req.clone().text();
          seenRequests.push({ url: req.url, method: req.method, headers: req.headers, bodyText });
          const parsedUrl = new URL(req.url);

          if (parsedUrl.pathname.endsWith("/protocol/openid-connect/token")) {
            return Response.json({
              access_token: freshJwt,
              refresh_token: "rt_ferris_2",
              token_type: "Bearer",
              expires_in: 3600,
            });
          }
          if (parsedUrl.pathname.endsWith("/protocol/openid-connect/userinfo")) {
            return Response.json({
              sub: "11111111-1111-4111-8111-111111111111",
              email: "chef@seagoo.cn",
              email_verified: true,
              preferred_username: "chef",
            });
          }
          if (parsedUrl.pathname === "/rest/v1/orders" && req.method === "POST") {
            expect(parsedUrl.searchParams.get("select")).toBe("id,status,total_cents");
            return Response.json(
              [{ id: "ord_1", status: "paid", total_cents: 2500 }],
              { status: 201, headers: { "x-supacloud-lsn": "0/16B3748" } },
            );
          }
          if (parsedUrl.pathname === "/rest/v1/orders" && req.method === "GET") {
            return Response.json(
              [{ id: "ord_1", status: "paid", total_cents: 2500 }],
              { headers: { "content-range": "0-0/1" } },
            );
          }
          if (parsedUrl.pathname === "/rest/v1/rpc/sum_orders") {
            return Response.json(2500);
          }
          if (parsedUrl.pathname === "/storage/v1/object/sign/receipts/2027/ord_1.pdf") {
            return Response.json({ signedURL: "/object/sign/receipts/2027/ord_1.pdf?token=signed_1" });
          }
          if (parsedUrl.pathname === "/functions/v1/relay-err") {
            return Response.json({ message: "relay down" }, { status: 502, headers: { "x-relay-error": "true" } });
          }
          if (parsedUrl.pathname === "/functions/v1/http-err") {
            return Response.json({ code: "DENIED" }, { status: 403 });
          }
          return Response.json({ ok: true });
        },
      },
    });

    // Retired GoTrue password login must fail closed with 410 UPGRADE_TO_OIDC_PKCE
    const retired = await db.auth.signInWithPassword({ email: "a@b.com", password: "pw" });
    expect(retired.data.session).toBeNull();
    expect(retired.error).toBeInstanceOf(AuthError);
    expect(retired.error?.status).toBe(410);
    expect(retired.error?.code).toBe("UPGRADE_TO_OIDC_PKCE");

    // PKCE exchange against Zero-Fork FerrisKey OIDC
    const exchanged = await db.auth.exchangeCodeForSession({
      code: "auth_code_1",
      codeVerifier: "v".repeat(43),
      redirectUri: "https://app.supacloud.example/callback",
    });
    expect(exchanged.error).toBeNull();
    expect(exchanged.data.session?.access_token).toBe(freshJwt);
    expect(exchanged.data.user?.id).toBe("11111111-1111-4111-8111-111111111111");

    const userRes = await db.auth.getUser();
    expect(userRes.data.user?.id).toBe("11111111-1111-4111-8111-111111111111");
    expect(userRes.data.user?.email).toBe("chef@seagoo.cn");

    // Insert captures x-supacloud-lsn and forwards x-supacloud-min-lsn on subsequent read
    const inserted = await db
      .from("orders")
      .insert({ status: "paid", total_cents: 2500 })
      .select("id,status,total_cents")
      .single();
    expect(inserted.error).toBeNull();
    expect(inserted.data).toEqual({ id: "ord_1", status: "paid", total_cents: 2500 });

    const listQuery = db
      .from("orders")
      .select("id,status,total_cents", { count: "exact" })
      .eq("status", "paid")
      .order("total_cents", { ascending: false })
      .range(0, 9);
    type ProjectedRows = QueryData<typeof listQuery>;
    const listRes = await listQuery;
    const typedRows: ProjectedRows = listRes.data ?? [];
    expect(typedRows).toEqual([{ id: "ord_1", status: "paid", total_cents: 2500 }]);
    expect(listRes.count).toBe(1);

    const getOrderReq = seenRequests.find((r) => r.url.includes("/rest/v1/orders?") && r.method === "GET");
    expect(getOrderReq?.headers.get("authorization")).toBe(`Bearer ${freshJwt}`);
    expect(getOrderReq?.headers.get("x-supacloud-min-lsn")).toBe("0/16B3748");

    const rpcRes = await db.rpc("sum_orders", { p_status: "paid" });
    expect(rpcRes.data).toBe(2500);

    // Storage public & signed URLs
    expect(db.storage.from("receipts").getPublicUrl("2027/ord_1.pdf").data.publicUrl).toBe(
      "https://api.supacloud.example/storage/v1/object/public/receipts/2027/ord_1.pdf",
    );
    const signed = await db.storage.from("receipts").createSignedUrl("2027/ord_1.pdf", 300);
    expect(signed.data?.signedUrl).toBe(
      "https://api.supacloud.example/storage/v1/object/sign/receipts/2027/ord_1.pdf?token=signed_1",
    );

    // Functions error classification
    const relayRes = await db.functions.invoke("relay-err");
    expect(relayRes.error).toBeInstanceOf(FunctionsRelayError);
    const httpRes = await db.functions.invoke("http-err");
    expect(httpRes.error).toBeInstanceOf(FunctionsHttpError);

    const offlineDb = createClient("https://api.supacloud.example", "sb_publishable_demo", {
      auth: { persistSession: false, autoRefreshToken: false },
      global: {
        fetch: async () => {
          throw new TypeError("network down");
        },
      },
    });
    const fetchErrRes = await offlineDb.functions.invoke("offline-fn");
    expect(fetchErrRes.error).toBeInstanceOf(FunctionsFetchError);
  });

  test("createMiniProgramSupaCloudClient<Database> exposes built-in mp.from / mp.rpc / mp.db sharing one wx FerrisKey session", async () => {
    const store = new Map<string, unknown>();
    const nowSec = Math.floor(Date.now() / 1000);
    const mpJwt = makeFakeJwt({
      sub: "22222222-2222-4222-8222-222222222222",
      role: "authenticated",
      exp: nowSec + 3600,
    });
    const requestAuthHeaders: string[] = [];

    const host: MiniProgramHostApi = {
      getStorageSync: (k) => store.get(k),
      setStorageSync: (k, v) => {
        store.set(k, v);
      },
      removeStorageSync: (k) => {
        store.delete(k);
      },
      login: ({ success }) => {
        success?.({ code: "wx_code_builtin", errMsg: "login:ok" });
      },
      request: (opts) => {
        const lowerHeaders = Object.fromEntries(
          Object.entries(opts.header ?? {}).map(([k, v]) => [k.toLowerCase(), v]),
        );
        if (opts.url.endsWith("/auth/v1/wechat/miniprogram")) {
          opts.success?.({
            statusCode: 200,
            header: { "content-type": "application/json" },
            data: JSON.stringify({
              access_token: mpJwt,
              refresh_token: "wx_rt_builtin",
              token_type: "Bearer",
              expires_in: 3600,
              user: { id: "22222222-2222-4222-8222-222222222222", is_new_user: false },
            }),
          });
          return { abort() {} };
        }
        if (opts.url.includes("/rest/v1/orders")) {
          requestAuthHeaders.push(lowerHeaders["authorization"] ?? "");
          opts.success?.({
            statusCode: 200,
            header: { "content-type": "application/json", "content-range": "0-0/1" },
            data: JSON.stringify([{ id: "mp_ord_1", status: "paid", total_cents: 1800 }]),
          });
          return { abort() {} };
        }
        if (opts.url.includes("/rest/v1/rpc/sum_orders")) {
          requestAuthHeaders.push(lowerHeaders["authorization"] ?? "");
          opts.success?.({
            statusCode: 200,
            header: { "content-type": "application/json" },
            data: "1800",
          });
          return { abort() {} };
        }
        opts.success?.({ statusCode: 200, header: { "content-type": "application/json" }, data: "{}" });
        return { abort() {} };
      },
      connectSocket: () => ({
        send() {},
        close() {},
        onOpen() {},
        onMessage() {},
        onError() {},
        onClose() {},
      }),
    };

    const mp = createMiniProgramSupaCloudClient<TestDatabase>({
      host,
      projectUrl: "https://mp.supacloud.example",
      projectRef: "proj_mp",
      publishableKey: "sb_publishable_mp",
    });

    await mp.miniAuth.ensureSession();

    const ordersRes = await mp.from("orders").select("id,status,total_cents", { count: "exact" });
    expect(ordersRes.error).toBeNull();
    expect(ordersRes.data).toEqual([{ id: "mp_ord_1", status: "paid", total_cents: 1800 }]);
    expect(ordersRes.count).toBe(1);

    const sumRes = await mp.rpc("sum_orders", { p_status: "paid" });
    expect(sumRes.error).toBeNull();
    expect(sumRes.data).toBe(1800);
    expect(requestAuthHeaders).toEqual([`Bearer ${mpJwt}`, `Bearer ${mpJwt}`]);
  });
});
