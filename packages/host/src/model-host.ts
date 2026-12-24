import {
  CommandError,
  type CommandIdentity,
  type CommandStore,
  type CommandStoreSession,
  type DurableCommandReceipt,
  type OperationReference,
  type StoredCommand,
} from "@supacloud/contracts";
import { createOtlpSpanExporter } from "@supacloud/commands";
import {
  ApplicationError,
  createOtlpHttpTelemetryObserver,
  type CommandExecutor,
  type CommandGovernance,
  type CompiledModule,
  type ExecutionObserver,
  type HttpTelemetryObserver,
} from "./runtime-core.js";
import { createBunNativeApplication as createApplication } from "./bun-native.js";

declare const __SUPACLOUD_PURE_AOT__: boolean | undefined;

export interface ModelHostApplicationBuildInput {
  readonly name: string;
  readonly modules: CompiledModule[];
  readonly deps: Record<string, unknown>;
  readonly requestContext: (
    request: Request,
    context: unknown,
    signal?: AbortSignal,
  ) => unknown | Promise<unknown>;
  readonly commandGovernance?: CommandGovernance;
  readonly commandExecutor?: CommandExecutor;
  readonly onExecution?: ExecutionObserver;
}

export interface ModelHostActor {
  readonly id: string;
  readonly tenantId: string;
}

export interface ModelHostPrincipal extends ModelHostActor {
  readonly permissions?: readonly string[];
}

export interface ModelHostWorkerClaim<Input = unknown> {
  readonly actor: ModelHostActor;
  readonly operationId: string;
  readonly input: Input;
}

export interface ModelHostIdentityAuthority<
  TPrincipal extends ModelHostPrincipal = ModelHostPrincipal,
  TWorkerInput = unknown,
> {
  verifyHttp(request: Request): Promise<ModelHostActor | null>;
  verifyWorker?(claim: unknown): Promise<ModelHostWorkerClaim<TWorkerInput>>;
  resolve(actor: ModelHostActor): Promise<TPrincipal | null>;
}

/** Structural SQL pool contract compatible with Bun.SQL without coupling to Bun types. */
export type ModelHostPool = (
  strings: TemplateStringsArray,
  ...values: readonly unknown[]
) => Promise<readonly unknown[]>;

export interface ModelHostScopedDatabase {
  readonly commandStore: unknown;
  readonly models: unknown;
}

export interface ModelHostDatabaseFacade<TPrincipal extends ModelHostPrincipal = ModelHostPrincipal> {
  forIdentity(identity: TPrincipal): ModelHostScopedDatabase;
  dispose(): Promise<void>;
}

export interface ModelHostContextBinding<TPrincipal extends ModelHostPrincipal = ModelHostPrincipal> {
  readonly principal: TPrincipal;
  readonly identity: CommandIdentity;
  readonly signal: AbortSignal | undefined;
  readonly scoped: ModelHostScopedDatabase;
}

export interface ModelHostOptions<
  TPrincipal extends ModelHostPrincipal = ModelHostPrincipal,
  TPorts = Record<string, unknown>,
  TWorkerInput = unknown,
  TWorkerResult = unknown,
> {
  readonly name: string;
  readonly modules: CompiledModule[];
  readonly database: ModelHostDatabaseFacade<TPrincipal>;
  readonly authority: ModelHostIdentityAuthority<TPrincipal, TWorkerInput>;
  readonly createPorts: (
    bind: (context: unknown) => Promise<ModelHostContextBinding<TPrincipal>>,
  ) => TPorts;
  readonly deps?: (ports: TPorts) => Record<string, unknown>;
  readonly pool?: ModelHostPool;
  readonly requiredRole?: string;
  readonly ownedTables?: readonly string[];
  readonly verifyRole?: boolean;
  readonly commandGovernance?: CommandGovernance;
  readonly onExecution?: ExecutionObserver;
  readonly handleWorker?: (
    ports: TPorts,
    claim: ModelHostWorkerClaim<TWorkerInput>,
    issueContext: (actor: ModelHostActor, signal?: AbortSignal) => object,
  ) => Promise<TWorkerResult>;
}

const SAFE_PG_IDENTIFIER = /^[a-z_][a-z0-9_]*$/;
const SAFE_PG_TABLE = /^[a-z_][a-z0-9_]*\.[a-z_][a-z0-9_]*$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object";
}

function assertSafeIdentifier(value: string, label: string): string {
  if (!SAFE_PG_IDENTIFIER.test(value)) {
    throw new Error(`Invalid PostgreSQL ${label}: ${value}`);
  }
  return value;
}

function assertSafeTables(tables: readonly string[]): readonly string[] {
  for (const table of tables) {
    if (!SAFE_PG_TABLE.test(table)) {
      throw new Error(`Invalid schema-qualified table name: ${table}`);
    }
  }
  return tables;
}

/**
 * Verifies that the application database connection runs under a non-superuser,
 * non-BYPASSRLS role that holds membership in `requiredRole` and does not own
 * the protected data or command-ledger tables.
 */
export async function verifyModelHostRole(
  pool: ModelHostPool,
  requiredRole: string,
  ownedTables: readonly string[] = [],
): Promise<void> {
  const safeRole = assertSafeIdentifier(requiredRole, "role");
  const tables = assertSafeTables([
    ...ownedTables,
    "supacloud_commands.execution_receipts",
    "supacloud_commands.execution_audit",
  ]);
  const rows = await pool`
    SELECT
      rolsuper,
      rolbypassrls,
      pg_has_role(current_user, ${safeRole}, 'USAGE') AS allowed,
      EXISTS (
        SELECT 1 FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE (n.nspname || '.' || c.relname) = ANY(${tables})
          AND pg_has_role(current_user, c.relowner, 'MEMBER')
      ) AS owns_data
    FROM pg_roles
    WHERE rolname = current_user
  `;
  const row = rows[0];
  if (
    !isRecord(row)
    || row["rolsuper"] !== false
    || row["rolbypassrls"] !== false
    || row["allowed"] !== true
    || row["owns_data"] !== false
  ) {
    throw new Error(`Use a non-owner application login with ${safeRole} membership`);
  }
}

/**
 * Builds a complete, fail-closed application host with opaque WeakMap context
 * binding, per-invocation principal re-resolution (including idempotent replays),
 * identity-scoped database access, optional PostgreSQL role verification, and
 * worker invocation support.
 */
export async function createModelHostWithFactory<
  TApp,
  TPrincipal extends ModelHostPrincipal = ModelHostPrincipal,
  TPorts = Record<string, unknown>,
  TWorkerInput = unknown,
  TWorkerResult = unknown,
>(
  options: ModelHostOptions<TPrincipal, TPorts, TWorkerInput, TWorkerResult>,
  buildApplication: (input: ModelHostApplicationBuildInput) => TApp,
) {
  if (options.verifyRole !== false && options.pool && options.requiredRole) {
    try {
      await verifyModelHostRole(options.pool, options.requiredRole, options.ownedTables);
    } catch (error) {
      await options.database.dispose().catch(() => {});
      throw error;
    }
  }

  const bindings = new WeakMap<object, { actor: ModelHostActor; signal: AbortSignal | undefined }>();

  const issue = (actor: ModelHostActor | null, signal?: AbortSignal): object => {
    if (!actor || typeof actor.id !== "string" || !actor.id || typeof actor.tenantId !== "string" || !actor.tenantId) {
      throw new ApplicationError("Verified actor required", { status: 401, code: "IDENTITY_REQUIRED" });
    }
    const context = Object.freeze({ requestId: crypto.randomUUID() });
    bindings.set(context, {
      actor: Object.freeze({ id: actor.id, tenantId: actor.tenantId }),
      signal,
    });
    return context;
  };

  const bind = async (context: unknown): Promise<ModelHostContextBinding<TPrincipal>> => {
    const issued = isRecord(context) ? bindings.get(context) : undefined;
    if (!issued) throw new CommandError("COMMAND_REJECTED");
    const resolved = await options.authority.resolve(issued.actor);
    if (!resolved || resolved.id !== issued.actor.id || resolved.tenantId !== issued.actor.tenantId) {
      throw new CommandError("COMMAND_REJECTED");
    }
    const principal = Object.freeze({ ...resolved });
    return {
      principal,
      identity: { tenantId: principal.tenantId, actorId: principal.id },
      signal: issued.signal,
      scoped: options.database.forIdentity(principal),
    };
  };

  const ports = options.createPorts(bind);
  const deps = options.deps ? options.deps(ports) : (isRecord(ports) ? ports : {});

  const app = buildApplication({
    name: options.name,
    modules: options.modules,
    deps,
    requestContext: async (request, _context, signal) => issue(await options.authority.verifyHttp(request), signal),
    ...(options.commandGovernance ? { commandGovernance: options.commandGovernance } : {
      commandExecutor: () => {
        throw new ApplicationError("Use the identity-bound application facade", {
          status: 500,
          code: "COMMAND_BOUNDARY_HANDLER_OWNED",
        });
      },
    }),
    ...(options.onExecution ? { onExecution: options.onExecution } : {}),
  });

  return {
    app,
    ports,
    bind,
    issueContext: issue,
    worker: async (claim: unknown, _signal?: AbortSignal): Promise<TWorkerResult> => {
      if (!options.authority.verifyWorker || !options.handleWorker) {
        throw new ApplicationError("Worker execution is not configured on this host", {
          status: 501,
          code: "WORKER_UNCONFIGURED",
        });
      }
      const verified = await options.authority.verifyWorker(claim);
      return options.handleWorker(ports, verified, issue);
    },
    dispose: () => options.database.dispose(),
  };
}

export async function createModelHost<
  TPrincipal extends ModelHostPrincipal = ModelHostPrincipal,
  TPorts = Record<string, unknown>,
  TWorkerInput = unknown,
  TWorkerResult = unknown,
>(options: ModelHostOptions<TPrincipal, TPorts, TWorkerInput, TWorkerResult>) {
  return createModelHostWithFactory(options, (input) => createApplication(input));
}

