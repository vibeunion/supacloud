import { Type, type Static } from "typebox";
import { Value } from "typebox/value";
import { ApplicationActivationIdSchema } from "./application-activation";
import {
  ApplicationConfigurationIdSchema, ApplicationConfigurationWriteSchema,
} from "./application-configuration";
import { ApplicationIdSchema, ApplicationReleaseIdSchema } from "./application-release";

const closed = { additionalProperties: false } as const;
const sha256 = ApplicationReleaseIdSchema;
const nullableActivation = Type.Union([ApplicationActivationIdSchema, Type.Null()]);

/** Server resolves the current Web CAS when this release is bound to a deployment. */
export const ApplicationDeployWebReleaseSchema = Type.Object({
  deployment_id: Type.String({ pattern: "^[A-Za-z0-9_-]{1,128}$" }),
  release_id: sha256,
}, closed);

export const ApplicationDeployCutoverSchema = Type.Object({
  retire_frontend_ids: Type.Optional(Type.Array(
    Type.String({ pattern: "^[A-Za-z0-9_-]{1,64}$" }),
    { maxItems: 32, uniqueItems: true },
  )),
  strip_api_domains: Type.Optional(Type.Array(
    Type.String({ minLength: 1, maxLength: 253 }),
    { maxItems: 32, uniqueItems: true },
  )),
  disable_schedules: Type.Optional(Type.Array(
    Type.String({ minLength: 1, maxLength: 253 }),
    { maxItems: 64, uniqueItems: true },
  )),
  managed_gateway_routes: Type.Optional(Type.Array(
    Type.Record(Type.String(), Type.Unknown()),
    { maxItems: 50 },
  )),
  archive_dir: Type.Optional(Type.String({ minLength: 1, maxLength: 512 })),
}, closed);

export const ApplicationDeployCutoverReceiptSchema = Type.Object({
  archived_frontends: Type.Array(Type.String({ pattern: "^[A-Za-z0-9_-]{1,64}$" })),
  stripped_api_domains: Type.Array(Type.String({ minLength: 1, maxLength: 253 })),
  disabled_schedules: Type.Array(Type.String({ minLength: 1, maxLength: 253 })),
  upserted_route_ids: Type.Array(Type.String({ pattern: "^[A-Za-z0-9_-]{1,64}$" })),
  gateway_config_hash: Type.String(),
}, closed);

export const ApplicationReleasePruneRequestSchema = Type.Object({
  keep: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })),
  dry_run: Type.Optional(Type.Boolean()),
}, closed);

export const ApplicationReleasePruneResultSchema = Type.Object({
  schema: Type.Literal("supacloud.application-release-prune.v1"),
  project_ref: Type.String({ pattern: "^[a-z0-9_-]{1,20}$" }),
  application_id: ApplicationIdSchema,
  environment_id: ApplicationIdSchema,
  keep: Type.Integer({ minimum: 1, maximum: 100 }),
  dry_run: Type.Boolean(),
  kept_release_ids: Type.Array(sha256),
  pruned_release_ids: Type.Array(sha256),
  retired_activation_ids: Type.Array(ApplicationActivationIdSchema),
  pruned_runtime_activation_ids: Type.Array(ApplicationActivationIdSchema),
}, closed);

export const ApplicationDeployRequestSchema = Type.Object({
  mutation_id: ApplicationActivationIdSchema,
  release_id: sha256,
  configuration_id: Type.Optional(ApplicationConfigurationIdSchema),
  configuration_write: Type.Optional(ApplicationConfigurationWriteSchema),
  expected_plan_sha256: Type.Optional(sha256),
  approved_migration_digest: Type.Optional(sha256),
  web_release: Type.Optional(ApplicationDeployWebReleaseSchema),
  cutover: Type.Optional(ApplicationDeployCutoverSchema),
}, closed);

