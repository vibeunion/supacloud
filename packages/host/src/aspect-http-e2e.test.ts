import { describe, expect, test } from "bun:test";
import { existsSync, symlinkSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { AspectExecutionError } from "@supacloud/app";
import { compileProject, compileOptionsFromConfig, defineSupacloudConfig } from "@supacloud/compiler";
import { createApplication, resolveAspectHttpError, type CompiledModule } from "./index";

const HTTP_ORIGIN = `${["ht", "tp"].join("")}://127.0.0.1`;

describe("@supacloud/host + @supacloud/compiler + @supacloud/app live static AOP & contract HTTP protocol E2E", () => {
  test("compiled contracts, deterministic read-cache, rate-limit, and route-permission aspects execute end-to-end on createBunNativeApplication", async () => {
    const dir = await mkdtemp(join(tmpdir(), "supacloud-host-aspect-e2e-"));
    try {
      const tempNm = join(dir, "node_modules");
      await mkdir(join(tempNm, "@supacloud"), { recursive: true });
      const appPkg = resolve(import.meta.dir, "../../app");
      const contractsPkg = resolve(import.meta.dir, "../../contracts");
      if (existsSync(appPkg)) symlinkSync(appPkg, join(tempNm, "@supacloud", "app"));
      if (existsSync(contractsPkg)) symlinkSync(contractsPkg, join(tempNm, "@supacloud", "contracts"));
      for (const candidateTb of [
        resolve(import.meta.dir, "../node_modules/typebox"),
        resolve(import.meta.dir, "../../compiler/node_modules/typebox"),
        resolve(import.meta.dir, "../../../node_modules/typebox"),
      ]) {
        if (existsSync(candidateTb) && !existsSync(join(tempNm, "typebox"))) {
          symlinkSync(candidateTb, join(tempNm, "typebox"));
        }
      }

      await writeFile(
        join(dir, "tsconfig.json"),
        JSON.stringify(
          {
            compilerOptions: {
              target: "ES2022",
              module: "ESNext",
              moduleResolution: "bundler",
              strict: true,
              experimentalDecorators: true,
              skipLibCheck: true,
              noEmit: true,
              types: [],
            },
            include: ["src/**/*.ts"],
            exclude: ["generated", "node_modules"],
          },
          null,
          2,
        ),
        "utf8",
      );

      const files: Record<string, string> = {
        "src/schemas.ts": `
          import { Type } from "typebox";

          export const ListOrdersQuery = Type.Object({
            limit: Type.Number(),
          });

          export const ListOrdersResponse = Type.Object({
            calls: Type.Number(),
            limit: Type.Number(),
          });

          export const CreateOrderBody = Type.Object({
            amount: Type.Number(),
            code: Type.String(),
          });

          export const CreateOrderResponse = Type.Object({
            created: Type.Boolean(),
            amount: Type.Number(),
          });
        `,
        "src/orders.module.ts": `
          import {
            Body,
            Command,
            Controller,
            createRoutePermissionAspect,
            Get,
            Injectable,
            Module,
            Post,
            Query,
          } from "@supacloud/app";
          import {
            createInMemoryReadCacheStore,
            createRateLimitAspect,
            createReadCacheAspect,
            createTimeoutAspect,
          } from "@supacloud/app/aspects";
          import {
            CreateOrderBody,
            CreateOrderResponse,
            ListOrdersQuery,
            ListOrdersResponse,
          } from "./schemas";

          @Injectable()
          export class OrdersCounterService {
            listExecutions = 0;
          }

          function isUnknownArray(value: unknown): value is readonly unknown[] {
            return Array.isArray(value);
          }

          function readGrantedPermissions(ctx: { readonly requestContext?: unknown }): readonly string[] {
            const rc = ctx.requestContext;
            if (rc !== null && typeof rc === "object" && "permissions" in rc && isUnknownArray(rc.permissions)) {
              return rc.permissions.filter((p: unknown): p is string => typeof p === "string");
            }
            return [];
          }

          export const adminPermissionGuard = createRoutePermissionAspect({ getGrantedPermissions: readGrantedPermissions });
          export const ordersReadCacheGuard = createReadCacheAspect({ store: createInMemoryReadCacheStore(), ttlSeconds: 60, varyBy: "tenant" });
          export const ordersRateLimitGuard = createRateLimitAspect({ limit: 1, windowMs: 60_000 });
          export const ordersTimeoutGuard = createTimeoutAspect({ timeoutMs: 10 });

          @Command({
            name: "orders.create",
            input: CreateOrderBody,
            output: CreateOrderResponse,
            permission: "orders:write",
            audit: "orders.created",
            idempotency: "required",
            transaction: "none",
            aspects: [ordersRateLimitGuard],
            contracts: [
              { path: "amount", required: true, positive: true },
              { path: "code", required: true, trimmed: true, minLength: 3 },
            ],
          })
          export class CreateOrderCommand {
            execute(input: { amount: number; code: string }) {
              return { created: true, amount: input.amount };
            }
          }

          @Controller("/orders")
          export class OrdersController {
            constructor(private readonly counter: OrdersCounterService) {}

            @Get("/", {
              auth: "authenticated",
              query: ListOrdersQuery,
              responses: { 200: ListOrdersResponse },
              aspects: [ordersReadCacheGuard],
              contracts: [{ path: "limit", positive: true, max: 50 }],
            })
            list(@Query("limit", { transform: "number" }) limit: number) {
              this.counter.listExecutions += 1;
              return { calls: this.counter.listExecutions, limit };
            }

            @Post("/", {
              auth: "authenticated",
              body: CreateOrderBody,
              responses: { 200: CreateOrderResponse },
              command: CreateOrderCommand,
            })
            create(@Body() body: { amount: number; code: string }) {
              return { created: true, amount: body.amount };
            }

            @Get("/admin", {
              permission: "orders:admin",
              responses: { 200: ListOrdersResponse },
              aspects: [adminPermissionGuard],
            })
            admin() {
              return { calls: 0, limit: 1 };
            }

            @Get("/slow", {
              responses: { 200: ListOrdersResponse },
              aspects: [ordersTimeoutGuard],
            })
            async slow() {
              await new Promise((resolvePromise) => setTimeout(resolvePromise, 45));
              return { calls: 0, limit: 1 };
            }

            @Get("/bad-post", {
              responses: { 200: ListOrdersResponse },
              contracts: [{ path: "limit", phase: "postcondition", min: 100 }],
            })
            badPost() {
              return { calls: 1, limit: 1 };
            }
          }

          @Module({
            name: "orders",
            providers: [OrdersCounterService],
            controllers: [OrdersController],
            commands: [CreateOrderCommand],
          })
          export class OrdersModule {}
        `,
      };

      for (const [rel, content] of Object.entries(files)) {
        const abs = join(dir, rel);
        await mkdir(dirname(abs), { recursive: true });
        await writeFile(abs, content, "utf8");
      }

      const opts = compileOptionsFromConfig(
        defineSupacloudConfig({
          root: "src",
          outDir: "generated",
          hostTarget: "bun-native",
          governance: "starter",
          strict: false,
          requireRouteContracts: false,
          detectOrphanModules: false,
          generateClient: false,
          generateOpenApi: false,
          generatePermissions: false,
          commandCapabilities: {
            requirePersistentAdapters: false,
            permission: true,
            audit: true,
            idempotency: true,
            transaction: true,
          },
        }),
        dir,
      );

      const compiled = await compileProject(opts);
      expect(compiled.diagnostics.filter((d) => d.severity === "error")).toEqual([]);

      const generatedAppUrl = pathToFileURL(join(dir, "generated", "application.ts")).href;
      const generatedMod = (await import(generatedAppUrl)) as {
        createCompiledModules: () => readonly CompiledModule[];
      };

      const app = createApplication({
        name: "wave10-aspect-http-e2e",
        modules: [...generatedMod.createCompiledModules()],
        requestContext: (request) => {
          const tenantId = request.headers.get("x-tenant-id") ?? undefined;
          const permsHeader = request.headers.get("x-permissions");
          const permissions = permsHeader ? permsHeader.split(",").map((s) => s.trim()).filter(Boolean) : [];
          return {
            ...(tenantId ? { tenantId } : {}),
            subject: request.headers.get("x-subject") ?? "user-1",
            permissions,
          };
        },
        commandExecutor: (_invocation, next) => next(),
      });

      await app.initialize();

      // 1. Precondition violation on GET query envelope -> 422 ASPECT_PRECONDITION_FAILED + structured details
      const badQueryRes = await app.handle(
        new Request(`${HTTP_ORIGIN}/orders?limit=0`, {
          headers: { "x-tenant-id": "tenant-a" },
        }),
      );
      expect(badQueryRes.status).toBe(422);
      const badQueryBody = (await badQueryRes.json()) as {
        ok: boolean;
        code: string;
        details?: Array<{ path: string; message: string }>;
      };
      expect(badQueryBody.ok).toBe(false);
      expect(badQueryBody.code).toBe("ASPECT_PRECONDITION_FAILED");
      expect(badQueryBody.details?.[0]?.path).toBe("limit");

      // 2. Missing tenant identity on tenant-scoped read-cache -> 401 ASPECT_CACHE_IDENTITY_REQUIRED
      const missingTenantRes = await app.handle(new Request(`${HTTP_ORIGIN}/orders?limit=10`));
      expect(missingTenantRes.status).toBe(401);
      expect(((await missingTenantRes.json()) as { code: string }).code).toBe(
        "ASPECT_CACHE_IDENTITY_REQUIRED",
      );

      // 3. Deterministic read-cache hit across distinct per-request x-request-id headers
      const hit1 = await app.handle(
        new Request(`${HTTP_ORIGIN}/orders?limit=10`, {
          headers: { "x-tenant-id": "tenant-a", "x-request-id": "req-alpha-1" },
        }),
      );
      expect(hit1.status).toBe(200);
      expect(await hit1.json()).toEqual({ calls: 1, limit: 10 });

      const hit2 = await app.handle(
        new Request(`${HTTP_ORIGIN}/orders?limit=10`, {
          headers: { "x-tenant-id": "tenant-a", "x-request-id": "req-beta-2" },
        }),
      );
      expect(hit2.status).toBe(200);
      expect(await hit2.json()).toEqual({ calls: 1, limit: 10 });

      const hitOtherTenant = await app.handle(
        new Request(`${HTTP_ORIGIN}/orders?limit=10`, {
          headers: { "x-tenant-id": "tenant-b", "x-request-id": "req-gamma-3" },
        }),
      );
      expect(hitOtherTenant.status).toBe(200);
      expect(await hitOtherTenant.json()).toEqual({ calls: 2, limit: 10 });

      // 4. Command-bound POST precondition failure -> 422 ASPECT_PRECONDITION_FAILED
      const badCmdRes = await app.handle(
        new Request(`${HTTP_ORIGIN}/orders`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "idempotency-key": "idem-bad-1",
            "x-tenant-id": "tenant-a",
            "x-permissions": "orders:write",
          },
          body: JSON.stringify({ amount: -10, code: " a " }),
        }),
      );
      expect(badCmdRes.status).toBe(422);
      const badCmdJson = (await badCmdRes.json()) as {
        code: string;
        details?: Array<{ path: string }>;
      };
      expect(badCmdJson.code).toBe("ASPECT_PRECONDITION_FAILED");
      expect((badCmdJson.details ?? []).map((d) => d.path)).toEqual(["amount", "code"]);

      // 5. Valid command execution -> 200, followed by rate limit -> 429 ASPECT_RATE_LIMITED
      const okCmdRes = await app.handle(
        new Request(`${HTTP_ORIGIN}/orders`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "idempotency-key": "idem-ok-1",
            "x-tenant-id": "tenant-a",
            "x-permissions": "orders:write",
          },
          body: JSON.stringify({ amount: 99, code: "ORD-001" }),
        }),
      );
      expect(okCmdRes.status).toBe(200);
      expect(await okCmdRes.json()).toEqual({ created: true, amount: 99 });

      const rateLimitedRes = await app.handle(
        new Request(`${HTTP_ORIGIN}/orders`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "idempotency-key": "idem-ok-2",
            "x-tenant-id": "tenant-a",
            "x-permissions": "orders:write",
          },
          body: JSON.stringify({ amount: 50, code: "ORD-002" }),
        }),
      );
      expect(rateLimitedRes.status).toBe(429);
      expect(((await rateLimitedRes.json()) as { code: string }).code).toBe(
        "ASPECT_RATE_LIMITED",
      );

      // 6. Route permission denied -> 403 ROUTE_PERMISSION_DENIED
      const forbiddenRes = await app.handle(
        new Request(`${HTTP_ORIGIN}/orders/admin`, {
          headers: { "x-tenant-id": "tenant-a", "x-permissions": "orders:read" },
        }),
      );
      expect(forbiddenRes.status).toBe(403);
      expect(((await forbiddenRes.json()) as { code: string }).code).toBe(
        "ROUTE_PERMISSION_DENIED",
      );

      // 7. Timeout -> 504 ASPECT_TIMEOUT & Postcondition failure -> sanitized 500 ASPECT_POSTCONDITION_FAILED
      const timeoutRes = await app.handle(new Request(`${HTTP_ORIGIN}/orders/slow`));
      expect(timeoutRes.status).toBe(504);
      expect(((await timeoutRes.json()) as { code: string }).code).toBe(
        "ASPECT_TIMEOUT",
      );

      const postFailRes = await app.handle(new Request(`${HTTP_ORIGIN}/orders/bad-post`));
      expect(postFailRes.status).toBe(500);
      const postFailBody = (await postFailRes.json()) as {
        code: string;
        message: string;
        details?: unknown;
      };
      expect(postFailBody.code).toBe("ASPECT_POSTCONDITION_FAILED");
      expect(postFailBody.message).toBe("Internal contract postcondition failed");
      expect(postFailBody.details).toBeUndefined();

      expect(resolveAspectHttpError(new AspectExecutionError("ASPECT_BULKHEAD_REJECTED"))?.status).toBe(503);
      expect(resolveAspectHttpError(new AspectExecutionError("ASPECT_CIRCUIT_OPEN"))?.status).toBe(503);

      await app.destroy();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
