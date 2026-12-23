import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createPgliteEvalBackend as createBackend, type PgliteEvalBackend as LiteBackend } from "./lib/pglite-eval-backend";
import {
  createLiteDevHost,
  createLiteModelBridge,
  type CompiledModule,
  type ModelHostActor,
  type ModelHostContextBinding,
  type ModelHostDatabaseFacade,
  type ModelHostIdentityAuthority,
  type ModelHostPool,
  type ModelHostPrincipal,
} from "../packages/host/src/index";
import { COMMAND_RECEIPT_SQL } from "../packages/db/src/command-schema";
import { initializeAppProject } from "../packages/cli/src/shared/tools/app-starter";
import { runAppTool } from "../packages/cli/src/shared/tools/app-tools";
import { graduateAppProject } from "../packages/cli/src/shared/tools/app-graduate";

const REPO_ROOT = resolve(import.meta.dir, "..");
const tempDirs: string[] = [];

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

const RELATIONAL_ZMODEL = `datasource db {
  provider = "postgresql"
  url = env("DATABASE_URL")
}

plugin policy {
  provider = "@zenstackhq/plugin-policy"
}

type Principal {
  id String
  tenantId String
  @@auth()
}

enum OrderState {
  draft
  approved
}

model Order {
  id String @id
  tenantId String @map("tenant_id")
  ownerId String @map("owner_id")
  title String
  state OrderState @default(draft)
  version Int @default(1)
  items OrderItem[]
  @@map("orders")
  @@allow("read", auth() != null && tenantId == auth().tenantId)
  @@allow("create", auth() != null && tenantId == auth().tenantId)
  @@allow("update", auth() != null && tenantId == auth().tenantId)
  @@allow("delete", auth() != null && tenantId == auth().tenantId && ownerId == auth().id)
}

model OrderItem {
  id String @id
  tenantId String @map("tenant_id")
  orderId String @map("order_id")
  order Order @relation(fields: [orderId], references: [id])
  sku String
  @@map("order_items")
  @@allow("read", auth() != null && tenantId == auth().tenantId)
  @@allow("create", auth() != null && tenantId == auth().tenantId)
}
`;

async function linkAppDeps(root: string): Promise<void> {
  const nm = join(root, "node_modules");
  await mkdir(join(nm, "@supacloud"), { recursive: true });
  for (const pkg of ["app", "commands", "compiler", "contracts", "db", "elysia", "host", "query"]) {
    await symlink(join(REPO_ROOT, "packages", pkg), join(nm, "@supacloud", pkg));
  }
  await symlink(join(REPO_ROOT, "packages/cli/node_modules/@supabase"), join(nm, "@supabase"));
  await symlink(join(REPO_ROOT, "packages/supacloud-js"), join(nm, "@supacloud/js"));
  for (const pkg of ["typebox", "effect", "@types"]) {
    await symlink(join(REPO_ROOT, "packages/cli/node_modules", pkg), join(nm, pkg));
  }
  await symlink(nm, join(root, "web/node_modules"));
}

