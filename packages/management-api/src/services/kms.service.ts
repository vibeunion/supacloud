import type { SQL } from "bun";
import { config } from "../config";
import { sql as defaultSql } from "../db";
import {
  decryptEnvelope,
  encryptEnvelope,
  HttpExternalKmsProvider,
  isEnvelopeSecret,
  KmsEnvelopeError,
  kmsKeyFingerprint,
  LocalKmsKeyProvider,
  parseEnvelopeSecret,
  rewrapEnvelope,
  type KmsEnvelopeContext,
  type KmsKeyProvider,
  type KmsProviderKind,
} from "../utils/kms-envelope";
import {
  decryptSecretWithKey,
  isEncryptedSecret,
} from "../utils/secret-crypto-core";

export type KmsAuditOperation = "encrypt" | "decrypt" | "rewrap" | "rotate_key" | "register_key";

export type KmsAuditEntry = {
  id?: string;
  project_ref: string | null;
  operation: KmsAuditOperation;
  key_id: string;
  key_version: number;
  provider: KmsProviderKind;
  scope?: string | null;
  secret_name?: string | null;
  actor: string;
  status: "ok" | "error";
  error_code?: string | null;
  created_at?: string;
};

export type KmsKeyRecord = {
  id: string;
  project_ref: string | null;
  key_id: string;
  key_version: number;
  provider: KmsProviderKind;
  purpose: "envelope" | "signing";
  status: "active" | "rotating" | "retired" | "disabled";
  fingerprint: string;
  rotated_at: string | null;
  created_at: string;
  updated_at: string;
};

export type KmsServiceOptions = {
  db?: SQL;
  provider?: KmsKeyProvider;
  activeMaterial?: string;
  legacyMaterial?: string;
};

export function createDefaultKmsProvider(options?: {
  activeMaterial?: string | undefined;
  legacyMaterial?: string | undefined;
  keyId?: string | undefined;
  keyVersion?: number | undefined;
}): KmsKeyProvider {
  const keyId = options?.keyId ?? config.kmsKeyId;
  const keyVersion = options?.keyVersion ?? 1;
  if (config.kmsProvider === "external-http" && config.kmsEndpoint) {
    return new HttpExternalKmsProvider({
      endpoint: config.kmsEndpoint,
      activeKeyId: keyId,
      activeKeyVersion: keyVersion,
      token: config.kmsToken || undefined,
      allowPrivateEndpoint: config.kmsAllowPrivateEndpoint,
    });
  }
  const activeMaterial = options?.activeMaterial ?? config.secretsEncryptionKey;
  const legacyMaterial = options?.legacyMaterial ?? config.legacySecretsEncryptionKey;
  const historical = legacyMaterial && legacyMaterial.length >= 32
    ? [{ keyId, keyVersion: Math.max(1, keyVersion - 1), material: legacyMaterial }]
    : [];
  const provider = new LocalKmsKeyProvider({
    activeKeyId: keyId,
    activeKeyVersion: keyVersion,
    activeMaterial,
    historicalKeys: historical,
  });
  if (legacyMaterial && legacyMaterial.length >= 32 && keyVersion === 1) {
    // Allow decrypting v1 envelopes sealed before rotation when legacy key matches v1
    provider.registerKey(`${keyId}:legacy`, 1, legacyMaterial);
  }
  return provider;
}

export class KmsService {
  private readonly db: SQL;
  private providerOverride?: KmsKeyProvider | undefined;
  private readonly activeMaterialOverride?: string | undefined;
  private readonly legacyMaterialOverride?: string | undefined;
  private readonly projectKeyVersions = new Map<string, number>();

  constructor(options: KmsServiceOptions = {}) {
    this.db = options.db ?? defaultSql;
    this.providerOverride = options.provider;
    this.activeMaterialOverride = options.activeMaterial;
    this.legacyMaterialOverride = options.legacyMaterial;
  }

