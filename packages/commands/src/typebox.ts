import type { Static, TSchema } from "typebox";
import { Value } from "typebox/value";
import {
  createTransactionalCommand,
  type TransactionOf,
  type TransactionalCommandDefinition,
} from "./transactional";
import type { CommandIdentity, ContractDecoder } from "@supacloud/contracts";
import type { CommandStore } from "./store";
import type { PersistentCommandDefinition } from "./context";
import type { ExecutionPolicyOptions } from "./execution-policy";

export interface TypeBoxCommandSchemas<InputSchema extends TSchema, ResultSchema extends TSchema> {
  readonly input: InputSchema;
  readonly result: ResultSchema;
}

export type TypeBoxCommandDefinition<
  InputSchema extends TSchema,
  ResultSchema extends TSchema,
  Store extends CommandStore<unknown>,
> = Omit<
  PersistentCommandDefinition<
    NoInfer<Static<InputSchema>>,
    NoInfer<Static<ResultSchema>>,
    NoInfer<TransactionOf<Store>>
  >,
  "store" | "input" | "result"
> & {
  readonly store: Store;
  readonly executionPolicy?: Omit<ExecutionPolicyOptions, "kind">;
  readonly schemas: TypeBoxCommandSchemas<InputSchema, ResultSchema>;
  execute(
    transaction: NoInfer<TransactionOf<Store>>,
    input: NoInfer<Static<InputSchema>>,
    identity: CommandIdentity,
    signal: AbortSignal,
  ): Promise<NoInfer<Static<ResultSchema>>>;
};

function decoder<Schema extends TSchema>(schema: Schema): ContractDecoder<Static<Schema>> {
  // Isolate the schema snapshot without runtime `new Function(...)` compilation (`typebox/compile`).
  const snapshot = Value.Clone(schema);
  return (value: unknown): Static<Schema> => {
    if (!Value.Check(snapshot, value)) throw new TypeError("Invalid command schema value");
    return value;
  };
}

/**
 * Schema-first, JSON-preserving use case. Validation does not coerce, apply
 * defaults or run TypeBox transforms; types describe the encoded JSON shape.
 * Storage, authorization, receipts and audit stay with the existing executor.
 */
export function createTypeBoxTransactionalCommand<
  const InputSchema extends TSchema,
  const ResultSchema extends TSchema,
  Store extends CommandStore<unknown>,
>(definition: TypeBoxCommandDefinition<InputSchema, ResultSchema, Store>) {
  const baseDefinition = definition as unknown as Omit<
    TransactionalCommandDefinition<Static<InputSchema>, Static<ResultSchema>, Store>,
    "input" | "result"
  >;
  const command = createTransactionalCommand<Static<InputSchema>, Static<ResultSchema>, Store>({
    ...baseDefinition,
    input: decoder(definition.schemas.input),
    result: decoder(definition.schemas.result),
  });

  return Object.freeze({
    kind: command.kind,
    execute(identity: CommandIdentity, key: string, value: Static<InputSchema>, signal?: AbortSignal) {
      return command.execute(identity, key, value, signal);
    },
    lookup(identity: CommandIdentity, key: string, value: Static<InputSchema>) {
      return command.lookup(identity, key, value);
    },
    // Protocol adapters enter through unknown; application callers use execute.
    executeUnknown: command.execute,
    lookupUnknown: command.lookup,
    lookupByReference: command.lookupByReference,
  });
}
