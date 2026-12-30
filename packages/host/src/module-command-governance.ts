import { AsyncLocalStorage } from "node:async_hooks";
import {
  plaintextCommandInput,
  type CommandInputCodec,
} from "@supacloud/commands";
import {
  canonicalCommandJson,
  CommandError,
  commandFailureMetadata,
  commandIdentifier,
  decodeCommandIdentity,
  decodeCommandJson,
  decodeDurableCommandReceipt,
  decodeValidatedCommandReference,
  type CommandIdentity,
  type CommandStore,
  type CommandStoreSession,
  type DurableCommandReceipt,
  type StoredCommand,
  type ValidatedOperationReference,
} from "@supacloud/contracts";
import { commandErrorCode, commandErrorStatus } from "./command-errors.js";
import {
  ApplicationError,
  httpRequestId,
  requireIdempotencyKey,
  type CommandGovernance,
  type CommandInvocation,
} from "./runtime-core.js";

export const IDEMPOTENT_REPLAY_HEADER = "x-idempotent-replay";

const replayedRequests = new WeakSet<Request>();

/** Record that a command HTTP request was satisfied from a prior idempotency receipt. */
export function markIdempotentReplay(request: Request): void {
  replayedRequests.add(request);
}

/** Check whether a command HTTP request was satisfied from a prior idempotency receipt. */
export function wasIdempotentReplay(request: Request): boolean {
  return replayedRequests.has(request);
}

export interface ModuleCommandIdempotencyRecord {
  readonly inputFingerprint: string;
  readonly result: unknown;
  readonly storedAt: number;
  readonly expiresAt: number;
}

export interface ModuleCommandIdempotencyStore<Transaction = unknown> {
  get(
    scopeKey: string,
    transaction?: Transaction,
  ):
    | ModuleCommandIdempotencyRecord
    | undefined
    | Promise<ModuleCommandIdempotencyRecord | undefined>;
  set(
    scopeKey: string,
    record: ModuleCommandIdempotencyRecord,
    transaction?: Transaction,
  ): void | Promise<void>;
}

export interface MemoryCommandIdempotencyStoreOptions {
  readonly maxEntries?: number;
  readonly ttlMs?: number;
  readonly now?: () => number;
}

function assertPositiveSafeInteger(value: number, label: string): void {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new TypeError(`${label} must be a positive safe integer`);
  }
}

function isObjectLike(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object";
}

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(value),
  );
  return Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}

/**
 * Bounded single-process idempotency receipt store with deterministic input-fingerprint retention.
 * Sweeps expired entries before capacity checks and fails closed when active entries exhaust capacity.
 */
export function createMemoryCommandIdempotencyStore(
  options: MemoryCommandIdempotencyStoreOptions = {},
): ModuleCommandIdempotencyStore<unknown> {
  const maxEntries = options.maxEntries ?? 10_000;
  const defaultTtlMs = options.ttlMs ?? 86_400_000;
  assertPositiveSafeInteger(maxEntries, "Idempotency store maxEntries");
  assertPositiveSafeInteger(defaultTtlMs, "Idempotency store ttlMs");
  const now = options.now ?? Date.now;
  const entries = new Map<string, ModuleCommandIdempotencyRecord>();

  const sweepExpired = (time: number): void => {
    for (const [key, entry] of entries) {
      if (entry.expiresAt <= time) {
        entries.delete(key);
      }
    }
  };

  return {
    get(scopeKey) {
      const entry = entries.get(scopeKey);
      if (!entry) return undefined;
      if (entry.expiresAt <= now()) {
        entries.delete(scopeKey);
        return undefined;
      }
      return {
        inputFingerprint: entry.inputFingerprint,
        result: structuredClone(entry.result),
        storedAt: entry.storedAt,
        expiresAt: entry.expiresAt,
      };
    },
    set(scopeKey, record) {
      const time = now();
      const expiresAt =
        Number.isFinite(record.expiresAt) && record.expiresAt > time
          ? record.expiresAt
          : time + defaultTtlMs;
      if (expiresAt <= time) return;
      if (!entries.has(scopeKey) && entries.size >= maxEntries) {
        sweepExpired(time);
        if (entries.size >= maxEntries) {
          throw new Error("Command idempotency store capacity exhausted");
        }
      }
      entries.set(scopeKey, {
        inputFingerprint: record.inputFingerprint,
        result: structuredClone(record.result),
        storedAt: record.storedAt,
        expiresAt,
      });
    },
  };
}