  private async resolveProvider(projectRef?: string | null, keyVersion?: number): Promise<KmsKeyProvider> {
    if (this.providerOverride) return this.providerOverride;
    const keyId = projectRef ? `${config.kmsKeyId}:${projectRef}` : config.kmsKeyId;
    let activeVersion = keyVersion ?? (projectRef ? this.projectKeyVersions.get(projectRef) : undefined) ?? 1;
    if (!keyVersion && projectRef) {
      try {
        const [row] = await this.db`
          SELECT key_version FROM kms_keys
          WHERE project_ref = ${projectRef} AND status = 'active' AND purpose = 'envelope'
          ORDER BY key_version DESC
          LIMIT 1
        ` as Array<{ key_version: number }>;
        if (row && Number.isInteger(row.key_version) && row.key_version > 0) {
          activeVersion = row.key_version;
          this.projectKeyVersions.set(projectRef, activeVersion);
        }
      } catch {
        // Fallback to version 1 when table is not yet initialized or in mocked unit tests
      }
    }
    return createDefaultKmsProvider({
      activeMaterial: this.activeMaterialOverride,
      legacyMaterial: this.legacyMaterialOverride,
      keyId,
      keyVersion: activeVersion,
    });
  }

  private async recordAudit(entry: KmsAuditEntry, db: SQL = this.db): Promise<void> {
    try {
      await db`
        INSERT INTO kms_audit_logs (
          project_ref, operation, key_id, key_version, provider,
          scope, secret_name, actor, status, error_code
        ) VALUES (
          ${entry.project_ref},
          ${entry.operation},
          ${entry.key_id},
          ${entry.key_version},
          ${entry.provider},
          ${entry.scope ?? null},
          ${entry.secret_name ?? null},
          ${entry.actor},
          ${entry.status},
          ${entry.error_code ?? null}
        )
      `;
    } catch {
      // Non-fatal in environments where control-plane audit table isn't provisioned yet
    }
  }

  async encrypt(
    plaintext: string,
    context: KmsEnvelopeContext = {},
    options: { actor?: string; db?: SQL; skipAudit?: boolean } = {},
  ): Promise<{ ciphertext: string; keyId: string; keyVersion: number; provider: KmsProviderKind }> {
    const provider = await this.resolveProvider(context.projectRef);
    try {
      const { ciphertext, header } = await encryptEnvelope(plaintext, provider, context);
      if (!options.skipAudit) {
        await this.recordAudit({
          project_ref: context.projectRef ?? null,
          operation: "encrypt",
          key_id: header.kid,
          key_version: header.ver,
          provider: header.provider,
          scope: context.scope ?? null,
          secret_name: context.name ?? null,
          actor: options.actor ?? "system",
          status: "ok",
        }, options.db);
      }
      return {
        ciphertext,
        keyId: header.kid,
        keyVersion: header.ver,
        provider: header.provider,
      };
    } catch (error: unknown) {
      if (!options.skipAudit) {
        await this.recordAudit({
          project_ref: context.projectRef ?? null,
          operation: "encrypt",
          key_id: provider.activeKeyId,
          key_version: provider.activeKeyVersion,
          provider: provider.provider,
          scope: context.scope ?? null,
          secret_name: context.name ?? null,
          actor: options.actor ?? "system",
          status: "error",
          error_code: error instanceof KmsEnvelopeError ? error.code : "kms_encrypt_error",
        }, options.db);
      }
      throw error;
    }
  }