export interface ModelDelegateMapOptions {
  /**
   * Explicit model table names used to build a static, frozen `Object.create(null)`
   * delegate map without `new Proxy` (required when `pureAot: true` or `__SUPACLOUD_PURE_AOT__` is defined).
   */
  readonly models?: readonly string[];
  /** Enforce AOT/FTL-JIT static delegate tables and reject `new Proxy` dynamic fallback. */
  readonly pureAot?: boolean;
}

export interface InMemoryModelDatabaseOptions extends ModelDelegateMapOptions {}

export interface LiteDevHostOptions extends ModelDelegateMapOptions {
  readonly name: string;
  readonly modules: CompiledModule[];
  readonly liteUrl: string;
  readonly anonKey: string;
  readonly deps?: Record<string, unknown>;
  readonly bridgeToken?: string;
  readonly otlpEndpoint?: string;
  readonly createSliceDeps?: (
    bind: (context: unknown) => Promise<ModelHostContextBinding<ModelHostPrincipal>>,
  ) => Record<string, unknown>;
  readonly commandGovernance?: CommandGovernance;
  readonly onExecution?: ExecutionObserver;
  readonly verifyUser?: (request: Request) => Promise<ModelHostPrincipal | null>;
  /** Extra permissions expanded when a dev principal carries `*` wildcard claims. */
  readonly declaredPermissions?: readonly string[];
  /** Exact GET pathnames permitted without authentication (fail-closed by default). */
  readonly publicPaths?: readonly string[];
  readonly fetchImpl?: typeof fetch;
}

export interface LiteModelBridgeOptions extends ModelDelegateMapOptions {
  readonly liteUrl: string;
  readonly bridgeToken: string;
  readonly fetchImpl?: typeof fetch;
}

const FORBIDDEN_MODEL_KEYS = new Set(["constructor", "__proto__", "prototype", "toJSON", "then", "valueOf", "toString"]);
const SAFE_MODEL_KEY = /^[A-Za-z_][A-Za-z0-9_]*$/;

export function createStaticModelDelegateMap(
  models: readonly string[],
  makeDelegate: (model: string) => Record<string, unknown>,
): Record<string, Record<string, unknown>> {
  const map = Object.create(null) as Record<string, Record<string, unknown>>;
  for (const rawModel of models) {
    const model = rawModel.trim();
    if (!model) continue;
    if (FORBIDDEN_MODEL_KEYS.has(model) || !SAFE_MODEL_KEY.test(model)) {
      throw new Error(`Invalid model identifier in static delegate map: ${rawModel}`);
    }
    if (!Object.hasOwn(map, model)) {
      map[model] = makeDelegate(model);
    }
  }
  return Object.freeze(map);
}

/**
 * Dev-only lazy model map fallback when no explicit `models` list is supplied
 * outside `pureAot` / `__SUPACLOUD_PURE_AOT__` builds. Gated behind `__SUPACLOUD_PURE_AOT__`
 * so `Bun.build({ define: { __SUPACLOUD_PURE_AOT__: "true" } })` dead-code-eliminates
 * `new Proxy` completely from pure AOT bundles.
 */
function createModelMapProxy(
  makeDelegate: (model: string) => Record<string, unknown>,
): Record<string, Record<string, unknown>> {
  const cache = new Map<string, Record<string, unknown>>();
  const resolve = (prop: string | symbol): Record<string, unknown> | undefined => {
    if (typeof prop !== "string" || FORBIDDEN_MODEL_KEYS.has(prop) || !SAFE_MODEL_KEY.test(prop)) {
      return undefined;
    }
    let delegate = cache.get(prop);
    if (!delegate) {
      delegate = makeDelegate(prop);
      cache.set(prop, delegate);
    }
    return delegate;
  };
  return new Proxy(Object.create(null) as Record<string, Record<string, unknown>>, {
    get(_target, prop) {
      return resolve(prop);
    },
    has(_target, prop) {
      return resolve(prop) !== undefined;
    },
    getOwnPropertyDescriptor(_target, prop) {
      const value = resolve(prop);
      if (!value) return undefined;
      return { configurable: true, enumerable: true, writable: false, value };
    },
    ownKeys() {
      return [];
    },
  });
}

function createModelDelegateMap(
  makeDelegate: (model: string) => Record<string, unknown>,
  options?: ModelDelegateMapOptions,
): Record<string, Record<string, unknown>> {
  const pureAotActive =
    (typeof __SUPACLOUD_PURE_AOT__ !== "undefined" && Boolean(__SUPACLOUD_PURE_AOT__))
    || options?.pureAot === true;
  if (options?.models !== undefined) {
    return createStaticModelDelegateMap(options.models, makeDelegate);
  }
  if (pureAotActive) {
    throw new Error(
      "Pure AOT model-host mode forbids dynamic Proxy model maps; pass an explicit `models` list.",
    );
  }
  if (typeof __SUPACLOUD_PURE_AOT__ === "undefined" || !__SUPACLOUD_PURE_AOT__) {
    return createModelMapProxy(makeDelegate);
  }
  throw new Error("Pure AOT model-host mode requires an explicit `models` list.");
}

function flattenMemoryWhere(where: unknown, out: Array<[string, unknown]> = []): Array<[string, unknown]> {
  if (!isRecord(where)) return out;
  for (const [key, val] of Object.entries(where)) {
    if (val === undefined) continue;
    if (key.includes("_") && isRecord(val)) {
      flattenMemoryWhere(val, out);
    } else {
      out.push([key, val]);
    }
  }
  return out;
}

function matchesMemoryWhere(row: Record<string, unknown>, where: unknown): boolean {
  if (where === undefined || where === null) return true;
  for (const [key, expected] of flattenMemoryWhere(where)) {
    const actual = row[key];
    if (isRecord(expected)) {
      if (Object.hasOwn(expected, "equals")) {
        if (actual !== expected["equals"]) return false;
      } else if (Array.isArray(expected["in"])) {
        if (!expected["in"].includes(actual)) return false;
      } else if (actual !== expected) {
        return false;
      }
    } else if (actual !== expected) {
      return false;
    }
  }
  return true;
}

function applyMemoryUpdate(row: Record<string, unknown>, data: Record<string, unknown>): Record<string, unknown> {
  const next: Record<string, unknown> = { ...row };
  for (const [key, val] of Object.entries(data)) {
    if (val === undefined) continue;
    if (isRecord(val) && typeof val["increment"] === "number" && Number.isFinite(val["increment"])) {
      const current = next[key];
      next[key] = (typeof current === "number" ? current : 0) + val["increment"];
    } else {
      next[key] = structuredClone(val);
    }
  }
  return next;
}

export function createInMemoryModelDatabase(
  options?: InMemoryModelDatabaseOptions,
): ModelHostDatabaseFacade<ModelHostPrincipal> {
  const tables = new Map<string, Record<string, unknown>[]>();
  const receipts = new Map<string, StoredCommand>();
  const refKey = (ref: OperationReference) =>
    JSON.stringify([ref.tenantId, ref.actorId, ref.command, ref.operationId]);
  const getTable = (store: Map<string, Record<string, unknown>[]>, model: string) => store.get(model) ?? [];

  const readDelegate = (store: () => Map<string, Record<string, unknown>[]>, model: string) => ({
    async findMany(args?: { readonly where?: Record<string, unknown>; readonly take?: number; readonly skip?: number }) {
      const matched = getTable(store(), model).filter((r) => matchesMemoryWhere(r, args?.where));
      const start = args?.skip ?? 0;
      const end = args?.take !== undefined ? start + args.take : undefined;
      return structuredClone(matched.slice(start, end));
    },
    async findFirst(args?: { readonly where?: Record<string, unknown> }) {
      const found = getTable(store(), model).find((r) => matchesMemoryWhere(r, args?.where));
      return found ? structuredClone(found) : null;
    },
  });

  const txDelegate = (pendingTables: Map<string, Record<string, unknown>[]>, model: string) => ({
    ...readDelegate(() => pendingTables, model),
    async findUniqueOrThrow(args: { readonly where?: Record<string, unknown> }) {
      const found = getTable(pendingTables, model).find((r) => matchesMemoryWhere(r, args?.where));
      if (!found) throw new Error(`Record not found in ${model}`);
      return structuredClone(found);
    },
    async createMany(args: { readonly data: readonly Record<string, unknown>[]; readonly skipDuplicates?: boolean }) {
      const list = [...getTable(pendingTables, model)];
      let count = 0;
      for (const item of args.data) {
        if (args.skipDuplicates && item["id"] !== undefined && list.some((r) => r["id"] === item["id"])) {
          continue;
        }
        list.push(structuredClone(item));
        count += 1;
      }
      pendingTables.set(model, list);
      return { count };
    },
    async updateMany(args: { readonly where?: Record<string, unknown>; readonly data: Record<string, unknown> }) {
      let count = 0;
      const list = getTable(pendingTables, model).map((row) => {
        if (!matchesMemoryWhere(row, args.where)) return row;
        count += 1;
        return applyMemoryUpdate(row, args.data);
      });
      pendingTables.set(model, list);
      return { count };
    },
    async deleteMany(args?: { readonly where?: Record<string, unknown> }) {
      const list = getTable(pendingTables, model);
      const remaining = list.filter((row) => !matchesMemoryWhere(row, args?.where));
      pendingTables.set(model, remaining);
      return { count: list.length - remaining.length };
    },
  });

  const staticReadModels =
    options?.models !== undefined || options?.pureAot === true
      ? createModelDelegateMap((model) => readDelegate(() => tables, model), options)
      : undefined;

  return Object.freeze({
    forIdentity(): ModelHostScopedDatabase {
      const models = staticReadModels ?? createModelDelegateMap((model) => readDelegate(() => tables, model), options);
      const commandStore: CommandStore<unknown> = {
        async transaction(run) {
          const pendingTables = new Map<string, Record<string, unknown>[]>();
          for (const [k, v] of tables) pendingTables.set(k, structuredClone(v));
          const pendingReceipts = structuredClone(receipts);
          const db = createModelDelegateMap((model) => txDelegate(pendingTables, model), options);
          const tx = {
            db,
            lock: async () => {},
            readFunction: async () => null,
            readFunctionByRow: async () => null,
            callFunction: async () => null,
          };
          const out = await run({
            transaction: tx,
            lock: async () => {},
            read: async (ref) => pendingReceipts.get(refKey(ref)) ?? null,
            insert: async (record) => { pendingReceipts.set(refKey(record.receipt), record); },
            confirm: async () => { throw new Error("Not transactional"); },
            markUnknown: async () => { throw new Error("Not transactional"); },
            audit: async () => {},
            completeAudit: async () => { throw new Error("Not transactional"); },
          });
          tables.clear();
          for (const [k, v] of pendingTables) tables.set(k, v);
          receipts.clear();
          for (const [k, v] of pendingReceipts) receipts.set(k, v);
          return out;
        },
      };
      return Object.freeze({ models, commandStore });
    },
    async dispose() {
      tables.clear();
      receipts.clear();
    },
  });
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);