export type ModuleCommandTransactionRunner<Transaction> = <T>(
  run: (transaction: Transaction) => Promise<T>,
  invocation: CommandInvocation,
) => Promise<T>;

export interface ModuleCommandAuditHooks<Transaction = unknown> {
  details?(invocation: CommandInvocation, result: unknown): unknown;
  succeeded?(
    invocation: CommandInvocation,
    result: unknown,
    transaction?: Transaction,
  ): void | Promise<void>;
  failed?(invocation: CommandInvocation, error: unknown): void | Promise<void>;
}

export interface ModuleCommandGovernanceOptions<Transaction = unknown> {
  /**
   * Resolve verified tenant/actor identity from the host context (never from request body).
   * Return `null` for unauthenticated requests on public commands (`permission === undefined`).
   */
  readonly identity: (
    invocation: CommandInvocation,
  ) => CommandIdentity | null | Promise<CommandIdentity | null>;
  /**
   * Custom command authorizer. When omitted, `permissions` must be supplied to enforce
   * declared `@Command({ permission })` grants automatically.
   */
  readonly authorize?: (
    invocation: CommandInvocation,
    identity: CommandIdentity | null,
  ) => void | Promise<void>;
  /**
   * Resolve granted permission strings (supports exact `"resource:action"`, `"resource:*"`, or `"*"`)
   * for declarative `@Command({ permission })` verification when `authorize` is omitted.
   */
  readonly permissions?: (
    invocation: CommandInvocation,
    identity: CommandIdentity,
  ) => readonly string[] | Promise<readonly string[]>;
  /** Require authenticated identity even when `@Command` omits `permission` (default: `false`). */
  readonly requireAuthenticationForPublicCommands?: boolean;
  /** Tenant namespace used to scope anonymous idempotency keys on public commands (default: `"public"`). */
  readonly anonymousTenantId?: string;
  /** Durable transactional `CommandStore` (`supacloud_commands.execution_receipts` + `execution_audit`). */
  readonly store?: CommandStore<Transaction>;
  /** Input payload codec used when persisting receipts to `store` (default: `plaintextCommandInput`). */
  readonly inputCodec?: CommandInputCodec;
  /**
   * Lightweight transaction runner (e.g. `(run) => cmdDb.transaction(run)`) used when `store`
   * is not supplied or for non-ledger transactional commands.
   */
  readonly transaction?: ModuleCommandTransactionRunner<Transaction>;
  /**
   * Pluggable idempotency receipt store (e.g. `createMemoryCommandIdempotencyStore()`) used
   * when `store` is not supplied or when `command.transaction !== "required"`.
   */
  readonly idempotencyStore?: ModuleCommandIdempotencyStore<Transaction>;
  /** Retention TTL in milliseconds for `idempotencyStore` records (default: `86_400_000` / 24h). */
  readonly idempotencyTtlMs?: number;
  /** Extract canonical input hashed for idempotency fingerprinting (defaults to `{ params, query, body }`). */
  readonly input?: (invocation: CommandInvocation) => unknown;
  /** Translate known domain errors into protocol `CommandError` instances before rollback. */
  readonly rejection?: (
    error: unknown,
    invocation: CommandInvocation,
  ) => CommandError | undefined;
  /** Optional module-wide audit hooks (participating in the active transaction on `succeeded`). */
  readonly audit?: ModuleCommandAuditHooks<Transaction>;
  /** Optional RPC governance adapters keyed by RPC name. */
  readonly rpc?: CommandGovernance["rpc"];
  /** Emit `x-idempotent-replay: true` on replayed HTTP responses (default: `true`). */
  readonly replayHeader?: boolean;
}

export interface ModuleCommandGovernanceHandle<Transaction = unknown> {
  readonly governance: CommandGovernance;
  /** Retrieve the active command transaction from `AsyncLocalStorage` (throws if none is active). */
  currentTransaction(): Transaction;
  /** Retrieve the active command transaction from `AsyncLocalStorage`, or `undefined` outside a transaction. */
  findCurrentTransaction(): Transaction | undefined;
  /** Zero-ALS `WeakMap` lookup of the active command transaction for a `Request` or `requestContext` object. */
  transactionFor(requestOrContext: Request | object): Transaction;
  /** Non-throwing `WeakMap` lookup of the active command transaction for a `Request` or `requestContext` object. */
  findTransactionFor(
    requestOrContext: Request | object | null | undefined,
  ): Transaction | undefined;
  /** Returns `true` when the given `Request` was fulfilled from a stored idempotency receipt. */
  wasIdempotentReplay(request: Request): boolean;
}

