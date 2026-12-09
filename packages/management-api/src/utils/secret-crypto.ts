import { config } from "../config";
import {
  decryptSecretWithKey,
  encryptSecretWithKey,
  isEncryptedSecret,
} from "./secret-crypto-core";
import {
  decryptEnvelopeSync,
  isEnvelopeSecret,
  LocalKmsKeyProvider,
  parseEnvelopeSecret,
} from "./kms-envelope";
export {
  decryptSecretWithKey,
  encryptSecretWithKey,
  isEncryptedSecret,
  secretEncryptionKeyFingerprint,
} from "./secret-crypto-core";

function currentEncryptionKey(): string {
  if (config.secretsEncryptionKey === config.masterToken) {
    throw new Error("SECRETS_ENCRYPTION_KEY must be independent from MASTER_TOKEN");
  }
  return config.secretsEncryptionKey;
}

function localEnvelopeProviderForHeader(keyId: string, keyVersion: number): LocalKmsKeyProvider {
  const currentKey = currentEncryptionKey();
  const historical = config.legacySecretsEncryptionKey && config.legacySecretsEncryptionKey.length >= 32
    ? [{ keyId, keyVersion: Math.max(1, keyVersion - 1), material: config.legacySecretsEncryptionKey }, { keyId, keyVersion, material: config.legacySecretsEncryptionKey }]
    : [];
  const provider = new LocalKmsKeyProvider({
    activeKeyId: keyId,
    activeKeyVersion: keyVersion,
    activeMaterial: currentKey,
    historicalKeys: [],
  });
  for (const entry of historical) {
    if (entry.keyVersion !== keyVersion) {
      provider.registerKey(entry.keyId, entry.keyVersion, entry.material);
    }
  }
  return provider;
}

export function encryptSecret(value: string): string {
  return encryptSecretWithKey(value, currentEncryptionKey());
}

export function decryptSecret(value: string): string {
  if (isEnvelopeSecret(value)) {
    const { header } = parseEnvelopeSecret(value);
    const provider = localEnvelopeProviderForHeader(header.kid, header.ver);
    try {
      return decryptEnvelopeSync(value, provider);
    } catch (error: unknown) {
      if (config.legacySecretsEncryptionKey && config.legacySecretsEncryptionKey.length >= 32) {
        const legacyProvider = new LocalKmsKeyProvider({
          activeKeyId: header.kid,
          activeKeyVersion: header.ver,
          activeMaterial: config.legacySecretsEncryptionKey,
        });
        return decryptEnvelopeSync(value, legacyProvider);
      }
      throw error;
    }
  }
  return decryptSecretWithKey(value, currentEncryptionKey());
}

export function encryptSecretIfNeeded(value: string): string {
  return isEncryptedSecret(value) ? value : encryptSecret(value);
}

export function decryptSecretIfNeeded(value: string): string {
  return decryptSecret(value);
}