function assertLoopbackLiteUrl(rawUrl: string): URL {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new Error(`Invalid Lite URL: ${rawUrl}`);
  }
  if ((url.protocol !== "http:" && url.protocol !== "https:") || !LOOPBACK_HOSTS.has(url.hostname)) {
    throw new Error(`Lite dev host requires a loopback URL, received: ${rawUrl}`);
  }
  return url;
}

/**
 * Connects compiled ModelCommand slices to a running SupaCloud Lite loopback
 * database via `POST /_supacloud/control/model-tx`, enforcing RLS claims and
 * atomic `supacloud_commands` receipt/audit persistence in development/test.
 */
export function createLiteModelBridge(
  options: LiteModelBridgeOptions,
): ModelHostDatabaseFacade<ModelHostPrincipal> {
  const appEnv = process.env["APP_ENV"] ?? "";
  const supacloudEnv = process.env["SUPACLOUD_ENV"] ?? "";
  if (appEnv === "production" || appEnv === "staging" || supacloudEnv === "production") {
    throw new Error("createLiteModelBridge is restricted to local development and test environments");
  }
  const baseUrl = assertLoopbackLiteUrl(options.liteUrl);
  const bridgeUrl = new URL("/_supacloud/control/model-tx", baseUrl).toString();
  const bridgeToken = options.bridgeToken.trim();
  if (!bridgeToken) {
    throw new Error("createLiteModelBridge requires a non-empty bridgeToken");
  }
  const fetchFn = options.fetchImpl ?? globalThis.fetch;

  const postBridge = async (payload: Record<string, unknown>): Promise<Record<string, unknown>> => {
    const res = await fetchFn(bridgeUrl, {
      method: "POST",
      headers: {
        authorization: `Bearer ${bridgeToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(payload),
    });
    const text = await res.text();
    let parsed: unknown = {};
    if (text) {
      try {
        parsed = JSON.parse(text) as unknown;
      } catch {
        parsed = { error: text };
      }
    }
    if (!res.ok) {
      const msg = isRecord(parsed) && typeof parsed["error"] === "string"
        ? parsed["error"]
        : `Lite model bridge request failed (${res.status})`;
      throw new Error(msg);
    }
    return isRecord(parsed) ? parsed : {};
  };

  const delegateMapOptions: ModelDelegateMapOptions = {
    ...(options.models !== undefined ? { models: options.models } : {}),
    ...(options.pureAot !== undefined ? { pureAot: options.pureAot } : {}),
  };
  if (options.pureAot === true && options.models === undefined) {
    throw new Error(
      "Pure AOT model-host mode forbids dynamic Proxy model maps; pass an explicit `models` list.",
    );
  }

  return Object.freeze({
    forIdentity(principal: ModelHostPrincipal): ModelHostScopedDatabase {
      const identity = {
        actorId: principal.id,
        tenantId: principal.tenantId,
        ...(principal.permissions ? { permissions: [...principal.permissions] } : {}),
      };
      const models = createModelDelegateMap((model) => ({
        findMany: async (args?: Record<string, unknown>) => {
          const res = await postBridge({ action: "read", identity, model, op: "findMany", ...(args ? { args } : {}) });
          return Array.isArray(res["rows"]) ? res["rows"] : [];
        },
        findFirst: async (args?: Record<string, unknown>) => {
          const res = await postBridge({ action: "read", identity, model, op: "findFirst", ...(args ? { args } : {}) });
          return res["row"] ?? null;
        },
      }), delegateMapOptions);

      const commandStore: CommandStore<unknown> = {
        async transaction<T>(run: (session: CommandStoreSession<unknown>) => Promise<T>): Promise<T> {
          const started = await postBridge({ action: "begin", identity });
          const txId = typeof started["txId"] === "string" ? started["txId"] : "";
          if (!txId) throw new CommandError("COMMAND_UNAVAILABLE");

          const txOp = async (payload: Record<string, unknown>) => {
            const res = await postBridge({ action: "op", txId, ...payload });
            return res["result"];
          };

          const txModels = createModelDelegateMap((model) => ({
            findMany: (args?: Record<string, unknown>) => txOp({ kind: "model", model, op: "findMany", ...(args ? { args } : {}) }),
            findFirst: (args?: Record<string, unknown>) => txOp({ kind: "model", model, op: "findFirst", ...(args ? { args } : {}) }),
            findUniqueOrThrow: (args?: Record<string, unknown>) => txOp({ kind: "model", model, op: "findUniqueOrThrow", ...(args ? { args } : {}) }),
            createMany: (args: Record<string, unknown>) => txOp({ kind: "model", model, op: "createMany", args }),
            updateMany: (args: Record<string, unknown>) => txOp({ kind: "model", model, op: "updateMany", args }),
            deleteMany: (args?: Record<string, unknown>) => txOp({ kind: "model", model, op: "deleteMany", ...(args ? { args } : {}) }),
          }), delegateMapOptions);

          const session: CommandStoreSession<unknown> = {
            transaction: {
              db: txModels,
              lock: async () => {},
              readFunction: async () => null,
              readFunctionByRow: async () => null,
              callFunction: async () => null,
            },
            lock: async () => {},
            read: async (ref) => {
              const res = await txOp({ kind: "ledger", op: "lookupReceipt", command: ref.command, operationId: ref.operationId });
              if (!isRecord(res) || res["found"] !== true || !isRecord(res["receipt"])) return null;
              const r = res["receipt"];
              const kind = res["kind"] === "external" ? "external" : "transactional";
              const inputFingerprint = typeof res["inputFingerprint"] === "string" ? res["inputFingerprint"] : "";
              const inputPayload = typeof res["inputPayload"] === "string" ? res["inputPayload"] : null;
              const baseRef = {
                tenantId: String(r["tenantId"]),
                actorId: String(r["actorId"]),
                command: String(r["command"]),
                operationId: String(r["operationId"]),
                dispatchKey: String(r["dispatchKey"]),
              };
              const receipt: DurableCommandReceipt<unknown> = r["status"] === "confirmed"
                ? { ...baseRef, status: "confirmed", audit: r["audit"] === "complete" ? "complete" : "pending", result: r["result"] }
                : r["status"] === "rejected"
                  ? { ...baseRef, status: "rejected", audit: "complete" }
                  : r["status"] === "unknown"
                    ? { ...baseRef, status: "unknown", audit: "pending" }
                    : { ...baseRef, status: "pending", audit: "pending" };
              return { receipt, kind, inputFingerprint, inputPayload };
            },
            insert: async (record) => {
              await txOp({
                kind: "ledger",
                op: "insertReceipt",
                command: record.receipt.command,
                operationId: record.receipt.operationId,
                dispatchKey: record.receipt.dispatchKey,
                inputFingerprint: record.inputFingerprint,
                inputPayload: record.inputPayload,
                result: record.receipt.status === "confirmed" ? record.receipt.result : null,
              });
            },
            confirm: async () => { throw new Error("Transactional receipt ledger only"); },
            markUnknown: async () => { throw new Error("Transactional receipt ledger only"); },
            audit: async (ref, event, details) => {
              await txOp({
                kind: "ledger",
                op: "insertAudit",
                command: ref.command,
                operationId: ref.operationId,
                event,
                details,
              });
            },
            completeAudit: async () => { throw new Error("Transactional receipt ledger only"); },
          };

          try {
            const output = await run(session);
            await postBridge({ action: "commit", txId });
            return output;
          } catch (error) {
            await postBridge({ action: "rollback", txId }).catch(() => {});
            throw error;
          }
        },
      };

      return Object.freeze({ models, commandStore: Object.freeze(commandStore) });
    },
    async dispose() {},
  });
}

/**
 * Local development host binding compiled application modules to a running
 * SupaCloud Lite loopback instance. Strictly refuses production/staging.
 */
export function createLiteDevHostWithFactory<TApp>(
  options: LiteDevHostOptions,
  buildApplication: (
    input: ModelHostApplicationBuildInput,
    telemetry: HttpTelemetryObserver | undefined,
  ) => TApp,
): TApp {
  const appEnv = process.env["APP_ENV"] ?? "";
  const supacloudEnv = process.env["SUPACLOUD_ENV"] ?? "";
  if (appEnv === "production" || appEnv === "staging" || supacloudEnv === "production") {
    throw new Error("createLiteDevHost is restricted to local development and test environments");
  }
  const baseUrl = assertLoopbackLiteUrl(options.liteUrl);
  const fetchFn = options.fetchImpl ?? globalThis.fetch;
  const normalizePath = (path: string) => (path.length > 1 ? path.replace(/\/+$/, "") : path);
  const publicPathSet = new Set((options.publicPaths ?? []).map(normalizePath));

  const bridgeToken = (options.bridgeToken ?? process.env["SUPACLOUD_LITE_MODEL_BRIDGE_TOKEN"] ?? "").trim();
  const otlpRaw = (options.otlpEndpoint ?? process.env["OTEL_EXPORTER_OTLP_TRACES_ENDPOINT"] ?? "").trim();
  const otlpEndpoint = (() => {
    if (!otlpRaw) return undefined;
    try {
      return assertLoopbackLiteUrl(otlpRaw).toString();
    } catch {
      return undefined;
    }
  })();

  const delegateMapOptions: ModelDelegateMapOptions = {
    ...(options.models !== undefined ? { models: options.models } : {}),
    ...(options.pureAot !== undefined ? { pureAot: options.pureAot } : {}),
  };
  const bindings = new WeakMap<object, { principal: ModelHostPrincipal; signal: AbortSignal | undefined }>();
  const databaseFacade = bridgeToken
    ? createLiteModelBridge({
        liteUrl: baseUrl.toString().replace(/\/+$/, ""),
        bridgeToken,
        fetchImpl: fetchFn,
        ...delegateMapOptions,
      })
    : (options.createSliceDeps ? createInMemoryModelDatabase(delegateMapOptions) : undefined);

  const sliceDeps = options.createSliceDeps && databaseFacade
    ? options.createSliceDeps(async (context) => {
        const entry = isRecord(context) ? bindings.get(context) : undefined;
        if (!entry) throw new CommandError("COMMAND_REJECTED");
        return {
          principal: entry.principal,
          identity: { tenantId: entry.principal.tenantId, actorId: entry.principal.id },
          signal: entry.signal,
          scoped: databaseFacade.forIdentity(entry.principal),
        };
      })
    : {};

  const collectModulePermissions = (): string[] => {
    const out = new Set<string>();
    for (const perm of options.declaredPermissions ?? []) {
      if (perm.trim()) out.add(perm.trim());
    }
    for (const mod of options.modules) {
      for (const cmd of mod.commands ?? []) {
        if (typeof cmd.permission === "string" && cmd.permission.trim()) out.add(cmd.permission.trim());
      }
    }
    return [...out];
  };

  const expandDevPermissions = (permissions: readonly string[] | undefined): readonly string[] => {
    const raw = permissions ?? [];
    if (!raw.includes("*")) return raw;
    const expanded = new Set<string>(raw.filter((item) => item !== "*"));
    for (const perm of collectModulePermissions()) expanded.add(perm);
    return Object.freeze([...expanded]);
  };

  const verifyViaLite = async (request: Request): Promise<ModelHostPrincipal | null> => {
    if (options.verifyUser) {
      const resolved = await options.verifyUser(request);
      if (!resolved) return null;
      return Object.freeze({
        ...resolved,
        permissions: expandDevPermissions(resolved.permissions),
      });
    }
    const authHeader = request.headers.get("authorization");
    if (!authHeader || !authHeader.toLowerCase().startsWith("bearer ")) return null;
    const userUrl = new URL("/auth/v1/user", baseUrl);
    const res = await fetchFn(userUrl, {
      method: "GET",
      headers: {
        authorization: authHeader,
        apikey: options.anonKey,
      },
    });
    if (!res.ok) return null;
    const payload = await res.json().catch(() => null);
    if (!isRecord(payload) || typeof payload["id"] !== "string" || !payload["id"]) return null;
    const appMeta = isRecord(payload["app_metadata"]) ? payload["app_metadata"] : undefined;
    const tenantId = typeof appMeta?.["tenant_id"] === "string" && appMeta["tenant_id"]
      ? appMeta["tenant_id"]
      : payload["id"];
    const permissions = Array.isArray(appMeta?.["permissions"])
      ? appMeta["permissions"].filter((item): item is string => typeof item === "string")
      : [];
    return Object.freeze({
      id: payload["id"],
      tenantId,
      permissions: expandDevPermissions(permissions),
    });
  };

  const otlpExporter = otlpEndpoint
    ? createOtlpSpanExporter({
        serviceName: options.name,
        endpoint: otlpEndpoint,
        maxBatchSize: 1,
        flushIntervalMs: 50,
        fetchImpl: fetchFn,
      })
    : undefined;

  const telemetryObserver = otlpExporter
    ? createOtlpHttpTelemetryObserver(otlpExporter, { spanPrefix: options.name })
    : undefined;

  return buildApplication(
    {
      name: options.name,
      modules: options.modules,
      deps: {
        ...sliceDeps,
        ...(options.deps ?? {}),
        liteConfig: Object.freeze({ url: baseUrl.toString().replace(/\/+$/, ""), anonKey: options.anonKey }),
      },
      requestContext: async (request, _context, signal) => {
        const principal = await verifyViaLite(request);
        if (!principal) {
          if (request.method === "GET") {
            const pathname = normalizePath(new URL(request.url, "http://127.0.0.1").pathname);
            if (publicPathSet.has(pathname)) {
              return Object.freeze({
                requestId: crypto.randomUUID(),
                authenticated: false,
              });
            }
          }
          throw new ApplicationError("Authentication required", { status: 401, code: "AUTHENTICATION_REQUIRED" });
        }
        const ctx = Object.freeze({
          requestId: crypto.randomUUID(),
          tenantId: principal.tenantId,
          actorId: principal.id,
          permissions: principal.permissions ?? [],
        });
        bindings.set(ctx, { principal: Object.freeze({ ...principal }), signal });
        return ctx;
      },
      ...(options.commandGovernance
        ? { commandGovernance: options.commandGovernance }
        : options.createSliceDeps
          ? {
              commandExecutor: () => {
                throw new ApplicationError("Use the identity-bound slice facade", {
                  status: 500,
                  code: "COMMAND_BOUNDARY_HANDLER_OWNED",
                });
              },
            }
          : {}),
      ...(options.onExecution ? { onExecution: options.onExecution } : {}),
    },
    telemetryObserver,
  );
}

export function createLiteDevHost(options: LiteDevHostOptions) {
  return createLiteDevHostWithFactory(options, (input, telemetry) =>
    createApplication({
      ...input,
      ...(telemetry ? { telemetry } : {}),
    }),
  );
}

export interface ModelSliceReadDelegate<TRow = unknown> {
  findMany(args?: {
    readonly where?: Record<string, unknown>;
    readonly orderBy?: Record<string, unknown> | readonly Record<string, unknown>[];
    readonly take?: number;
    readonly skip?: number;
  }): Promise<TRow[]>;
  findFirst(args?: {
    readonly where?: Record<string, unknown>;
  }): Promise<TRow | null>;
}

export interface ModelSliceConfirmedReceipt<TDecision = unknown> {
  readonly tenantId: string;
  readonly actorId: string;
  readonly command: string;
  readonly operationId: string;
  readonly dispatchKey: string;
  readonly status: "confirmed";
  readonly audit: "complete";
  readonly result: TDecision;
}

export interface ModelSliceCommandInstance<TInput = unknown, TDecision = unknown> {
  execute(
    identity: CommandIdentity,
    idempotencyKey: string,
    input: TInput,
    signal?: AbortSignal,
  ): Promise<DurableCommandReceipt<TDecision>>;
}

export type ModelSliceCommandConstructor<
  TInput = unknown,
  TDecision = unknown,
  TPrincipal extends ModelHostPrincipal = ModelHostPrincipal,
> = new (
  store: never,
  principal: TPrincipal,
) => ModelSliceCommandInstance<TInput, TDecision>;

export interface ModelSlicePortOptions<
  TRow = unknown,
  TCreateInput = unknown,
  TApproveInput = unknown,
  TDecision = unknown,
  TPrincipal extends ModelHostPrincipal = ModelHostPrincipal,
  TUpdateInput = unknown,
  TDeleteInput = unknown,
> {
  readonly bind: (context: unknown) => Promise<ModelHostContextBinding<TPrincipal>>;
  readonly model: string;
  readonly idField?: string;
  readonly tenantScoped?: boolean;
  readonly commands?: {
    readonly create?: ModelSliceCommandConstructor<TCreateInput, TDecision, TPrincipal>;
    readonly update?: ModelSliceCommandConstructor<TUpdateInput, TDecision, TPrincipal>;
    readonly remove?: ModelSliceCommandConstructor<TDeleteInput, TDecision, TPrincipal>;
    readonly approve?: ModelSliceCommandConstructor<TApproveInput, TDecision, TPrincipal>;
  };
  readonly searchFields?: readonly string[];
  readonly sortableFields?: readonly string[];
  readonly delegateOverride?: ModelSliceReadDelegate<TRow>;
}

export interface ModelSlicePort<
  TRow = unknown,
  TCreateInput = unknown,
  TApproveInput = unknown,
  TDecision = unknown,
  TUpdateInput = unknown,
  TDeleteInput = unknown,
> {
  list(context: unknown, filter?: Readonly<Record<string, unknown>>): Promise<TRow[]>;
  detail(context: unknown, id: string): Promise<TRow | null>;
  create(
    context: unknown,
    idempotencyKey: string,
    input: TCreateInput,
  ): Promise<ModelSliceConfirmedReceipt<TDecision>>;
  update(
    context: unknown,
    idempotencyKey: string,
    input: TUpdateInput,
  ): Promise<ModelSliceConfirmedReceipt<TDecision>>;
  remove(
    context: unknown,
    idempotencyKey: string,
    input: TDeleteInput,
  ): Promise<ModelSliceConfirmedReceipt<TDecision>>;
  approve(
    context: unknown,
    idempotencyKey: string,
    input: TApproveInput,
  ): Promise<ModelSliceConfirmedReceipt<TDecision>>;
}

function resolveSliceReadDelegate<TRow>(
  scoped: ModelHostScopedDatabase,
  modelKey: string,
  override?: ModelSliceReadDelegate<TRow>,
): ModelSliceReadDelegate<TRow> {
  if (override) return override;
  const models = isRecord(scoped.models) ? scoped.models : undefined;
  const delegate = models && Object.hasOwn(models, modelKey) ? models[modelKey] : undefined;
  if (
    !isRecord(delegate)
    || typeof delegate["findMany"] !== "function"
    || typeof delegate["findFirst"] !== "function"
  ) {
    throw new CommandError("COMMAND_UNAVAILABLE");
  }
  return delegate as unknown as ModelSliceReadDelegate<TRow>;
}

function assertConfirmedReceipt<TDecision>(
  receipt: DurableCommandReceipt<TDecision>,
): ModelSliceConfirmedReceipt<TDecision> {
  if (receipt.status !== "confirmed" || receipt.audit !== "complete") {
    throw new CommandError("COMMAND_UNAVAILABLE");
  }
  return {
    tenantId: receipt.tenantId,
    actorId: receipt.actorId,
    command: receipt.command,
    operationId: receipt.operationId,
    dispatchKey: receipt.dispatchKey,
    status: "confirmed",
    audit: "complete",
    result: receipt.result,
  };
}

/**
 * Binds a generated 3+1 `<Slice>Port` directly to a `createModelHost` database
 * binding so authors do not write manual adapter forwarding boilerplate.
 */
export function createModelSlicePort<
  TRow = unknown,
  TCreateInput = unknown,
  TApproveInput = unknown,
  TDecision = unknown,
  TPrincipal extends ModelHostPrincipal = ModelHostPrincipal,
  TUpdateInput = unknown,
  TDeleteInput = unknown,
>(
  options: ModelSlicePortOptions<TRow, TCreateInput, TApproveInput, TDecision, TPrincipal, TUpdateInput, TDeleteInput>,
): ModelSlicePort<TRow, TCreateInput, TApproveInput, TDecision, TUpdateInput, TDeleteInput> {
  const idField = options.idField ?? "id";
  const tenantScoped = options.tenantScoped ?? true;

  const runCommand = async <TInput>(
    Ctor: ModelSliceCommandConstructor<TInput, TDecision, TPrincipal> | undefined,
    context: unknown,
    idempotencyKey: string,
    input: TInput,
  ): Promise<ModelSliceConfirmedReceipt<TDecision>> => {
    if (!Ctor) throw new CommandError("COMMAND_UNAVAILABLE");
    const binding = await options.bind(context);
    const cmd = new Ctor(binding.scoped.commandStore as never, binding.principal);
    const receipt = await cmd.execute(binding.identity, idempotencyKey, input, binding.signal);
    return assertConfirmedReceipt(receipt);
  };

  return {
    async list(context: unknown, filter?: Readonly<Record<string, unknown>>): Promise<TRow[]> {
      const binding = await options.bind(context);
      const delegate = resolveSliceReadDelegate<TRow>(binding.scoped, options.model, options.delegateOverride);
      const safeFilter: Record<string, unknown> = {};
      let rawQ: unknown;
      let rawSortBy: unknown;
      let rawSortDir: unknown;
      let rawLimit: unknown;
      let rawOffset: unknown;
      if (filter && isRecord(filter)) {
        for (const [key, value] of Object.entries(filter)) {
          if (key === "tenantId" || value === undefined) continue;
          if (key === "q") { rawQ = value; continue; }
          if (key === "sortBy") { rawSortBy = value; continue; }
          if (key === "sortDir") { rawSortDir = value; continue; }
          if (key === "limit") { rawLimit = value; continue; }
          if (key === "offset") { rawOffset = value; continue; }
          safeFilter[key] = value;
        }
      }
      const where: Record<string, unknown> = tenantScoped
        ? { ...safeFilter, tenantId: binding.principal.tenantId }
        : { ...safeFilter };
      if (typeof rawQ === "string" && rawQ.trim() && options.searchFields && options.searchFields.length > 0) {
        const needle = rawQ.trim();
        where["OR"] = options.searchFields.map((col) => ({
          [col]: { contains: needle, mode: "insensitive" },
        }));
      }
      let orderBy: Record<string, "asc" | "desc"> | undefined;
      if (
        typeof rawSortBy === "string"
        && /^[A-Za-z_][A-Za-z0-9_]*$/.test(rawSortBy)
        && (!options.sortableFields || options.sortableFields.includes(rawSortBy))
      ) {
        orderBy = { [rawSortBy]: rawSortDir === "desc" ? "desc" : "asc" };
      }
      const parseBoundInt = (raw: unknown): number | undefined => {
        if (typeof raw === "number" && Number.isInteger(raw)) return raw;
        if (typeof raw === "string" && /^-?[0-9]+$/.test(raw.trim())) {
          const n = Number.parseInt(raw.trim(), 10);
          return Number.isSafeInteger(n) ? n : undefined;
        }
        return undefined;
      };
      const parsedLimit = parseBoundInt(rawLimit);
      const parsedOffset = parseBoundInt(rawOffset);
      const take = parsedLimit !== undefined ? Math.min(Math.max(parsedLimit, 1), 200) : undefined;
      const skip = parsedOffset !== undefined ? Math.max(parsedOffset, 0) : undefined;
      return delegate.findMany({
        where,
        ...(orderBy !== undefined ? { orderBy } : {}),
        ...(take !== undefined ? { take } : {}),
        ...(skip !== undefined ? { skip } : {}),
      });
    },

    async detail(context: unknown, id: string): Promise<TRow | null> {
      const binding = await options.bind(context);
      const delegate = resolveSliceReadDelegate<TRow>(binding.scoped, options.model, options.delegateOverride);
      return delegate.findFirst({
        where: tenantScoped ? { tenantId: binding.principal.tenantId, [idField]: id } : { [idField]: id },
      });
    },

    create(
      context: unknown,
      idempotencyKey: string,
      input: TCreateInput,
    ): Promise<ModelSliceConfirmedReceipt<TDecision>> {
      return runCommand(options.commands?.create, context, idempotencyKey, input);
    },

    update(
      context: unknown,
      idempotencyKey: string,
      input: TUpdateInput,
    ): Promise<ModelSliceConfirmedReceipt<TDecision>> {
      return runCommand(options.commands?.update, context, idempotencyKey, input);
    },

    remove(
      context: unknown,
      idempotencyKey: string,
      input: TDeleteInput,
    ): Promise<ModelSliceConfirmedReceipt<TDecision>> {
      return runCommand(options.commands?.remove, context, idempotencyKey, input);
    },

    approve(
      context: unknown,
      idempotencyKey: string,
      input: TApproveInput,
    ): Promise<ModelSliceConfirmedReceipt<TDecision>> {
      return runCommand(options.commands?.approve, context, idempotencyKey, input);
    },
  };
}

export type MembersSliceRole = "member" | "admin" | "owner";
export type MembersSliceStatus = "invited" | "active" | "revoked";

export interface MembersSliceRow {
  readonly id: string;
  readonly tenantId: string;
  readonly email: string;
  readonly role: MembersSliceRole;
  readonly status: MembersSliceStatus;
  readonly permissions: string[];
}

export interface MembersSliceStoreTx {
  upsertMember(
    tenantId: string,
    actorId: string,
    input: { readonly email: string; readonly role: MembersSliceRole; readonly permissions: readonly string[] },
  ): Promise<MembersSliceRow>;
  updateRole(
    tenantId: string,
    actorId: string,
    input: { readonly id: string; readonly role: MembersSliceRole; readonly permissions: readonly string[] },
  ): Promise<MembersSliceRow | null>;
  revokeMember(
    tenantId: string,
    actorId: string,
    input: { readonly id: string },
  ): Promise<MembersSliceRow | null>;
}

export type MembersSliceCommandConstructor<
  TInput = unknown,
  TDecision = unknown,
  TPrincipal extends ModelHostPrincipal = ModelHostPrincipal,
> = ModelSliceCommandConstructor<TInput, TDecision, TPrincipal>;

export interface MembersSlicePortOptions<
  TInviteInput = unknown,
  TUpdateRoleInput = unknown,
  TRevokeInput = unknown,
  TDecision = unknown,
  TPrincipal extends ModelHostPrincipal = ModelHostPrincipal,
> {
  readonly bind: (context: unknown) => Promise<ModelHostContextBinding<TPrincipal>>;
  readonly model?: string;
  readonly commands?: {
    readonly invite?: MembersSliceCommandConstructor<TInviteInput, TDecision, TPrincipal>;
    readonly updateRole?: MembersSliceCommandConstructor<TUpdateRoleInput, TDecision, TPrincipal>;
    readonly revoke?: MembersSliceCommandConstructor<TRevokeInput, TDecision, TPrincipal>;
  };
  readonly delegateOverride?: ModelSliceReadDelegate<unknown>;
}

export interface MembersSlicePort<
  TInviteInput = unknown,
  TUpdateRoleInput = unknown,
  TRevokeInput = unknown,
  TDecision = unknown,
> {
  list(context: unknown): Promise<MembersSliceRow[]>;
  invite(context: unknown, idempotencyKey: string, input: TInviteInput): Promise<ModelSliceConfirmedReceipt<TDecision>>;
  updateRole(context: unknown, idempotencyKey: string, input: TUpdateRoleInput): Promise<ModelSliceConfirmedReceipt<TDecision>>;
  revoke(context: unknown, idempotencyKey: string, input: TRevokeInput): Promise<ModelSliceConfirmedReceipt<TDecision>>;
}

function normalizeMemberRole(value: unknown): MembersSliceRole {
  return value === "admin" || value === "owner" ? value : "member";
}

function normalizeMemberStatus(value: unknown): MembersSliceStatus {
  return value === "active" || value === "revoked" ? value : "invited";
}

function normalizeMemberRow(raw: unknown): MembersSliceRow {
  if (!isRecord(raw)) {
    throw new CommandError("COMMAND_UNAVAILABLE");
  }
  const id = typeof raw["id"] === "string" ? raw["id"] : "";
  const tenantId = typeof raw["tenantId"] === "string"
    ? raw["tenantId"]
    : (typeof raw["tenant_id"] === "string" ? raw["tenant_id"] : "");
  const email = typeof raw["email"] === "string" ? raw["email"] : "";
  const rawPerms = raw["permissions"];
  const permissions = Array.isArray(rawPerms)
    ? rawPerms.filter((item): item is string => typeof item === "string")
    : [];
  if (!id || !tenantId || !email) {
    throw new CommandError("COMMAND_UNAVAILABLE");
  }
  return {
    id,
    tenantId,
    email,
    role: normalizeMemberRole(raw["role"]),
    status: normalizeMemberStatus(raw["status"]),
    permissions,
  };
}

interface TxModelDelegateLike {
  findFirst(args?: { readonly where?: Record<string, unknown> }): Promise<unknown>;
  createMany(args: { readonly data: readonly Record<string, unknown>[] }): Promise<{ readonly count: number }>;
  updateMany(args: { readonly where?: Record<string, unknown>; readonly data: Record<string, unknown> }): Promise<{ readonly count: number }>;
}

function resolveTxMemberDelegate(scopedTx: unknown, modelKey: string): TxModelDelegateLike {
  const db = isRecord(scopedTx) && isRecord(scopedTx["db"]) ? scopedTx["db"] : undefined;
  const delegate = db && Object.hasOwn(db, modelKey) ? db[modelKey] : undefined;
  if (
    !isRecord(delegate)
    || typeof delegate["findFirst"] !== "function"
    || typeof delegate["createMany"] !== "function"
    || typeof delegate["updateMany"] !== "function"
  ) {
    throw new CommandError("COMMAND_UNAVAILABLE");
  }
  return delegate as unknown as TxModelDelegateLike;
}

/**
 * Binds generated `MembersModule` (`MEMBERS_PORT`) onto `tenant_memberships` reads
 * and durable transactional command writes without manual host adapters.
 */
export function createMembersSlicePort<
  TInviteInput = unknown,
  TUpdateRoleInput = unknown,
  TRevokeInput = unknown,
  TDecision = unknown,
  TPrincipal extends ModelHostPrincipal = ModelHostPrincipal,
>(
  options: MembersSlicePortOptions<TInviteInput, TUpdateRoleInput, TRevokeInput, TDecision, TPrincipal>,
): MembersSlicePort<TInviteInput, TUpdateRoleInput, TRevokeInput, TDecision> {
  const modelKey = options.model ?? "tenantMembership";

  const createMembershipStore = (
    binding: ModelHostContextBinding<TPrincipal>,
  ): CommandStore<MembersSliceStoreTx> => ({
    async transaction<T>(run: (session: CommandStoreSession<MembersSliceStoreTx>) => Promise<T>): Promise<T> {
      const baseStore = binding.scoped.commandStore as CommandStore<unknown>;
      if (!isRecord(baseStore) || typeof baseStore.transaction !== "function") {
        throw new CommandError("COMMAND_UNAVAILABLE");
      }
      return baseStore.transaction(async (baseSession) => {
        const delegate = resolveTxMemberDelegate(baseSession.transaction, modelKey);
        const tx: MembersSliceStoreTx = {
          async upsertMember(tenantId, _actorId, input) {
            const existingRaw = await delegate.findFirst({
              where: { tenantId, email: input.email },
            });
            const permissions = [...input.permissions];
            if (existingRaw) {
              const existing = normalizeMemberRow(existingRaw);
              const nextStatus: MembersSliceStatus = existing.status === "revoked" ? "invited" : existing.status;
              await delegate.updateMany({
                where: { tenantId, id: existing.id },
                data: {
                  role: input.role,
                  permissions,
                  status: nextStatus,
                },
              });
              return {
                id: existing.id,
                tenantId,
                email: existing.email,
                role: input.role,
                status: nextStatus,
                permissions,
              };
            }
            const id = crypto.randomUUID();
            await delegate.createMany({
              data: [
                {
                  id,
                  tenantId,
                  email: input.email,
                  role: input.role,
                  status: "invited",
                  permissions,
                },
              ],
            });
            return {
              id,
              tenantId,
              email: input.email,
              role: input.role,
              status: "invited",
              permissions,
            };
          },
          async updateRole(tenantId, _actorId, input) {
            const existingRaw = await delegate.findFirst({
              where: { tenantId, id: input.id },
            });
            if (!existingRaw) return null;
            const existing = normalizeMemberRow(existingRaw);
            const permissions = [...input.permissions];
            const res = await delegate.updateMany({
              where: { tenantId, id: existing.id },
              data: {
                role: input.role,
                permissions,
                status: "active",
              },
            });
            if (res.count !== 1) return null;
            return {
              id: existing.id,
              tenantId,
              email: existing.email,
              role: input.role,
              status: "active",
              permissions,
            };
          },
          async revokeMember(tenantId, _actorId, input) {
            const existingRaw = await delegate.findFirst({
              where: { tenantId, id: input.id },
            });
            if (!existingRaw) return null;
            const existing = normalizeMemberRow(existingRaw);
            const res = await delegate.updateMany({
              where: { tenantId, id: existing.id },
              data: { status: "revoked" },
            });
            if (res.count !== 1) return null;
            return {
              id: existing.id,
              tenantId,
              email: existing.email,
              role: existing.role,
              status: "revoked",
              permissions: existing.permissions,
            };
          },
        };

        return run({
          transaction: tx,
          lock: (ref) => baseSession.lock(ref),
          read: (ref) => baseSession.read(ref),
          insert: (record) => baseSession.insert(record),
          confirm: (ref, result) => baseSession.confirm(ref, result),
          markUnknown: (ref) => baseSession.markUnknown(ref),
          ...(baseSession.reject ? { reject: (ref: OperationReference) => baseSession.reject!(ref) } : {}),
          audit: (ref, event, details) => baseSession.audit(ref, event, details),
          completeAudit: (ref) => baseSession.completeAudit(ref),
        });
      });
    },
  });

  const runMemberCommand = async <TInput>(
    Ctor: MembersSliceCommandConstructor<TInput, TDecision, TPrincipal> | undefined,
    context: unknown,
    idempotencyKey: string,
    input: TInput,
  ): Promise<ModelSliceConfirmedReceipt<TDecision>> => {
    if (!Ctor) throw new CommandError("COMMAND_UNAVAILABLE");
    const binding = await options.bind(context);
    const store = createMembershipStore(binding);
    const cmd = new Ctor(store as never, binding.principal);
    const receipt = await cmd.execute(binding.identity, idempotencyKey, input, binding.signal);
    return assertConfirmedReceipt(receipt);
  };

  return {
    async list(context: unknown): Promise<MembersSliceRow[]> {
      const binding = await options.bind(context);
      const delegate = resolveSliceReadDelegate<unknown>(binding.scoped, modelKey, options.delegateOverride);
      const rows = await delegate.findMany({
        where: { tenantId: binding.principal.tenantId },
      });
      return rows.map(normalizeMemberRow);
    },

    invite(
      context: unknown,
      idempotencyKey: string,
      input: TInviteInput,
    ): Promise<ModelSliceConfirmedReceipt<TDecision>> {
      return runMemberCommand(options.commands?.invite, context, idempotencyKey, input);
    },

    updateRole(
      context: unknown,
      idempotencyKey: string,
      input: TUpdateRoleInput,
    ): Promise<ModelSliceConfirmedReceipt<TDecision>> {
      return runMemberCommand(options.commands?.updateRole, context, idempotencyKey, input);
    },

    revoke(
      context: unknown,
      idempotencyKey: string,
      input: TRevokeInput,
    ): Promise<ModelSliceConfirmedReceipt<TDecision>> {
      return runMemberCommand(options.commands?.revoke, context, idempotencyKey, input);
    },
  };
}

export type JobSliceStatus =
  | "queued"
  | "running"
  | "retrying"
  | "completed"
  | "failed"
  | "dead_letter"
  | "cancelled";

export interface JobSliceRunRow {
  readonly id: string;
  readonly tenantId: string;
  readonly jobName: string;
  readonly status: JobSliceStatus;
  readonly progress: number;
  readonly payload: Record<string, unknown>;
  readonly result: Record<string, unknown> | null;
  readonly errorMessage: string | null;
  readonly attempts: number;
  readonly maxAttempts: number;
  readonly nextRunAt: string | null;
  readonly pgmqMsgId: string | null;
  readonly logs: readonly string[];
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface JobSliceStoreTx {
  enqueueRun(
    tenantId: string,
    actorId: string,
    input: {
      readonly jobName: string;
      readonly payload: Record<string, unknown>;
      readonly maxAttempts?: number;
      readonly pgmqMsgId?: string | null;
    },
  ): Promise<JobSliceRunRow>;
  advanceRun(
    tenantId: string,
    actorId: string,
    input: {
      readonly id: string;
      readonly status: JobSliceStatus;
      readonly progress: number;
      readonly result?: Record<string, unknown> | null;
      readonly errorMessage?: string | null;
      readonly logEntry?: string;
      readonly retryable?: boolean;
      readonly baseBackoffMs?: number;
    },
  ): Promise<JobSliceRunRow | null>;
  cancelRun(
    tenantId: string,
    actorId: string,
    input: { readonly id: string },
  ): Promise<JobSliceRunRow | null>;
  replayRun?(
    tenantId: string,
    actorId: string,
    input: { readonly id: string },
  ): Promise<JobSliceRunRow | null>;
}

export type JobSliceCommandConstructor<
  TInput = unknown,
  TDecision = unknown,
  TPrincipal extends ModelHostPrincipal = ModelHostPrincipal,
> = ModelSliceCommandConstructor<TInput, TDecision, TPrincipal>;

export interface JobSlicePortOptions<
  TEnqueueInput = unknown,
  TAdvanceInput = unknown,
  TCancelInput = unknown,
  TDecision = unknown,
  TPrincipal extends ModelHostPrincipal = ModelHostPrincipal,
  TReplayInput = { readonly id: string },
> {
  readonly bind: (context: unknown) => Promise<ModelHostContextBinding<TPrincipal>>;
  readonly model?: string;
  readonly jobName?: string;
  readonly queueName?: string;
  readonly onEnqueuePgmq?: (input: {
    readonly queueName: string;
    readonly payload: Record<string, unknown>;
    readonly idempotencyKey: string;
  }) => Promise<string | null>;
  readonly commands?: {
    readonly enqueue?: JobSliceCommandConstructor<TEnqueueInput, TDecision, TPrincipal>;
    readonly advance?: JobSliceCommandConstructor<TAdvanceInput, TDecision, TPrincipal>;
    readonly cancel?: JobSliceCommandConstructor<TCancelInput, TDecision, TPrincipal>;
    readonly replay?: JobSliceCommandConstructor<TReplayInput, TDecision, TPrincipal>;
  };
  readonly delegateOverride?: ModelSliceReadDelegate<unknown>;
}

export interface JobSliceProcessDueResult {
  readonly processed: number;
  readonly completed: number;
  readonly retrying: number;
  readonly deadLettered: number;
}

export interface JobSlicePort<
  TEnqueueInput = unknown,
  TAdvanceInput = unknown,
  TCancelInput = unknown,
  TDecision = unknown,
  TReplayInput = { readonly id: string },
> {
  listRuns(context: unknown, jobName?: string): Promise<JobSliceRunRow[]>;
  enqueue(context: unknown, idempotencyKey: string, input: TEnqueueInput): Promise<ModelSliceConfirmedReceipt<TDecision>>;
  advance(context: unknown, idempotencyKey: string, input: TAdvanceInput): Promise<ModelSliceConfirmedReceipt<TDecision>>;
  cancel(context: unknown, idempotencyKey: string, input: TCancelInput): Promise<ModelSliceConfirmedReceipt<TDecision>>;
  replay(context: unknown, idempotencyKey: string, input: TReplayInput): Promise<ModelSliceConfirmedReceipt<TDecision>>;
  processDueRuns(
    context: unknown,
    executor: (run: JobSliceRunRow) => Promise<Record<string, unknown>>,
    options?: { readonly now?: Date; readonly limit?: number; readonly baseBackoffMs?: number },
  ): Promise<JobSliceProcessDueResult>;
}

export interface JobWorkerLoopHandle {
  stop(): void;
  tick(): Promise<number>;
}

/**
 * Computes capped exponential retry backoff delay in milliseconds.
 */
export function computeJobBackoffMs(attempts: number, baseDelayMs = 1_000, maxDelayMs = 60_000): number {
  const safeAttempt = Math.max(1, Math.trunc(attempts));
  const safeBase = Math.max(10, Math.trunc(baseDelayMs));
  const safeMax = Math.max(safeBase, Math.trunc(maxDelayMs));
  return Math.min(safeMax, Math.trunc(safeBase * (2 ** (safeAttempt - 1))));
}

/**
 * Starts a bounded non-overlapping background worker polling loop for job slices.
 */
export function startJobSliceWorkerLoop(options: {
  readonly intervalMs: number;
  readonly runOnce: () => Promise<number>;
  readonly onError?: (err: unknown) => void;
}): JobWorkerLoopHandle {
  const safeInterval = Math.max(50, Math.trunc(options.intervalMs));
  let inFlight = false;
  let stopped = false;

  const tick = async (): Promise<number> => {
    if (stopped || inFlight) return 0;
    inFlight = true;
    try {
      return await options.runOnce();
    } catch (err) {
      options.onError?.(err);
      return 0;
    } finally {
      inFlight = false;
    }
  };

  const timer = setInterval(() => {
    void tick();
  }, safeInterval);

  return {
    stop() {
      stopped = true;
      clearInterval(timer);
    },
    tick,
  };
}

function normalizeJobSliceStatus(value: unknown): JobSliceStatus {
  return value === "running"
    || value === "retrying"
    || value === "completed"
    || value === "failed"
    || value === "dead_letter"
    || value === "cancelled"
    ? value
    : "queued";
}

function normalizeStringLogs(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value.filter((item): item is string => typeof item === "string");
  }
  if (typeof value === "string" && value.trim()) {
    try {
      const parsed = JSON.parse(value) as unknown;
      if (Array.isArray(parsed)) {
        return parsed.filter((item): item is string => typeof item === "string");
      }
    } catch {
      return [value];
    }
  }
  return [];
}

function normalizeJsonObject(value: unknown): Record<string, unknown> {
  if (isRecord(value)) return { ...value };
  if (typeof value === "string" && value.trim()) {
    try {
      const parsed = JSON.parse(value) as unknown;
      if (isRecord(parsed)) return { ...parsed };
    } catch {
      return { raw: value };
    }
  }
  return {};
}

function normalizeNullableJsonObject(value: unknown): Record<string, unknown> | null {
  if (value === null || value === undefined) return null;
  if (isRecord(value)) return { ...value };
  if (typeof value === "string" && value.trim()) {
    try {
      const parsed = JSON.parse(value) as unknown;
      if (isRecord(parsed)) return { ...parsed };
    } catch {
      return { raw: value };
    }
  }
  return null;
}

function normalizeJobRunRow(raw: unknown): JobSliceRunRow {
  if (!isRecord(raw)) {
    throw new CommandError("COMMAND_UNAVAILABLE");
  }
  const id = typeof raw["id"] === "string" ? raw["id"] : "";
  const tenantId = typeof raw["tenantId"] === "string"
    ? raw["tenantId"]
    : (typeof raw["tenant_id"] === "string" ? raw["tenant_id"] : "");
  const jobName = typeof raw["jobName"] === "string"
    ? raw["jobName"]
    : (typeof raw["job_name"] === "string" ? raw["job_name"] : "");
  if (!id || !tenantId || !jobName) {
    throw new CommandError("COMMAND_UNAVAILABLE");
  }
  const progressRaw = typeof raw["progress"] === "number" ? raw["progress"] : 0;
  const attemptsRaw = typeof raw["attempts"] === "number" ? raw["attempts"] : 0;
  const maxAttemptsRaw = raw["maxAttempts"] ?? raw["max_attempts"];
  const maxAttempts = typeof maxAttemptsRaw === "number" && Number.isFinite(maxAttemptsRaw)
    ? Math.max(1, Math.trunc(maxAttemptsRaw))
    : 3;
  const errorRaw = raw["errorMessage"] ?? raw["error_message"];
  const nextRunRaw = raw["nextRunAt"] ?? raw["next_run_at"];
  const pgmqRaw = raw["pgmqMsgId"] ?? raw["pgmq_msg_id"];
  const createdRaw = raw["createdAt"] ?? raw["created_at"];
  const updatedRaw = raw["updatedAt"] ?? raw["updated_at"];
  const nowIso = new Date().toISOString();
  return {
    id,
    tenantId,
    jobName,
    status: normalizeJobSliceStatus(raw["status"]),
    progress: Math.min(100, Math.max(0, Math.trunc(progressRaw))),
    payload: normalizeJsonObject(raw["payload"]),
    result: normalizeNullableJsonObject(raw["result"]),
    errorMessage: typeof errorRaw === "string" ? errorRaw : null,
    attempts: Math.max(0, Math.trunc(attemptsRaw)),
    maxAttempts,
    nextRunAt: typeof nextRunRaw === "string" ? nextRunRaw : null,
    pgmqMsgId: typeof pgmqRaw === "string" ? pgmqRaw : null,
    logs: normalizeStringLogs(raw["logs"]),
    createdAt: typeof createdRaw === "string" ? createdRaw : nowIso,
    updatedAt: typeof updatedRaw === "string" ? updatedRaw : nowIso,
  };
}

/**
 * Binds a generated background job slice module (`JobModule`) onto `public.background_job_runs`
 * reads and durable transactional lifecycle commands (`enqueue`, `advance`, `cancel`, `replay`),
 * plus exponential backoff retries, DLQ semantics, optional `pgmq` dispatch hook, and `processDueRuns`.
 */
export function createJobSlicePort<
  TEnqueueInput = unknown,
  TAdvanceInput = unknown,
  TCancelInput = unknown,
  TDecision = unknown,
  TPrincipal extends ModelHostPrincipal = ModelHostPrincipal,
  TReplayInput = { readonly id: string },
>(
  options: JobSlicePortOptions<TEnqueueInput, TAdvanceInput, TCancelInput, TDecision, TPrincipal, TReplayInput>,
): JobSlicePort<TEnqueueInput, TAdvanceInput, TCancelInput, TDecision, TReplayInput> {
  const modelKey = options.model ?? "backgroundJobRun";

  const createJobStore = (
    binding: ModelHostContextBinding<TPrincipal>,
  ): CommandStore<JobSliceStoreTx> => ({
    async transaction<T>(run: (session: CommandStoreSession<JobSliceStoreTx>) => Promise<T>): Promise<T> {
      const baseStore = binding.scoped.commandStore as CommandStore<unknown>;
      if (!isRecord(baseStore) || typeof baseStore.transaction !== "function") {
        throw new CommandError("COMMAND_UNAVAILABLE");
      }
      return baseStore.transaction(async (baseSession) => {
        const delegate = resolveTxMemberDelegate(baseSession.transaction, modelKey);
        const tx: JobSliceStoreTx = {
          async enqueueRun(tenantId, _actorId, input) {
            const id = crypto.randomUUID();
            const resolvedJobName = input.jobName || options.jobName || "default.worker";
            const maxAttempts = Math.min(20, Math.max(1, Math.trunc(input.maxAttempts ?? 3)));
            const pgmqMsgId = typeof input.pgmqMsgId === "string" && input.pgmqMsgId.trim() ? input.pgmqMsgId.trim() : null;
            const nowIso = new Date().toISOString();
            const logs = [pgmqMsgId ? `enqueued (pgmq:${pgmqMsgId})` : "enqueued"];
            await delegate.createMany({
              data: [
                {
                  id,
                  tenantId,
                  jobName: resolvedJobName,
                  status: "queued",
                  progress: 0,
                  payload: input.payload,
                  result: null,
                  errorMessage: null,
                  attempts: 0,
                  maxAttempts,
                  nextRunAt: null,
                  pgmqMsgId,
                  logs,
                },
              ],
            });
            return {
              id,
              tenantId,
              jobName: resolvedJobName,
              status: "queued",
              progress: 0,
              payload: { ...input.payload },
              result: null,
              errorMessage: null,
              attempts: 0,
              maxAttempts,
              nextRunAt: null,
              pgmqMsgId,
              logs,
              createdAt: nowIso,
              updatedAt: nowIso,
            };
          },
          async advanceRun(tenantId, _actorId, input) {
            const existingRaw = await delegate.findFirst({
              where: { tenantId, id: input.id },
            });
            if (!existingRaw) return null;
            const existing = normalizeJobRunRow(existingRaw);
            const nowMs = Date.now();
            const nowIso = new Date(nowMs).toISOString();
            const requestedStatus = normalizeJobSliceStatus(input.status);
            const nextProgress = Math.min(100, Math.max(0, Math.trunc(input.progress)));
            const nextResult = input.result !== undefined ? input.result : existing.result;
            const nextError = input.errorMessage !== undefined ? input.errorMessage : existing.errorMessage;

            let nextStatus: JobSliceStatus = requestedStatus;
            let nextAttempts = existing.attempts;
            let nextRunAt: string | null = null;

            if (requestedStatus === "failed" || requestedStatus === "dead_letter") {
              nextAttempts = existing.attempts + 1;
              if (requestedStatus === "failed" && input.retryable !== false && nextAttempts < existing.maxAttempts) {
                nextStatus = "retrying";
                const delayMs = computeJobBackoffMs(nextAttempts, input.baseBackoffMs);
                nextRunAt = new Date(nowMs + delayMs).toISOString();
              } else {
                nextStatus = "dead_letter";
                nextRunAt = null;
              }
            } else if (requestedStatus === "completed") {
              nextAttempts = Math.max(1, existing.attempts + (existing.status === "running" ? 0 : 1));
            }

            const defaultLog = nextStatus === "retrying"
              ? `retrying (${nextAttempts}/${existing.maxAttempts}): ${nextError ?? "error"}`
              : nextStatus === "dead_letter"
                ? `dead_letter (${nextAttempts}/${existing.maxAttempts}): ${nextError ?? "max attempts exceeded"}`
                : `${nextStatus} (${nextProgress}%)`;
            const logLine = input.logEntry?.trim() || defaultLog;
            const nextLogs = [...existing.logs, logLine].slice(-50);

            const res = await delegate.updateMany({
              where: { tenantId, id: existing.id },
              data: {
                status: nextStatus,
                progress: nextProgress,
                result: nextResult,
                errorMessage: nextError,
                attempts: nextAttempts,
                nextRunAt,
                logs: nextLogs,
                updatedAt: nowIso,
              },
            });
            if (res.count !== 1) return null;
            return {
              id: existing.id,
              tenantId,
              jobName: existing.jobName,
              status: nextStatus,
              progress: nextProgress,
              payload: existing.payload,
              result: nextResult ?? null,
              errorMessage: nextError ?? null,
              attempts: nextAttempts,
              maxAttempts: existing.maxAttempts,
              nextRunAt,
              pgmqMsgId: existing.pgmqMsgId,
              logs: nextLogs,
              createdAt: existing.createdAt,
              updatedAt: nowIso,
            };
          },
          async cancelRun(tenantId, _actorId, input) {
            const existingRaw = await delegate.findFirst({
              where: { tenantId, id: input.id },
            });
            if (!existingRaw) return null;
            const existing = normalizeJobRunRow(existingRaw);
            if (existing.status === "completed" || existing.status === "dead_letter" || existing.status === "cancelled") {
              return null;
            }
            const nowIso = new Date().toISOString();
            const nextLogs = [...existing.logs, "cancelled"].slice(-50);
            const res = await delegate.updateMany({
              where: { tenantId, id: existing.id },
              data: { status: "cancelled", nextRunAt: null, logs: nextLogs, updatedAt: nowIso },
            });
            if (res.count !== 1) return null;
            return {
              ...existing,
              status: "cancelled",
              nextRunAt: null,
              logs: nextLogs,
              updatedAt: nowIso,
            };
          },
          async replayRun(tenantId, _actorId, input) {
            const existingRaw = await delegate.findFirst({
              where: { tenantId, id: input.id },
            });
            if (!existingRaw) return null;
            const existing = normalizeJobRunRow(existingRaw);
            if (existing.status !== "failed" && existing.status !== "dead_letter") {
              return null;
            }
            const nowIso = new Date().toISOString();
            const nextLogs = [...existing.logs, "replayed from dlq"].slice(-50);
            const res = await delegate.updateMany({
              where: { tenantId, id: existing.id },
              data: {
                status: "queued",
                progress: 0,
                attempts: 0,
                errorMessage: null,
                nextRunAt: null,
                logs: nextLogs,
                updatedAt: nowIso,
              },
            });
            if (res.count !== 1) return null;
            return {
              ...existing,
              status: "queued",
              progress: 0,
              attempts: 0,
              errorMessage: null,
              nextRunAt: null,
              logs: nextLogs,
              updatedAt: nowIso,
            };
          },
        };

        return run({
          transaction: tx,
          lock: (ref) => baseSession.lock(ref),
          read: (ref) => baseSession.read(ref),
          insert: (record) => baseSession.insert(record),
          confirm: (ref, result) => baseSession.confirm(ref, result),
          markUnknown: (ref) => baseSession.markUnknown(ref),
          ...(baseSession.reject ? { reject: (ref: OperationReference) => baseSession.reject!(ref) } : {}),
          audit: (ref, event, details) => baseSession.audit(ref, event, details),
          completeAudit: (ref) => baseSession.completeAudit(ref),
        });
      });
    },
  });

  const runJobCommand = async <TInput>(
    Ctor: JobSliceCommandConstructor<TInput, TDecision, TPrincipal> | undefined,
    context: unknown,
    idempotencyKey: string,
    input: TInput,
  ): Promise<ModelSliceConfirmedReceipt<TDecision>> => {
    if (!Ctor) throw new CommandError("COMMAND_UNAVAILABLE");
    const binding = await options.bind(context);
    const store = createJobStore(binding);
    const cmd = new Ctor(store as never, binding.principal);
    const receipt = await cmd.execute(binding.identity, idempotencyKey, input, binding.signal);
    return assertConfirmedReceipt(receipt);
  };

  const listRuns = async (context: unknown, jobName?: string): Promise<JobSliceRunRow[]> => {
    const binding = await options.bind(context);
    const delegate = resolveSliceReadDelegate<unknown>(binding.scoped, modelKey, options.delegateOverride);
    const filterJob = jobName?.trim() || options.jobName;
    const rows = await delegate.findMany({
      where: {
        tenantId: binding.principal.tenantId,
        ...(filterJob ? { jobName: filterJob } : {}),
      },
    });
    return rows.map(normalizeJobRunRow).reverse();
  };

  return {
    listRuns,

    async enqueue(
      context: unknown,
      idempotencyKey: string,
      input: TEnqueueInput,
    ): Promise<ModelSliceConfirmedReceipt<TDecision>> {
      let preparedInput = input;
      if (options.onEnqueuePgmq && isRecord(input) && input["pgmqMsgId"] === undefined) {
        const msgId = await options.onEnqueuePgmq({
          queueName: options.queueName ?? "supacloud_jobs",
          payload: isRecord(input["payload"]) ? input["payload"] : {},
          idempotencyKey,
        });
        if (msgId) {
          preparedInput = { ...input, pgmqMsgId: msgId } as TEnqueueInput;
        }
      }
      return runJobCommand(options.commands?.enqueue, context, idempotencyKey, preparedInput);
    },

    advance(
      context: unknown,
      idempotencyKey: string,
      input: TAdvanceInput,
    ): Promise<ModelSliceConfirmedReceipt<TDecision>> {
      return runJobCommand(options.commands?.advance, context, idempotencyKey, input);
    },

    cancel(
      context: unknown,
      idempotencyKey: string,
      input: TCancelInput,
    ): Promise<ModelSliceConfirmedReceipt<TDecision>> {
      return runJobCommand(options.commands?.cancel, context, idempotencyKey, input);
    },

    replay(
      context: unknown,
      idempotencyKey: string,
      input: TReplayInput,
    ): Promise<ModelSliceConfirmedReceipt<TDecision>> {
      return runJobCommand(options.commands?.replay, context, idempotencyKey, input);
    },

    async processDueRuns(
      context: unknown,
      executor: (run: JobSliceRunRow) => Promise<Record<string, unknown>>,
      processOpts?: { readonly now?: Date; readonly limit?: number; readonly baseBackoffMs?: number },
    ): Promise<JobSliceProcessDueResult> {
      const nowMs = (processOpts?.now ?? new Date()).getTime();
      const limit = Math.max(1, Math.min(100, Math.trunc(processOpts?.limit ?? 10)));
      const allRuns = await listRuns(context);
      const due = allRuns
        .filter((run) => {
          if (run.status !== "queued" && run.status !== "retrying") return false;
          if (!run.nextRunAt) return true;
          const nextMs = Date.parse(run.nextRunAt);
          return !Number.isFinite(nextMs) || nextMs <= nowMs;
        })
        .slice(0, limit);

      let completed = 0;
      let retrying = 0;
      let deadLettered = 0;

      for (const run of due) {
        try {
          const result = await executor(run);
          await runJobCommand(
            options.commands?.advance,
            context,
            `due:${run.id}:ok:${run.attempts}`,
            {
              id: run.id,
              status: "completed",
              progress: 100,
              result,
              errorMessage: null,
            } as unknown as TAdvanceInput,
          );
          completed += 1;
        } catch (err) {
          const errorMessage = err instanceof Error ? err.message : String(err);
          const nextAttempts = run.attempts + 1;
          const willRetry = nextAttempts < run.maxAttempts;
          await runJobCommand(
            options.commands?.advance,
            context,
            `due:${run.id}:fail:${run.attempts}`,
            {
              id: run.id,
              status: "failed",
              progress: 0,
              errorMessage,
              retryable: true,
              ...(processOpts?.baseBackoffMs !== undefined ? { baseBackoffMs: processOpts.baseBackoffMs } : {}),
            } as unknown as TAdvanceInput,
          );
          if (willRetry) retrying += 1;
          else deadLettered += 1;
        }
      }

      return {
        processed: due.length,
        completed,
        retrying,
        deadLettered,
      };
    },
  };
}

export interface TxCommandSlicePortOptions<
  TInput = unknown,
  TDecision = unknown,
  TPrincipal extends ModelHostPrincipal = ModelHostPrincipal,
> {
  readonly bind: (context: unknown) => Promise<ModelHostContextBinding<TPrincipal>>;
  readonly command: ModelSliceCommandConstructor<TInput, TDecision, TPrincipal>;
}

export interface TxCommandSlicePort<TInput = unknown, TDecision = unknown> {
  execute(
    context: unknown,
    idempotencyKey: string,
    input: TInput,
  ): Promise<ModelSliceConfirmedReceipt<TDecision>>;
}

/**
 * Binds an atomic multi-model `ModelCommand` port generated by
 * `app generate --kind tx-command` onto `binding.scoped.commandStore`.
 */
export function createTxCommandPort<
  TInput = unknown,
  TDecision = unknown,
  TPrincipal extends ModelHostPrincipal = ModelHostPrincipal,
>(
  options: TxCommandSlicePortOptions<TInput, TDecision, TPrincipal>,
): TxCommandSlicePort<TInput, TDecision> {
  return {
    async execute(
      context: unknown,
      idempotencyKey: string,
      input: TInput,
    ): Promise<ModelSliceConfirmedReceipt<TDecision>> {
      const binding = await options.bind(context);
      const cmd = new options.command(binding.scoped.commandStore as never, binding.principal);
      const receipt = await cmd.execute(binding.identity, idempotencyKey, input, binding.signal);
      return assertConfirmedReceipt(receipt);
    },
  };
}
