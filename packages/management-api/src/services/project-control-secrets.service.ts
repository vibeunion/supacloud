import type { SQL } from "bun";
import { sql } from "../db";
import { decryptSecretIfNeeded, encryptSecretIfNeeded } from "../utils/secret-crypto";
import { isEncryptedSecret } from "../utils/secret-crypto-core";
import { isEnvelopeSecret } from "../utils/kms-envelope";
import { kmsService } from "./kms.service";
import { ValidationError } from "../utils/errors";
import { PROJECT_STORAGE_SECRET } from "./project-storage-contract";

export const CONTROL_SECRET_SCOPES = [
  "captcha",
  "connector",
  "auth-hook",
  "sms-provider",
  "wrapper",
  "notification",
  "ai-provider",
  "inbound-webhook",
  "inbound-email",
  "moderation",
  "audit-sink",
  "rtc",
  "app-secret",
] as const;
export type ControlSecretScope = (typeof CONTROL_SECRET_SCOPES)[number];
export type ManagedControlSecretScope = ControlSecretScope | "webhook";

const MASKED_VALUE = "********";
const SECRET_NAME_PATTERN = /^[a-z][a-z0-9_.-]{0,127}$/;

export type ControlSecretStatus = {
  scope: ControlSecretScope;
  name: string;
  configured: boolean;
  value: string;
  updated_at: string | null;
};

export class ControlSecretUnavailableError extends Error {
  constructor(scope: ControlSecretScope, name: string, projectRef: string) {
    super(`Missing managed ${scope} secret "${name}" for project ${projectRef}`);
    this.name = "ControlSecretUnavailableError";
  }
}

function assertNonStorageSecret(scope: string, name: string): void {
  if (scope === PROJECT_STORAGE_SECRET.scope && name === PROJECT_STORAGE_SECRET.name) {
    throw new ValidationError("Use the project storage configuration endpoint for this managed secret");
  }
}

function assertScope(scope: string): asserts scope is ControlSecretScope {
  if (!(CONTROL_SECRET_SCOPES as readonly string[]).includes(scope)) {
    throw new ValidationError(`Unsupported control secret scope: ${scope}`);
  }
}

function assertManagedScope(scope: string): asserts scope is ManagedControlSecretScope {
  if (!(CONTROL_SECRET_SCOPES as readonly string[]).includes(scope) && scope !== "webhook") {
    throw new ValidationError(`Unsupported managed secret scope: ${scope}`);
  }
}

function assertName(name: string): void {
  if (!SECRET_NAME_PATTERN.test(name)) {
    throw new ValidationError("Secret name must start with a lowercase letter and contain only lowercase letters, numbers, dot, dash, or underscore");
  }
}

function statusFromRow(scope: ControlSecretScope, name: string, row?: Record<string, unknown>): ControlSecretStatus {
  return {
    scope,
    name,
    configured: Boolean(row),
    value: MASKED_VALUE,
    updated_at: row?.["updated_at"] ? new Date(String(row["updated_at"])).toISOString() : null,
  };
}

type ManagedSecretKey = {
  projectRef: string;
  scope: ManagedControlSecretScope;
  name: string;
};

type ManagedSecretWrite = ManagedSecretKey & { secretValue: string };

export async function storeManagedControlSecret(database: SQL, input: ManagedSecretWrite): Promise<void> {
  assertManagedScope(input.scope);
  assertName(input.name);
  if (!input.secretValue) throw new ValidationError("Secret value must not be empty");
  let encrypted: string;
  if (isEncryptedSecret(input.secretValue)) {
    encrypted = input.secretValue;
  } else {
    const candidate = encryptSecretIfNeeded(input.secretValue);
    encrypted = candidate.startsWith("enc:v1:")
      ? (await kmsService.encrypt(
        input.secretValue,
        { projectRef: input.projectRef, scope: input.scope, name: input.name },
        { db: database },
      )).ciphertext
      : candidate;
  }
  await database`
    INSERT INTO project_control_secrets (project_ref, scope, name, value_encrypted)
    VALUES (${input.projectRef}, ${input.scope}, ${input.name}, ${encrypted})
    ON CONFLICT (project_ref, scope, name)
    DO UPDATE SET value_encrypted = EXCLUDED.value_encrypted, updated_at = NOW()
  `;
}

