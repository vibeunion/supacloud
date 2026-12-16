import { expect, test } from "bun:test";
import type { AspectContext } from "./aspect";
import {
  createRoutePermissionAspect,
  createRoutePermissionResolver,
  permissionGrantSatisfies,
  RoutePermissionDeniedError,
} from "./route_permission";

const context = (metadata: unknown): AspectContext => ({
  kind: "route",
  name: "GET /items",
  input: undefined,
  metadata,
});

test("permissionGrantSatisfies uses exact or explicit namespace wildcards without implicit verb inheritance", () => {
  expect(permissionGrantSatisfies(["items.read"], "items.read")).toBe(true);
  expect(permissionGrantSatisfies(["*"], "items.read")).toBe(true);
  expect(permissionGrantSatisfies(["items.*"], "items.read")).toBe(true);
  expect(permissionGrantSatisfies(["items:*"], "items:read")).toBe(true);
  expect(permissionGrantSatisfies(["items.manage"], "items.read")).toBe(false);
  expect(permissionGrantSatisfies(["items.manage"], "items.read", { "items.manage": ["items.read"] })).toBe(true);
});

test("createRoutePermissionAspect reads route and command metadata without URL matching", async () => {
  const allowed = createRoutePermissionAspect({ getGrantedPermissions: () => ["items.read"] });
  await expect(allowed(context({ permission: "items.read", auth: "permission" }), () => "ok")).resolves.toBe("ok");
  await expect(allowed(context({ permission: "items.read" }), () => "ok")).resolves.toBe("ok");
  await expect(allowed(context({ name: "items.read", permission: "items.read" }), () => "ok")).resolves.toBe("ok");
  await expect(allowed(context({ auth: "public" }), () => "ok")).resolves.toBe("ok");
  await expect(allowed(context({ auth: "authenticated" }), () => "ok")).resolves.toBe("ok");
  await expect(allowed(context({ permission: "items.manage" }), () => "ok")).rejects.toBeInstanceOf(RoutePermissionDeniedError);
  await expect(allowed(context({ permission: "items.manage", auth: "permission" }), () => "ok")).rejects.toMatchObject({
    code: "ROUTE_PERMISSION_DENIED",
    permission: "items.manage",
  });
  await expect(allowed(context({ auth: "permission" }), () => "ok")).rejects.toMatchObject({
    code: "ROUTE_PERMISSION_MISSING",
  });
});

test("createRoutePermissionResolver prefers static segments, supports params/wildcards and normalizes slash/HEAD", () => {
  const resolve = createRoutePermissionResolver([
    { method: "GET", path: "/items/:id", permission: "items.read", auth: "permission" },
    { method: "GET", path: "/items/summary", permission: "items.summary", auth: "permission" },
    { method: "GET", path: "/items/:id/*", permission: "items.asset", auth: "permission" },
    { method: "GET", path: "/public", auth: "public" },
  ]);
  expect(resolve("GET", "/items/summary/")).toEqual({ permission: "items.summary", auth: "permission" });
  expect(resolve("HEAD", "/items/42")).toEqual({ permission: "items.read", auth: "permission" });
  expect(resolve("GET", "/items/42/nested/asset.png")).toEqual({ permission: "items.asset", auth: "permission" });
  expect(resolve("GET", "/public")).toEqual({ auth: "public" });
  expect(resolve("POST", "/items/42")).toBeUndefined();
});