function permissionGrantMatches(
  granted: readonly string[],
  requiredPermission: string,
): boolean {
  const separatorIdx = requiredPermission.indexOf(":");
  const resourceWildcard =
    separatorIdx > 0
      ? `${requiredPermission.slice(0, separatorIdx)}:*`
      : undefined;
  for (const raw of granted) {
    const token = raw.trim();
    if (!token) continue;
    if (token === "*" || token === requiredPermission) return true;
    if (resourceWildcard !== undefined && token === resourceWildcard)
      return true;
  }
  return false;
}

function defaultCommandInput(invocation: CommandInvocation): unknown {
  return {
    params: invocation.input.params ?? {},
    query: invocation.input.query ?? {},
    body: invocation.input.body ?? null,
  };
}

function mapCommandProtocolFailure(error: unknown): never {
  const code = commandErrorCode(error);
  if (!code) throw error;
  throw new ApplicationError(code, {
    code,
    status: commandErrorStatus(code),
    metadata: commandFailureMetadata(code),
  });
}

function createKeyedMutex() {
  const tails = new Map<string, Promise<void>>();
  return async <T>(key: string, fn: () => Promise<T>): Promise<T> => {
    const previous = tails.get(key) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chained = previous.then(() => gate);
    tails.set(key, chained);
    await previous;
    try {
      return await fn();
    } finally {
      release();
      if (tails.get(key) === chained) {
        tails.delete(key);
      }
    }
  };
}

interface ActiveModuleCommandCall<Transaction> {
  readonly invocation: CommandInvocation;
  readonly transaction: Transaction;
  readonly session?: CommandStoreSession<Transaction>;
  readonly storeHandlesAudit: boolean;
}

/**
 * Module-wide command governance factory binding authorization, single-transaction
 * execution (`CommandStore` or custom `transaction` runner), `Idempotency-Key` receipt
 * replay / conflict detection, and transactional audit across all `@Command` descriptors
 * in one or more compiled modules.
 */
