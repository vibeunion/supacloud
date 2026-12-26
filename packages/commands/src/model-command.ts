import type { Static, TSchema } from "typebox";
import type {
  CommandAuthorization,
  CommandIdentity,
  DurableCommandReceipt,
} from "@supacloud/contracts";
import { CommandError } from "@supacloud/contracts";
import { plaintextCommandInput, type CommandInputCodec } from "./context";
import type { CommandStore, OperationReference, StoredCommand } from "@supacloud/contracts";
import { createTypeBoxTransactionalCommand } from "./typebox";

export interface ModelCommandPrincipal {
  readonly id: string;
  readonly tenantId: string;
  readonly permissions?: readonly string[];
}

export interface ModelCommandTransactionLike<TDb = unknown> {
  readonly db: TDb;
  readonly lock?: (keys: readonly string[]) => Promise<void>;
}

export interface ModelCommandAspectContext {
  readonly kind: "command";
  readonly name: string;
  readonly input: unknown;
  readonly services?: Record<string, unknown>;
  readonly scope?: Record<string, unknown>;
}

export type ModelCommandAspect = (
  context: ModelCommandAspectContext,
  next: () => unknown | Promise<unknown>,
) => unknown | Promise<unknown>;

export interface ModelCommandExecutionContext<
  TDb = unknown,
  TPrincipal extends ModelCommandPrincipal = ModelCommandPrincipal,
> {
  readonly db: TDb;
  readonly principal: TPrincipal;
  readonly identity: CommandIdentity;
  readonly signal: AbortSignal;
  readonly lock: (keys: readonly string[]) => Promise<void>;
}

export interface ModelCommandExecutor<Input, Result> {
  readonly kind: "transactional";
  execute(
    identity: CommandIdentity,
    key: string,
    value: Input,
    signal?: AbortSignal,
  ): Promise<DurableCommandReceipt<Result>>;
  lookup(
    identity: CommandIdentity,
    key: string,
    value: Input,
  ): Promise<DurableCommandReceipt<Result> | null>;
  executeUnknown(
    identity: CommandIdentity,
    key: string,
    value: unknown,
    signal?: AbortSignal,
  ): Promise<DurableCommandReceipt<Result>>;
  lookupUnknown(
    identity: CommandIdentity,
    key: string,
    value: unknown,
  ): Promise<DurableCommandReceipt<Result> | null>;
  lookupByReference(
    identity: CommandIdentity,
    key: string,
  ): Promise<DurableCommandReceipt<Result> | null>;
}

const COMMAND_METADATA_KEY = "supacloud:command";

export interface DecoratedCommandMetadata {
  readonly name?: string;
  readonly audit?: string;
  readonly permission?: string;
}