  async decrypt(
    ciphertext: string,
    context: KmsEnvelopeContext = {},
    options: { actor?: string; db?: SQL; skipAudit?: boolean } = {},
  ): Promise<string> {
    if (!isEncryptedSecret(ciphertext)) return ciphertext;

    if (!isEnvelopeSecret(ciphertext)) {
      const material = this.activeMaterialOverride ?? config.secretsEncryptionKey;
      try {
        const plaintext = decryptSecretWithKey(ciphertext, material);
        if (!options.skipAudit) {
          await this.recordAudit({
            project_ref: context.projectRef ?? null,
            operation: "decrypt",
            key_id: `${config.kmsKeyId}:legacy-v1`,
            key_version: 1,
            provider: "local",
            scope: context.scope ?? null,
            secret_name: context.name ?? null,
            actor: options.actor ?? "system",
            status: "ok",
          }, options.db);
        }
        return plaintext;
      } catch (primaryErr) {
        const legacy = this.legacyMaterialOverride ?? config.legacySecretsEncryptionKey;
        if (legacy && legacy.length >= 32) {
          return decryptSecretWithKey(ciphertext, legacy);
        }
        throw primaryErr;
      }
    }

    const { header } = parseEnvelopeSecret(ciphertext);
    const provider = await this.resolveProvider(context.projectRef, header.ver);
    try {
      const { plaintext } = await decryptEnvelope(ciphertext, provider, context);
      if (!options.skipAudit) {
        await this.recordAudit({
          project_ref: context.projectRef ?? null,
          operation: "decrypt",
          key_id: header.kid,
          key_version: header.ver,
          provider: header.provider,
          scope: context.scope ?? null,
          secret_name: context.name ?? null,
          actor: options.actor ?? "system",
          status: "ok",
        }, options.db);
      }
      return plaintext;
    } catch (error: unknown) {
      const legacy = this.legacyMaterialOverride ?? config.legacySecretsEncryptionKey;
      if (legacy && legacy.length >= 32 && header.provider === "local") {
        const legacyProvider = new LocalKmsKeyProvider({
          activeKeyId: header.kid,
          activeKeyVersion: header.ver,
          activeMaterial: legacy,
        });
        const { plaintext } = await decryptEnvelope(ciphertext, legacyProvider, context);
        return plaintext;
      }
      if (!options.skipAudit) {
        await this.recordAudit({
          project_ref: context.projectRef ?? null,
          operation: "decrypt",
          key_id: header.kid,
          key_version: header.ver,
          provider: header.provider,
          scope: context.scope ?? null,
          secret_name: context.name ?? null,
          actor: options.actor ?? "system",
          status: "error",
          error_code: error instanceof KmsEnvelopeError ? error.code : "kms_decrypt_error",
        }, options.db);
      }
      throw error;
    }
  }

  async rewrap(
    ciphertext: string,
    context: KmsEnvelopeContext = {},
    options: { actor?: string; db?: SQL; targetVersion?: number } = {},
  ): Promise<{ ciphertext: string; keyId: string; keyVersion: number; upgradedFromLegacy: boolean }> {
    if (!isEnvelopeSecret(ciphertext)) {
      const plaintext = await this.decrypt(ciphertext, context, { ...options, skipAudit: true });
      const sealed = await this.encrypt(plaintext, context, { ...options, skipAudit: true });
      await this.recordAudit({
        project_ref: context.projectRef ?? null,
        operation: "rewrap",
        key_id: sealed.keyId,
        key_version: sealed.keyVersion,
        provider: sealed.provider,
        scope: context.scope ?? null,
        secret_name: context.name ?? null,
        actor: options.actor ?? "system",
        status: "ok",
      }, options.db);
      return {
        ciphertext: sealed.ciphertext,
        keyId: sealed.keyId,
        keyVersion: sealed.keyVersion,
        upgradedFromLegacy: true,
      };
    }

    const { header } = parseEnvelopeSecret(ciphertext);
    const sourceProvider = await this.resolveProvider(context.projectRef, header.ver);
    const targetProvider = await this.resolveProvider(context.projectRef, options.targetVersion);
    const rewrapped = await rewrapEnvelope(ciphertext, sourceProvider, targetProvider, context);
    await this.recordAudit({
      project_ref: context.projectRef ?? null,
      operation: "rewrap",
      key_id: rewrapped.header.kid,
      key_version: rewrapped.header.ver,
      provider: rewrapped.header.provider,
      scope: context.scope ?? null,
      secret_name: context.name ?? null,
      actor: options.actor ?? "system",
      status: "ok",
    }, options.db);
    return {
      ciphertext: rewrapped.ciphertext,
      keyId: rewrapped.header.kid,
      keyVersion: rewrapped.header.ver,
      upgradedFromLegacy: false,
    };
  }