export function createModuleCommandGovernance<Transaction = unknown>(
  options: ModuleCommandGovernanceOptions<Transaction>,
): ModuleCommandGovernanceHandle<Transaction> {
  if (
    !options ||
    typeof options !== "object" ||
    typeof options.identity !== "function"
  ) {
    throw new TypeError(
      "Module command governance requires an identity(invocation) resolver",
    );
  }
  if (
    typeof options.authorize !== "function" &&
    typeof options.permissions !== "function"
  ) {
    throw new TypeError(
      "Module command governance requires either authorize or permissions",
    );
  }
  if (options.audit !== undefined) {
    if (
      (options.audit.succeeded !== undefined &&
        typeof options.audit.succeeded !== "function") ||
      (options.audit.failed !== undefined &&
        typeof options.audit.failed !== "function")
    ) {
      throw new TypeError(
        "Module command governance audit hooks must be functions",
      );
    }
  }
  const idempotencyTtlMs = options.idempotencyTtlMs ?? 86_400_000;
  assertPositiveSafeInteger(
    idempotencyTtlMs,
    "Module command governance idempotencyTtlMs",
  );

  const anonymousTenantId = commandIdentifier(
    options.anonymousTenantId ?? "public",
  );
  const inputExtractor = options.input ?? defaultCommandInput;
  const inputCodec = options.inputCodec ?? plaintextCommandInput;
  const emitReplayHeader = options.replayHeader !== false;

  const activeCalls = new AsyncLocalStorage<
    ActiveModuleCommandCall<Transaction>
  >();
  const resolvedIdentities = new WeakMap<Request, CommandIdentity | null>();
  const transactionsByRequest = new WeakMap<Request, Transaction>();
  const transactionsByContext = new WeakMap<object, Transaction>();
  const withInFlightKeyLock = createKeyedMutex();

  const resolveActorIdentity = async (
    invocation: CommandInvocation,
  ): Promise<CommandIdentity | null> => {
    if (resolvedIdentities.has(invocation.request)) {
      return resolvedIdentities.get(invocation.request) ?? null;
    }
    const raw = await options.identity(invocation);
    const decoded = raw === null ? null : decodeCommandIdentity(raw);
    resolvedIdentities.set(invocation.request, decoded);
    return decoded;
  };

  const effectiveCommandIdentity = async (
    invocation: CommandInvocation,
  ): Promise<CommandIdentity> => {
    const actor = await resolveActorIdentity(invocation);
    if (actor !== null) return actor;
    if (
      invocation.command.permission ||
      options.requireAuthenticationForPublicCommands === true
    ) {
      throw new ApplicationError("Authentication required", {
        status: 401,
        code: "AUTHENTICATION_REQUIRED",
      });
    }
    return { tenantId: anonymousTenantId, actorId: "anonymous" };
  };

  const bindActiveTransaction = async <T>(
    call: ActiveModuleCommandCall<Transaction>,
    run: () => Promise<T>,
  ): Promise<T> => {
    transactionsByRequest.set(call.invocation.request, call.transaction);
    const ctxObj = isObjectLike(call.invocation.requestContext)
      ? call.invocation.requestContext
      : undefined;
    if (ctxObj) {
      transactionsByContext.set(ctxObj, call.transaction);
    }
    try {
      return await activeCalls.run(call, run);
    } finally {
      transactionsByRequest.delete(call.invocation.request);
      if (ctxObj) {
        transactionsByContext.delete(ctxObj);
      }
    }
  };

  const canonicalizeInput = async (
    invocation: CommandInvocation,
  ): Promise<{
    readonly canonical: string;
    readonly fingerprint: string;
    readonly encodedPayload: string;
  }> => {
    let canonical: string;
    try {
      canonical = canonicalCommandJson(inputExtractor(invocation));
      const reparsed: unknown = JSON.parse(canonical);
      if (canonicalCommandJson(reparsed) !== canonical) {
        throw new Error("Unstable command input representation");
      }
    } catch {
      throw new CommandError("COMMAND_INPUT_INVALID");
    }
    let encodedPayload: unknown;
    try {
      encodedPayload = await inputCodec.encode(canonical);
    } catch {
      throw new CommandError("COMMAND_UNAVAILABLE");
    }
    if (typeof encodedPayload !== "string") {
      throw new CommandError("COMMAND_UNAVAILABLE");
    }
    return {
      canonical,
      fingerprint: await sha256Hex(canonical),
      encodedPayload,
    };
  };

  const buildOperationRef = (
    identity: CommandIdentity,
    commandName: string,
    operationKey: string,
  ): ValidatedOperationReference => {
    try {
      return {
        ...decodeValidatedCommandReference({
          ...identity,
          command: commandIdentifier(commandName),
          operationId: operationKey,
          dispatchKey: operationKey,
        }),
      };
    } catch {
      throw new CommandError("COMMAND_INPUT_INVALID");
    }
  };

  const decodeConfirmedStoreReceipt = (
    stored: StoredCommand,
    reference: ValidatedOperationReference,
    expectedFingerprint: string,
  ): Extract<DurableCommandReceipt<unknown>, { status: "confirmed" }> => {
    if (
      stored.inputFingerprint !== expectedFingerprint ||
      stored.kind !== "transactional"
    ) {
      throw new CommandError("COMMAND_IDEMPOTENCY_CONFLICT");
    }
    try {
      const receipt = decodeDurableCommandReceipt(
        stored.receipt,
        decodeCommandJson,
      );
      for (const field of [
        "tenantId",
        "actorId",
        "command",
        "operationId",
      ] as const) {
        if (receipt[field] !== reference[field]) {
          throw new Error("Mismatched command receipt identity");
        }
      }
      if (receipt.status !== "confirmed" || receipt.audit !== "complete") {
        throw new Error("Non-terminal transactional command receipt");
      }
      return receipt;
    } catch {
      throw new CommandError("COMMAND_RECEIPT_INVALID");
    }
  };

  const persistStoreReceiptAndAudit = async (
    session: CommandStoreSession<Transaction>,
    invocation: CommandInvocation,
    reference: ValidatedOperationReference,
    inputFingerprint: string,
    inputPayload: string,
    canonicalResult: unknown,
  ): Promise<void> => {
    const auditEvent = commandIdentifier(
      invocation.command.audit ?? invocation.command.name,
    );
    const rawDetails = options.audit?.details
      ? options.audit.details(invocation, canonicalResult)
      : { command: invocation.command.name };
    const canonicalDetails: unknown = JSON.parse(
      canonicalCommandJson(rawDetails ?? {}),
    );
    const record: StoredCommand = {
      receipt: {
        ...reference,
        dispatchKey: crypto.randomUUID(),
        status: "confirmed",
        audit: "complete",
        result: canonicalResult,
      },
      kind: "transactional",
      inputFingerprint,
      inputPayload,
    };
    if (typeof session.insertWithAudit === "function") {
      const finalized = await session.insertWithAudit(record, {
        event: auditEvent,
        details: canonicalDetails,
      });
      decodeConfirmedStoreReceipt(finalized, reference, inputFingerprint);
      return;
    }
    await session.insert(record);
    await session.audit(reference, auditEvent, canonicalDetails);
  };

  const hasTransactionSupport =
    options.store !== undefined || typeof options.transaction === "function";
  const hasIdempotencySupport =
    options.store !== undefined || options.idempotencyStore !== undefined;
  const hasAuditSupport =
    options.store !== undefined || options.audit !== undefined;

  const runWithConfiguredTransaction = async <T>(
    invocation: CommandInvocation,
    storeHandlesAudit: boolean,
    fn: (
      tx: Transaction,
      session?: CommandStoreSession<Transaction>,
    ) => Promise<T>,
  ): Promise<T> => {
    if (options.store) {
      try {
        return await options.store.transaction(async (session) =>
          bindActiveTransaction(
            {
              invocation,
              transaction: session.transaction,
              session,
              storeHandlesAudit,
            },
            () => fn(session.transaction, session),
          ),
        );
      } catch (error) {
        if (error instanceof CommandError || error instanceof ApplicationError)
          throw error;
        const mapped = options.rejection?.(error, invocation);
        if (mapped) throw mapped;
        throw error;
      }
    }
    if (typeof options.transaction === "function") {
      return options.transaction(
        (tx) =>
          bindActiveTransaction(
            {
              invocation,
              transaction: tx,
              storeHandlesAudit: false,
            },
            () => fn(tx, undefined),
          ),
        invocation,
      );
    }
    throw new ApplicationError(
      `Command "${invocation.command.name}" requires a transaction adapter`,
      {
        status: 501,
        code: "COMMAND_TRANSACTION_UNAVAILABLE",
      },
    );
  };

  const authorizeCommand = async (
    invocation: CommandInvocation,
  ): Promise<void> => {
    const actor = await resolveActorIdentity(invocation);
    if (typeof options.authorize === "function") {
      await options.authorize(invocation, actor);
      return;
    }
    const requiredPermission = invocation.command.permission?.trim();
    if (!requiredPermission) {
      if (
        options.requireAuthenticationForPublicCommands === true &&
        actor === null
      ) {
        throw new ApplicationError("Authentication required", {
          status: 401,
          code: "AUTHENTICATION_REQUIRED",
        });
      }
      return;
    }
    if (!/^[a-z][a-z0-9._-]*:[a-z][a-z0-9._-]*$/u.test(requiredPermission)) {
      throw new ApplicationError(
        "Command permission must use resource:action syntax",
        {
          status: 500,
          code: "COMMAND_PERMISSION_INVALID",
        },
      );
    }
    if (actor === null) {
      throw new ApplicationError("Authentication required", {
        status: 401,
        code: "AUTHENTICATION_REQUIRED",
      });
    }
    let granted: readonly string[];
    try {
      granted = await options.permissions!(invocation, actor);
    } catch {
      throw new ApplicationError("Authorization is unavailable", {
        status: 503,
        code: "AUTHORIZATION_UNAVAILABLE",
      });
    }
    if (
      !Array.isArray(granted) ||
      !permissionGrantMatches(granted, requiredPermission)
    ) {
      throw new ApplicationError("Permission denied", {
        status: 403,
        code: "PERMISSION_DENIED",
      });
    }
  };

  const idempotencyMiddleware = async (
    invocation: CommandInvocation,
    next: () => unknown | Promise<unknown>,
  ): Promise<unknown> => {
    try {
      const key = requireIdempotencyKey(invocation);
      const actor = await effectiveCommandIdentity(invocation);
      const prepared = await canonicalizeInput(invocation);
      const requiresTx = invocation.command.transaction === "required";

      if (requiresTx && options.store) {
        const reference = buildOperationRef(
          actor,
          invocation.command.name,
          key,
        );
        return await runWithConfiguredTransaction(
          invocation,
          true,
          async (_tx, session) => {
            if (!session) throw new CommandError("COMMAND_UNAVAILABLE");
            await session.lock(reference);
            const existing = await session.read(reference);
            if (existing !== null) {
              const receipt = decodeConfirmedStoreReceipt(
                existing,
                reference,
                prepared.fingerprint,
              );
              if (emitReplayHeader) markIdempotentReplay(invocation.request);
              return receipt.result;
            }
            let rawResult: unknown;
            try {
              rawResult = await next();
            } catch (err) {
              throw options.rejection?.(err, invocation) ?? err;
            }
            const canonicalResult: unknown = JSON.parse(
              canonicalCommandJson(rawResult),
            );
            await persistStoreReceiptAndAudit(
              session,
              invocation,
              reference,
              prepared.fingerprint,
              prepared.encodedPayload,
              canonicalResult,
            );
            return canonicalResult;
          },
        );
      }

      const idempotencyStore = options.idempotencyStore;
      if (!idempotencyStore) {
        if (!options.store) {
          throw new ApplicationError(
            `Command "${invocation.command.name}" requires an idempotency store`,
            {
              status: 501,
              code: "COMMAND_IDEMPOTENCY_UNAVAILABLE",
            },
          );
        }
        // `options.store` is configured on a `transaction: "none"` command: persist receipt via store session.
        const reference = buildOperationRef(
          actor,
          invocation.command.name,
          key,
        );
        const existingReceipt = await options.store.transaction(
          async (session) => {
            await session.lock(reference);
            const found = await session.read(reference);
            return found
              ? decodeConfirmedStoreReceipt(
                  found,
                  reference,
                  prepared.fingerprint,
                )
              : null;
          },
        );
        if (existingReceipt !== null) {
          if (emitReplayHeader) markIdempotentReplay(invocation.request);
          return existingReceipt.result;
        }
        const rawResult = await next();
        const canonicalResult: unknown = JSON.parse(
          canonicalCommandJson(rawResult),
        );
        await options.store.transaction(async (session) => {
          await session.lock(reference);
          const raced = await session.read(reference);
          if (raced !== null) {
            decodeConfirmedStoreReceipt(raced, reference, prepared.fingerprint);
            return;
          }
          await persistStoreReceiptAndAudit(
            session,
            invocation,
            reference,
            prepared.fingerprint,
            prepared.encodedPayload,
            canonicalResult,
          );
        });
        return canonicalResult;
      }

      const scopeKey = await sha256Hex(
        JSON.stringify([
          "cmd-idem",
          actor.tenantId,
          actor.actorId,
          invocation.command.name,
          key,
        ]),
      );

      return await withInFlightKeyLock(scopeKey, async () => {
        if (requiresTx) {
          return runWithConfiguredTransaction(invocation, false, async (tx) => {
            const existing = await idempotencyStore.get(scopeKey, tx);
            if (existing !== undefined) {
              if (existing.inputFingerprint !== prepared.fingerprint) {
                throw new CommandError("COMMAND_IDEMPOTENCY_CONFLICT");
              }
              if (emitReplayHeader) markIdempotentReplay(invocation.request);
              return existing.result;
            }
            let rawResult: unknown;
            try {
              rawResult = await next();
            } catch (err) {
              throw options.rejection?.(err, invocation) ?? err;
            }
            const canonicalResult: unknown = JSON.parse(
              canonicalCommandJson(rawResult),
            );
            const nowMs = Date.now();
            await idempotencyStore.set(
              scopeKey,
              {
                inputFingerprint: prepared.fingerprint,
                result: canonicalResult,
                storedAt: nowMs,
                expiresAt: nowMs + idempotencyTtlMs,
              },
              tx,
            );
            return canonicalResult;
          });
        }

        const existing = await idempotencyStore.get(scopeKey);
        if (existing !== undefined) {
          if (existing.inputFingerprint !== prepared.fingerprint) {
            throw new CommandError("COMMAND_IDEMPOTENCY_CONFLICT");
          }
          if (emitReplayHeader) markIdempotentReplay(invocation.request);
          return existing.result;
        }
        let rawResult: unknown;
        try {
          rawResult = await next();
        } catch (err) {
          throw options.rejection?.(err, invocation) ?? err;
        }
        const canonicalResult: unknown = JSON.parse(
          canonicalCommandJson(rawResult),
        );
        const nowMs = Date.now();
        await idempotencyStore.set(scopeKey, {
          inputFingerprint: prepared.fingerprint,
          result: canonicalResult,
          storedAt: nowMs,
          expiresAt: nowMs + idempotencyTtlMs,
        });
        return canonicalResult;
      });
    } catch (error) {
      return mapCommandProtocolFailure(error);
    }
  };

  const transactionMiddleware = async (
    invocation: CommandInvocation,
    next: () => unknown | Promise<unknown>,
  ): Promise<unknown> => {
    const existingCall = activeCalls.getStore();
    if (
      existingCall &&
      existingCall.invocation.request === invocation.request
    ) {
      return next();
    }
    try {
      return await runWithConfiguredTransaction(invocation, false, async () => {
        try {
          return await next();
        } catch (err) {
          throw options.rejection?.(err, invocation) ?? err;
        }
      });
    } catch (error) {
      return mapCommandProtocolFailure(error);
    }
  };

  const resolveSyntheticOperationKey = (
    invocation: CommandInvocation,
  ): string => {
    const ctx = isObjectLike(invocation.requestContext)
      ? invocation.requestContext
      : undefined;
    const reqId =
      (typeof ctx?.["requestId"] === "string" ? ctx["requestId"] : undefined) ??
      httpRequestId(invocation.request);
    if (reqId && /^[A-Za-z0-9._:-]{1,128}$/u.test(reqId)) {
      return reqId;
    }
    return crypto.randomUUID();
  };

  const governance: CommandGovernance = {
    authorize: authorizeCommand,
    ...(hasIdempotencySupport ? { idempotency: idempotencyMiddleware } : {}),
    ...(hasTransactionSupport ? { transaction: transactionMiddleware } : {}),
    ...(hasAuditSupport
      ? {
          audit: {
            async succeeded(invocation, result) {
              const active = activeCalls.getStore();
              const activeTx =
                active !== undefined &&
                active.invocation.request === invocation.request
                  ? active.transaction
                  : undefined;
              await options.audit?.succeeded?.(invocation, result, activeTx);
              if (options.store && !active?.storeHandlesAudit) {
                const actor = await effectiveCommandIdentity(invocation);
                const opKey = resolveSyntheticOperationKey(invocation);
                const reference = buildOperationRef(
                  actor,
                  invocation.command.name,
                  opKey,
                );
                const prepared = await canonicalizeInput(invocation);
                const canonicalResult: unknown = JSON.parse(
                  canonicalCommandJson(result),
                );
                if (
                  active?.session &&
                  active.invocation.request === invocation.request
                ) {
                  await persistStoreReceiptAndAudit(
                    active.session,
                    invocation,
                    reference,
                    prepared.fingerprint,
                    prepared.encodedPayload,
                    canonicalResult,
                  );
                } else {
                  await options.store.transaction(async (session) => {
                    await session.lock(reference);
                    await persistStoreReceiptAndAudit(
                      session,
                      invocation,
                      reference,
                      prepared.fingerprint,
                      prepared.encodedPayload,
                      canonicalResult,
                    );
                  });
                }
              }
            },
            async failed(invocation, error) {
              await options.audit?.failed?.(invocation, error);
            },
          },
        }
      : {}),
    ...(options.rpc !== undefined ? { rpc: options.rpc } : {}),
  };

  const findTransactionFor = (
    requestOrContext: Request | object | null | undefined,
  ): Transaction | undefined => {
    if (!requestOrContext || typeof requestOrContext !== "object")
      return undefined;
    if (requestOrContext instanceof Request) {
      return transactionsByRequest.get(requestOrContext);
    }
    return transactionsByContext.get(requestOrContext);
  };

  return {
    governance,
    currentTransaction(): Transaction {
      const active = activeCalls.getStore();
      if (!active) {
        throw new Error(
          "Command transaction is not active for this invocation",
        );
      }
      return active.transaction;
    },
    findCurrentTransaction(): Transaction | undefined {
      return activeCalls.getStore()?.transaction;
    },
    transactionFor(requestOrContext: Request | object): Transaction {
      const found = findTransactionFor(requestOrContext);
      if (found === undefined) {
        throw new Error(
          "Command transaction is not active for the supplied request or context",
        );
      }
      return found;
    },
    findTransactionFor,
    wasIdempotentReplay,
  };
}
