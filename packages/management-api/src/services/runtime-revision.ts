import { createHash, createHmac } from "node:crypto";
import { config } from "../config";

export const ATTESTED_REVISION_PATTERN = /^hmac-sha256:[a-f0-9]{64}$/;
export const SHA256_HEX_PATTERN = /^[a-f0-9]{64}$/;

const POSTRUST_CONFIG_REVISION_DOMAIN = "postgrest-config";
const INTERIM_POSTRUST_CONFIG_REVISION_DOMAIN = "postrust-config";
const POSTRUST_RUNTIME_SPEC_DOMAIN = "postrust-runtime-spec";

export interface PostrustHostRuntimeSpec {
  unitTemplateSha256: string;
  launcherSha256: string;
  binarySha256: string;
}

export interface PostrustRuntimeSpecMaterial extends PostrustHostRuntimeSpec {
  configRevision: string;
}

function attestedRevision(
  domain:
    | "runtime-env"
    | typeof POSTRUST_CONFIG_REVISION_DOMAIN
    | typeof INTERIM_POSTRUST_CONFIG_REVISION_DOMAIN
    | typeof POSTRUST_RUNTIME_SPEC_DOMAIN,
  projectRef: string,
  canonicalPayload: string,
): string {
  const digest = createHmac("sha256", config.secretsEncryptionKey)
    .update(`supacloud:${domain}:v1\0`, "utf8")
    .update(projectRef, "utf8")
    .update("\0", "utf8")
    .update(canonicalPayload, "utf8")
    .digest("hex");
  return `hmac-sha256:${digest}`;
}

export function canonicalRuntimeEnv(env: Record<string, string>): string {
  return JSON.stringify(
    Object.keys(env).sort().map((name) => [name, env[name]]),
  );
}

export function runtimeEnvRevision(
  projectRef: string,
  env: Record<string, string>,
): string {
  return attestedRevision("runtime-env", projectRef, canonicalRuntimeEnv(env));
}

export function edgeRuntimeEnvProof(
  projectRef: string,
  env: Record<string, string>,
): string {
  if (!config.edgeRuntimeMasterKey) {
    throw new Error("Edge Runtime master key is unavailable");
  }
  const digest = createHmac("sha256", config.edgeRuntimeMasterKey)
    .update("supacloud:edge-runtime-env-proof:v1\0", "utf8")
    .update(projectRef, "utf8")
    .update("\0", "utf8")
    .update(canonicalRuntimeEnv(env), "utf8")
    .digest("hex");
  return `hmac-sha256:${digest}`;
}

export function canonicalPostrustConfig(content: string): string {
  return `${content.replace(/\n*$/, "")}\n`;
}

export function postrustConfigRevision(projectRef: string, content: string): string {
  // The digest is embedded in persisted generation filenames, so its domain
  // stays on the original value even though the component was renamed.
  return attestedRevision(
    POSTRUST_CONFIG_REVISION_DOMAIN,
    projectRef,
    canonicalPostrustConfig(content),
  );
}

export function interimPostrustConfigRevision(projectRef: string, content: string): string {
  return attestedRevision(
    INTERIM_POSTRUST_CONFIG_REVISION_DOMAIN,
    projectRef,
    canonicalPostrustConfig(content),
  );
}

function assertValidHostRuntimeSpec(spec: PostrustHostRuntimeSpec): void {
  for (const [label, digest] of [
    ["unitTemplateSha256", spec.unitTemplateSha256],
    ["launcherSha256", spec.launcherSha256],
    ["binarySha256", spec.binarySha256],
  ] as const) {
    if (!SHA256_HEX_PATTERN.test(digest)) {
      throw new Error(`Invalid Postrust ${label} in runtime spec`);
    }
  }
}

export function postrustHostSpecSha256(spec: PostrustHostRuntimeSpec): string {
  assertValidHostRuntimeSpec(spec);
  return createHash("sha256")
    .update(
      JSON.stringify([
        ["binary_sha256", spec.binarySha256],
        ["launcher_sha256", spec.launcherSha256],
        ["unit_template_sha256", spec.unitTemplateSha256],
      ]),
      "utf8",
    )
    .digest("hex");
}

export function canonicalPostrustRuntimeSpec(spec: PostrustRuntimeSpecMaterial): string {
  if (!ATTESTED_REVISION_PATTERN.test(spec.configRevision)) {
    throw new Error("Invalid Postrust config revision in runtime spec");
  }
  assertValidHostRuntimeSpec(spec);
  return JSON.stringify([
    ["binary_sha256", spec.binarySha256],
    ["config_revision", spec.configRevision],
    ["launcher_sha256", spec.launcherSha256],
    ["unit_template_sha256", spec.unitTemplateSha256],
  ]);
}

export function postrustRuntimeSpecRevision(
  projectRef: string,
  spec: PostrustRuntimeSpecMaterial,
): string {
  return attestedRevision(
    POSTRUST_RUNTIME_SPEC_DOMAIN,
    projectRef,
    canonicalPostrustRuntimeSpec(spec),
  );
}

export function revisionHex(revision: string): string {
  if (!ATTESTED_REVISION_PATTERN.test(revision)) {
    throw new Error("Invalid attested revision");
  }
  return revision.slice("hmac-sha256:".length);
}