function readDecoratedCommandMeta(target: object): DecoratedCommandMetadata | undefined {
  const raw = (target as Record<string, unknown>)[COMMAND_METADATA_KEY];
  if (!isRecord(raw)) return undefined;
  return {
    ...(typeof raw["name"] === "string" ? { name: raw["name"] } : {}),
    ...(typeof raw["audit"] === "string" ? { audit: raw["audit"] } : {}),
    ...(typeof raw["permission"] === "string" ? { permission: raw["permission"] } : {}),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object";
}

function extractModelTransaction<TDb>(
  rawTx: unknown,
  validateDb?: (db: unknown) => db is TDb,
): { db: TDb; lock: (keys: readonly string[]) => Promise<void> } {
  if (!isRecord(rawTx) || !isRecord(rawTx["db"])) {
    throw new TypeError("Invalid model command transaction");
  }
  const db = rawTx["db"];
  if (validateDb && !validateDb(db)) {
    throw new TypeError("Invalid model command database handle");
  }
  const rawLock = rawTx["lock"];
  const lock = typeof rawLock === "function"
    ? (keys: readonly string[]) => Promise.resolve(Reflect.apply(rawLock, rawTx, [keys]) as Promise<void>)
    : async () => {};
  return { db: db as TDb, lock };
}

function defaultAuthorize<TPrincipal extends ModelCommandPrincipal>(
  identity: CommandIdentity,
  principal: TPrincipal,
  permission?: string,
): CommandAuthorization {
  if (identity.actorId !== principal.id || identity.tenantId !== principal.tenantId) {
    return "deny";
  }
  if (permission !== undefined) {
    if (!Array.isArray(principal.permissions) || !principal.permissions.includes(permission)) {
      return "deny";
    }
  }
  return "allow";
}

/**
 * Base class for model-backed durable commands. Eliminates manual `rawTx`
 * structural guards, TypeBox codec wiring, and repetitive identity/permission
 * boilerplate while preserving full Command Ledger guarantees.
 */
export abstract class ModelCommand<
  TInputSchema extends TSchema,
  TResultSchema extends TSchema,
  TDb = unknown,
  TPrincipal extends ModelCommandPrincipal = ModelCommandPrincipal,
  TTransaction = ModelCommandTransactionLike<TDb>,
> {
  abstract readonly name: string;
  abstract readonly input: TInputSchema;
  abstract readonly result: TResultSchema;
  abstract readonly auditEvent: string;
  readonly permission?: string;
  readonly inputCodec?: CommandInputCodec;

  private executorInstance: ModelCommandExecutor<Static<TInputSchema>, Static<TResultSchema>> | undefined;

  constructor(
    protected readonly store: CommandStore<TTransaction>,
    protected readonly principal: TPrincipal,
    protected readonly pipeline?: ModelCommandAspect,
  ) {}

  protected authorize(
    identity: CommandIdentity,
    principal: TPrincipal,
    _input: Static<TInputSchema>,
    _db: TDb,
  ): CommandAuthorization | Promise<CommandAuthorization> {
    const effectivePermission = this.permission ?? readDecoratedCommandMeta(this.constructor)?.permission;
    return defaultAuthorize(identity, principal, effectivePermission);
  }

  protected auditDetails(
    _input: Static<TInputSchema>,
    _result: Static<TResultSchema>,
  ): unknown {
    return {};
  }

  protected validateDb(_db: unknown): _db is TDb {
    return true;
  }

  protected aspectServices(_input: Static<TInputSchema>): Record<string, unknown> | undefined {
    return undefined;
  }

  abstract run(
    ctx: ModelCommandExecutionContext<TDb, TPrincipal>,
    input: Static<TInputSchema>,
  ): Promise<Static<TResultSchema>>;

  private getExecutor(): ModelCommandExecutor<Static<TInputSchema>, Static<TResultSchema>> {
    if (this.executorInstance) return this.executorInstance;
    const validateDb = (db: unknown): db is TDb => this.validateDb(db);
    this.executorInstance = createTypeBoxTransactionalCommand({
      name: this.name,
      store: this.store,
      schemas: {
        input: this.input,
        result: this.result,
      },
      inputCodec: this.inputCodec ?? plaintextCommandInput,
      authorize: (identity, input, rawTx) => {
        const { db } = extractModelTransaction<TDb>(rawTx, validateDb);
        return this.authorize(identity, this.principal, input, db);
      },
      audit: {
        event: this.auditEvent,
        details: (input, result) => this.auditDetails(input, result),
      },
      execute: async (rawTx, input, identity, signal) => {
        const { db, lock } = extractModelTransaction<TDb>(rawTx, validateDb);
        const ctx: ModelCommandExecutionContext<TDb, TPrincipal> = {
          db,
          principal: this.principal,
          identity,
          signal,
          lock,
        };
        if (!this.pipeline) {
          return this.run(ctx, input);
        }
        const services = this.aspectServices(input);
        const raw = await this.pipeline(
          {
            kind: "command",
            name: this.name,
            input,
            ...(services === undefined ? {} : { services }),
          },
          () => this.run(ctx, input),
        );
        return raw as Static<TResultSchema>;
      },
    });
    return this.executorInstance;
  }

  execute(
    identity: CommandIdentity,
    key: string,
    value: Static<TInputSchema>,
    signal?: AbortSignal,
  ): Promise<DurableCommandReceipt<Static<TResultSchema>>> {
    return this.getExecutor().execute(identity, key, value, signal);
  }

  executeUnknown(
    identity: CommandIdentity,
    key: string,
    value: unknown,
    signal?: AbortSignal,
  ): Promise<DurableCommandReceipt<Static<TResultSchema>>> {
    return this.getExecutor().executeUnknown(identity, key, value, signal);
  }

  lookup(
    identity: CommandIdentity,
    key: string,
    value: Static<TInputSchema>,
  ): Promise<DurableCommandReceipt<Static<TResultSchema>> | null> {
    return this.getExecutor().lookup(identity, key, value);
  }

  lookupUnknown(
    identity: CommandIdentity,
    key: string,
    value: unknown,
  ): Promise<DurableCommandReceipt<Static<TResultSchema>> | null> {
    return this.getExecutor().lookupUnknown(identity, key, value);
  }

  lookupByReference(
    identity: CommandIdentity,
    key: string,
  ): Promise<DurableCommandReceipt<Static<TResultSchema>> | null> {
    return this.getExecutor().lookupByReference(identity, key);
  }
}

/**
 * Slim base class for `@Command(...)`-decorated durable commands.
 * Reads `name`, `auditEvent`, and `permission` directly from `@Command` metadata
 * so subclasses never duplicate governance fields.
 */
export abstract class DecoratedModelCommand<
  TInputSchema extends TSchema,
  TResultSchema extends TSchema,
  TDb = unknown,
  TPrincipal extends ModelCommandPrincipal = ModelCommandPrincipal,
  TTransaction = ModelCommandTransactionLike<TDb>,
> extends ModelCommand<TInputSchema, TResultSchema, TDb, TPrincipal, TTransaction> {
  constructor(
    store: CommandStore<TTransaction>,
    principal: TPrincipal,
    pipeline?: ModelCommandAspect,
  ) {
    super(store, principal, pipeline);
    const metaPerm = readDecoratedCommandMeta(this.constructor)?.permission?.trim();
    if (this.permission === undefined && metaPerm && metaPerm.length > 0) {
      Object.defineProperty(this, "permission", {
        value: metaPerm,
        configurable: true,
        enumerable: true,
        writable: false,
      });
    }
  }

  private requireMeta(): DecoratedCommandMetadata {
    const meta = readDecoratedCommandMeta(this.constructor);
    if (!meta) {
      throw new TypeError(
        `${this.constructor.name || "DecoratedModelCommand"} is missing @Command({...}) metadata; declare name, permission, and audit on @Command.`,
      );
    }
    return meta;
  }

  get name(): string {
    const name = this.requireMeta().name?.trim();
    if (!name) {
      throw new TypeError(`${this.constructor.name || "DecoratedModelCommand"} @Command metadata must declare a non-empty name.`);
    }
    return name;
  }

  get auditEvent(): string {
    const audit = this.requireMeta().audit?.trim();
    if (!audit) {
      throw new TypeError(`${this.constructor.name || "DecoratedModelCommand"} @Command metadata must declare a non-empty audit event.`);
    }
    return audit;
  }
}

export interface DefineModelCommandOptions<
  TInputSchema extends TSchema,
  TResultSchema extends TSchema,
  TDb = unknown,
  TPrincipal extends ModelCommandPrincipal = ModelCommandPrincipal,
  TTransaction = ModelCommandTransactionLike<TDb>,
> {
  readonly store: CommandStore<TTransaction>;
  readonly principal: TPrincipal;
  readonly name: string;
  readonly input: TInputSchema;
  readonly result: TResultSchema;
  readonly auditEvent: string;
  readonly permission?: string;
  readonly inputCodec?: CommandInputCodec;
  readonly pipeline?: ModelCommandAspect;
  readonly aspectServices?: (input: Static<TInputSchema>) => Record<string, unknown> | undefined;
  readonly validateDb?: (db: unknown) => db is TDb;
  readonly authorize?: (
    identity: CommandIdentity,
    principal: TPrincipal,
    input: Static<TInputSchema>,
    db: TDb,
  ) => CommandAuthorization | Promise<CommandAuthorization>;
  readonly auditDetails?: (input: Static<TInputSchema>, result: Static<TResultSchema>) => unknown;
  run(
    ctx: ModelCommandExecutionContext<TDb, TPrincipal>,
    input: Static<TInputSchema>,
  ): Promise<Static<TResultSchema>>;
}

/**
 * Functional helper for concise model-backed durable commands without
 * hand-writing `rawTx` structural guards or TypeBox codec boilerplate.
 */
export function defineModelCommand<
  const TInputSchema extends TSchema,
  const TResultSchema extends TSchema,
  TDb = unknown,
  TPrincipal extends ModelCommandPrincipal = ModelCommandPrincipal,
  TTransaction = ModelCommandTransactionLike<TDb>,
>(
  options: DefineModelCommandOptions<TInputSchema, TResultSchema, TDb, TPrincipal, TTransaction>,
): ModelCommandExecutor<Static<TInputSchema>, Static<TResultSchema>> {
  return createTypeBoxTransactionalCommand({
    name: options.name,
    store: options.store,
    schemas: {
      input: options.input,
      result: options.result,
    },
    inputCodec: options.inputCodec ?? plaintextCommandInput,
    authorize: (identity, input, rawTx) => {
      const { db } = extractModelTransaction<TDb>(rawTx, options.validateDb);
      return options.authorize
        ? options.authorize(identity, options.principal, input, db)
        : defaultAuthorize(identity, options.principal, options.permission);
    },
    audit: {
      event: options.auditEvent,
      details: (input, result) => (options.auditDetails ? options.auditDetails(input, result) : {}),
    },
    execute: async (rawTx, input, identity, signal) => {
      const { db, lock } = extractModelTransaction<TDb>(rawTx, options.validateDb);
      const ctx: ModelCommandExecutionContext<TDb, TPrincipal> = {
        db,
        principal: options.principal,
        identity,
        signal,
        lock,
      };
      if (!options.pipeline) {
        return options.run(ctx, input);
      }
      const services = options.aspectServices?.(input);
      const raw = await options.pipeline(
        {
          kind: "command",
          name: options.name,
          input,
          ...(services === undefined ? {} : { services }),
        },
        () => options.run(ctx, input),
      );
      return raw as Static<TResultSchema>;
    },
  });
}

export interface InMemoryModelDelegate<TRow extends object> {
  findUnique(args: { readonly where: Record<string, unknown> }): Promise<TRow | null>;
  findUniqueOrThrow(args: { readonly where: Record<string, unknown> }): Promise<TRow>;
  findFirst(args?: { readonly where?: Record<string, unknown> }): Promise<TRow | null>;
  findMany(args?: { readonly where?: Record<string, unknown> }): Promise<TRow[]>;
  count(args?: { readonly where?: Record<string, unknown> }): Promise<number>;
  create(args: { readonly data: Record<string, unknown> }): Promise<TRow>;
  createMany(args: { readonly data: readonly Record<string, unknown>[]; readonly skipDuplicates?: boolean }): Promise<{ readonly count: number }>;
  update(args: { readonly where: Record<string, unknown>; readonly data: Record<string, unknown> }): Promise<TRow>;
  updateMany(args: { readonly where: Record<string, unknown>; readonly data: Record<string, unknown> }): Promise<{ readonly count: number }>;
  delete(args: { readonly where: Record<string, unknown> }): Promise<TRow>;
  deleteMany(args?: { readonly where?: Record<string, unknown> }): Promise<{ readonly count: number }>;
}

export interface InMemoryModelCommandStoreOptions<TRow extends object> {
  readonly model: string;
  readonly defaults: Readonly<TRow>;
  readonly initialRows?: readonly TRow[];
  readonly idField?: string;
}

export interface InMemoryModelCommandStore<TTx, TRow extends object> {
  readonly store: CommandStore<TTx>;
  readonly delegate: InMemoryModelDelegate<TRow>;
  readonly rows: () => readonly TRow[];
  readonly reset: (nextRows?: readonly TRow[]) => void;
}

const FORBIDDEN_MODEL_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function asObjectRecord(value: object): Record<string, unknown> {
  return value as Record<string, unknown>;
}

function matchesWhere(row: object, where?: Record<string, unknown>): boolean {
  if (!where) return true;
  const record = asObjectRecord(row);
  return Object.entries(where).every(([key, value]) => Object.hasOwn(record, key) && record[key] === value);
}

function applyRowUpdate<TRow extends object>(
  current: TRow,
  data: Record<string, unknown>,
): TRow {
  const currentRecord = asObjectRecord(current);
  const next: Record<string, unknown> = { ...currentRecord };
  for (const [key, value] of Object.entries(data)) {
    if (FORBIDDEN_MODEL_KEYS.has(key)) continue;
    if (isRecord(value) && Object.hasOwn(value, "increment")) {
      next[key] = Number(currentRecord[key] ?? 0) + Number(value["increment"]);
    } else {
      next[key] = value;
    }
  }
  return next as TRow;
}

function makeInMemoryModelDelegate<TRow extends object>(
  getRows: () => TRow[],
  setRows: (next: TRow[]) => void,
  defaults: Readonly<TRow>,
  idField: string,
): InMemoryModelDelegate<TRow> {
  return {
    async findUnique({ where }) {
      return getRows().find((row) => matchesWhere(row, where)) ?? null;
    },
    async findUniqueOrThrow({ where }) {
      const found = getRows().find((row) => matchesWhere(row, where));
      if (!found) throw new Error("Not found");
      return found;
    },
    async findFirst(args) {
      return getRows().find((row) => matchesWhere(row, args?.where)) ?? null;
    },
    async findMany(args) {
      return getRows().filter((row) => matchesWhere(row, args?.where));
    },
    async count(args) {
      return getRows().filter((row) => matchesWhere(row, args?.where)).length;
    },
    async create({ data }) {
      const next = { ...structuredClone(defaults), ...structuredClone(data) } as TRow;
      setRows([...getRows(), next]);
      return next;
    },
    async createMany({ data, skipDuplicates }) {
      const current = [...getRows()];
      let count = 0;
      for (const entry of data) {
        const exists = current.some((row) => {
          const rec = asObjectRecord(row);
          return Object.hasOwn(rec, idField) && rec[idField] === entry[idField];
        });
        if (exists && skipDuplicates) continue;
        current.push({ ...structuredClone(defaults), ...structuredClone(entry) } as TRow);
        count += 1;
      }
      setRows(current);
      return { count };
    },
    async update({ where, data }) {
      const current = [...getRows()];
      const idx = current.findIndex((row) => matchesWhere(row, where));
      if (idx === -1) throw new Error("Not found");
      const updated = applyRowUpdate(current[idx]!, data);
      current[idx] = updated;
      setRows(current);
      return updated;
    },
    async updateMany({ where, data }) {
      let count = 0;
      const updated = getRows().map((row) => {
        if (!matchesWhere(row, where)) return row;
        count += 1;
        return applyRowUpdate(row, data);
      });
      setRows(updated);
      return { count };
    },
    async delete({ where }) {
      const current = [...getRows()];
      const idx = current.findIndex((row) => matchesWhere(row, where));
      if (idx === -1) throw new Error("Not found");
      const [removed] = current.splice(idx, 1);
      setRows(current);
      return removed!;
    },
    async deleteMany(args) {
      const current = getRows();
      const remaining = current.filter((row) => !matchesWhere(row, args?.where));
      setRows(remaining);
      return { count: current.length - remaining.length };
    },
  };
}

/**
 * Creates a deterministic in-memory `CommandStore` + model delegate pair for unit tests,
 * rolling back both command receipts and model rows atomically if a transaction fails.
 */
export function createInMemoryModelCommandStore<TTx, TRow extends object>(
  options: InMemoryModelCommandStoreOptions<TRow>,
): InMemoryModelCommandStore<TTx, TRow> {
  const modelKey = options.model.trim();
  if (!modelKey || FORBIDDEN_MODEL_KEYS.has(modelKey)) {
    throw new Error(`Invalid model key for createInMemoryModelCommandStore: ${JSON.stringify(options.model)}`);
  }
  const idField = options.idField ?? "id";
  let records = new Map<string, StoredCommand>();
  let rowStore: TRow[] = structuredClone([...(options.initialRows ?? [])]);
  const refKey = (ref: OperationReference) =>
    JSON.stringify([ref.tenantId, ref.actorId, ref.command, ref.operationId]);

  const store: CommandStore<TTx> = {
    async transaction(run) {
      const pendingRecords = structuredClone(records);
      let pendingRows = structuredClone(rowStore);
      const db = Object.create(null) as Record<string, InMemoryModelDelegate<TRow>>;
      db[modelKey] = makeInMemoryModelDelegate(
        () => pendingRows,
        (next) => { pendingRows = next; },
        options.defaults,
        idField,
      );
      const tx = {
        db,
        lock: async () => {},
        readFunction: async () => null,
        readFunctionByRow: async () => null,
        callFunction: async () => null,
      } as unknown as TTx;
      const value = await run({
        transaction: tx,
        lock: async () => {},
        read: async (ref) => pendingRecords.get(refKey(ref)) ?? null,
        insert: async (record) => { pendingRecords.set(refKey(record.receipt), record); },
        confirm: async () => { throw new Error("Not transactional"); },
        markUnknown: async () => { throw new Error("Not transactional"); },
        audit: async () => {},
        completeAudit: async () => { throw new Error("Not transactional"); },
      });
      records = pendingRecords;
      rowStore = pendingRows;
      return value;
    },
  };

  return {
    store,
    delegate: makeInMemoryModelDelegate(
      () => rowStore,
      (next) => { rowStore = next; },
      options.defaults,
      idField,
    ),
    rows: () => structuredClone(rowStore),
    reset(nextRows = []) {
      records.clear();
      rowStore = structuredClone([...nextRows]);
    },
  };
}

export { CommandError };