export const ApplicationBackendReceiptSchema = Type.Object({
  schema: Type.Literal("supacloud.application-backend-receipt.v1"),
  project_ref: Type.String({ pattern: "^[a-z0-9_-]{1,20}$" }),
  application_id: ApplicationIdSchema,
  environment_id: ApplicationIdSchema,
  release_id: sha256,
  manifest_sha256: sha256,
  mutation_id: ApplicationActivationIdSchema,
  plan_sha256: sha256,
  backup_id: Type.Union([Type.String(), Type.Null()]),
  before_ledger_digest: sha256,
  after_ledger_digest: sha256,
  applied_versions: Type.Array(Type.String({ pattern: "^\\d{1,20}$" }), { uniqueItems: true }),
  schema_reloaded: Type.Boolean(),
  postrust_healthy: Type.Boolean(),
}, closed);

export const ApplicationDeployResultSchema = Type.Object({
  schema: Type.Literal("supacloud.application-deploy.v1"),
  project_ref: Type.String({ pattern: "^[a-z0-9_-]{1,20}$" }),
  application_id: ApplicationIdSchema,
  environment_id: ApplicationIdSchema,
  mutation_id: ApplicationActivationIdSchema,
  release_id: sha256,
  configuration_id: ApplicationConfigurationIdSchema,
  activation_id: ApplicationActivationIdSchema,
  expected_activation_id: nullableActivation,
  plan_sha256: sha256,
  action: Type.Union([Type.Literal("activate"), Type.Literal("no-op")]),
  replayed: Type.Boolean(),
  execution_performed: Type.Boolean(),
  backend_receipt: ApplicationBackendReceiptSchema,
  web: Type.Optional(Type.Object({
    deployment_id: Type.String({ pattern: "^[A-Za-z0-9_-]{1,128}$" }),
    release_id: sha256,
    activation_id: ApplicationActivationIdSchema,
    replayed: Type.Boolean(),
  }, closed)),
  cutover: Type.Optional(ApplicationDeployCutoverReceiptSchema),
}, closed);

export type ApplicationDeployWebRelease = Static<typeof ApplicationDeployWebReleaseSchema>;
export type ApplicationDeployCutover = Static<typeof ApplicationDeployCutoverSchema>;
export type ApplicationDeployCutoverReceipt = Static<typeof ApplicationDeployCutoverReceiptSchema>;
export type ApplicationReleasePruneRequest = Static<typeof ApplicationReleasePruneRequestSchema>;
export type ApplicationReleasePruneResult = Static<typeof ApplicationReleasePruneResultSchema>;
export type ApplicationDeployRequest = Static<typeof ApplicationDeployRequestSchema>;
export type ApplicationBackendReceipt = Static<typeof ApplicationBackendReceiptSchema>;
export type ApplicationDeployResult = Static<typeof ApplicationDeployResultSchema>;

export function parseApplicationDeployResult(value: unknown, expected?: {
  project_ref: string;
  application_id: string;
  environment_id: string;
  request: ApplicationDeployRequest;
}): ApplicationDeployResult {
  if (!Value.Check(ApplicationDeployResultSchema, value)) {
    throw new Error("Invalid application deploy result");
  }
  const backend = value.backend_receipt;
  const bindingKeys = [
    "project_ref", "application_id", "environment_id", "release_id", "mutation_id", "plan_sha256",
  ] as const;
  if (bindingKeys.some(key => backend[key] !== value[key]) || !backend.postrust_healthy
    || (backend.applied_versions.length > 0 && (!backend.schema_reloaded || !backend.backup_id))) {
    throw new Error("Invalid application deploy receipt binding");
  }
  if (expected) {
    const { request } = expected;
    const configurationId = request.configuration_id ?? request.configuration_write?.configuration_id;
    if (value.project_ref !== expected.project_ref || value.application_id !== expected.application_id
      || value.environment_id !== expected.environment_id || value.release_id !== request.release_id
      || value.mutation_id !== request.mutation_id
      || (configurationId !== undefined && value.configuration_id !== configurationId)
      || (request.configuration_write !== undefined
        && value.configuration_id !== request.configuration_write.configuration_id)
      || (request.expected_plan_sha256 !== undefined && value.plan_sha256 !== request.expected_plan_sha256)
      || Boolean(value.web) !== Boolean(request.web_release)
      || Boolean(value.cutover) !== Boolean(request.cutover)
      || (request.web_release !== undefined && (value.web?.deployment_id !== request.web_release.deployment_id
        || value.web.release_id !== request.web_release.release_id))) {
      throw new Error("Application deploy receipt does not match request");
    }
  }
  return structuredClone(value);
}
