import type { Static, TProperties, TSchema } from "typebox";
import { Compile } from "typebox/compile";
import { Value } from "typebox/value";

/**
 * Compile a fixed TypeBox schema once at module startup with safe dynamic fallback
 * under `--disallow-code-generation-from-strings`.
 */
export function createPrecompiledTypeBoxCheck<Schema extends TSchema>(
  schema: Schema,
  context: TProperties = {},
): (value: unknown) => value is Static<Schema> {
  try {
    const compiled = Compile(context, schema);
    return (value: unknown): value is Static<Schema> => compiled.Check(value);
  } catch {
    return (value: unknown): value is Static<Schema> => Value.Check(context, schema, value);
  }
}
