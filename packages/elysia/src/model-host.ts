import { CommandError, type CommandIdentity, type DurableCommandReceipt } from "@supacloud/contracts";
import { ApplicationError, createApplication, type CommandGovernance, type CompiledModule, type ExecutionObserver } from "./index";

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
export async function createModelHost<
  TPrincipal extends ModelHostPrincipal = ModelHostPrincipal,
  TPorts = Record<string, unknown>,
  TWorkerInput = unknown,
  TWorkerResult = unknown,
>(options: ModelHostOptions<TPrincipal, TPorts, TWorkerInput, TWorkerResult>) {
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

  const app = createApplication({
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
    worker: async (claim: unknown, signal?: AbortSignal): Promise<TWorkerResult> => {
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

export interface LiteDevHostOptions {
  readonly name: string;
  readonly modules: CompiledModule[];
  readonly liteUrl: string;
  readonly anonKey: string;
  readonly deps?: Record<string, unknown>;
  readonly commandGovernance?: CommandGovernance;
  readonly onExecution?: ExecutionObserver;
  readonly verifyUser?: (request: Request) => Promise<ModelHostPrincipal | null>;
  readonly fetchImpl?: typeof fetch;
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
 * Local development host binding compiled application modules to a running
 * SupaCloud Lite loopback instance. Strictly refuses production/staging.
 */
export function createLiteDevHost(options: LiteDevHostOptions) {
  const appEnv = process.env["APP_ENV"] ?? "";
  const supacloudEnv = process.env["SUPACLOUD_ENV"] ?? "";
  if (appEnv === "production" || appEnv === "staging" || supacloudEnv === "production") {
    throw new Error("createLiteDevHost is restricted to local development and test environments");
  }
  const baseUrl = assertLoopbackLiteUrl(options.liteUrl);
  const fetchFn = options.fetchImpl ?? globalThis.fetch;

  const verifyViaLite = async (request: Request): Promise<ModelHostPrincipal | null> => {
    if (options.verifyUser) return options.verifyUser(request);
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
      permissions,
    });
  };

  return createApplication({
    name: options.name,
    modules: options.modules,
    deps: {
      ...(options.deps ?? {}),
      liteConfig: Object.freeze({ url: baseUrl.toString().replace(/\/+$/, ""), anonKey: options.anonKey }),
    },
    requestContext: async (request) => {
      const principal = await verifyViaLite(request);
      if (!principal) {
        throw new ApplicationError("Authentication required", { status: 401, code: "AUTHENTICATION_REQUIRED" });
      }
      return Object.freeze({
        requestId: crypto.randomUUID(),
        tenantId: principal.tenantId,
        actorId: principal.id,
        permissions: principal.permissions ?? [],
      });
    },
    ...(options.commandGovernance ? { commandGovernance: options.commandGovernance } : {}),
    ...(options.onExecution ? { onExecution: options.onExecution } : {}),
  });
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
> {
  readonly bind: (context: unknown) => Promise<ModelHostContextBinding<TPrincipal>>;
  readonly model: string;
  readonly idField?: string;
  readonly tenantScoped?: boolean;
  readonly commands?: {
    readonly create?: ModelSliceCommandConstructor<TCreateInput, TDecision, TPrincipal>;
    readonly approve?: ModelSliceCommandConstructor<TApproveInput, TDecision, TPrincipal>;
  };
  readonly delegateOverride?: ModelSliceReadDelegate<TRow>;
}

export interface ModelSlicePort<
  TRow = unknown,
  TCreateInput = unknown,
  TApproveInput = unknown,
  TDecision = unknown,
> {
  list(context: unknown): Promise<TRow[]>;
  detail(context: unknown, id: string): Promise<TRow | null>;
  create(
    context: unknown,
    idempotencyKey: string,
    input: TCreateInput,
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
  const delegate = models?.[modelKey];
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
>(
  options: ModelSlicePortOptions<TRow, TCreateInput, TApproveInput, TDecision, TPrincipal>,
): ModelSlicePort<TRow, TCreateInput, TApproveInput, TDecision> {
  const idField = options.idField ?? "id";
  const tenantScoped = options.tenantScoped ?? true;

  return {
    async list(context: unknown): Promise<TRow[]> {
      const binding = await options.bind(context);
      const delegate = resolveSliceReadDelegate<TRow>(binding.scoped, options.model, options.delegateOverride);
      return delegate.findMany({
        where: tenantScoped ? { tenantId: binding.principal.tenantId } : {},
      });
    },

    async detail(context: unknown, id: string): Promise<TRow | null> {
      const binding = await options.bind(context);
      const delegate = resolveSliceReadDelegate<TRow>(binding.scoped, options.model, options.delegateOverride);
      return delegate.findFirst({
        where: tenantScoped ? { tenantId: binding.principal.tenantId, [idField]: id } : { [idField]: id },
      });
    },

    async create(
      context: unknown,
      idempotencyKey: string,
      input: TCreateInput,
    ): Promise<ModelSliceConfirmedReceipt<TDecision>> {
      const Ctor = options.commands?.create;
      if (!Ctor) throw new CommandError("COMMAND_UNAVAILABLE");
      const binding = await options.bind(context);
      const cmd = new Ctor(binding.scoped.commandStore as never, binding.principal);
      const receipt = await cmd.execute(binding.identity, idempotencyKey, input, binding.signal);
      return assertConfirmedReceipt(receipt);
    },

    async approve(
      context: unknown,
      idempotencyKey: string,
      input: TApproveInput,
    ): Promise<ModelSliceConfirmedReceipt<TDecision>> {
      const Ctor = options.commands?.approve;
      if (!Ctor) throw new CommandError("COMMAND_UNAVAILABLE");
      const binding = await options.bind(context);
      const cmd = new Ctor(binding.scoped.commandStore as never, binding.principal);
      const receipt = await cmd.execute(binding.identity, idempotencyKey, input, binding.signal);
      return assertConfirmedReceipt(receipt);
    },
  };
}
