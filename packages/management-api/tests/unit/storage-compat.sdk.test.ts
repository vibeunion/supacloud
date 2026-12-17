import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { Elysia } from "elysia";
import { config } from "../../src/config";
import { storageCompatInternals, storageCompatRoutes } from "../../src/routes/storage-compat";
import { StorageRLS, mockBuckets, mockObjects } from "../../src/services/storage-rls";
import * as dbModule from "../../src/db";
import { StorageService } from "../../src/services/storage.service";
import { SignedStore, TusStore, type TusUpload } from "../../src/services/storage-store";
import { storageVectorInternals } from "../../src/services/storage-vector.service";
import { storagePostprocessService } from "../../src/services/storage-postprocess.service";
import { transformResultCache } from "../../src/services/transform-cache.service";
import { renderRequestMetrics, resetRequestMetricsForTests } from "../../src/utils/observability";
import { createClient } from "@supabase/supabase-js";

const BASE = "http://localhost";

const testApp = new Elysia({ prefix: "/storage/v1" }).use(storageCompatRoutes);

function request(path: string, init?: RequestInit) {
  return testApp.handle(new Request(`${BASE}${path}`, init));
}

beforeEach(() => {
  mockBuckets.clear();
  mockObjects.clear();
  transformResultCache.clear();
  storageVectorInternals.resetMockStore();
  config.storageSigningSecret = "test-storage-signing-secret";

  spyOn(SignedStore, "set").mockResolvedValue(undefined);
  spyOn(SignedStore, "get").mockResolvedValue({ ref: "test_mock", bucket: "avatars", objectName: "signed.txt", upsert: false, expiresAt: 4000000000 });
  spyOn(SignedStore, "consume").mockResolvedValue({ ref: "test_mock", bucket: "avatars", objectName: "signed.txt", upsert: false, expiresAt: 4000000000 });
  spyOn(SignedStore, "delete").mockResolvedValue(undefined);
  spyOn(TusStore, "get").mockResolvedValue(null);
  spyOn(TusStore, "delete").mockResolvedValue(true);

  mockBuckets.set("avatars", {
    id: "avatars",
    name: "avatars",
    public: true,
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
    file_size_limit: null,
    allowed_mime_types: null,
  });
});

afterEach(() => {
  mockBuckets.clear();
  mockObjects.clear();
  transformResultCache.clear();
});