export async function removeManagedControlSecret(database: SQL, input: ManagedSecretKey): Promise<void> {
  assertManagedScope(input.scope);
  assertName(input.name);
  await database`
    DELETE FROM project_control_secrets
    WHERE project_ref = ${input.projectRef} AND scope = ${input.scope} AND name = ${input.name}
  `;
}

export async function readManagedControlSecret(database: SQL, input: ManagedSecretKey): Promise<string | null> {
  assertManagedScope(input.scope);
  assertName(input.name);
  const [secretRow] = await database`
    SELECT value_encrypted
    FROM project_control_secrets
    WHERE project_ref = ${input.projectRef} AND scope = ${input.scope} AND name = ${input.name}
    LIMIT 1
  ` as Array<Record<string, unknown>>;
  if (typeof secretRow?.["value_encrypted"] !== "string") return null;
  const raw = secretRow["value_encrypted"];
  if (isEnvelopeSecret(raw)) {
    return kmsService.decrypt(
      raw,
      { projectRef: input.projectRef, scope: input.scope, name: input.name },
      { db: database },
    );
  }
  return decryptSecretIfNeeded(raw);
}

export const projectControlSecretsService = {
  mask: MASKED_VALUE,

  async getStatus(projectRef: string, scope: string, name: string): Promise<ControlSecretStatus> {
    assertScope(scope);
    assertName(name);
    const [row] = await sql`
      SELECT updated_at
      FROM project_control_secrets
      WHERE project_ref = ${projectRef} AND scope = ${scope} AND name = ${name}
      LIMIT 1
    ` as Array<Record<string, unknown>>;
    return statusFromRow(scope, name, row);
  },

  async listStatuses(projectRef: string, scope: string): Promise<ControlSecretStatus[]> {
    assertScope(scope);
    const rows = await sql`
      SELECT name, updated_at
      FROM project_control_secrets
      WHERE project_ref = ${projectRef} AND scope = ${scope}
      ORDER BY name
    ` as Array<Record<string, unknown>>;
    return rows.map((row) => statusFromRow(scope, String(row["name"]), row));
  },

  async upsert(projectRef: string, scope: string, name: string, value: string): Promise<ControlSecretStatus> {
    assertScope(scope);
    assertNonStorageSecret(scope, name);
    await storeManagedControlSecret(sql, { projectRef, scope, name, secretValue: value });
    return this.getStatus(projectRef, scope, name);
  },

  async remove(projectRef: string, scope: string, name: string): Promise<ControlSecretStatus> {
    assertScope(scope);
    assertNonStorageSecret(scope, name);
    await removeManagedControlSecret(sql, { projectRef, scope, name });
    return statusFromRow(scope, name);
  },

  /** Internal runtime-only read. Never expose this value from an HTTP route. */
  async readValue(projectRef: string, scope: string, name: string): Promise<string | null> {
    assertScope(scope);
    assertNonStorageSecret(scope, name);
    return readManagedControlSecret(sql, { projectRef, scope, name });
  },

  async readRequiredValue(projectRef: string, scope: string, name: string): Promise<string> {
    assertScope(scope);
    assertName(name);
    const value = await this.readValue(projectRef, scope, name);
    if (!value) throw new ControlSecretUnavailableError(scope, name, projectRef);
    return value;
  },
};

export function isControlSecretScope(value: string): value is ControlSecretScope {
  return (CONTROL_SECRET_SCOPES as readonly string[]).includes(value);
}