  async rotateProjectKey(
    projectRef: string,
    actor = "system",
    db: SQL = this.db,
  ): Promise<{
    project_ref: string;
    key_id: string;
    previous_version: number;
    new_version: number;
    rewrapped_count: number;
  }> {
    const keyId = `${config.kmsKeyId}:${projectRef}`;
    const material = this.activeMaterialOverride ?? config.secretsEncryptionKey;
    return db.begin(async (tx) => {
      const transaction = tx as SQL;
      const [currentKey] = await transaction`
        SELECT COALESCE(MAX(key_version), 1) AS current_version
        FROM kms_keys
        WHERE key_id = ${keyId} AND purpose = 'envelope'
      ` as Array<{ current_version: number }>;
      const previousVersion = Number(currentKey?.current_version ?? 1);
      const nextVersion = previousVersion + 1;
      const fingerprint = kmsKeyFingerprint(material, keyId, nextVersion);

      await transaction`
        UPDATE kms_keys
        SET status = 'retired', rotated_at = NOW(), updated_at = NOW()
        WHERE key_id = ${keyId} AND status = 'active' AND purpose = 'envelope'
      `;
      await transaction`
        INSERT INTO kms_keys (
          project_ref, key_id, key_version, provider, purpose, status, fingerprint
        ) VALUES (
          ${projectRef}, ${keyId}, ${nextVersion}, ${config.kmsProvider}, 'envelope', 'active', ${fingerprint}
        )
        ON CONFLICT (key_id, key_version)
        DO UPDATE SET status = 'active', fingerprint = EXCLUDED.fingerprint, updated_at = NOW()
      `;

      this.projectKeyVersions.set(projectRef, nextVersion);
      let rewrappedCount = 0;

      const controlRows = await transaction`
        SELECT scope, name, value_encrypted
        FROM project_control_secrets
        WHERE project_ref = ${projectRef}
      ` as Array<{ scope: string; name: string; value_encrypted: string }>;
      for (const row of controlRows) {
        const result = await this.rewrap(
          row.value_encrypted,
          { projectRef, scope: row.scope, name: row.name },
          { actor, db: transaction, targetVersion: nextVersion },
        );
        await transaction`
          UPDATE project_control_secrets
          SET value_encrypted = ${result.ciphertext}, updated_at = NOW()
          WHERE project_ref = ${projectRef} AND scope = ${row.scope} AND name = ${row.name}
        `;
        rewrappedCount += 1;
      }

      const secretRows = await transaction`
        SELECT id, name, value
        FROM project_secrets
        WHERE project_ref = ${projectRef}
      ` as Array<{ id: string; name: string; value: string }>;
      for (const row of secretRows) {
        if (!row.value) continue;
        const result = await this.rewrap(
          row.value,
          { projectRef, scope: "project-secret", name: row.name },
          { actor, db: transaction, targetVersion: nextVersion },
        );
        await transaction`
          UPDATE project_secrets
          SET value = ${result.ciphertext}, updated_at = NOW()
          WHERE id = ${row.id}
        `;
        rewrappedCount += 1;
      }

      try {
        const pipelineRows = await transaction`
          SELECT id, destination_secret_encrypted
          FROM project_pipelines
          WHERE project_ref = ${projectRef} AND destination_secret_encrypted IS NOT NULL
        ` as Array<{ id: string; destination_secret_encrypted: string }>;
        for (const row of pipelineRows) {
          const result = await this.rewrap(
            row.destination_secret_encrypted,
            { projectRef, scope: "pipeline", name: row.id },
            { actor, db: transaction, targetVersion: nextVersion },
          );
          await transaction`
            UPDATE project_pipelines
            SET destination_secret_encrypted = ${result.ciphertext}, updated_at = NOW()
            WHERE id = ${row.id}
          `;
          rewrappedCount += 1;
        }
      } catch {
        // Ignore if project_pipelines is absent in lightweight schemas
      }

      await this.recordAudit({
        project_ref: projectRef,
        operation: "rotate_key",
        key_id: keyId,
        key_version: nextVersion,
        provider: config.kmsProvider,
        actor,
        status: "ok",
      }, transaction);

      return {
        project_ref: projectRef,
        key_id: keyId,
        previous_version: previousVersion,
        new_version: nextVersion,
        rewrapped_count: rewrappedCount,
      };
    });
  }

