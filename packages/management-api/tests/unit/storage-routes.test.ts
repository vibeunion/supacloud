// @supacloud-test-isolate
import { describe, expect, spyOn, test } from "bun:test";
import { Elysia } from "elysia";
import { encodePng } from "../helpers/imgproxy-golden";
import { projectStorageRoutes, storageRoutes } from "../../src/routes/storage";
import { StorageService } from "../../src/services/storage.service";
import { mockBuckets, StorageRLS } from "../../src/services/storage-rls";
import { storageVectorInternals } from "../../src/services/storage-vector.service";
import { storagePostprocessService } from "../../src/services/storage-postprocess.service";
import { transformResultCache } from "../../src/services/transform-cache.service";
import {
  buildImageTransformRequest,
  DEFAULT_IMAGE_TRANSFORM_MAX_BYTES,
  imageTransformUsesAccept,
  resolveImageTransformMaxBytes,
} from "../../src/services/image-transform.service";

const BASE = "http://localhost";
const CURRENT_REVISION = "1786406400000000";
const NEXT_REVISION = "1786406400000001";
const app = new Elysia().use(storageRoutes).use(projectStorageRoutes);

function request(path: string, init?: RequestInit) {
  return app.handle(new Request(`${BASE}${path}`, init));
}

describe("storage management routes", () => {
  test("image transformation limits default to 64 MiB and accept lower operator settings", () => {
    expect(DEFAULT_IMAGE_TRANSFORM_MAX_BYTES).toBe(64 * 1024 * 1024);
    expect(resolveImageTransformMaxBytes("128")).toBe(128);
    expect(resolveImageTransformMaxBytes(String(DEFAULT_IMAGE_TRANSFORM_MAX_BYTES))).toBe(DEFAULT_IMAGE_TRANSFORM_MAX_BYTES);
    expect(resolveImageTransformMaxBytes(String(DEFAULT_IMAGE_TRANSFORM_MAX_BYTES + 1))).toBe(DEFAULT_IMAGE_TRANSFORM_MAX_BYTES);
    expect(resolveImageTransformMaxBytes("invalid")).toBe(DEFAULT_IMAGE_TRANSFORM_MAX_BYTES);
  });
  test("image transforms negotiate AVIF/WebP and reject remote watermark sources by default", () => {
    const avif = buildImageTransformRequest({ width: 320 }, "standard", "image/avif,image/webp");
    const webp = buildImageTransformRequest({ width: 320 }, "standard", "image/webp");
    expect(avif.path).toContain("format(avif)");
    expect(webp.path).toContain("format(webp)");
    expect(imageTransformUsesAccept({ width: 320 })).toBe(true);
    expect(imageTransformUsesAccept({ format: "png" })).toBe(false);
    const origin = buildImageTransformRequest({ width: 320, format: "origin" }, "standard", "image/avif");
    expect(origin.preserveOriginFormat).toBe(true);
    expect(origin.path).toBe("/320x0/filters:quality(80)/");
    expect(() => buildImageTransformRequest({ image: "https://untrusted.example/image.png" }, "watermark"))
      .toThrow("Remote watermark images are not allowed");
  });
  test("Web Console can manage vector buckets through project-scoped routes", async () => {
    storageVectorInternals.resetMockStore();
    const headers = { "Content-Type": "application/json", Authorization: "Bearer dev-master-token" };

    const create = await request("/v1/projects/test_mock/storage/vector/CreateVectorBucket", {
      method: "POST",
      headers,
      body: JSON.stringify({ vectorBucketName: "embeddings" }),
    });
    expect(create.status).toBe(200);

    const list = await request("/v1/projects/test_mock/storage/vector/ListVectorBuckets", {
      method: "POST",
      headers,
      body: "{}",
    });
    expect(list.status).toBe(200);
    expect(await list.json()).toMatchObject({
      vectorBuckets: [{ vectorBucketName: "embeddings" }],
    });
  });

  test("Studio bucket creation requires auth and creates the requested bucket", async () => {
    const createBucketSpy = spyOn(StorageService, "createBucket").mockResolvedValue({ success: true });
    const registerBucketSpy = spyOn(StorageRLS, "createLogicalBucketAsAdmin").mockResolvedValue(true);

    try {
      const createRequest = {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: "studio-assets", public: false, file_size_limit: 1024 }),
      };
      const unauthenticated = await request("/v1/storage/test-ref/buckets", createRequest);
      expect(unauthenticated.status).toBe(401);

      const authorized = await request("/v1/storage/test-ref/buckets", {
        ...createRequest,
        headers: { ...createRequest.headers, Authorization: "Bearer dev-master-token" },
      });
      expect(authorized.status).toBe(200);
      expect(await authorized.json()).toEqual({ id: "studio-assets", name: "studio-assets", public: false });
      expect(createBucketSpy).toHaveBeenCalledWith("test-ref", "studio-assets");
      expect(registerBucketSpy).toHaveBeenCalledWith("test-ref", {
        id: "studio-assets",
        name: "studio-assets",
        public: false,
        fileSizeLimit: 1024,
        allowedMimeTypes: undefined,
      });
    } finally {
      createBucketSpy.mockRestore();
      registerBucketSpy.mockRestore();
    }
  });

  test("Studio bucket creation persists public metadata without project JWT verification", async () => {
    const createBucketSpy = spyOn(StorageService, "createBucket").mockResolvedValue({ success: true });
    const registerBucketSpy = spyOn(StorageRLS, "createLogicalBucketAsAdmin").mockResolvedValue(true);
    const verifyTokenSpy = spyOn(StorageRLS, "verifyToken");

    try {
      const response = await request("/v1/projects/test-ref/storage/buckets", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: "Bearer dev-master-token" },
        body: JSON.stringify({
          name: "public-assets",
          public: true,
          file_size_limit: 1024,
          allowed_mime_types: ["image/png"],
        }),
      });
      expect(response.status).toBe(200);
      expect(registerBucketSpy).toHaveBeenCalledWith("test-ref", {
        id: "public-assets",
        name: "public-assets",
        public: true,
        fileSizeLimit: 1024,
        allowedMimeTypes: ["image/png"],
      });
      expect(verifyTokenSpy).not.toHaveBeenCalled();
    } finally {
      createBucketSpy.mockRestore();
      registerBucketSpy.mockRestore();
      verifyTokenSpy.mockRestore();
    }
  });

  test("Studio-created public buckets immediately expose public file URLs", async () => {
    mockBuckets.clear();
    const createBucketSpy = spyOn(StorageService, "createBucket").mockResolvedValue({ success: true });

    try {
      const createResponse = await request("/v1/storage/test_mock/buckets", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: "Bearer dev-master-token" },
        body: JSON.stringify({ name: "public-assets", public: true }),
      });
      expect(createResponse.status).toBe(200);

      const publicUrlResponse = await request(
        "/v1/storage/test_mock/buckets/public-assets/files/public-url?path=folder%2Flogo.svg",
        { headers: { Authorization: "Bearer dev-master-token", "x-forwarded-proto": "https" } },
      );
      expect(publicUrlResponse.status).toBe(200);
      expect(await publicUrlResponse.json()).toEqual({
        public_url: "https://test_mock.api.example.com/storage/v1/object/public/public-assets/folder/logo.svg",
      });
    } finally {
      createBucketSpy.mockRestore();
      mockBuckets.clear();
    }
  });

  test("Studio bucket creation does not overwrite an existing logical bucket", async () => {
    const createLogicalSpy = spyOn(StorageRLS, "createLogicalBucketAsAdmin").mockResolvedValue(false);
    const createPhysicalSpy = spyOn(StorageService, "createBucket").mockResolvedValue({ success: true });

    try {
      const response = await request("/v1/projects/test-ref/storage/buckets", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: "Bearer dev-master-token" },
        body: JSON.stringify({ name: "existing", public: false }),
      });
      expect(response.status).toBe(409);
      expect(await response.json()).toEqual({ message: "Bucket already exists", code: "409" });
      expect(createLogicalSpy).toHaveBeenCalled();
      expect(createPhysicalSpy).not.toHaveBeenCalled();
    } finally {
      createLogicalSpy.mockRestore();
      createPhysicalSpy.mockRestore();
    }
  });

  test("Studio bucket listing overlays logical metadata and keeps logical-only buckets", async () => {
    const listPhysicalSpy = spyOn(StorageService, "listBuckets").mockResolvedValue([
      { id: "public-assets", name: "public-assets", public: false, size: "-" },
      { id: "physical-only", name: "physical-only", public: false, size: "-" },
    ]);
    const listLogicalSpy = spyOn(StorageRLS, "listLogicalBucketsAsAdmin").mockResolvedValue([
      { id: "public-assets", name: "public-assets", public: true, file_size_limit: "1024", revision: CURRENT_REVISION },
      { id: "logical-only", name: "logical-only", public: false, revision: NEXT_REVISION },
    ]);

    try {
      const response = await request("/v1/projects/test-ref/storage/buckets", {
        headers: { Authorization: "Bearer dev-master-token" },
      });
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual([
        {
          id: "public-assets",
          name: "public-assets",
          public: true,
          size: "-",
          file_size_limit: 1024,
          allowed_mime_types: null,
          revision: CURRENT_REVISION,
        },
        {
          id: "physical-only",
          name: "physical-only",
          public: false,
          size: "-",
          file_size_limit: null,
          allowed_mime_types: null,
          revision: null,
        },
        {
          id: "logical-only",
          name: "logical-only",
          public: false,
          file_size_limit: null,
          allowed_mime_types: null,
          revision: NEXT_REVISION,
        },
      ]);
    } finally {
      listPhysicalSpy.mockRestore();
      listLogicalSpy.mockRestore();
    }
  });

  test.each([
    ["invalid project ref", "/v1/projects/bad.ref/storage/buckets", { name: "reports" }],
    ["dot-only bucket", "/v1/projects/test-ref/storage/buckets", { name: "..." }],
    ["negative file limit", "/v1/projects/test-ref/storage/buckets", { name: "reports", file_size_limit: -1 }],
    ["fractional file limit", "/v1/projects/test-ref/storage/buckets", { name: "reports", file_size_limit: 1.5 }],
    ["overflowing file limit", "/v1/projects/test-ref/storage/buckets", {
      name: "reports",
      file_size_limit: Number.MAX_SAFE_INTEGER + 1,
    }],
    ["empty MIME", "/v1/projects/test-ref/storage/buckets", { name: "reports", allowed_mime_types: [""] }],
    ["overlong MIME", "/v1/projects/test-ref/storage/buckets", {
      name: "reports",
      allowed_mime_types: [`text/${"a".repeat(251)}`],
    }],
    ["too many MIME types", "/v1/projects/test-ref/storage/buckets", {
      name: "reports",
      allowed_mime_types: Array.from({ length: 101 }, (_, index) => `application/x-${index}`),
    }],
  ])("rejects %s before bucket creation", async (_label, path, body) => {
    const createPhysicalSpy = spyOn(StorageService, "createBucket").mockResolvedValue({ success: true });
    const createLogicalSpy = spyOn(StorageRLS, "createLogicalBucketAsAdmin").mockResolvedValue(true);

    try {
      const response = await request(path, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: "Bearer dev-master-token" },
        body: JSON.stringify(body),
      });

      expect(response.status).toBe(422);
      expect(createPhysicalSpy).not.toHaveBeenCalled();
      expect(createLogicalSpy).not.toHaveBeenCalled();
    } finally {
      createPhysicalSpy.mockRestore();
      createLogicalSpy.mockRestore();
    }
  });

  test("rejects an empty bucket update before Management dispatch", async () => {
    const updateBucketSpy = spyOn(StorageService, "updateBucket");
    try {
      const response = await request("/v1/projects/test-ref/storage/buckets/reports", {
        method: "PUT",
        headers: { "Content-Type": "application/json", Authorization: "Bearer dev-master-token" },
        body: "{}",
      });

      expect(response.status).toBe(422);
      expect(updateBucketSpy).not.toHaveBeenCalled();
    } finally {
      updateBucketSpy.mockRestore();
    }
  });

  test("updates a bucket only at the requested revision and binds the response revisions", async () => {
    const bucket = {
      id: "reports",
      name: "reports",
      public: true,
      file_size_limit: null,
      allowed_mime_types: null,
      revision: NEXT_REVISION,
    };
    const updateBucketSpy = spyOn(StorageService, "updateBucket").mockResolvedValue({
      success: true,
      bucket,
      previousRevision: CURRENT_REVISION,
      newRevision: NEXT_REVISION,
    });

    try {
      const response = await request("/v1/projects/test-ref/storage/buckets/reports", {
        method: "PUT",
        headers: { "Content-Type": "application/json", Authorization: "Bearer dev-master-token" },
        body: JSON.stringify({ expected_revision: CURRENT_REVISION, public: true }),
      });

      expect(response.status).toBe(200);
      expect(updateBucketSpy).toHaveBeenCalledWith("test-ref", "reports", {
        public: true,
        file_size_limit: undefined,
        allowed_mime_types: undefined,
      }, CURRENT_REVISION);
      expect(await response.json()).toEqual({
        ...bucket,
        previous_revision: CURRENT_REVISION,
        new_revision: NEXT_REVISION,
      });
    } finally {
      updateBucketSpy.mockRestore();
    }
  });

  test("maps a stale bucket update revision to 409", async () => {
    const updateBucketSpy = spyOn(StorageService, "updateBucket").mockResolvedValue({
      success: false,
      error: "Bucket revision conflict",
    });

    try {
      const response = await request("/v1/projects/test-ref/storage/buckets/reports", {
        method: "PUT",
        headers: { "Content-Type": "application/json", Authorization: "Bearer dev-master-token" },
        body: JSON.stringify({ expected_revision: CURRENT_REVISION, public: true }),
      });

      expect(response.status).toBe(409);
      expect(await response.json()).toEqual({ message: "Bucket revision conflict", code: "409" });
    } finally {
      updateBucketSpy.mockRestore();
    }
  });

  test("accepts exact Storage contract upper boundaries", async () => {
    const createPhysicalSpy = spyOn(StorageService, "createBucket").mockResolvedValue({ success: true });
    const createLogicalSpy = spyOn(StorageRLS, "createLogicalBucketAsAdmin").mockResolvedValue(true);
    const allowedMimeTypes = Array.from({ length: 100 }, (_, index) => `application/x-${index}`);
    allowedMimeTypes[0] = `x/${"a".repeat(253)}`;
    const ref = "r".repeat(64);
    const bucket = "b".repeat(100);

    try {
      const response = await request(`/v1/projects/${ref}/storage/buckets`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: "Bearer dev-master-token" },
        body: JSON.stringify({
          name: bucket,
          file_size_limit: Number.MAX_SAFE_INTEGER,
          allowed_mime_types: allowedMimeTypes,
        }),
      });

      expect(response.status).toBe(200);
      expect(createPhysicalSpy).toHaveBeenCalledWith(ref, bucket);
      expect(createLogicalSpy).toHaveBeenCalledWith(ref, expect.objectContaining({
        id: bucket,
        fileSizeLimit: Number.MAX_SAFE_INTEGER,
        allowedMimeTypes,
      }));
    } finally {
      createPhysicalSpy.mockRestore();
      createLogicalSpy.mockRestore();
    }
  });

  test("legacy default bucket listing falls back to physical storage", async () => {
    const physicalBuckets = [{ id: "platform", name: "platform", public: false, size: "-" }];
    const listPhysicalSpy = spyOn(StorageService, "listBuckets").mockResolvedValue(physicalBuckets);
    const listLogicalSpy = spyOn(StorageRLS, "listLogicalBucketsAsAdmin");

    try {
      const response = await request("/v1/storage/default/buckets", {
        headers: { Authorization: "Bearer dev-master-token" },
      });
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual(physicalBuckets);
      expect(listLogicalSpy).not.toHaveBeenCalled();
    } finally {
      listPhysicalSpy.mockRestore();
      listLogicalSpy.mockRestore();
    }
  });

  test("Studio bucket deletion requires revision and an explicit empty-bucket guard", async () => {
    const deleteSpy = spyOn(StorageService, "deleteEmptyBucketAtRevision");
    try {
      const response = await request("/v1/projects/test-ref/storage/buckets/public-assets", {
        method: "DELETE",
        headers: { Authorization: "Bearer dev-master-token" },
      });

      expect(response.status).toBe(422);
      expect(deleteSpy).not.toHaveBeenCalled();
    } finally {
      deleteSpy.mockRestore();
    }
  });

  test("Studio bucket deletion binds project, bucket, revision, and empty-bucket receipt", async () => {
    const deleteSpy = spyOn(StorageService, "deleteEmptyBucketAtRevision").mockResolvedValue({
      success: true,
      previousRevision: CURRENT_REVISION,
    });
    const query = `expected_revision=${CURRENT_REVISION}&require_empty=true`;

    try {
      const response = await request(`/v1/projects/test-ref/storage/buckets/public-assets?${query}`, {
        method: "DELETE",
        headers: { Authorization: "Bearer dev-master-token" },
      });

      expect(response.status).toBe(200);
      expect(deleteSpy).toHaveBeenCalledWith("test-ref", "public-assets", CURRENT_REVISION);
      expect(await response.json()).toEqual({
        id: "public-assets",
        deleted: true,
        require_empty: true,
        previous_revision: CURRENT_REVISION,
        new_revision: null,
      });
    } finally {
      deleteSpy.mockRestore();
    }
  });

  test.each(["Bucket revision conflict", "Bucket is not empty"])(
    "Studio bucket deletion maps %s to 409 without a success receipt",
    async (error) => {
      const deleteSpy = spyOn(StorageService, "deleteEmptyBucketAtRevision").mockResolvedValue({
        success: false,
        error,
      });
      const query = `expected_revision=${CURRENT_REVISION}&require_empty=true`;

      try {
        const response = await request(`/v1/projects/test-ref/storage/buckets/public-assets?${query}`, {
          method: "DELETE",
          headers: { Authorization: "Bearer dev-master-token" },
        });

        expect(response.status).toBe(409);
        expect(await response.json()).toEqual({ message: error, code: "409" });
      } finally {
        deleteSpy.mockRestore();
      }
    },
  );

  test("Studio bucket creation preserves storage failures", async () => {
    const registerBucketSpy = spyOn(StorageRLS, "createLogicalBucketAsAdmin").mockResolvedValue(true);
    const createBucketSpy = spyOn(StorageService, "createBucket").mockResolvedValue({
      success: false,
      error: "storage unavailable",
    });
    const rollbackSpy = spyOn(StorageRLS, "deleteLogicalBucketAsAdmin").mockResolvedValue();

    try {
      const response = await request("/v1/storage/test-ref/buckets", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: "Bearer dev-master-token" },
        body: JSON.stringify({ name: "studio-assets" }),
      });
      expect(response.status).toBe(500);
      expect(await response.json()).toEqual({ message: "storage unavailable", code: "500" });
      expect(rollbackSpy).toHaveBeenCalledWith("test-ref", "studio-assets");
    } finally {
      registerBucketSpy.mockRestore();
      createBucketSpy.mockRestore();
      rollbackSpy.mockRestore();
    }
  });

  test("management upload accepts zero-byte files and honors explicit path", async () => {
    const uploadSpy = spyOn(StorageService, "uploadFile").mockResolvedValue(true);
    const formData = new FormData();
    formData.append("file", new Blob([], { type: "text/plain" }), "empty.txt");
    formData.append("path", "nested/empty.txt");

    const unauthenticated = await request("/v1/storage/test-ref/buckets/manuals/upload", {
      method: "POST",
      body: formData,
    });
    expect(unauthenticated.status).toBe(401);

    const authorizedFormData = new FormData();
    authorizedFormData.append("file", new Blob([], { type: "text/plain" }), "empty.txt");
    authorizedFormData.append("path", "nested/empty.txt");

    const res = await request("/v1/storage/test-ref/buckets/manuals/upload", {
      method: "POST",
      body: authorizedFormData,
      headers: { Authorization: "Bearer dev-master-token" },
    });

    expect(res.status).toBe(200);
    expect(uploadSpy).toHaveBeenCalled();
    const [projectRef, bucket, objectPath, fileData, mimeType] = uploadSpy.mock.calls.at(-1)!;
    expect(projectRef).toBe("test-ref");
    expect(bucket).toBe("manuals");
    expect(objectPath).toBe("nested/empty.txt");
    expect(fileData).toBeTruthy();
    expect(String(mimeType)).toContain("text/plain");
    uploadSpy.mockRestore();
  });

  test("management file endpoint proxies authenticated downloads", async () => {
    const downloadSpy = spyOn(StorageService, "getDownloadResponse").mockResolvedValue(
      new Response("preview", { headers: { "content-type": "text/plain" } }),
    );

    try {
      const unauthenticated = await request("/v1/storage/test-ref/buckets/manuals/files/content?path=readme.txt");
      expect(unauthenticated.status).toBe(401);

      const authorized = await request("/v1/storage/test-ref/buckets/manuals/files/content?path=folder%2Freadme.txt", {
        headers: { Authorization: "Bearer dev-master-token" },
      });
      expect(authorized.status).toBe(200);
      expect(await authorized.text()).toBe("preview");
      expect(downloadSpy).toHaveBeenCalledWith("test-ref", "manuals", "folder/readme.txt");

      const invalidPath = await request("/v1/storage/test-ref/buckets/manuals/files/content?path=..%2Fsecret.txt", {
        headers: { Authorization: "Bearer dev-master-token" },
      });
      expect(invalidPath.status).toBe(400);
    } finally {
      downloadSpy.mockRestore();
    }
  });

  test("management public URL is available only for public buckets", async () => {
    const bucketSpy = spyOn(StorageRLS, "getLogicalBucket").mockImplementation(
      async (_ref, bucketId) => ({ id: bucketId, name: bucketId, public: bucketId === "assets" }),
    );

    try {
      const publicResponse = await request("/v1/storage/test-ref/buckets/assets/files/public-url?path=folder%2Flogo%20image.svg", {
        headers: { Authorization: "Bearer dev-master-token", "x-forwarded-proto": "https" },
      });
      expect(publicResponse.status).toBe(200);
      expect(await publicResponse.json()).toEqual({
        public_url: "https://test-ref.api.example.com/storage/v1/object/public/assets/folder/logo%20image.svg",
      });

      const privateResponse = await request("/v1/storage/test-ref/buckets/private/files/public-url?path=secret.txt", {
        headers: { Authorization: "Bearer dev-master-token" },
      });
      expect(privateResponse.status).toBe(409);
    } finally {
      bucketSpy.mockRestore();
    }
  });

  test("management delete endpoint preserves nested object paths", async () => {
    const deleteSpy = spyOn(StorageService, "deleteFile").mockResolvedValue(true);

    try {
      const unauthenticated = await request("/v1/storage/test-ref/buckets/manuals/files/content?path=old.txt", {
        method: "DELETE",
      });
      expect(unauthenticated.status).toBe(401);

      const response = await request("/v1/storage/test-ref/buckets/manuals/files/content?path=folder%2Fold%20file.txt", {
        method: "DELETE",
        headers: { Authorization: "Bearer dev-master-token" },
      });
      expect(response.status).toBe(200);
      expect(deleteSpy).toHaveBeenCalledWith("test-ref", "manuals", "folder/old file.txt");
    } finally {
      deleteSpy.mockRestore();
    }
  });

  test("storage migration endpoints require admin auth", async () => {
    const migrateSpy = spyOn(StorageService, "startMigration").mockResolvedValue({ jobId: "job_1" });

    const unauthenticated = await request("/v1/storage/migrate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        s3Url: "s3://bucket",
        credentials: { access_key: "ak", secret_key: "sk", endpoint: "https://s3.example.com" },
      }),
    });
    expect(unauthenticated.status).toBe(401);

    const authorized = await request("/v1/storage/migrate", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer dev-master-token" },
      body: JSON.stringify({
        s3Url: "s3://bucket",
        credentials: { access_key: "ak", secret_key: "sk", endpoint: "https://s3.example.com" },
      }),
    });
    expect(authorized.status).toBe(200);
    expect(migrateSpy).toHaveBeenCalledTimes(1);
    migrateSpy.mockRestore();
  });

  test("enhanced image transform requires auth for private buckets", async () => {
    const bucketSpy = spyOn(StorageRLS, "getLogicalBucket").mockResolvedValue({
      id: "private",
      name: "private",
      public: false,
    });

    const res = await request("/v1/storage/proj_1/transform/thumbnail/private/secret.png");
    expect(res.status).toBe(401);
    bucketSpy.mockRestore();
  });

  test("image transforms stream source bytes to the native image service instead of a remote url", async () => {
    const bucketSpy = spyOn(StorageRLS, "getLogicalBucket").mockResolvedValue({
      id: "evidence",
      name: "evidence",
      public: true,
    });
    const downloadSpy = spyOn(StorageService, "getDownloadResponse").mockResolvedValue(
      new Response(new Uint8Array([1, 2, 3, 4]), { headers: { "content-type": "image/tiff" } }),
    );
    const calls: Array<{ url: string; method?: string; contentType?: string }> = [];
    const fetcher = spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      calls.push({ url: String(input), method: init?.method, contentType: (init?.headers as Record<string, string>)?.["Content-Type"] });
      return new Response("png", { headers: { "content-type": "image/png" } });
    });
    try {
      const res = await request("/v1/storage/proj_1/transform/thumbnail/evidence/scan.tiff?format=png&width=64");
      expect(res.status).toBe(200);
      expect(downloadSpy).toHaveBeenCalledWith("proj_1", "evidence", "scan.tiff");
      expect(calls).toHaveLength(1);
      expect(calls[0].method).toBe("POST");
      expect(calls[0].contentType).toBe("image/tiff");
      expect(new URL(calls[0].url).searchParams.get("url")).toBeNull();
      expect(new URL(calls[0].url).search).toBe("");
      expect(new URL(calls[0].url).pathname).toBe("/fit-in/64x0/filters:format(png):quality(70)/");
    } finally {
      fetcher.mockRestore();
      downloadSpy.mockRestore();
      bucketSpy.mockRestore();
    }
  });

  test("raw image transforms accept authenticated external-object bytes without a source URL", async () => {
    const calls: Array<{ url: string; method?: string; contentType?: string }> = [];
    const fetcher = spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      calls.push({
        url: String(input),
        method: init?.method,
        contentType: (init?.headers as Record<string, string>)?.["Content-Type"],
      });
      return new Response("png", { headers: { "content-type": "image/png" } });
    });

    try {
      const response = await request("/v1/storage/proj_1/transform/bytes?width=64&format=png", {
        method: "POST",
        headers: {
          Authorization: "Bearer dev-master-token",
          "Content-Type": "image/tiff",
        },
        body: new Uint8Array([1, 2, 3, 4]),
      });
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toBe("image/png");
      expect(calls).toHaveLength(1);
      expect(calls[0]?.method).toBe("POST");
      expect(calls[0]?.contentType).toBe("image/tiff");
      expect(new URL(calls[0]?.url || "").searchParams.get("url")).toBeNull();
    } finally {
      fetcher.mockRestore();
    }
  });

  test("raw image transforms reject anonymous, non-image, and oversized requests", async () => {
    const anonymous = await request("/v1/storage/proj_1/transform/bytes", {
      method: "POST",
      headers: { "Content-Type": "image/png" },
      body: new Uint8Array([1]),
    });
    expect(anonymous.status).toBe(401);

    const nonImage = await request("/v1/storage/proj_1/transform/bytes", {
      method: "POST",
      headers: { Authorization: "Bearer dev-master-token", "Content-Type": "text/plain" },
      body: new Uint8Array([1]),
    });
    expect(nonImage.status).toBe(415);

    const oversized = await request("/v1/storage/proj_1/transform/bytes", {
      method: "POST",
      headers: {
        Authorization: "Bearer dev-master-token",
        "Content-Type": "image/png",
        "Content-Length": String(DEFAULT_IMAGE_TRANSFORM_MAX_BYTES + 1),
      },
      body: new Uint8Array([1]),
    });
    expect(oversized.status).toBe(413);
  });


  test("raw transforms reject PDF because the native engine is raster-only", async () => {
    const response = await request("/v1/storage/proj_1/transform/bytes?width=300&height=200&format=png", {
      method: "POST",
      headers: {
        Authorization: "Bearer dev-master-token",
        "Content-Type": "application/pdf",
      },
      body: new Uint8Array([0x25, 0x50, 0x44, 0x46]),
    });
    expect(response.status).toBe(415);
  });

  test("native PDF metadata and page routes proxy through the image service", async () => {
    const samplePng = encodePng({
      width: 2,
      height: 2,
      data: new Uint8ClampedArray([255, 0, 0, 255, 255, 0, 0, 255, 255, 0, 0, 255, 255, 0, 0, 255]),
    });
    const fetcher = spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.endsWith("/media/pdf/meta")) {
        return new Response(JSON.stringify({ pages: 2 }), {
          status: 200,
          headers: {
            "Content-Type": "application/json",
            "X-Image-Engine": "supacloud-image/rust",
          },
        });
      }
      if (url.includes("/media/pdf/page/2?dpi=120")) {
        const transformPath = new Headers(init?.headers).get("x-supacloud-transform-path");
        if (transformPath?.includes("format(png)")) {
          return new Response(samplePng as unknown as BodyInit, {
            status: 200,
            headers: {
              "Content-Type": "image/png",
              "X-PDF-Page-Count": "5",
              "X-Image-Engine": "supacloud-image/rust",
            },
          });
        }
        return new Response(new Uint8Array([0x52, 0x49, 0x46, 0x46]), {
          status: 200,
          headers: {
            "Content-Type": "image/webp",
            "X-PDF-Page-Count": "5",
            "X-Image-Engine": "supacloud-image/rust",
          },
        });
      }
      if (url.includes("/media/pdf/pages?")) {
        return new Response(
          JSON.stringify({
            total_pages: 5,
            dpi: 150,
            content_type: "image/webp",
            pages: [
              { page: 1, content_type: "image/webp", byte_length: 3, data_base64: "AQID" },
              { page: 2, content_type: "image/webp", byte_length: 3, data_base64: "BAUG" },
              { page: 3, content_type: "image/webp", byte_length: 3, data_base64: "BwgJ" },
            ],
          }),
          {
            status: 200,
            headers: {
              "Content-Type": "application/json",
              "X-PDF-Page-Count": "5",
              "X-Image-Engine": "supacloud-image/rust",
            },
          },
        );
      }
      return new Response("Not found", { status: 404 });
    });
    try {
      const headers = { Authorization: "Bearer dev-master-token", "Content-Type": "application/pdf" };
      const metadata = await request("/v1/storage/proj_1/transform/pdf/meta", {
        method: "POST",
        headers,
        body: new Uint8Array([0x25, 0x50, 0x44, 0x46]),
      });
      expect(metadata.status).toBe(200);
      expect(metadata.headers.get("x-image-engine")).toBe("supacloud-image/rust");
      expect(await metadata.json()).toEqual({ pages: 2 });

      const pagePng = await request("/v1/storage/proj_1/transform/pdf/page/2?dpi=120&format=png", {
        method: "POST",
        headers,
        body: new Uint8Array([0x25, 0x50, 0x44, 0x46]),
      });
      expect(pagePng.status).toBe(200);
      expect(pagePng.headers.get("content-type")).toBe("image/png");
      expect(pagePng.headers.get("x-pdf-page-count")).toBe("5");
      expect(pagePng.headers.get("x-image-engine")).toBe("supacloud-image/rust");
      expect(new Uint8Array(await pagePng.arrayBuffer())).toEqual(samplePng);

      const pageWebp = await request("/v1/storage/proj_1/transform/pdf/page/2?dpi=120&maxWidth=800", {
        method: "POST",
        headers,
        body: new Uint8Array([0x25, 0x50, 0x44, 0x46]),
      });
      expect(pageWebp.status).toBe(200);
      expect(pageWebp.headers.get("content-type")).toBe("image/webp");
      expect(pageWebp.headers.get("x-pdf-page-count")).toBe("5");

      const batch = await request("/v1/storage/proj_1/transform/pdf/pages?pages=1-3&dpi=150&format=webp", {
        method: "POST",
        headers,
        body: new Uint8Array([0x25, 0x50, 0x44, 0x46]),
      });
      expect(batch.status).toBe(200);
      expect(batch.headers.get("x-pdf-page-count")).toBe("5");
      const batchJson = await batch.json() as { total_pages: number; pages: Array<{ page: number }> };
      expect(batchJson.total_pages).toBe(5);
      expect(batchJson.pages.map((p) => p.page)).toEqual([1, 2, 3]);
    } finally {
      fetcher.mockRestore();
    }
  });

  test("native PDF routes reject anonymous, invalid page, and over-limit batch requests", async () => {
    const anonymous = await request("/v1/storage/proj_1/transform/pdf/meta", {
      method: "POST",
      headers: { "Content-Type": "application/pdf" },
      body: new Uint8Array([0x25, 0x50, 0x44, 0x46]),
    });
    expect(anonymous.status).toBe(401);

    const invalidPage = await request("/v1/storage/proj_1/transform/pdf/page/0", {
      method: "POST",
      headers: { Authorization: "Bearer dev-master-token", "Content-Type": "application/pdf" },
      body: new Uint8Array([0x25, 0x50, 0x44, 0x46]),
    });
    expect(invalidPage.status).toBe(400);

    const invalidBatch = await request("/v1/storage/proj_1/transform/pdf/pages?pages=1-25", {
      method: "POST",
      headers: { Authorization: "Bearer dev-master-token", "Content-Type": "application/pdf" },
      body: new Uint8Array([0x25, 0x50, 0x44, 0x46]),
    });
    expect(invalidBatch.status).toBe(400);
  });

  test("native video metadata and first-frame cover routes proxy through the image service", async () => {
    const samplePng = encodePng({
      width: 2,
      height: 2,
      data: new Uint8ClampedArray([255, 0, 0, 255, 255, 0, 0, 255, 255, 0, 0, 255, 255, 0, 0, 255]),
    });
    const sampleWebp = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x0c, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50]);
    const calls: Array<{ url: string; headers: Headers }> = [];
    const fetcher = spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      const reqHeaders = new Headers(init?.headers);
      calls.push({ url, headers: reqHeaders });
      if (url.endsWith("/media/video/meta")) {
        return new Response(
          JSON.stringify({ width: 320, height: 180, duration: 4.5, codec: "h264", format: "mp4" }),
          {
            status: 200,
            headers: {
              "Content-Type": "application/json",
              "X-Image-Engine": "supacloud-image/rust",
            },
          },
        );
      }
      if (url.includes("/media/video/frames")) {
        return new Response(
          JSON.stringify({
            duration: 4.5,
            width: 320,
            height: 180,
            content_type: "image/webp",
            frames: [
              {
                second: 0,
                content_type: "image/webp",
                byte_length: sampleWebp.byteLength,
                data_base64: Buffer.from(sampleWebp).toString("base64"),
              },
              {
                second: 1.5,
                content_type: "image/webp",
                byte_length: sampleWebp.byteLength,
                data_base64: Buffer.from(sampleWebp).toString("base64"),
              },
            ],
          }),
          {
            status: 200,
            headers: {
              "Content-Type": "application/json",
              "X-Video-Duration": "4.5",
              "X-Video-Width": "320",
              "X-Video-Height": "180",
              "X-Image-Engine": "supacloud-image/rust",
            },
          },
        );
      }
      if (url.includes("/media/video/frame")) {
        const transformPath = reqHeaders.get("x-supacloud-transform-path");
        const videoHeaders = {
          "X-Image-Engine": "supacloud-image/rust",
          "X-Video-Duration": "4.5",
          "X-Video-Width": "320",
          "X-Video-Height": "180",
        };
        if (transformPath?.includes("format(png)")) {
          return new Response(samplePng as unknown as BodyInit, {
            status: 200,
            headers: {
              "Content-Type": "image/png",
              ...videoHeaders,
            },
          });
        }
        return new Response(sampleWebp as unknown as BodyInit, {
          status: 200,
          headers: {
            "Content-Type": "image/webp",
            ...videoHeaders,
          },
        });
      }
      return new Response("Not found", { status: 404 });
    });
    try {
      const headers = { Authorization: "Bearer dev-master-token", "Content-Type": "video/mp4" };
      const metadata = await request("/v1/storage/proj_1/transform/video/meta", {
        method: "POST",
        headers,
        body: new Uint8Array([0x00, 0x00, 0x00, 0x18]),
      });
      expect(metadata.status).toBe(200);
      expect(metadata.headers.get("x-image-engine")).toBe("supacloud-image/rust");
      expect(await metadata.json()).toEqual({
        width: 320,
        height: 180,
        duration: 4.5,
        codec: "h264",
        format: "mp4",
      });

      const firstFrame = await request("/v1/storage/proj_1/transform/video/frame", {
        method: "POST",
        headers,
        body: new Uint8Array([0x00, 0x00, 0x00, 0x18]),
      });
      expect(firstFrame.status).toBe(200);
      expect(firstFrame.headers.get("content-type")).toBe("image/webp");
      expect(firstFrame.headers.get("x-video-duration")).toBe("4.5");
      expect(firstFrame.headers.get("x-video-width")).toBe("320");
      expect(firstFrame.headers.get("x-video-height")).toBe("180");
      expect(new Uint8Array(await firstFrame.arrayBuffer())).toEqual(sampleWebp);
      expect(calls.some((c) => c.url.endsWith("/media/video/frame?second=0"))).toBe(true);

      const pngFrame = await request("/v1/storage/proj_1/transform/video/frame?second=1.5&width=4&format=png", {
        method: "POST",
        headers,
        body: new Uint8Array([0x00, 0x00, 0x00, 0x18]),
      });
      expect(pngFrame.status).toBe(200);
      expect(pngFrame.headers.get("content-type")).toBe("image/png");
      const secondCall = calls.find((c) => c.url.includes("second=1.5"));
      expect(secondCall?.headers.get("x-supacloud-transform-path")).toContain("/4x0/");

      const batchFrames = await request("/v1/storage/proj_1/transform/video/frames?seconds=0,1.5&format=webp", {
        method: "POST",
        headers,
        body: new Uint8Array([0x00, 0x00, 0x00, 0x18]),
      });
      expect(batchFrames.status).toBe(200);
      expect(batchFrames.headers.get("x-video-duration")).toBe("4.5");
      const batchJson = await batchFrames.json() as { frames: Array<{ second: number }> };
      expect(batchJson.frames.map((f) => f.second)).toEqual([0, 1.5]);
    } finally {
      fetcher.mockRestore();
    }
  });

  test("native video routes reject anonymous, non-video, negative second, and unavailable ffmpeg", async () => {
    const anonymous = await request("/v1/storage/proj_1/transform/video/meta", {
      method: "POST",
      headers: { "Content-Type": "video/mp4" },
      body: new Uint8Array([1, 2, 3]),
    });
    expect(anonymous.status).toBe(401);

    const nonVideo = await request("/v1/storage/proj_1/transform/video/frame", {
      method: "POST",
      headers: { Authorization: "Bearer dev-master-token", "Content-Type": "image/png" },
      body: new Uint8Array([1, 2, 3]),
    });
    expect(nonVideo.status).toBe(415);

    const negativeSecond = await request("/v1/storage/proj_1/transform/video/frame?second=-1", {
      method: "POST",
      headers: { Authorization: "Bearer dev-master-token", "Content-Type": "video/mp4" },
      body: new Uint8Array([1, 2, 3]),
    });
    expect(negativeSecond.status).toBe(400);

    const invalidBatchSeconds = await request("/v1/storage/proj_1/transform/video/frames?seconds=-1,2", {
      method: "POST",
      headers: { Authorization: "Bearer dev-master-token", "Content-Type": "video/mp4" },
      body: new Uint8Array([1, 2, 3]),
    });
    expect(invalidBatchSeconds.status).toBe(400);

    const fetcher = spyOn(globalThis, "fetch").mockImplementation(async () => {
      return new Response("Video thumbnails require ffmpeg", { status: 422 });
    });
    try {
      const missingFfmpeg = await request("/v1/storage/proj_1/transform/video/frame", {
        method: "POST",
        headers: { Authorization: "Bearer dev-master-token", "Content-Type": "video/mp4" },
        body: new Uint8Array([1, 2, 3]),
      });
      expect(missingFfmpeg.status).toBe(422);
    } finally {
      fetcher.mockRestore();
    }
  });

  test("image transforms report a missing source object as 404 and oversized sources as 413", async () => {
    const bucketSpy = spyOn(StorageRLS, "getLogicalBucket").mockResolvedValue({
      id: "evidence",
      name: "evidence",
      public: true,
    });
    const downloadSpy = spyOn(StorageService, "getDownloadResponse").mockResolvedValue(null);
    const fetcher = spyOn(globalThis, "fetch");
    try {
      const missing = await request("/v1/storage/proj_1/transform/thumbnail/evidence/missing.tiff");
      expect(missing.status).toBe(404);
      expect(await missing.json()).toMatchObject({ code: "404" });
      downloadSpy.mockResolvedValue(
        new Response("x", { headers: { "content-type": "image/tiff", "content-length": String(DEFAULT_IMAGE_TRANSFORM_MAX_BYTES + 1) } }),
      );
      const oversized = await request("/v1/storage/proj_1/transform/thumbnail/evidence/huge.tiff");
      expect(oversized.status).toBe(413);
      expect(await oversized.json()).toMatchObject({ code: "413" });
      expect(fetcher).not.toHaveBeenCalled();
    } finally {
      fetcher.mockRestore();
      downloadSpy.mockRestore();
      bucketSpy.mockRestore();
    }
  });

  test("native image routes enforce quarantine 423, private Cache-Control, cache HIT/304, upstream 4xx pass-through, and health media", async () => {
    transformResultCache.clear();
    let isPublicBucket = false;
    const bucketSpy = spyOn(StorageRLS, "getLogicalBucket").mockImplementation(async (_ref, bucket) => ({
      id: bucket,
      name: bucket,
      public: isPublicBucket,
    }));
    const quarantineSpy = spyOn(storagePostprocessService, "isObjectQuarantined").mockImplementation(async (_ref, _bucket, path) =>
      path === "infected.png" ? { quarantined: true, reason: "ClamAV detected malware" } : { quarantined: false },
    );
    const infoSpy = spyOn(StorageRLS, "getObjectInfo").mockResolvedValue({
      id: "img-native-1",
      name: "doc.png",
      bucket_id: "private-assets",
      content_type: "image/png",
      version: "v-native-1",
    });
    const downloadSpy = spyOn(StorageService, "getDownloadResponse").mockImplementation(async () =>
      new Response(new Uint8Array([1, 2, 3, 4]), { headers: { "Content-Type": "image/png" } }),
    );
    const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.endsWith("/healthcheck")) {
        return new Response(
          JSON.stringify({
            status: "healthy",
            engine: "supacloud-image/rust",
            media: { heic_supported: true, gif_output_supported: true, cjk_fonts_detected: true },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.includes("/meta/")) {
        return new Response(JSON.stringify({ format: "png", width: 100, height: 100 }), {
          status: 200,
          headers: { "Content-Type": "application/json", "X-Image-Engine": "supacloud-image/rust" },
        });
      }
      return new Response(new Uint8Array([9, 8, 7]), {
        status: 200,
        headers: { "Content-Type": "image/webp", "X-Image-Engine": "supacloud-image/rust" },
      });
    });

    try {
      const quarantined = await request("/v1/storage/proj_1/transform/thumbnail/private-assets/infected.png", {
        headers: { Authorization: "Bearer dev-master-token" },
      });
      expect(quarantined.status).toBe(423);

      // Private bucket must emit private Cache-Control and cache HIT -> 304
      const priv1 = await request("/v1/storage/proj_1/render/image/public/private-assets/doc.png?width=64&format=webp", {
        headers: { Authorization: "Bearer dev-master-token" },
      });
      expect(priv1.status).toBe(200);
      expect(priv1.headers.get("cache-control")).toBe("private, max-age=3600");
      expect(priv1.headers.get("x-supacloud-transform-cache")).toBe("MISS");
      const etag = priv1.headers.get("etag")!;
      expect(etag).toBeTruthy();

      const priv2 = await request("/v1/storage/proj_1/render/image/public/private-assets/doc.png?width=64&format=webp", {
        headers: { Authorization: "Bearer dev-master-token" },
      });
      expect(priv2.status).toBe(200);
      expect(priv2.headers.get("x-supacloud-transform-cache")).toBe("HIT");
      expect(downloadSpy).toHaveBeenCalledTimes(1);

      const priv304 = await request("/v1/storage/proj_1/render/image/public/private-assets/doc.png?width=64&format=webp", {
        headers: { Authorization: "Bearer dev-master-token", "If-None-Match": etag },
      });
      expect(priv304.status).toBe(304);

      // Public bucket emits public Cache-Control
      isPublicBucket = true;
      const pubInfo = await request("/v1/storage/proj_1/transform/info/public-assets/doc.png");
      expect(pubInfo.status).toBe(200);
      expect(pubInfo.headers.get("cache-control")).toContain("public, max-age=3600");

      // Upstream 415/422 is passed through instead of masked as 502 on /transform/bytes
      fetchSpy.mockResolvedValueOnce(new Response("Unsupported image codec", { status: 415 }));
      const badBytes = await request("/v1/storage/proj_1/transform/bytes?width=64", {
        method: "POST",
        headers: { Authorization: "Bearer dev-master-token", "Content-Type": "image/heic" },
        body: new Uint8Array([1, 2, 3]),
      });
      expect(badBytes.status).toBe(415);

      // Password-protected PDF exposes stable PDF_PASSWORD_REQUIRED code
      fetchSpy.mockResolvedValueOnce(new Response("PDF_PASSWORD_REQUIRED: PDF document is password-protected", { status: 422 }));
      const lockedPdf = await request("/v1/storage/proj_1/transform/pdf/meta", {
        method: "POST",
        headers: { Authorization: "Bearer dev-master-token", "Content-Type": "application/pdf" },
        body: new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d]),
      });
      expect(lockedPdf.status).toBe(422);
      expect(await lockedPdf.json()).toMatchObject({ code: "PDF_PASSWORD_REQUIRED" });

      const health = await request("/v1/storage/image-transform/health");
      expect(health.status).toBe(200);
      expect(await health.json()).toMatchObject({
        status: "healthy",
        media: { heic_supported: true, gif_output_supported: true, cjk_fonts_detected: true },
      });
    } finally {
      fetchSpy.mockRestore();
      downloadSpy.mockRestore();
      infoSpy.mockRestore();
      quarantineSpy.mockRestore();
      bucketSpy.mockRestore();
      transformResultCache.clear();
    }
  });
});
