import { createHash } from "node:crypto";
import { normalizeProjectConfig } from "./project-config";

export const BASE_POSTRUST_SCHEMAS = ["public", "storage"] as const;
export const MAX_CUSTOM_POSTRUST_SCHEMAS = 16;

const SCHEMA_NAME_PATTERN = /^[a-z][a-z0-9_]{0,62}$/;
const RESERVED_SCHEMAS = new Set([
  ...BASE_POSTRUST_SCHEMAS,
  "auth",
  "extensions",
  "information_schema",
  "pg_catalog",
  "pgmq",
  "pgmq_public",
  "realtime",
  "supabase_migrations",
  "vault",
]);

export class PostrustSchemaConfigError extends Error {
  constructor(
    message: string,
    readonly code = "INVALID_POSTRUST_SCHEMAS",
  ) {
    super(message);
    this.name = "PostrustSchemaConfigError";
  }
}

export function normalizeCustomPostrustSchemas(value: unknown): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) {
    throw new PostrustSchemaConfigError("exposed_schemas must be an array of schema names");
  }
  if (value.length > MAX_CUSTOM_POSTRUST_SCHEMAS) {
    throw new PostrustSchemaConfigError(
      `exposed_schemas cannot contain more than ${MAX_CUSTOM_POSTRUST_SCHEMAS} schemas`,
    );
  }

  const normalized = value.map((entry) => {
    if (typeof entry !== "string") {
      throw new PostrustSchemaConfigError("exposed_schemas must contain only strings");
    }
    const schema = entry.trim().toLowerCase();
    if (!SCHEMA_NAME_PATTERN.test(schema)) {
      throw new PostrustSchemaConfigError(`Invalid Postrust schema name: ${entry}`);
    }
    if (RESERVED_SCHEMAS.has(schema) || schema.startsWith("pg_")
      || schema.startsWith("supabase_") || schema.startsWith("supacloud_")) {
      throw new PostrustSchemaConfigError(`Schema is reserved by the platform: ${schema}`);
    }
    return schema;
  });

  return [...new Set(normalized)].sort();
}

export function projectCustomPostrustSchemas(projectConfig: unknown): string[] {
  const config = normalizeProjectConfig(projectConfig);
  const postrust = config["postrust"];
  if (!postrust || typeof postrust !== "object" || Array.isArray(postrust)) return [];
  return normalizeCustomPostrustSchemas((postrust as Record<string, unknown>)["exposed_schemas"]);
}

export function effectivePostrustSchemas(
  customSchemas: readonly string[],
  includePgmqPublic = false,
): string[] {
  return [
    ...BASE_POSTRUST_SCHEMAS,
    ...(includePgmqPublic ? ["pgmq_public"] : []),
    ...customSchemas,
  ];
}

export function postrustSchemasRevision(customSchemas: readonly string[]): string {
  return createHash("sha256").update(JSON.stringify([...customSchemas])).digest("hex");
}