describe("tx-command, MembersModule HTTP, and real non-superuser PGlite managed host", () => {
  test("executes cross-model tx-command, live Members RBAC, promoted migrations, and verifyModelHostRole on PGlite", async () => {
    const root = await mkdtemp(join(tmpdir(), "supacloud-grad-pglite-"));
    tempDirs.push(root);

    let liteBackend: LiteBackend | undefined;
    let managedPgBackend: LiteBackend | undefined;
    let liteServer: ReturnType<typeof Bun.serve> | undefined;
    let managedHost: {
      app: { handle: (req: Request) => Promise<Response> };
      dispose: () => Promise<void>;
    } | undefined;

    try {
      await initializeAppProject({ root, name: "grad-e2e-app", template: "minimal", frontend: "react" });
      await linkAppDeps(root);
      await writeFile(join(root, "zenstack/schema.zmodel"), RELATIONAL_ZMODEL, "utf8");

      const genOrders = await runAppTool({
        action: "generate",
        kind: "slice",
        model: "Order",
        ops: "list,detail,create,update,delete,approve",
        permission: "orders:approve",
        with_relations: true,
        root,
        format: "json",
      });
      expect(genOrders.isError).not.toBe(true);

      const genItems = await runAppTool({
        action: "generate",
        kind: "slice",
        model: "OrderItem",
        ops: "list,detail,create",
        permission: "order_items:write",
        root,
        format: "json",
      });
      expect(genItems.isError).not.toBe(true);

      const genMembers = await runAppTool({
        action: "generate",
        kind: "members",
        permission: "members:manage",
        root,
        format: "json",
      });
      expect(genMembers.isError).not.toBe(true);

      const genTx = await runAppTool({
        action: "generate",
        kind: "tx-command",
        name: "checkout",
        models: "Order,OrderItem",
        permission: "orders:write",
        root,
        format: "json",
      });
      expect(genTx.isError).not.toBe(true);

      const compileRes = await runAppTool({ action: "compile", root, format: "json" });
      expect(compileRes.isError).not.toBe(true);

      const grad = await graduateAppProject({
        root,
        target: "managed-pg",
        promoteCandidates: true,
      });
      expect(grad.ok).toBe(true);
      expect(grad.promotedMigrations.length).toBe(3);

      const ordersIdx = grad.promotedMigrations.findIndex((p) => p.endsWith("_promote_orders.sql"));
      const itemsIdx = grad.promotedMigrations.findIndex((p) => p.endsWith("_promote_order_items.sql"));
      expect(ordersIdx).toBeGreaterThanOrEqual(0);
      expect(itemsIdx).toBeGreaterThan(ordersIdx);

      const gradAgain = await graduateAppProject({
        root,
        target: "managed-pg",
        promoteCandidates: true,
      });
      expect(gradAgain.promotedMigrations).toEqual([]);

      const bridgeToken = "grad-pglite-bridge-token";
      liteBackend = await createBackend({
        host: "127.0.0.1",
        modelBridgeToken: bridgeToken,
        devPersonaPermissions: [
          "orders:approve",
          "orders:write",
          "order_items:write",
          "members:manage",
        ],
        log: () => {},
      });

      const migDir = join(root, "supabase/migrations");
      const migFiles = (await readdir(migDir)).filter((f) => f.endsWith(".sql")).sort();
      for (const migFile of migFiles) {
        const sql = await readFile(join(migDir, migFile), "utf8");
        await liteBackend.db.exec(sql);
      }

      const activeLite = liteBackend;
      liteServer = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch: (req) => activeLite.fetch(req),
      });
      const liteOrigin = `http://127.0.0.1:${liteServer.port}`;

      const appGenMod = (await import(pathToFileURL(join(root, "generated/application.ts")).href)) as {
        createCompiledModules: () => CompiledModule[];
      };
      const slicesGenMod = (await import(pathToFileURL(join(root, "generated/slices.ts")).href)) as {
        createGeneratedSliceDeps: (
          bind: (context: unknown) => Promise<ModelHostContextBinding<ModelHostPrincipal>>,
        ) => Record<string, unknown>;
      };

      const devHost = createLiteDevHost({
        name: "grad-e2e-app",
        modules: appGenMod.createCompiledModules(),
        liteUrl: liteOrigin,
        anonKey: liteBackend.anonKey,
        bridgeToken,
        publicPaths: ["/health"],
        createSliceDeps: slicesGenMod.createGeneratedSliceDeps,
      });

      const personasRes = await fetch(`${liteOrigin}/_supacloud/debug/dev-personas`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ users: ["admin", "tenant-b"] }),
      });
      expect(personasRes.ok).toBe(true);
      const personasPayload = (await personasRes.json()) as {
        personas: Array<{ label: string; access_token: string }>;
      };
      const adminToken = personasPayload.personas.find((p) => p.label === "admin")?.access_token;
      const tenantBToken = personasPayload.personas.find((p) => p.label === "tenant-b")?.access_token;
      expect(typeof adminToken).toBe("string");
      expect(typeof tenantBToken).toBe("string");

      // 1. Atomic cross-model tx-command over HTTP
      const txBody = {
        order: { id: "ord-tx-1", title: "Atomic Order" },
        orderItem: { id: "oi-tx-1", sku: "SKU-TX-99" },
      };
      const txRes1 = await devHost.handle(new Request("http://local/checkout", {
        method: "POST",
        headers: {
          authorization: `Bearer ${adminToken}`,
          "content-type": "application/json",
          "idempotency-key": "checkout-op-1",
        },
        body: JSON.stringify(txBody),
      }));
      expect(txRes1.status).toBe(200);
      const txJson1 = (await txRes1.json()) as {
        status: string;
        result: { outcome: string; order: { id: string } | null; orderItem: { id: string; orderId: string } | null };
      };
      expect(txJson1.status).toBe("confirmed");
      expect(txJson1.result.outcome).toBe("applied");
      expect(txJson1.result.order?.id).toBe("ord-tx-1");
      expect(txJson1.result.orderItem?.orderId).toBe("ord-tx-1");

      const txReplay = await devHost.handle(new Request("http://local/checkout", {
        method: "POST",
        headers: {
          authorization: `Bearer ${adminToken}`,
          "content-type": "application/json",
          "idempotency-key": "checkout-op-1",
        },
        body: JSON.stringify(txBody),
      }));
      expect(txReplay.status).toBe(200);
      expect(await txReplay.json()).toEqual(txJson1);

      const tenantBOrders = await devHost.handle(new Request("http://local/orders", {
        headers: { authorization: `Bearer ${tenantBToken}` },
      }));
      expect(tenantBOrders.status).toBe(200);
      expect(await tenantBOrders.json()).toEqual([]);

      // 2. Live MembersModule HTTP via auto-bound createMembersSlicePort
      const inviteRes = await devHost.handle(new Request("http://local/members/invite", {
        method: "POST",
        headers: {
          authorization: `Bearer ${adminToken}`,
          "content-type": "application/json",
          "idempotency-key": "mem-invite-1",
        },
        body: JSON.stringify({
          email: "teammate@example.com",
          role: "member",
          permissions: ["orders:read"],
        }),
      }));
      expect(inviteRes.status).toBe(200);
      const inviteJson = (await inviteRes.json()) as {
        result: { outcome: string; member: { id: string; email: string; role: string; status: string } | null };
      };
      expect(inviteJson.result.outcome).toBe("applied");
      const memberId = inviteJson.result.member?.id;
      expect(typeof memberId).toBe("string");

      const listMembersRes = await devHost.handle(new Request("http://local/members", {
        headers: { authorization: `Bearer ${adminToken}` },
      }));
      expect(listMembersRes.status).toBe(200);
      const membersList = (await listMembersRes.json()) as Array<{ id: string; role: string; status: string }>;
      expect(membersList.some((m) => m.id === memberId)).toBe(true);

      const roleRes = await devHost.handle(new Request(`http://local/members/${memberId}/role`, {
        method: "PATCH",
        headers: {
          authorization: `Bearer ${adminToken}`,
          "content-type": "application/json",
          "idempotency-key": "mem-role-1",
        },
        body: JSON.stringify({ role: "admin", permissions: ["orders:approve"] }),
      }));
      expect(roleRes.status).toBe(200);
      const roleJson = (await roleRes.json()) as { result: { member: { role: string } | null } };
      expect(roleJson.result.member?.role).toBe("admin");

      const revokeRes = await devHost.handle(new Request(`http://local/members/${memberId}`, {
        method: "DELETE",
        headers: {
          authorization: `Bearer ${adminToken}`,
          "idempotency-key": "mem-revoke-1",
        },
      }));
      expect(revokeRes.status).toBe(200);
      const revokeJson = (await revokeRes.json()) as { result: { member: { status: string } | null } };
      expect(revokeJson.result.member?.status).toBe("revoked");

      // 3. Real createManagedDeliveryHost + non-superuser role check on PGlite + GoTrue /auth/v1/user
      managedPgBackend = await createBackend({ host: "127.0.0.1", log: () => {} });
      await managedPgBackend.db.exec(COMMAND_RECEIPT_SQL);
      for (const migFile of migFiles) {
        const sql = await readFile(join(migDir, migFile), "utf8");
        await managedPgBackend.db.exec(sql);
      }
      await managedPgBackend.db.exec(`
        DO $$
        BEGIN
          IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_user') THEN
            CREATE ROLE app_user LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOINHERIT;
          END IF;
        END $$;
        GRANT USAGE ON SCHEMA public, supacloud_commands TO app_user;
        GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public, supacloud_commands TO app_user;
        SET ROLE app_user;
      `);

      const activeManagedDb = managedPgBackend.db;
      const pglitePool: ModelHostPool = async (strings, ...values) => {
        let queryText = strings[0] ?? "";
        for (let i = 0; i < values.length; i += 1) {
          queryText += `$${i + 1}${strings[i + 1] ?? ""}`;
        }
        const res = await activeManagedDb.query(queryText, [...values]);
        return res.rows;
      };

      const deliveryHostMod = (await import(pathToFileURL(join(root, "src/delivery-host.ts")).href)) as {
        createSupabaseAuthAuthority: (opts: {
          readonly supabaseUrl: string;
          readonly anonKey: string;
        }) => ModelHostIdentityAuthority<ModelHostPrincipal>;
        createManagedDeliveryHost: (opts: {
          readonly name?: string;
          readonly database: ModelHostDatabaseFacade<ModelHostPrincipal>;
          readonly pool: ModelHostPool;
          readonly authority: ModelHostIdentityAuthority<ModelHostPrincipal>;
          readonly requiredRole?: string;
          readonly ownedTables?: readonly string[];
        }) => Promise<{
          app: { handle: (req: Request) => Promise<Response> };
          dispose: () => Promise<void>;
        }>;
      };

      managedHost = await deliveryHostMod.createManagedDeliveryHost({
        name: "grad-e2e-managed",
        database: createLiteModelBridge({ liteUrl: liteOrigin, bridgeToken }),
        pool: pglitePool,
        authority: deliveryHostMod.createSupabaseAuthAuthority({
          supabaseUrl: liteOrigin,
          anonKey: liteBackend.anonKey,
        }),
        requiredRole: "app_user",
        ownedTables: ["public.orders", "public.order_items"],
      });

      const unauthManaged = await managedHost.app.handle(new Request("http://local/orders"));
      expect(unauthManaged.status).toBe(401);

      const managedCreate = await managedHost.app.handle(new Request("http://local/orders", {
        method: "POST",
        headers: {
          authorization: `Bearer ${adminToken}`,
          "content-type": "application/json",
          "idempotency-key": "managed-order-1",
        },
        body: JSON.stringify({ id: "ord-managed-1", title: "Managed Order" }),
      }));
      expect(managedCreate.status).toBe(200);

      const managedList = await managedHost.app.handle(new Request("http://local/orders", {
        headers: { authorization: `Bearer ${adminToken}` },
      }));
      expect(managedList.status).toBe(200);
      const managedRows = (await managedList.json()) as Array<{ id: string }>;
      expect(managedRows.some((r) => r.id === "ord-managed-1")).toBe(true);
    } finally {
      await managedHost?.dispose();
      await liteServer?.stop(true);
      await managedPgBackend?.close();
      await liteBackend?.close();
    }
  }, 60_000);
});
