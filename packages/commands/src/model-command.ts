import type { Static, TSchema } from "typebox";
import type {
  CommandAuthorization,
  CommandIdentity,
  DurableCommandReceipt,
} from "@supacloud/contracts";
import { CommandError } from "@supacloud/contracts";
import { plaintextCommandInput, type CommandInputCodec } from "./context";
import type { CommandStore } from "./store";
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
    return defaultAuthorize(identity, principal, this.permission);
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

export { CommandError };