describe("storageCompatRoutes supabase-js compatibility", () => {
  test("serves the tenant storage health path instead of falling through to the SPA", async () => {
    const getStatusSpy = spyOn(StorageService, "getStatus").mockResolvedValue({
      status: "mounted",
      backend: "s3",
      healthy: true,
    });

    try {
      const response = await request("/storage/v1/status", {
        headers: {
          "x-project-ref": "test_mock",
          apikey: "test-token",
        },
      });

      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toContain("application/json");
      expect(await response.json()).toEqual({
        status: "mounted",
        backend: "s3",
        healthy: true,
      });
      expect(getStatusSpy).toHaveBeenCalledTimes(1);
    } finally {
      getStatusSpy.mockRestore();
    }
  });

  test("supports bucket versioning transitions and lifecycle configuration", async () => {
    const createBucketSpy = spyOn(StorageService, "createBucket").mockResolvedValue({ success: true });
    const headers = {
      "x-project-ref": "test_mock",
      authorization: "Bearer test-token",
      "content-type": "application/json",
    };

    const create = await request("/storage/v1/bucket", {
      method: "POST",
      headers,
      body: JSON.stringify({ id: "versioned", name: "versioned", versioningStatus: "ENABLED" }),
    });
    expect(create.status).toBe(200);
    expect(await create.json()).toMatchObject({ id: "versioned", versioning_status: "ENABLED" });
    expect(mockBuckets.get("versioned")?.versioning_status).toBe("ENABLED");

    const suspend = await request("/storage/v1/bucket/versioned", {
      method: "PUT",
      headers,
      body: JSON.stringify({ versioning_status: "SUSPENDED" }),
    });
    expect(suspend.status).toBe(200);
    expect(mockBuckets.get("versioned")?.versioning_status).toBe("SUSPENDED");

    const disable = await request("/storage/v1/bucket/versioned", {
      method: "PUT",
      headers,
      body: JSON.stringify({ versioningStatus: "DISABLED" }),
    });
    expect(disable.status).toBe(400);

    const missing = await request("/storage/v1/bucket/versioned/lifecycle", { headers });
    expect(missing.status).toBe(404);
    expect(await missing.json()).toMatchObject({ error: "NoSuchLifecycleConfiguration" });

    const invalid = await request("/storage/v1/bucket/versioned/lifecycle", {
      method: "PUT",
      headers,
      body: JSON.stringify({ rules: [{ id: "bad", status: "Enabled", filter: {}, noncurrentVersionExpiration: { noncurrentDays: 0 } }] }),
    });
    expect(invalid.status).toBe(400);

    const lifecycle = {
      rules: [{
        id: "expire-preview",
        status: "Enabled",
        filter: {},
        noncurrentVersionExpiration: { noncurrentDays: 30, newerNoncurrentVersions: 3 },
      }],
    };
    const put = await request("/storage/v1/bucket/versioned/lifecycle", {
      method: "PUT",
      headers,
      body: JSON.stringify(lifecycle),
    });
    expect(put.status).toBe(200);
    expect(await put.json()).toEqual(lifecycle);

    const get = await request("/storage/v1/bucket/versioned/lifecycle", { headers });
    expect(get.status).toBe(200);
    expect(await get.json()).toEqual(lifecycle);

    const remove = await request("/storage/v1/bucket/versioned/lifecycle", { method: "DELETE", headers });
    expect(remove.status).toBe(200);
    expect(mockBuckets.get("versioned")?.lifecycle_rules).toBeUndefined();
    expect((await request("/storage/v1/bucket/versioned/lifecycle", { headers })).status).toBe(404);

    createBucketSpy.mockRestore();
  });

  test("does not report bucket deletion when an object arrives after physical deletion", async () => {
    const deleteBucketSpy = spyOn(StorageService, "deleteBucket").mockImplementation(async () => {
      mockObjects.set("avatars/arrived-during-delete.txt", { metadata: {}, updated: new Date().toISOString() });
      return { success: true };
    });

    try {
      const response = await request("/storage/v1/bucket/avatars", {
        method: "DELETE",
        headers: {
          "x-project-ref": "test_mock",
          authorization: "Bearer test-token",
        },
      });

      expect(response.status).toBe(409);
      expect(await response.json()).toEqual({
        statusCode: "409",
        error: "Conflict",
        message: "Bucket is not empty",
      });
      expect(mockBuckets.has("avatars")).toBe(true);
      expect(mockObjects.has("avatars/arrived-during-delete.txt")).toBe(true);
    } finally {
      deleteBucketSpy.mockRestore();
    }
  });

  test("iceberg surfaces expose an explicit unavailable capability", async () => {
    const icebergRes = await request("/storage/v1/iceberg/tables", {
      headers: { "x-project-ref": "test_mock", apikey: "test-token" },
    });
    expect(icebergRes.status).toBe(501);
    expect(await icebergRes.json()).toMatchObject({
      feature: "storage_iceberg",
      capability: false,
      available: false,
      status: "unsupported",
      reason: "storage_iceberg_not_enabled",
    });
  });

  test("implements the Supabase Storage Vector API surface", async () => {
    const headers = {
      "x-project-ref": "test_mock",
      apikey: "test-token",
      authorization: "Bearer test-token",
      "content-type": "application/json",
    };
    const post = (operation: string, body: Record<string, unknown>) => request(`/storage/v1/vector/${operation}`, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
    });

    expect((await post("CreateVectorBucket", { vectorBucketName: 12345 })).status).toBe(400);
    expect((await post("CreateVectorBucket", null as unknown as Record<string, unknown>)).status).toBe(400);
    expect((await post("CreateVectorBucket", { vectorBucketName: "embeddings" })).status).toBe(200);
    expect(await (await post("ListVectorBuckets", {})).json()).toMatchObject({
      vectorBuckets: [{ vectorBucketName: "embeddings" }],
    });
    expect((await post("CreateIndex", {
      vectorBucketName: "embeddings",
      indexName: "documents-openai",
      dataType: "float32",
      dimension: 3,
      distanceMetric: "cosine",
    })).status).toBe(200);
    expect((await post("CreateIndex", {
      vectorBucketName: "embeddings",
      indexName: "bad-metadata-null",
      dataType: "float32",
      dimension: 3,
      distanceMetric: "cosine",
      metadataConfiguration: null,
    })).status).toBe(400);
    expect((await post("CreateIndex", {
      vectorBucketName: "embeddings",
      indexName: "bad-metadata-string",
      dataType: "float32",
      dimension: 3,
      distanceMetric: "cosine",
      metadataConfiguration: "invalid",
    })).status).toBe(400);
    expect((await post("QueryVectors", {
      vectorBucketName: "embeddings",
      indexName: "documents-openai",
      queryVector: { float32: [1, 0, 0] },
      filter: [],
    })).status).toBe(400);
    expect((await post("QueryVectors", {
      vectorBucketName: "embeddings",
      indexName: "documents-openai",
      queryVector: { float32: [1, 0, 0] },
      filter: { $wat: 1 },
    })).status).toBe(400);
    expect((await post("CreateIndex", {
      vectorBucketName: "embeddings",
      indexName: "numeric-dimension",
      dataType: "float32",
      dimension: "3",
      distanceMetric: "cosine",
    })).status).toBe(400);
    expect((await post("PutVectors", {
      vectorBucketName: "embeddings",
      indexName: "documents-openai",
      vectors: [
        { key: "a", data: { float32: [1, 0, 0] }, metadata: { kind: "docs" } },
        { key: "b", data: { float32: [0, 1, 0] }, metadata: { kind: "images" } },
      ],
    })).status).toBe(200);

    expect(await (await post("QueryVectors", {
      vectorBucketName: "embeddings",
      indexName: "documents-openai",
      queryVector: { float32: [1, 0, 0] },
      topK: 1,
      returnDistance: true,
      returnMetadata: true,
    })).json()).toEqual({ vectors: [{ key: "a", distance: 0, metadata: { kind: "docs" } }] });
    expect((await post("QueryVectors", {
      vectorBucketName: "embeddings",
      indexName: "documents-openai",
      queryVector: { float32: [1, 0, 0] },
      topK: "1",
    })).status).toBe(400);
    expect(await (await post("GetVectors", {
      vectorBucketName: "embeddings",
      indexName: "documents-openai",
      keys: ["a"],
      returnData: true,
      returnMetadata: true,
    })).json()).toEqual({ vectors: [{ key: "a", data: { float32: [1, 0, 0] }, metadata: { kind: "docs" } }] });
    expect((await post("GetVectors", {
      vectorBucketName: "embeddings",
      indexName: "documents-openai",
      keys: [1],
    })).status).toBe(400);
    expect((await post("GetVectors", {
      vectorBucketName: "embeddings",
      indexName: "documents-openai",
      keys: ["a"],
      returnData: "true",
    })).status).toBe(400);
  });

  test("works through the current official supabase-js vector client", async () => {
    const client = createClient(BASE, "test-token", {
      auth: { persistSession: false, autoRefreshToken: false },
      global: {
        fetch: (input, init) => testApp.handle(new Request(input, init)),
      },
    });

    expect((await client.storage.vectors.createBucket("embeddings")).error).toBeNull();
    const bucket = client.storage.vectors.from("embeddings");
    expect((await bucket.createIndex({
      indexName: "documents-openai",
      dataType: "float32",
      dimension: 3,
      distanceMetric: "cosine",
    })).error).toBeNull();

    const index = bucket.index("documents-openai");
    expect((await index.putVectors({
      vectors: [{ key: "doc-1", data: { float32: [1, 0, 0] }, metadata: { title: "One" } }],
    })).error).toBeNull();
    const query = await index.queryVectors({
      queryVector: { float32: [1, 0, 0] },
      topK: 1,
      returnDistance: true,
      returnMetadata: true,
    });
    expect(query.error).toBeNull();
    expect(query.data?.vectors).toEqual([{ key: "doc-1", distance: 0, metadata: { title: "One" } }]);
  });

  test("accepts the official optional topK and dotproduct index contract", async () => {
    storageVectorInternals.resetMockStore();
    const client = createClient(BASE, "test-token", {
      auth: { persistSession: false, autoRefreshToken: false },
      global: {
        fetch: (input, init) => testApp.handle(new Request(input, init)),
      },
    });
    expect((await client.storage.vectors.createBucket("dot-bucket")).error).toBeNull();
    const bucket = client.storage.vectors.from("dot-bucket");
    expect((await bucket.createIndex({
      indexName: "dot-index",
      dataType: "float32",
      dimension: 2,
      distanceMetric: "dotproduct",
    })).error).toBeNull();

    const index = bucket.index("dot-index");
    expect((await index.putVectors({
      vectors: [{ key: "doc-1", data: { float32: [1, 0] } }],
    })).error).toBeNull();
    const query = await index.queryVectors({
      queryVector: { float32: [1, 0] },
      returnDistance: true,
    });
    expect(query.error).toBeNull();
    expect(query.data?.vectors).toEqual([{ key: "doc-1", distance: 0 }]);
  });

  test("TUS capabilities advertise the default 500 MiB upload limit", async () => {
    const res = await request("/storage/v1/upload/resumable", {
      method: "OPTIONS",
      headers: {
        apikey: "test-token",
        "x-project-ref": "test_mock",
        origin: "https://app.example.com",
      },
    });

    expect([200, 204]).toContain(res.status);
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe("https://app.example.com");
    expect(res.headers.get("Access-Control-Expose-Headers")).toContain("Tus-Version");
    expect(res.headers.get("Access-Control-Expose-Headers")).toContain("Tus-Extension");
    expect(res.headers.get("Access-Control-Expose-Headers")).toContain("Tus-Max-Size");
    expect(res.headers.get("Tus-Resumable")).toBe("1.0.0");
    expect(res.headers.get("Tus-Version")).toBe("1.0.0");
    expect(res.headers.get("Tus-Extension")).toBe("creation,termination");
    expect(res.headers.get("Tus-Max-Size")).toBe(String(1024 * 1024 * 1024));
  });

  test("Storage CORS exposes ETag without dropping TUS headers", async () => {
    const res = await request("/storage/v1/object/public/avatars/public.txt", {
      method: "OPTIONS",
      headers: {
        apikey: "test-token",
        "x-project-ref": "test_mock",
        origin: "https://app.example.com",
      },
    });

    const exposedHeaderTokens = (res.headers.get("Access-Control-Expose-Headers") ?? "")
      .split(",")
      .map((header) => header.trim().toLowerCase());
    expect(exposedHeaderTokens).toContain("etag");
    expect(exposedHeaderTokens).toContain("tus-resumable");
    expect(exposedHeaderTokens).toContain("tus-version");
    expect(exposedHeaderTokens).toContain("tus-extension");
    expect(exposedHeaderTokens).toContain("tus-max-size");
  });

  test("accepts project header on loopback health checks without apikey", async () => {
    const sqlSpy = spyOn(dbModule, "sql");
    sqlSpy.mockImplementation(async (...args: unknown[]) => {
      const text = String(args[0] ?? "");
      if (text.includes("FROM projects")) {
        return [{ ref: "proj_from_header", config: {} }];
      }
      return [];
    });

    const bucketSpy = spyOn(StorageRLS, "getLogicalBucket").mockResolvedValue({
      id: "avatars",
      name: "avatars",
      public: true,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    });
    const objectSpy = spyOn(StorageRLS, "getObjectInfo").mockResolvedValue({
      id: "obj_1",
      bucket_id: "avatars",
      name: "public.txt",
      metadata: { size: 3, mimetype: "text/plain" },
      cache_control: "3600",
      updated_at: new Date().toISOString(),
    });
    const downloadSpy = spyOn(StorageService, "getDownloadResponse").mockResolvedValue(
      new Response("ok\n", {
        headers: {
          "Content-Type": "text/plain",
          "Content-Length": "3",
        },
      })
    );

    const res = await request("/storage/v1/object/public/avatars/public.txt", {
      headers: {
        host: "127.0.0.1:9090",
        "x-project-ref": "proj_from_header",
      },
    });

    expect(res.status).toBe(200);
    expect(await res.text()).toBe("ok\n");
    expect(downloadSpy).toHaveBeenCalledWith("proj_from_header", "avatars", "public.txt");
    sqlSpy.mockRestore();
    bucketSpy.mockRestore();
    objectSpy.mockRestore();
    downloadSpy.mockRestore();
  });

  test("allows public object reads from trusted custom-domain storage routes without apikey", async () => {
    const sqlSpy = spyOn(dbModule, "sql");
    let sawProjectLookup = false;
    sqlSpy.mockImplementation(async (...args: unknown[]) => {
      const text = String(args[0] ?? "");
      if (text.includes("FROM projects")) {
        sawProjectLookup = true;
        expect(text).not.toContain("config->>");
        return [{
          ref: "proj_from_header",
          config: '{"custom_domain":"api.example.com"}',
        }];
      }
      return [];
    });
    const bucketSpy = spyOn(StorageRLS, "getLogicalBucket").mockResolvedValue({
      id: "avatars",
      name: "avatars",
      public: true,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    });
    const objectSpy = spyOn(StorageRLS, "getObjectInfo").mockResolvedValue({
      id: "obj_1",
      bucket_id: "avatars",
      name: "public.txt",
      metadata: { size: 3, mimetype: "text/plain" },
      cache_control: "3600",
      updated_at: new Date().toISOString(),
    });
    const downloadSpy = spyOn(StorageService, "getDownloadResponse").mockResolvedValue(
      new Response("ok\n", {
        headers: {
          "Content-Type": "text/plain",
          "Content-Length": "3",
        },
      })
    );

    const res = await request("/storage/v1/object/public/avatars/public.txt", {
      headers: {
        host: "api.example.com",
        "x-project-ref": "proj_from_header",
      },
    });

    expect(res.status).toBe(200);
    expect(await res.text()).toBe("ok\n");
    expect(downloadSpy).toHaveBeenCalledWith("proj_from_header", "avatars", "public.txt");
    expect(sawProjectLookup).toBe(true);
    sqlSpy.mockRestore();
    bucketSpy.mockRestore();
    objectSpy.mockRestore();
    downloadSpy.mockRestore();
  });

  test("allows API-key storage requests on configured api_domain under the base domain", async () => {
    const apiKeySpy = spyOn(storageCompatInternals, "resolveProjectRefFromApiKey").mockResolvedValue("proj_from_key");
    const sqlSpy = spyOn(dbModule, "sql");
    sqlSpy.mockImplementation(async (...args: unknown[]) => {
      const text = String(args[0] ?? "");
      if (text.includes("FROM projects")) {
        return [{
          ref: "proj_from_key",
          config: { api_domain: "api.example.com", custom_domain: "www.example.com" },
        }];
      }
      return [];
    });
    const bucketSpy = spyOn(StorageRLS, "getLogicalBucket").mockResolvedValue({
      id: "avatars",
      name: "avatars",
      public: true,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    });
    const objectSpy = spyOn(StorageRLS, "getObjectInfo").mockResolvedValue({
      id: "obj_1",
      bucket_id: "avatars",
      name: "public.txt",
      metadata: { size: 3, mimetype: "text/plain" },
      cache_control: "3600",
      updated_at: new Date().toISOString(),
    });
    const downloadSpy = spyOn(StorageService, "getDownloadResponse").mockResolvedValue(
      new Response("ok\n", {
        headers: {
          "Content-Type": "text/plain",
          "Content-Length": "3",
        },
      })
    );

    const res = await request("/storage/v1/object/public/avatars/public.txt", {
      headers: {
        apikey: "anon-for-proj-from-key",
        host: "api.example.com",
        "x-project-ref": "proj_from_key",
      },
    });

    expect(res.status).toBe(200);
    expect(await res.text()).toBe("ok\n");
    expect(downloadSpy).toHaveBeenCalledWith("proj_from_key", "avatars", "public.txt");
    apiKeySpy.mockRestore();
    sqlSpy.mockRestore();
    bucketSpy.mockRestore();
    objectSpy.mockRestore();
    downloadSpy.mockRestore();
  });

  test("allows project-scoped storage requests while a new project is provisioning", async () => {
    const apiKey = "service-role-key-for-provisioning-project";
    const apiKeySpy = spyOn(storageCompatInternals, "resolveProjectRefFromApiKey").mockResolvedValue("provisioning_ref");

    const bucketSpy = spyOn(StorageRLS, "listLogicalBuckets").mockResolvedValue([]);

    const res = await request("/storage/v1/bucket", {
      headers: {
        apikey: apiKey,
        authorization: `Bearer ${apiKey}`,
        "x-project-ref": "provisioning_ref",
      },
    });

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual([]);
    expect(apiKeySpy).toHaveBeenCalledWith(apiKey);
    expect(bucketSpy).toHaveBeenCalledWith("provisioning_ref", `Bearer ${apiKey}`, expect.any(Object));
    apiKeySpy.mockRestore();
    bucketSpy.mockRestore();
  });

  test("allows provisioning project refs from trusted loopback storage headers", async () => {
    const sqlSpy = spyOn(dbModule, "sql");
    let sawProvisioningStatuses = false;
    sqlSpy.mockImplementation(async (...args: unknown[]) => {
      const text = String(args[0] ?? "");
      if (text.includes("FROM projects")) {
        sawProvisioningStatuses = text.includes("lower(status) IN ('active', 'creating')");
        return [{ ref: "provisioning_header_ref", config: {} }];
      }
      return [];
    });

    const bucketSpy = spyOn(StorageRLS, "listLogicalBuckets").mockResolvedValue([]);

    const res = await request("/storage/v1/bucket", {
      headers: {
        host: "127.0.0.1:9090",
        "x-project-ref": "provisioning_header_ref",
      },
    });

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual([]);
    expect(sawProvisioningStatuses).toBe(true);
    expect(bucketSpy).toHaveBeenCalledWith("provisioning_header_ref", undefined, expect.any(Object));
    sqlSpy.mockRestore();
    bucketSpy.mockRestore();
  });

  test("public downloads prefer stored object mimetype when backend returns octet-stream", async () => {
    mockObjects.set("avatars/folder/cat.png", {
      metadata: { size: 3, mimetype: "image/png" },
      updated: new Date().toISOString(),
    });

    const downloadSpy = spyOn(StorageService, "getDownloadResponse").mockResolvedValue(
      new Response("png", {
        headers: {
          "Content-Type": "application/octet-stream",
          "Content-Length": "3",
        },
      })
    );

    const res = await request("/storage/v1/object/public/avatars/folder/cat.png", {
      headers: { apikey: "test-token" },
    });

    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/png");
    expect(await res.text()).toBe("png");
    downloadSpy.mockRestore();
  });

  test("rejects mismatched project header and apikey", async () => {
    const apiKeySpy = spyOn(storageCompatInternals, "resolveProjectRefFromApiKey").mockResolvedValue("proj_from_key");

    const res = await request("/storage/v1/bucket", {
      headers: {
        apikey: "anon-from-other-project",
        "x-project-ref": "proj_from_header",
      },
    });

    expect(res.status).toBe(400);
    apiKeySpy.mockRestore();
  });

  test("rejects mismatched host tenant and apikey", async () => {
    const apiKeySpy = spyOn(storageCompatInternals, "resolveProjectRefFromApiKey").mockResolvedValue("proj_from_key");

    const res = await request("/storage/v1/bucket", {
      headers: {
        apikey: "anon-from-other-project",
        host: "proj_from_host.api.example.com",
      },
    });

    expect(res.status).toBe(400);
    apiKeySpy.mockRestore();
  });

  test("createSignedUrl returns an SDK-relative path and signed download works", async () => {
    mockObjects.set("avatars/folder/cat.png", {
      metadata: { size: 3, mimetype: "image/png" },
      updated: new Date().toISOString(),
    });

    const downloadSpy = spyOn(StorageService, "getDownloadResponse").mockResolvedValue(
      new Response("png", {
        headers: {
          "Content-Type": "application/octet-stream",
          "Content-Length": "3",
        },
      })
    );

    const signRes = await request("/storage/v1/object/sign/avatars/folder/cat.png", {
      method: "POST",
      headers: {
        apikey: "test-token",
        "content-type": "application/json",
      },
      body: JSON.stringify({ expiresIn: 60 }),
    });

    expect(signRes.status).toBe(200);
    const signed = await signRes.json();
    expect(signed.signedURL).toStartWith("/object/sign/avatars/folder/cat.png?");
    expect(signed.signedURL).not.toContain("/storage/v1/object/sign");

    const fileRes = await request(`/storage/v1${signed.signedURL}`, {
      headers: { apikey: "test-token" },
    });

    expect(fileRes.status).toBe(200);
    expect(fileRes.headers.get("content-type")).toBe("image/png");
    expect(await fileRes.text()).toBe("png");
    downloadSpy.mockRestore();
  });

  test("image transforms use stored mimetype when backend returns octet-stream", async () => {
    mockObjects.set("avatars/folder/cat.png", {
      metadata: { size: 3, mimetype: "image/png" },
      updated: new Date().toISOString(),
    });

    const downloadSpy = spyOn(StorageService, "getDownloadResponse").mockResolvedValue(
      new Response("png", {
        headers: {
          "Content-Type": "application/octet-stream",
          "Content-Length": "3",
        },
      })
    );
    const fetchSpy = spyOn(globalThis, "fetch").mockResolvedValue(
      new Response("webp", {
        headers: {
          "Content-Type": "image/webp",
        },
      })
    );

    const res = await request("/storage/v1/render/image/public/avatars/folder/cat.png?width=64", {
      headers: { apikey: "test-token" },
    });

    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/webp");
    const init = fetchSpy.mock.calls[0]?.[1] as RequestInit | undefined;
    expect(init?.headers).toEqual(expect.objectContaining({ "Content-Type": "image/png" }));
    expect(await res.text()).toBe("webp");
    fetchSpy.mockRestore();
    downloadSpy.mockRestore();
  });

  test("signed transform url keeps advanced image options", async () => {
    mockObjects.set("avatars/folder/hero.png", {
      metadata: { size: 3, mimetype: "image/png" },
      updated: new Date().toISOString(),
    });

    const res = await request("/storage/v1/object/sign/avatars/folder/hero.png", {
      method: "POST",
      headers: {
        apikey: "test-token",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        expiresIn: 60,
        transform: {
          width: 256,
          height: 256,
          smartcrop: true,
          watermark: "ACME",
          blur: 4,
          wm_opacity: 0.4,
        },
      }),
    });

    expect(res.status).toBe(200);
    const payload = await res.json();
    expect(payload.signedURL).toContain("/render/image/sign/avatars/folder/hero.png?");
    expect(payload.signedURL).toContain("smartcrop=true");
    expect(payload.signedURL).toContain("watermark=ACME");
    expect(payload.signedURL).toContain("blur=4");
    expect(payload.signedURL).toContain("wm_opacity=0.4");
  });

  test("admin can transform objects without storage.objects metadata", async () => {
    // 直写 S3 的租户应用没有 storage.objects 行，对象 RLS 会拒绝；service role/admin 仍应放行。
    const rlsSpy = spyOn(StorageRLS, "authorizeAction").mockResolvedValue({ permitted: false, error: "Object not found" });
    const infoSpy = spyOn(StorageRLS, "getObjectInfo").mockResolvedValue(null);
    const downloadSpy = spyOn(StorageService, "getDownloadResponse").mockResolvedValue(
      new Response(new Uint8Array([1, 2, 3]), { headers: { "Content-Type": "image/tiff" } }),
    );
    const fetchSpy = spyOn(globalThis, "fetch").mockResolvedValue(
      new Response("png", { headers: { "content-type": "image/png" } }),
    );
    try {
      const privileged = await request("/storage/v1/render/image/authenticated/avatars/scan.tiff?width=64&format=png", {
        headers: { host: "localhost", apikey: "test-token", authorization: "Bearer dev-master-token" },
      });
      expect(privileged.status).toBe(200);
      expect(rlsSpy).not.toHaveBeenCalled();

      const denied = await request("/storage/v1/render/image/authenticated/avatars/scan.tiff?width=64&format=png", {
        headers: { host: "localhost", apikey: "test-token" },
      });
      expect(denied.status).toBe(403);
      expect(rlsSpy).toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
      downloadSpy.mockRestore();
      infoSpy.mockRestore();
      rlsSpy.mockRestore();
    }
  });

  test("tenant-verified service credentials bypass missing metadata without granting user or foreign access", async () => {
    const rlsSpy = spyOn(StorageRLS, "authorizeAction").mockResolvedValue({ permitted: false, error: "Object not found" });
    const verifySpy = spyOn(StorageRLS, "verifyToken").mockImplementation(async (ref, token) => {
      expect(ref).toBe("test_mock");
      if (token === "Bearer foreign-service") throw new Error("tenant not found");
      return {
        role: token === "Bearer ordinary-user" ? "authenticated" : "service_role",
        __allow_service_role: token === "Bearer project-service" || token === "project-secret",
      };
    });
    const infoSpy = spyOn(StorageRLS, "getObjectInfo").mockResolvedValue(null);
    const downloadSpy = spyOn(StorageService, "getDownloadResponse").mockImplementation(async () =>
      new Response(new Uint8Array([1, 2, 3]), { headers: { "Content-Type": "image/tiff" } }),
    );
    const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(async () =>
      new Response("png", { headers: { "content-type": "image/png" } }),
    );
    try {
      for (const authorization of ["Bearer project-service", "Bearer ordinary-user", "Bearer foreign-service", "Bearer forged-role"]) {
        rlsSpy.mockClear();
        downloadSpy.mockClear();
        const response = await request("/storage/v1/render/image/authenticated/avatars/scan.tiff?width=64&format=png", {
          headers: { host: "localhost", apikey: "test-token", authorization },
        });
        const allowed = authorization === "Bearer project-service";
        expect(response.status).toBe(allowed ? 200 : 403);
        expect(rlsSpy).toHaveBeenCalledTimes(allowed ? 0 : 1);
        expect(downloadSpy).toHaveBeenCalledTimes(allowed ? 1 : 0);
      }
      expect(verifySpy).toHaveBeenCalledWith("test_mock", "Bearer project-service");
    } finally {
      fetchSpy.mockRestore();
      downloadSpy.mockRestore();
      infoSpy.mockRestore();
      verifySpy.mockRestore();
      rlsSpy.mockRestore();
    }
  });

  test("renders Storage PDF objects via public, authenticated RLS, signed URLs, and caches results with 304 ETag", async () => {
    mockBuckets.set("private-docs", {
      id: "private-docs",
      name: "private-docs",
      public: false,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      file_size_limit: null,
      allowed_mime_types: null,
    });

    const rlsSpy = spyOn(StorageRLS, "authorizeAction").mockImplementation(async (_ref, auth) => {
      if (auth === "Bearer valid-user-jwt") return { permitted: true };
      return { permitted: false, error: "Access Denied." };
    });
    const infoSpy = spyOn(StorageRLS, "getObjectInfo").mockResolvedValue({
      id: "obj-pdf-1",
      name: "invoice.pdf",
      bucket_id: "private-docs",
      content_type: "application/pdf",
      version: "v-pdf-stable-1",
      updated_at: "2026-12-09T00:00:00.000Z",
    });
    const downloadSpy = spyOn(StorageService, "getDownloadResponse").mockImplementation(async () =>
      new Response(new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d]), {
        headers: { "Content-Type": "application/pdf" },
      }),
    );
    const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.endsWith("/media/pdf/meta")) {
        return new Response(JSON.stringify({ pages: 4 }), {
          status: 200,
          headers: {
            "Content-Type": "application/json",
            "X-Image-Engine": "supacloud-image/rust",
          },
        });
      }
      return new Response(new Uint8Array([0x52, 0x49, 0x46, 0x46]), {
        status: 200,
        headers: {
          "Content-Type": "image/webp",
          "X-PDF-Page-Count": "4",
          "X-Image-Engine": "supacloud-image/rust",
        },
      });
    });

    try {
      // 1. Unauthorized user is rejected before cache or Storage download
      const denied = await request("/storage/v1/render/pdf/authenticated/private-docs/invoice.pdf?page=2&dpi=150&format=webp&maxWidth=800", {
        headers: { host: "localhost", apikey: "test-token", authorization: "Bearer wrong-jwt", origin: "https://app.example.com" },
      });
      expect(denied.status).toBe(403);
      expect(downloadSpy).not.toHaveBeenCalled();

      // 2. Authorized user renders page 2 -> cache MISS, exposes X-PDF-Page-Count
      const first = await request("/storage/v1/render/pdf/authenticated/private-docs/invoice.pdf?page=2&dpi=150&format=webp&maxWidth=800", {
        headers: { host: "localhost", apikey: "test-token", authorization: "Bearer valid-user-jwt", origin: "https://app.example.com" },
      });
      expect(first.status).toBe(200);
      expect(first.headers.get("content-type")).toBe("image/webp");
      expect(first.headers.get("x-pdf-page-count")).toBe("4");
      expect(first.headers.get("x-supacloud-transform-cache")).toBe("MISS");
      expect(first.headers.get("access-control-expose-headers")).toContain("X-PDF-Page-Count");
      const etag = first.headers.get("etag")!;
      expect(etag).toBeTruthy();
      expect(downloadSpy).toHaveBeenCalledTimes(1);
      expect(String(fetchSpy.mock.calls[0]?.[0])).toContain("page(1):dpi(150)");
      expect(String(fetchSpy.mock.calls[0]?.[0])).toContain("/fit-in/800x0/");

      // 3. Second request hits server-side transform cache without Storage download or image-gateway call
      const second = await request("/storage/v1/render/pdf/authenticated/private-docs/invoice.pdf?page=2&dpi=150&format=webp&maxWidth=800", {
        headers: { host: "localhost", apikey: "test-token", authorization: "Bearer valid-user-jwt" },
      });
      expect(second.status).toBe(200);
      expect(second.headers.get("x-supacloud-transform-cache")).toBe("HIT");
      expect(second.headers.get("x-pdf-page-count")).toBe("4");
      expect(downloadSpy).toHaveBeenCalledTimes(1);
      expect(fetchSpy).toHaveBeenCalledTimes(1);

      // 4. Unauthorized user still gets 403 even when cache is warm!
      const deniedWarm = await request("/storage/v1/render/pdf/authenticated/private-docs/invoice.pdf?page=2&dpi=150&format=webp&maxWidth=800", {
        headers: { host: "localhost", apikey: "test-token", authorization: "Bearer intruder-jwt" },
      });
      expect(deniedWarm.status).toBe(403);

      // 5. Conditional GET with If-None-Match returns 304 without downloading
      const notModified = await request("/storage/v1/render/pdf/authenticated/private-docs/invoice.pdf?page=2&dpi=150&format=webp&maxWidth=800", {
        headers: { host: "localhost", apikey: "test-token", authorization: "Bearer valid-user-jwt", "if-none-match": etag },
      });
      expect(notModified.status).toBe(304);
      expect(downloadSpy).toHaveBeenCalledTimes(1);

      // 6. Metadata route reuses warmed page count on invoice.pdf and caches MISS -> HIT on fresh object
      const warmedMeta = await request("/storage/v1/render/pdf/meta/authenticated/private-docs/invoice.pdf", {
        headers: { host: "localhost", apikey: "test-token", authorization: "Bearer valid-user-jwt" },
      });
      expect(warmedMeta.status).toBe(200);
      expect(warmedMeta.headers.get("x-pdf-page-count")).toBe("4");
      expect(warmedMeta.headers.get("x-supacloud-transform-cache")).toBe("HIT");
      expect(await warmedMeta.json()).toEqual({ pages: 4, format: "pdf", mime_type: "application/pdf" });

      const meta1 = await request("/storage/v1/render/pdf/meta/authenticated/private-docs/meta-only.pdf", {
        headers: { host: "localhost", apikey: "test-token", authorization: "Bearer valid-user-jwt" },
      });
      expect(meta1.status).toBe(200);
      expect(meta1.headers.get("x-pdf-page-count")).toBe("4");
      expect(meta1.headers.get("x-supacloud-transform-cache")).toBe("MISS");

      const meta2 = await request("/storage/v1/render/pdf/meta/authenticated/private-docs/meta-only.pdf", {
        headers: { host: "localhost", apikey: "test-token", authorization: "Bearer valid-user-jwt" },
      });
      expect(meta2.status).toBe(200);
      expect(meta2.headers.get("x-supacloud-transform-cache")).toBe("HIT");

      // 7. Signed URL + public bucket + render/image/* compatibility for PDFs
      const signRes = await request("/storage/v1/object/sign/private-docs/invoice.pdf", {
        method: "POST",
        headers: { host: "localhost", apikey: "test-token", authorization: "Bearer valid-user-jwt", "content-type": "application/json" },
        body: JSON.stringify({ expiresIn: 60, transform: { page: 1, format: "webp", width: 400 } }),
      });
      expect(signRes.status).toBe(200);
      const signed = await signRes.json() as { signedURL: string };
      const signedPdfUrl = signed.signedURL.replace("/render/image/sign/", "/render/pdf/sign/");
      const signedRes = await request(`/storage/v1${signedPdfUrl}`, {
        headers: { apikey: "test-token" },
      });
      expect(signedRes.status).toBe(200);
      expect(signedRes.headers.get("x-pdf-page-count")).toBe("4");

      const publicRes = await request("/storage/v1/render/pdf/public/avatars/public-doc.pdf?page=1&format=webp", {
        headers: { host: "localhost", apikey: "test-token" },
      });
      expect(publicRes.status).toBe(200);

      const compatImageRouteRes = await request("/storage/v1/render/image/authenticated/private-docs/invoice.pdf?page=3&format=webp", {
        headers: { host: "localhost", apikey: "test-token", authorization: "Bearer valid-user-jwt" },
      });
      expect(compatImageRouteRes.status).toBe(200);
      expect(compatImageRouteRes.headers.get("x-pdf-page-count")).toBe("4");
    } finally {
      fetchSpy.mockRestore();
      downloadSpy.mockRestore();
      infoSpy.mockRestore();
      rlsSpy.mockRestore();
    }
  });

  test("hardens image & PDF transforms: quarantine 423, signed transform binding, cache sharing, singleflight, info, and storage PDF batch", async () => {
    const quarantineSpy = spyOn(storagePostprocessService, "isObjectQuarantined").mockImplementation(async (_ref, _bucket, path) =>
      path === "folder/quarantined.png" ? { quarantined: true, reason: "Malicious payload" } : { quarantined: false },
    );
    const infoSpy = spyOn(StorageRLS, "getObjectInfo").mockImplementation(async (_ref, bucket, path) => {
      if (path === "folder/oversized.png") {
        return { id: "big-1", name: path, bucket_id: bucket, content_type: "image/png", size: 65 * 1024 * 1024, version: "v-big" };
      }
      if (path === "folder/batch.pdf") {
        return { id: "pdf-batch-1", name: path, bucket_id: bucket, content_type: "application/pdf", size: 1024, version: "v-batch-1" };
      }
      return { id: "img-1", name: path, bucket_id: bucket, content_type: "image/png", size: 1024, version: "v-img-1" };
    });

    const page1Bytes = new Uint8Array([11, 22, 33]);
    const page2Bytes = new Uint8Array([44, 55, 66]);
    const downloadSpy = spyOn(StorageService, "getDownloadResponse").mockImplementation(async (_ref, _bucket, path) => {
      if (path === "folder/batch.pdf") {
        return new Response(new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d]), { headers: { "Content-Type": "application/pdf" } });
      }
      return new Response(new Uint8Array([1, 2, 3, 4]), { headers: { "Content-Type": "image/png" } });
    });

    const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.includes("/media/pdf/pages")) {
        return new Response(
          JSON.stringify({
            total_pages: 3,
            dpi: 150,
            content_type: "image/webp",
            pages: [
              { page: 1, content_type: "image/webp", byte_length: page1Bytes.byteLength, data_base64: Buffer.from(page1Bytes).toString("base64") },
              { page: 2, content_type: "image/webp", byte_length: page2Bytes.byteLength, data_base64: Buffer.from(page2Bytes).toString("base64") },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json", "X-PDF-Page-Count": "3", "X-Image-Engine": "supacloud-image/rust" } },
        );
      }
      if (url.includes("/meta/")) {
        return new Response(JSON.stringify({ format: "png", width: 800, height: 600, orientation: 1 }), {
          status: 200,
          headers: { "Content-Type": "application/json", "X-Image-Engine": "supacloud-image/rust" },
        });
      }
      const reqHeaders = new Headers(init?.headers);
      if (url.includes("/filters:quality(80)/") && !url.includes("format(")) {
        expect(reqHeaders.get("accept")).toBeNull();
        return new Response(new Uint8Array([5, 6, 7]), {
          status: 200,
          headers: { "Content-Type": "image/png", "X-Image-Engine": "supacloud-image/rust" },
        });
      }
      return new Response(new Uint8Array([8, 9, 10]), {
        status: 200,
        headers: { "Content-Type": "image/webp", "X-Image-Engine": "supacloud-image/rust" },
      });
    });

    try {
      // 1. Quarantine blocks /render/image/public/* with 423
      const quarantined = await request("/storage/v1/render/image/public/avatars/folder/quarantined.png?width=64", {
        headers: { apikey: "test-token" },
      });
      expect(quarantined.status).toBe(423);

      // 2. Oversized > 64 MiB fails fast with 413 before downloading
      const oversized = await request("/storage/v1/render/image/public/avatars/folder/oversized.png?width=64", {
        headers: { apikey: "test-token" },
      });
      expect(oversized.status).toBe(413);
      expect(downloadSpy).not.toHaveBeenCalled();

      // 3. Signed transform URL enforces transform parameter binding & blocks raw downgrade
      mockObjects.set("avatars/folder/cat.png", { metadata: { size: 4, mimetype: "image/png" }, updated: new Date().toISOString() });
      const signRes = await request("/storage/v1/object/sign/avatars/folder/cat.png", {
        method: "POST",
        headers: { apikey: "test-token", "content-type": "application/json" },
        body: JSON.stringify({ expiresIn: 60, transform: { width: 200, format: "webp" } }),
      });
      expect(signRes.status).toBe(200);
      const { signedURL } = await signRes.json() as { signedURL: string };
      expect(signedURL).toContain("/render/image/sign/");

      const validSigned = await request(`/storage/v1${signedURL}`, { headers: { apikey: "test-token" } });
      expect(validSigned.status).toBe(200);

      const tamperedWidth = await request(`/storage/v1${signedURL.replace("width=200", "width=2000")}`, {
        headers: { apikey: "test-token" },
      });
      expect(tamperedWidth.status).toBe(401);

      const downgradedRaw = await request(`/storage/v1${signedURL.replace("/render/image/sign/", "/object/sign/").replace("&width=200&format=webp", "")}`, {
        headers: { apikey: "test-token" },
      });
      expect(downgradedRaw.status).toBe(401);

      // 4. Cache key ignores raw Accept differences & singleflight coalesces concurrent cold requests
      downloadSpy.mockClear();
      fetchSpy.mockClear();
      const [c1, c2] = await Promise.all([
        request("/storage/v1/render/image/public/avatars/folder/cat.png?width=300&smartcrop=true&blur=2&text=HI&gravity=north", {
          headers: { apikey: "test-token", accept: "image/webp" },
        }),
        request("/storage/v1/render/image/public/avatars/folder/cat.png?width=300&smartcrop=true&blur=2&text=HI&gravity=north", {
          headers: { apikey: "test-token", accept: "image/webp,image/png,*/*;q=0.8" },
        }),
      ]);
      expect(c1.status).toBe(200);
      expect(c2.status).toBe(200);
      expect(downloadSpy).toHaveBeenCalledTimes(1);
      expect(fetchSpy).toHaveBeenCalledTimes(1);

      // 5. format=origin preserves original Content-Type and omits Accept header upstream
      const originRes = await request("/storage/v1/render/image/public/avatars/folder/cat.png?format=origin", {
        headers: { apikey: "test-token", accept: "image/avif,image/webp" },
      });
      expect(originRes.status).toBe(200);
      expect(originRes.headers.get("content-type")).toBe("image/png");

      // 6. Image info endpoint caches metadata and returns 304 on If-None-Match
      const info1 = await request("/storage/v1/render/image/info/public/avatars/folder/cat.png", {
        headers: { apikey: "test-token" },
      });
      expect(info1.status).toBe(200);
      expect(info1.headers.get("x-supacloud-transform-cache")).toBe("MISS");
      expect(await info1.json()).toEqual({ format: "png", width: 800, height: 600, orientation: 1 });
      const infoEtag = info1.headers.get("etag")!;

      const info2 = await request("/storage/v1/render/image/info/public/avatars/folder/cat.png", {
        headers: { apikey: "test-token" },
      });
      expect(info2.status).toBe(200);
      expect(info2.headers.get("x-supacloud-transform-cache")).toBe("HIT");

      const info304 = await request("/storage/v1/render/image/info/public/avatars/folder/cat.png", {
        headers: { apikey: "test-token", "if-none-match": infoEtag },
      });
      expect(info304.status).toBe(304);

      // 7. Storage-path PDF batch render downloads once and warms single-page cache
      downloadSpy.mockClear();
      fetchSpy.mockClear();
      const batchRes = await request("/storage/v1/render/pdf/pages/public/avatars/folder/batch.pdf?pages=1-2&dpi=150&format=webp", {
        headers: { apikey: "test-token" },
      });
      expect(batchRes.status).toBe(200);
      expect(batchRes.headers.get("x-pdf-page-count")).toBe("3");
      expect(downloadSpy).toHaveBeenCalledTimes(1);

      const warmedPage1 = await request("/storage/v1/render/pdf/public/avatars/folder/batch.pdf?page=1&dpi=150&format=webp", {
        headers: { apikey: "test-token" },
      });
      expect(warmedPage1.status).toBe(200);
      expect(warmedPage1.headers.get("x-supacloud-transform-cache")).toBe("HIT");
      expect(new Uint8Array(await warmedPage1.arrayBuffer())).toEqual(page1Bytes);
      expect(downloadSpy).toHaveBeenCalledTimes(1);
    } finally {
      fetchSpy.mockRestore();
      downloadSpy.mockRestore();
      infoSpy.mockRestore();
      quarantineSpy.mockRestore();
    }
  });

  test("renders Storage video metadata and frames with X-Video headers, caching, 304, private Cache-Control, and quarantine 423", async () => {
    mockBuckets.set("private-videos", {
      id: "private-videos",
      name: "private-videos",
      public: false,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      file_size_limit: null,
      allowed_mime_types: null,
    });
    const quarantineSpy = spyOn(storagePostprocessService, "isObjectQuarantined").mockImplementation(async (_ref, _bucket, path) =>
      path === "folder/quarantined.mp4" ? { quarantined: true, reason: "Suspended media" } : { quarantined: false },
    );
    const rlsSpy = spyOn(StorageRLS, "authorizeAction").mockImplementation(async (_ref, auth) =>
      auth === "Bearer valid-user-jwt" ? { permitted: true } : { permitted: false, error: "Access Denied." },
    );
    const infoSpy = spyOn(StorageRLS, "getObjectInfo").mockImplementation(async (_ref, bucket, path) => {
      if (path === "folder/not-video.png") {
        return { id: "img-v1", name: path, bucket_id: bucket, content_type: "image/png", size: 256, version: "v-notvid" };
      }
      return { id: "vid-1", name: path, bucket_id: bucket, content_type: "video/mp4", size: 2048, version: "v-vid-1" };
    });
    const downloadSpy = spyOn(StorageService, "getDownloadResponse").mockImplementation(async () =>
      new Response(new Uint8Array([0x00, 0x00, 0x00, 0x18]), { headers: { "Content-Type": "video/mp4" } }),
    );
    const frameBytes = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x01]);
    const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes("/media/pdf/meta")) {
        return new Response(JSON.stringify({ pages: 12 }), {
          status: 200,
          headers: { "Content-Type": "application/json", "X-Image-Engine": "supacloud-image/rust" },
        });
      }
      if (url.includes("/media/video/meta")) {
        return new Response(
          JSON.stringify({ width: 1280, height: 720, duration: 9.25, codec: "h264", format: "mp4" }),
          { status: 200, headers: { "Content-Type": "application/json", "X-Image-Engine": "supacloud-image/rust" } },
        );
      }
      if (url.includes("vts(2)")) {
        return new Response(frameBytes, {
          status: 200,
          headers: {
            "Content-Type": "image/webp",
            "X-Video-Duration": "9.25",
            "X-Video-Width": "1280",
            "X-Video-Height": "720",
            "X-Image-Engine": "supacloud-image/rust",
          },
        });
      }
      return new Response("Not found", { status: 404 });
    });

    try {
      const quarantinedRes = await request("/storage/v1/render/video/frame/public/avatars/folder/quarantined.mp4", {
        headers: { apikey: "test-token" },
      });
      expect(quarantinedRes.status).toBe(423);

      const nonVideoRes = await request("/storage/v1/render/video/meta/public/avatars/folder/not-video.png", {
        headers: { apikey: "test-token" },
      });
      expect(nonVideoRes.status).toBe(400);

      const meta1 = await request("/storage/v1/render/video/meta/authenticated/private-videos/demo.mp4", {
        headers: { apikey: "test-token", authorization: "Bearer valid-user-jwt" },
      });
      expect(meta1.status).toBe(200);
      expect(meta1.headers.get("cache-control")).toContain("private");
      expect(meta1.headers.get("x-video-duration")).toBe("9.250");
      expect(meta1.headers.get("x-video-width")).toBe("1280");
      expect(meta1.headers.get("x-video-height")).toBe("720");
      expect(await meta1.json()).toEqual({ width: 1280, height: 720, duration: 9.25, codec: "h264", format: "mp4" });

      const meta2 = await request("/storage/v1/render/video/meta/authenticated/private-videos/demo.mp4", {
        headers: { apikey: "test-token", authorization: "Bearer valid-user-jwt" },
      });
      expect(meta2.status).toBe(200);
      expect(meta2.headers.get("x-supacloud-transform-cache")).toBe("HIT");

      const frame1 = await request("/storage/v1/render/video/frame/authenticated/private-videos/demo.mp4?second=2&maxWidth=640", {
        headers: { apikey: "test-token", authorization: "Bearer valid-user-jwt" },
      });
      expect(frame1.status).toBe(200);
      expect(frame1.headers.get("cache-control")).toContain("private");
      expect(frame1.headers.get("content-type")).toBe("image/webp");
      expect(frame1.headers.get("x-video-duration")).toBe("9.25");
      const etag = frame1.headers.get("etag")!;

      const frame304 = await request("/storage/v1/render/video/frame/authenticated/private-videos/demo.mp4?second=2&maxWidth=640", {
        headers: { apikey: "test-token", authorization: "Bearer valid-user-jwt", "if-none-match": etag },
      });
      expect(frame304.status).toBe(304);
      expect(frame304.headers.get("x-video-duration")).toBe("9.25");
    } finally {
      fetchSpy.mockRestore();
      downloadSpy.mockRestore();
      infoSpy.mockRestore();
      rlsSpy.mockRestore();
      quarantineSpy.mockRestore();
    }
  });

  test("supports scoped PDF/video signed URLs, batch sign quarantine, HEAD routes, singleflight video meta, >64 MiB URL fast path, 503 Retry-After, and metrics", async () => {
    resetRequestMetricsForTests();
    mockBuckets.set("private-media", {
      id: "private-media",
      name: "private-media",
      public: false,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      file_size_limit: null,
      allowed_mime_types: null,
    });
    const rlsSpy = spyOn(StorageRLS, "authorizeAction").mockResolvedValue({ permitted: true });
    const existsSpy = spyOn(StorageRLS, "objectExists").mockResolvedValue(true);
    const quarantineSpy = spyOn(storagePostprocessService, "isObjectQuarantined").mockImplementation(async (_ref, _bucket, path) =>
      path === "quarantined.mp4" ? { quarantined: true, reason: "Malware detected" } : { quarantined: false },
    );
    const infoSpy = spyOn(StorageRLS, "getObjectInfo").mockImplementation(async (_ref, bucket, path) => {
      if (path === "big-movie.mp4") {
        return { id: "vid-big", name: path, bucket_id: bucket, content_type: "video/mp4", size: 200 * 1024 * 1024, version: "v-big-vid" };
      }
      if (path === "big-photo.png") {
        return { id: "img-big", name: path, bucket_id: bucket, content_type: "image/png", size: 80 * 1024 * 1024, version: "v-big-img" };
      }
      if (path === "big-book.pdf") {
        return { id: "pdf-big", name: path, bucket_id: bucket, content_type: "application/pdf", size: 90 * 1024 * 1024, version: "v-big-pdf" };
      }
      if (path === "book.pdf") {
        return { id: "pdf-sc", name: path, bucket_id: bucket, content_type: "application/pdf", size: 1024, version: "v-book" };
      }
      return { id: "vid-sc", name: path, bucket_id: bucket, content_type: "video/mp4", size: 1024, version: "v-vid-sc" };
    });
    const downloadSpy = spyOn(StorageService, "getDownloadResponse").mockImplementation(async (_ref, _bucket, path) => {
      if (path.endsWith(".pdf")) {
        return new Response(new Uint8Array([0x25, 0x50, 0x44, 0x46]), { headers: { "Content-Type": "application/pdf" } });
      }
      return new Response(new Uint8Array([0x00, 0x00, 0x00, 0x18]), { headers: { "Content-Type": "video/mp4" } });
    });
    const internalUrlSpy = spyOn(StorageService, "getInternalSourceUrl").mockImplementation(async (_ref, bucket, key) =>
      key.startsWith("big-") ? `https://internal.s3.local/${bucket}/${key}?presigned=1` : undefined,
    );

    let videoMetaCalls = 0;
    const fetchCalls: Array<{ url: string; sourceUrl: string | null }> = [];
    const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      const reqHeaders = new Headers(init?.headers);
      fetchCalls.push({ url, sourceUrl: reqHeaders.get("x-supacloud-source-url") });

      if (url.includes("/media/pdf/meta")) {
        return new Response(JSON.stringify({ pages: 12 }), {
          status: 200,
          headers: { "Content-Type": "application/json", "X-Image-Engine": "supacloud-image/rust" },
        });
      }
      if (url.includes("/media/video/meta")) {
        videoMetaCalls += 1;
        return new Response(JSON.stringify({ width: 1920, height: 1080, duration: 15, codec: "h264", format: "mp4" }), {
          status: 200,
          headers: { "Content-Type": "application/json", "X-Image-Engine": "supacloud-image/rust" },
        });
      }
      if (reqHeaders.get("x-supacloud-source-url")?.includes("big-photo.png")) {
        return new Response("Queue saturated", { status: 503, headers: { "Retry-After": "3" } });
      }
      if (url.includes("page(2)")) {
        return new Response(new Uint8Array([2, 2, 2]), {
          status: 200,
          headers: { "Content-Type": "image/webp", "X-PDF-Page-Count": "12", "X-Image-Engine": "supacloud-image/rust" },
        });
      }
      if (url.includes("vts(5)")) {
        return new Response(new Uint8Array([5, 5, 5]), {
          status: 200,
          headers: { "Content-Type": "image/webp", "X-Video-Duration": "15", "X-Image-Engine": "supacloud-image/rust" },
        });
      }
      return new Response(new Uint8Array([1, 1, 1]), {
        status: 200,
        headers: { "Content-Type": "image/webp", "X-PDF-Page-Count": "12", "X-Image-Engine": "supacloud-image/rust" },
      });
    });

    try {
      // 1. Batch sign rejects quarantined items individually without failing clean items
      const batchSign = await request("/storage/v1/object/sign/private-media", {
        method: "POST",
        headers: { apikey: "test-token", authorization: "Bearer valid-user-jwt", "content-type": "application/json" },
        body: JSON.stringify({
          paths: ["quarantined.mp4", "book.pdf"],
          expiresIn: 60,
          renderType: "pdf",
        }),
      });
      expect(batchSign.status).toBe(200);
      const batchList = await batchSign.json() as Array<{ path: string; signedURL: string | null; error: string | null }>;
      expect(batchList[0]?.signedURL).toBeNull();
      expect(batchList[0]?.error).toContain("Malware");
      expect(batchList[1]?.signedURL).toContain("/render/pdf/sign/private-media/book.pdf");

      // 2. Scoped PDF signed URL allows multiple pages (page=1, page=3) with same signature, blocks downgrade to /object/sign
      const signDoc = await request("/storage/v1/object/sign/private-media/book.pdf", {
        method: "POST",
        headers: { apikey: "test-token", authorization: "Bearer valid-user-jwt", "content-type": "application/json" },
        body: JSON.stringify({
          expiresIn: 120,
          renderType: "pdf",
          scope: "pdf",
          transform: { dpi: 150, format: "webp", maxWidth: 800 },
        }),
      });
      expect(signDoc.status).toBe(200);
      const { signedURL: docUrl } = await signDoc.json() as { signedURL: string };
      expect(docUrl).toContain("/render/pdf/sign/private-media/book.pdf");
      expect(docUrl).toContain("scope=pdf");

      const page3Url = docUrl + "&page=3";
      const page3Res = await request(`/storage/v1${page3Url}`, { headers: { apikey: "test-token" } });
      expect(page3Res.status).toBe(200);
      expect(page3Res.headers.get("x-pdf-page-count")).toBe("12");

      const headPdfRes = await request(`/storage/v1${page3Url}`, {
        method: "HEAD",
        headers: { apikey: "test-token" },
      });
      expect(headPdfRes.status).toBe(200);
      expect(headPdfRes.headers.get("x-pdf-page-count")).toBe("12");
      expect((await headPdfRes.arrayBuffer()).byteLength).toBe(0);

      const downgraded = await request(`/storage/v1${docUrl.replace("/render/pdf/sign/", "/object/sign/")}`, {
        headers: { apikey: "test-token" },
      });
      expect(downgraded.status).toBe(401);

      const mismatchedDpi = await request(`/storage/v1${docUrl.replace("dpi=150", "dpi=600")}`, {
        headers: { apikey: "test-token" },
      });
      expect(mismatchedDpi.status).toBe(401);

      const metaUrl = docUrl.replace("/render/pdf/sign/", "/render/pdf/meta/sign/");
      const pdfMetaRes = await request(`/storage/v1${metaUrl}`, { headers: { apikey: "test-token" } });
      expect(pdfMetaRes.status).toBe(200);
      expect(pdfMetaRes.headers.get("x-pdf-page-count")).toBe("12");

      const headPdfMetaRes = await request(`/storage/v1${metaUrl}`, {
        method: "HEAD",
        headers: { apikey: "test-token" },
      });
      expect(headPdfMetaRes.status).toBe(200);
      expect(headPdfMetaRes.headers.get("x-pdf-page-count")).toBe("12");

      const strippedPdfMetaUrl = new URL(metaUrl, "https://example.local");
      strippedPdfMetaUrl.searchParams.delete("dpi");
      strippedPdfMetaUrl.searchParams.delete("format");
      strippedPdfMetaUrl.searchParams.delete("maxWidth");
      const strippedPdfMetaRes = await request(`/storage/v1${strippedPdfMetaUrl.pathname}${strippedPdfMetaUrl.search}`, {
        headers: { apikey: "test-token" },
      });
      expect(strippedPdfMetaRes.status).toBe(401);

      // 3. Scoped Video signed URL allows switching seconds on one token
      const signVid = await request("/storage/v1/object/sign/private-media/clip.mp4", {
        method: "POST",
        headers: { apikey: "test-token", authorization: "Bearer valid-user-jwt", "content-type": "application/json" },
        body: JSON.stringify({
          expiresIn: 120,
          renderType: "video_frame",
          scope: "video",
          transform: { format: "webp", maxWidth: 640 },
        }),
      });
      const { signedURL: vidUrl } = await signVid.json() as { signedURL: string };
      const sec5Res = await request(`/storage/v1${vidUrl}&second=5`, { headers: { apikey: "test-token" } });
      expect(sec5Res.status).toBe(200);
      expect(sec5Res.headers.get("x-video-duration")).toBe("15");

      const vidMetaUrl = vidUrl.replace("/render/video/frame/sign/", "/render/video/meta/sign/");
      const vidMetaRes = await request(`/storage/v1${vidMetaUrl}`, { headers: { apikey: "test-token" } });
      expect(vidMetaRes.status).toBe(200);
      expect(vidMetaRes.headers.get("x-video-duration")).toBe("15.000");

      const strippedVidMetaUrl = new URL(vidMetaUrl, "https://example.local");
      strippedVidMetaUrl.searchParams.delete("format");
      strippedVidMetaUrl.searchParams.delete("maxWidth");
      const strippedVidMetaRes = await request(`/storage/v1${strippedVidMetaUrl.pathname}${strippedVidMetaUrl.search}`, {
        headers: { apikey: "test-token" },
      });
      expect(strippedVidMetaRes.status).toBe(401);

      // 4. Singleflight coalescing on video meta + >64 MiB Range URL fast path for big video & big PDF
      downloadSpy.mockClear();
      videoMetaCalls = 0;
      const [vm1, vm2] = await Promise.all([
        request("/storage/v1/render/video/meta/authenticated/private-media/big-movie.mp4", {
          headers: { apikey: "test-token", authorization: "Bearer valid-user-jwt" },
        }),
        request("/storage/v1/render/video/meta/authenticated/private-media/big-movie.mp4", {
          headers: { apikey: "test-token", authorization: "Bearer valid-user-jwt" },
        }),
      ]);
      expect(vm1.status).toBe(200);
      expect(vm2.status).toBe(200);
      expect(videoMetaCalls).toBe(1);
      expect(downloadSpy).not.toHaveBeenCalled();
      expect(fetchCalls.some((c) => c.sourceUrl === "https://internal.s3.local/private-media/big-movie.mp4?presigned=1")).toBe(true);

      const bigPdfPage = await request("/storage/v1/render/pdf/authenticated/private-media/big-book.pdf?page=2&format=webp", {
        headers: { apikey: "test-token", authorization: "Bearer valid-user-jwt" },
      });
      expect(bigPdfPage.status).toBe(200);
      expect(downloadSpy).not.toHaveBeenCalled();
      expect(fetchCalls.some((c) => c.sourceUrl === "https://internal.s3.local/private-media/big-book.pdf?presigned=1")).toBe(true);

      // 5. Upstream 503 + Retry-After pass-through & Prometheus metrics output
      const saturated = await request("/storage/v1/render/image/authenticated/private-media/big-photo.png?maxWidth=640", {
        headers: { apikey: "test-token", authorization: "Bearer valid-user-jwt" },
      });
      expect(saturated.status).toBe(503);
      expect(saturated.headers.get("retry-after")).toBe("3");

      const metricsText = renderRequestMetrics();
      expect(metricsText).toContain('supacloud_media_transform_requests_total{kind="pdf",outcome="miss"}');
      expect(metricsText).toContain('supacloud_media_transform_errors_total{kind="image",status="503"}');
    } finally {
      fetchSpy.mockRestore();
      internalUrlSpy.mockRestore();
      downloadSpy.mockRestore();
      infoSpy.mockRestore();
      quarantineSpy.mockRestore();
      existsSpy.mockRestore();
      rlsSpy.mockRestore();
    }
  });

  test("signed upload flow matches createSignedUploadUrl + uploadToSignedUrl", async () => {
    const uploadSpy = spyOn(StorageService, "uploadFile").mockResolvedValue(true);

    const signRes = await request("/storage/v1/object/upload/sign/avatars/signed.txt", {
      method: "POST",
      headers: { apikey: "test-token" },
    });

    expect(signRes.status).toBe(200);
    const signed = await signRes.json();
    expect(signed.url).toStartWith("/object/upload/sign/avatars/signed.txt?token=");
    expect(signed.url).not.toContain("&t=");

    const uploadRes = await request(`/storage/v1${signed.url}`, {
      method: "PUT",
      headers: {
        apikey: "test-token",
        "content-type": "text/plain",
      },
      body: "hello world",
    });

    expect(uploadRes.status).toBe(200);
    expect(await uploadRes.json()).toEqual({ Key: "avatars/signed.txt" });
    expect(uploadSpy).toHaveBeenCalled();
    expect(SignedStore.consume).toHaveBeenCalled();
    uploadSpy.mockRestore();
  });

  test("signed upload token can only be consumed once", async () => {
    const signedUpload = { ref: "test_mock", bucket: "avatars", objectName: "signed.txt", upsert: false, expiresAt: 4000000000 };
    spyOn(SignedStore, "consume")
      .mockResolvedValueOnce(signedUpload)
      .mockResolvedValueOnce(null);
    const uploadSpy = spyOn(StorageService, "uploadFile").mockResolvedValue(true);

    const first = await request("/storage/v1/object/upload/sign/avatars/signed.txt?token=one-time", {
      method: "PUT",
      headers: {
        apikey: "test-token",
        "content-type": "text/plain",
      },
      body: "first",
    });
    const second = await request("/storage/v1/object/upload/sign/avatars/signed.txt?token=one-time", {
      method: "PUT",
      headers: {
        apikey: "test-token",
        "content-type": "text/plain",
      },
      body: "second",
    });

    expect(first.status).toBe(200);
    expect(second.status).toBe(401);
    expect(uploadSpy).toHaveBeenCalledTimes(1);
    uploadSpy.mockRestore();
  });

  test("multipart zero-byte upload is accepted", async () => {
    const uploadSpy = spyOn(StorageService, "uploadFile").mockResolvedValue(true);
    const formData = new FormData();
    formData.append("file", new Blob([], { type: "text/plain" }), "empty.txt");

    const res = await request("/storage/v1/object/avatars/empty.txt", {
      method: "POST",
      headers: {
        apikey: "test-token",
      },
      body: formData,
    });

    expect(res.status).toBe(200);
    expect(uploadSpy).toHaveBeenCalled();
    uploadSpy.mockRestore();
  });

  test("raw object upload forwards a stream for non-multipart bodies", async () => {
    const uploadSpy = spyOn(StorageService, "uploadFile").mockResolvedValue(true);

    const res = await request("/storage/v1/object/avatars/raw.txt", {
      method: "POST",
      headers: {
        apikey: "test-token",
        "content-type": "text/plain",
        "content-length": "3",
      },
      body: "abc",
    });

    expect(res.status).toBe(200);
    expect(uploadSpy).toHaveBeenCalled();
    const streamArg = uploadSpy.mock.calls.at(-1)?.[3] as ReadableStream | undefined;
    expect(streamArg).toBeDefined();
    expect(typeof (streamArg as ReadableStream).getReader).toBe("function");
    uploadSpy.mockRestore();
  });

  test("raw content-encoding is persisted and replayed on download", async () => {
    const uploadSpy = spyOn(StorageService, "uploadFile").mockResolvedValue(true);
    const upload = await request("/storage/v1/object/avatars/encoded.json", {
      method: "POST",
      headers: {
        apikey: "test-token",
        "content-type": "application/json",
        "content-encoding": "gzip",
        "content-length": "3",
      },
      body: "abc",
    });
    expect(upload.status).toBe(200);
    expect(mockObjects.get("avatars/encoded.json")?.metadata.contentEncoding).toBe("gzip");

    const downloadSpy = spyOn(StorageService, "getDownloadResponse").mockResolvedValue(
      new Response("abc", { headers: { "content-type": "application/json" } }),
    );
    const download = await request("/storage/v1/object/public/avatars/encoded.json", {
      headers: { apikey: "test-token" },
    });
    expect(download.status).toBe(200);
    expect(download.headers.get("content-encoding")).toBe("gzip");
    downloadSpy.mockRestore();
    uploadSpy.mockRestore();
  });

  test("multipart contentEncoding is persisted as object metadata", async () => {
    const uploadSpy = spyOn(StorageService, "uploadFile").mockResolvedValue(true);
    const formData = new FormData();
    formData.append("contentEncoding", "br");
    formData.append("file", new Blob(["encoded"], { type: "text/plain" }), "encoded.txt");

    const res = await request("/storage/v1/object/avatars/encoded.txt", {
      method: "POST",
      headers: { apikey: "test-token" },
      body: formData,
    });

    expect(res.status).toBe(200);
    expect(mockObjects.get("avatars/encoded.txt")?.metadata.contentEncoding).toBe("br");
    uploadSpy.mockRestore();
  });

  test("duplicate upload without upsert is rejected", async () => {
    mockObjects.set("avatars/existing.txt", {
      metadata: { size: 5, mimetype: "text/plain" },
      updated: new Date().toISOString(),
    });

    const res = await request("/storage/v1/object/avatars/existing.txt", {
      method: "POST",
      headers: {
        apikey: "test-token",
        "content-type": "text/plain",
      },
      body: "hello",
    });

    expect(res.status).toBe(409);
  });

  test("raw object uploads stream body to storage instead of buffering", async () => {
    let streamedBody: unknown = null;
    const uploadSpy = spyOn(StorageService, "uploadFile").mockImplementation(async (_ref, _bucket, _key, data) => {
      streamedBody = data;
      return true;
    });

    const res = await request("/storage/v1/object/avatars/raw.bin", {
      method: "POST",
      headers: {
        apikey: "test-token",
        "content-type": "application/octet-stream",
        "content-length": "11",
      },
      body: "hello world",
      duplex: "half" as RequestDuplex,
    });

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ Id: "avatars/raw.bin", Key: "avatars/raw.bin" });
    expect(streamedBody).toBeDefined();
    expect(streamedBody instanceof ReadableStream).toBe(true);
    uploadSpy.mockRestore();
  });

  test("generic authenticated download path works for sdk download()", async () => {
    mockObjects.set("avatars/private.txt", {
      metadata: { size: 7, mimetype: "text/plain" },
      updated: new Date().toISOString(),
    });

    const downloadSpy = spyOn(StorageService, "getDownloadResponse").mockResolvedValue(
      new Response("private", {
        headers: {
          "Content-Type": "text/plain",
        },
      })
    );

    const res = await request("/storage/v1/object/avatars/private.txt", {
      headers: { apikey: "test-token" },
    });

    expect(res.status).toBe(200);
    expect(await res.text()).toBe("private");
    downloadSpy.mockRestore();
  });

  test("list-v2 supports prefix filtering and search", async () => {
    mockObjects.set("avatars/folder/a.txt", {
      metadata: { size: 1, mimetype: "text/plain" },
      updated: "2024-01-01T00:00:00.000Z",
    });
    mockObjects.set("avatars/folder/b.txt", {
      metadata: { size: 2, mimetype: "text/plain" },
      updated: "2024-01-02T00:00:00.000Z",
    });
    mockObjects.set("avatars/other.txt", {
      metadata: { size: 3, mimetype: "text/plain" },
      updated: "2024-01-03T00:00:00.000Z",
    });

    const res = await request("/storage/v1/object/list-v2/avatars", {
      method: "POST",
      headers: {
        apikey: "test-token",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        prefix: "folder/",
        search: "b",
        sortBy: { column: "name", order: "asc" },
      }),
    });

    expect(res.status).toBe(200);
    const payload = await res.json();
    expect(payload.nextCursor).toBeNull();
    expect(payload.objects).toHaveLength(1);
    expect(payload.objects[0].name).toBe("b.txt");
  });

  test("list responses preserve numeric metadata sizes and sanitize malformed sizes", async () => {
    mockObjects.set("avatars/good.txt", {
      metadata: { size: "5", mimetype: "text/plain" },
      updated: "2024-01-01T00:00:00.000Z",
    });
    mockObjects.set("avatars/bad.txt", {
      metadata: { size: "not-a-number", mimetype: "text/plain" },
      updated: "2024-01-02T00:00:00.000Z",
    });

    const objectInfo = await StorageRLS.getObjectInfo("test_mock", "avatars", "bad.txt", undefined);
    expect(objectInfo?.size).toBe(0);

    const res = await request("/storage/v1/object/list/avatars", {
      method: "POST",
      headers: {
        apikey: "test-token",
        "content-type": "application/json",
      },
      body: JSON.stringify({ sortBy: { column: "name", order: "asc" } }),
    });

    expect(res.status).toBe(200);
    const payload = await res.json();
    const bad = payload.find((item: { name: string }) => item.name === "bad.txt");
    const good = payload.find((item: { name: string }) => item.name === "good.txt");

    expect(good?.metadata.size).toBe(5);
    expect(good?.metadata.contentLength).toBe(5);
    expect(bad?.metadata.size).toBe(0);
    expect(bad?.metadata.contentLength).toBe(0);
  });

  test("list endpoints normalize invalid pagination inputs", async () => {
    mockObjects.set("avatars/one.txt", {
      metadata: { size: 1, mimetype: "text/plain" },
      updated: "2024-01-01T00:00:00.000Z",
    });

    const listRes = await request("/storage/v1/object/list/avatars", {
      method: "POST",
      headers: {
        apikey: "test-token",
        "content-type": "application/json",
      },
      body: JSON.stringify({ limit: -5, offset: -10 }),
    });

    expect(listRes.status).toBe(200);
    expect(await listRes.json()).toHaveLength(1);

    const listV2Res = await request("/storage/v1/object/list-v2/avatars", {
      method: "POST",
      headers: {
        apikey: "test-token",
        "content-type": "application/json",
      },
      body: JSON.stringify({ limit: -5, offset: -10, cursor: Buffer.from("-9").toString("base64") }),
    });

    expect(listV2Res.status).toBe(200);
    const listV2Payload = await listV2Res.json();
    expect(listV2Payload.objects).toHaveLength(1);
    expect(listV2Payload.hasNext).toBe(false);
  });

  test.each(["success", "uncertain", "before-write"] as const)("TUS final chunk receipt: %s", async (outcome) => {
    const writeStarted = Promise.withResolvers<void>();
    const finishWrite = Promise.withResolvers<boolean>();
    const uploadSpy = spyOn(StorageService, "uploadFile").mockImplementation(async () => {
      writeStarted.resolve();
      return finishWrite.promise;
    });
    const setSpy = spyOn(TusStore, "set");
    const appendSpy = spyOn(TusStore, "appendChunk");
    const assembleSpy = spyOn(TusStore, "assembleToStream");
    const completeSpy = spyOn(TusStore, "complete");
    const reopenSpy = spyOn(TusStore, "reopen");

    let uploadState: TusUpload | null = null;
    let uploadId = "";
    function fixture() {
      if (!uploadState) throw new Error("Missing fixture");
      return uploadState;
    }
    setSpy.mockImplementation(async (id, upload) => {
      uploadId = id;
      uploadState = { ...upload };
    });
    const getSpy = spyOn(TusStore, "get").mockImplementation(async id => id === uploadId && uploadState ? { ...uploadState } : null);
    appendSpy.mockImplementation(async (_id: string, expectedOffset: number, chunk: ReadableStream<Uint8Array>) => {
      expect(expectedOffset).toBe(0);
      expect(typeof chunk.getReader).toBe("function");
      const payload = await new Response(chunk).text();
      expect(payload).toBe("chunk");
      fixture().state = "finalizing";
      return { offset: expectedOffset + payload.length, finalizing: true };
    });
    const cleanup = async () => {
      expect(fixture().state).toBe("complete");
    };
    assembleSpy.mockImplementation(async () => {
      if (outcome === "before-write") throw new Error("Could not open staged upload");
      return { stream: new Response("chunk").body!, cleanup };
    });
    completeSpy.mockImplementation(async () => {
      const state = fixture();
      expect(state.state).toBe("finalizing");
      state.state = "complete";
      state.offset = state.totalSize;
    });
    reopenSpy.mockImplementation(async () => {
      fixture().state = "pending";
    });
    const deleteSpy = spyOn(TusStore, "delete").mockImplementation(async () => {
      if (fixture().state === "finalizing") return false;
      uploadState = null;
      return true;
    });

    const uploadMeta = [
      `bucketName ${Buffer.from("avatars").toString("base64")}`,
      `objectName ${Buffer.from("folder/resumable.bin").toString("base64")}`,
      `contentType ${Buffer.from("application/octet-stream").toString("base64")}`,
    ].join(",");

    const tokenSpy = spyOn(StorageRLS, "verifyToken").mockImplementation(async (_ref, token) => {
      if (token === "Bearer expired") throw new Error("expired");
      return { role: "authenticated", iss: "https://issuer.example", sub: token === "Bearer other" ? "other" : "owner", __allow_service_role: false };
    });
    const authorizeSpy = spyOn(StorageRLS, "authorizeAction");
    try {
      const createRes = await request("/storage/v1/upload/resumable", {
        method: "POST",
        headers: {
          apikey: "test-token",
          authorization: "Bearer test-token",
          "upload-length": "5",
          "upload-metadata": uploadMeta,
          "x-upsert": "false",
        },
      });
      expect(createRes.status).toBe(201);
      expect(setSpy.mock.calls[0]?.[1].auth_token).toMatch(/^tus-owner-v1:[a-f0-9]{64}:insert$/);
      const location = createRes.headers.get("Location");
      if (!location) throw new Error("Missing upload location");
      for (const authorization of ["Bearer other", "Bearer expired", ""]) {
        const headers = { apikey: "test-token", authorization };
        expect((await request(location, { method: "HEAD", headers })).status).toBe(404);
        expect((await request(location, { method: "DELETE", headers })).status).toBe(404);
      }
      const headers = { apikey: "test-token", authorization: "Bearer refreshed" };
      const head = await request(location, { method: "HEAD", headers });
      expect(head.headers.get("Upload-Offset")).toBe("0");

      const patch = () => request(location, {
        method: "PATCH",
        headers: {
          ...headers,
          "upload-offset": "0",
          "content-type": "application/offset+octet-stream",
          "content-length": "5",
        },
        body: "chunk",
      });

      const pending = patch();
      if (outcome !== "before-write") {
        expect(await Promise.race([writeStarted.promise.then(() => "started"), pending.then(response => response.status)])).toBe("started");
        const busy = await request(location, { method: "HEAD", headers });
        expect(busy.status).toBe(423);
        expect(busy.headers.get("Cache-Control")).toBe("no-store");
        expect(busy.headers.has("Upload-Offset")).toBe(false);
        expect((await patch()).status).toBe(423);
        expect((await request(location, { method: "DELETE", headers })).status).toBe(423);
        finishWrite.resolve(outcome === "success");
      }

      const patchRes = await pending;
      expect(appendSpy).toHaveBeenCalledTimes(1);
      const resumed = await request(location, { method: "HEAD", headers });
      if (outcome === "before-write") {
        expect(patchRes.status).toBe(500);
        expect(patchRes.headers.has("Upload-Offset")).toBe(false);
        expect(resumed.status).toBe(200);
        expect(resumed.headers.get("Upload-Offset")).toBe("0");
        expect(reopenSpy).toHaveBeenCalledTimes(1);
        expect(uploadSpy).not.toHaveBeenCalled();
        expect(completeSpy).not.toHaveBeenCalled();
        fixture().offset = fixture().totalSize;
        expect((await request(location, { method: "HEAD", headers })).status).toBe(410);
        return;
      }
      if (outcome === "success") {
        expect(patchRes.status).toBe(204);
        expect(patchRes.headers.get("Upload-Offset")).toBe("5");
        expect(resumed.status).toBe(200);
        expect(resumed.headers.get("Upload-Offset")).toBe("5");
        expect((await patch()).status).toBe(409);
        expect(completeSpy).toHaveBeenCalledTimes(1);
      } else {
        expect(patchRes.status).toBe(500);
        expect(patchRes.headers.has("Upload-Offset")).toBe(false);
        expect(resumed.status).toBe(423);
        expect((await patch()).status).toBe(423);
        expect(completeSpy).not.toHaveBeenCalled();
      }
      expect(reopenSpy).not.toHaveBeenCalled();
      expect(appendSpy).toHaveBeenCalledTimes(1);
      expect(uploadSpy).toHaveBeenCalledTimes(1);
      const finalization = authorizeSpy.mock.calls.at(-1);
      expect(finalization?.[1]).toBe("Bearer refreshed");
      expect(finalization?.[6]).toBe(false);
      expect(finalization?.[7]).toBe(false);
    } finally {
      finishWrite.resolve(false);
      authorizeSpy.mockRestore();
      tokenSpy.mockRestore();
      getSpy.mockRestore();
      deleteSpy.mockRestore();
      setSpy.mockRestore();
      appendSpy.mockRestore();
      assembleSpy.mockRestore();
      completeSpy.mockRestore();
      reopenSpy.mockRestore();
      uploadSpy.mockRestore();
    }
  });

  test("serves storage upload and protocol constraints", async () => {
    const res = await request("/storage/v1/constraints", {
      method: "GET",
      headers: {
        "x-project-ref": "test_mock",
        apikey: "test-token",
      },
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.max_upload_size_bytes).toBe(1024 * 1024 * 1024);
    expect(body.max_upload_size_mb).toBe(1024);
    expect(body.tus_max_size_bytes).toBe(1024 * 1024 * 1024);
    expect(body.tus_chunk_max_size_bytes).toBeGreaterThan(0);
    expect(body.streaming_upload_supported).toBe(true);
  });

  test("rejects an upload that would exceed the tenant storage budget", async () => {
    const { clearTenantCapacityOverrides, setTenantCapacityOverride } = await import("../../src/services/tenant-capacity");
    setTenantCapacityOverride("test_mock", {
      cpu: 1, memoryMiB: 256, connections: 4, queue: 4, storageBytes: 4, functionConcurrency: 1,
    });
    const uploadSpy = spyOn(StorageService, "uploadFile").mockResolvedValue(true);
    try {
      const accepted = await request("/storage/v1/object/avatars/small.txt", {
        method: "POST",
        headers: { apikey: "test-token", "content-type": "text/plain", "content-length": "3" },
        body: "abc",
      });
      expect(accepted.status).toBe(200);
      const rejected = await request("/storage/v1/object/avatars/large.txt", {
        method: "POST",
        headers: { apikey: "test-token", "content-type": "text/plain", "content-length": "3", "x-request-id": "req-storage-1" },
        body: "def",
      });
      expect(rejected.status).toBe(429);
      expect(await rejected.json()).toMatchObject({
        code: "TENANT_CAPACITY_EXCEEDED",
        projectRef: "test_mock",
        dimension: "storageBytes",
      });
      expect(uploadSpy).toHaveBeenCalledTimes(1);
    } finally {
      uploadSpy.mockRestore();
      clearTenantCapacityOverrides();
    }
  });

  test("enforces dynamic platform, project, and bucket limits across constraints, TUS, PUT upsert, and signed PUT", async () => {
    const {
      clearProjectStorageLimitOverridesForTests,
      setProjectStorageLimitOverrideForTests,
    } = await import("../../src/services/storage-upload-limits");
    const {
      resetRuntimePlatformKnobsForTests,
      setRuntimePlatformKnobsOverrideForTests,
    } = await import("../../src/services/platform-settings.service");
    const consumeSpy = spyOn(SignedStore, "consume");

    try {
      setRuntimePlatformKnobsOverrideForTests([
        { key: "storage_upload_max_bytes", value: "2GiB" },
      ]);
      setProjectStorageLimitOverrideForTests("test_mock", 16);
      mockBuckets.set("avatars", {
        id: "avatars",
        name: "avatars",
        public: true,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
        file_size_limit: 8,
        allowed_mime_types: ["text/plain"],
      });

      const constraintsRes = await request("/storage/v1/constraints", {
        headers: { "x-project-ref": "test_mock", apikey: "test-token" },
      });
      expect(constraintsRes.status).toBe(200);
      const constraints = await constraintsRes.json();
      expect(constraints.max_upload_size_bytes).toBe(16);
      expect(constraints.tus_max_size_bytes).toBe(16);
      expect(constraints.project_file_size_limit_bytes).toBe(16);

      const tusOptions = await request("/storage/v1/upload/resumable", {
        method: "OPTIONS",
        headers: { "x-project-ref": "test_mock", apikey: "test-token" },
      });
      expect(tusOptions.headers.get("Tus-Max-Size")).toBe("16");

      const putTooLarge = await request("/storage/v1/object/avatars/over.txt", {
        method: "PUT",
        headers: {
          "x-project-ref": "test_mock",
          apikey: "test-token",
          "content-type": "text/plain",
          "content-length": "12",
        },
        body: "123456789012",
      });
      expect(putTooLarge.status).toBe(413);
      expect(await putTooLarge.json()).toMatchObject({
        statusCode: "413",
        max_bytes: 8,
      });

      const putBadMime = await request("/storage/v1/object/avatars/bad.bin", {
        method: "PUT",
        headers: {
          "x-project-ref": "test_mock",
          apikey: "test-token",
          "content-type": "application/pdf",
          "content-length": "4",
        },
        body: "abcd",
      });
      expect(putBadMime.status).toBe(415);

      consumeSpy.mockClear();
      const signedTooLarge = await request("/storage/v1/object/upload/sign/avatars/signed.txt?token=tok-1", {
        method: "PUT",
        headers: {
          "x-project-ref": "test_mock",
          apikey: "test-token",
          "content-type": "text/plain",
          "content-length": "12",
        },
        body: "123456789012",
      });
      expect(signedTooLarge.status).toBe(413);
      expect(consumeSpy).not.toHaveBeenCalled();
    } finally {
      clearProjectStorageLimitOverridesForTests();
      resetRuntimePlatformKnobsForTests();
    }
  });
});