  async listKeys(projectRef: string, db: SQL = this.db): Promise<KmsKeyRecord[]> {
    const rows = await db`
      SELECT id, project_ref, key_id, key_version, provider, purpose, status,
             fingerprint, rotated_at, created_at, updated_at
      FROM kms_keys
      WHERE project_ref = ${projectRef} OR project_ref IS NULL
      ORDER BY key_version DESC, created_at DESC
    ` as Array<Record<string, unknown>>;

    if (rows.length === 0) {
      const keyId = `${config.kmsKeyId}:${projectRef}`;
      const version = this.projectKeyVersions.get(projectRef) ?? 1;
      const material = this.activeMaterialOverride ?? config.secretsEncryptionKey;
      const now = new Date().toISOString();
      return [{
        id: "default",
        project_ref: projectRef,
        key_id: keyId,
        key_version: version,
        provider: config.kmsProvider,
        purpose: "envelope",
        status: "active",
        fingerprint: material.length >= 32 ? kmsKeyFingerprint(material, keyId, version) : "unconfigured",
        rotated_at: null,
        created_at: now,
        updated_at: now,
      }];
    }

    return rows.map((row) => ({
      id: String(row["id"]),
      project_ref: row["project_ref"] ? String(row["project_ref"]) : null,
      key_id: String(row["key_id"]),
      key_version: Number(row["key_version"]),
      provider: (row["provider"] === "external-http" ? "external-http" : "local"),
      purpose: (row["purpose"] === "signing" ? "signing" : "envelope"),
      status: String(row["status"]) as KmsKeyRecord["status"],
      fingerprint: String(row["fingerprint"]),
      rotated_at: row["rotated_at"] ? new Date(String(row["rotated_at"])).toISOString() : null,
      created_at: new Date(String(row["created_at"])).toISOString(),
      updated_at: new Date(String(row["updated_at"])).toISOString(),
    }));
  }

  async listAuditLogs(
    projectRef: string,
    limit = 50,
    db: SQL = this.db,
  ): Promise<KmsAuditEntry[]> {
    const bounded = Math.max(1, Math.min(200, Math.trunc(limit)));
    const rows = await db`
      SELECT id, project_ref, operation, key_id, key_version, provider,
             scope, secret_name, actor, status, error_code, created_at
      FROM kms_audit_logs
      WHERE project_ref = ${projectRef}
      ORDER BY created_at DESC
      LIMIT ${bounded}
    ` as Array<Record<string, unknown>>;

    return rows.map((row) => ({
      id: String(row["id"]),
      project_ref: row["project_ref"] ? String(row["project_ref"]) : null,
      operation: String(row["operation"]) as KmsAuditOperation,
      key_id: String(row["key_id"]),
      key_version: Number(row["key_version"]),
      provider: (row["provider"] === "external-http" ? "external-http" : "local"),
      scope: row["scope"] ? String(row["scope"]) : null,
      secret_name: row["secret_name"] ? String(row["secret_name"]) : null,
      actor: String(row["actor"]),
      status: (row["status"] === "error" ? "error" : "ok"),
      error_code: row["error_code"] ? String(row["error_code"]) : null,
      created_at: new Date(String(row["created_at"])).toISOString(),
    }));
  }
}

export const kmsService = new KmsService();
