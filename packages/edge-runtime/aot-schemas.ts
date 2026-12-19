import { Type, type Static } from "typebox";

export const ProjectReleasePreheatParamsSchema = Type.Object(
  {
    ref: Type.String({ pattern: "^[A-Za-z0-9_-]{1,20}$" }),
  },
  { additionalProperties: false },
);

export type ProjectReleasePreheatParams = Static<typeof ProjectReleasePreheatParamsSchema>;

export const ProjectReleasePreheatMemberSchema = Type.Object(
  {
    slug: Type.String({ pattern: "^[A-Za-z0-9_-]{1,128}$" }),
    version: Type.String({ pattern: "^[1-9][0-9]*$" }),
  },
  { additionalProperties: false },
);

export const ProjectReleasePreheatBodySchema = Type.Object(
  {
    runtime_instance_id: Type.String({ format: "uuid" }),
    foreground_generation: Type.Integer({ minimum: 0 }),
    background_generation: Type.Integer({ minimum: 0 }),
    functions: Type.Array(ProjectReleasePreheatMemberSchema, {
      minItems: 0,
      maxItems: 128,
    }),
  },
  { additionalProperties: false },
);

export type ProjectReleasePreheatBody = Static<typeof ProjectReleasePreheatBodySchema>;

export const EdgeProjectRefParamSchema = Type.Object({
  ref: Type.String({ pattern: "^[a-zA-Z0-9_-]{1,64}$" }),
});

export type EdgeProjectRefParam = Static<typeof EdgeProjectRefParamSchema>;

export const EdgeProjectFunctionParamsSchema = Type.Object({
  ref: Type.String({ pattern: "^[a-zA-Z0-9_-]{1,64}$" }),
  slug: Type.String({ pattern: "^[a-zA-Z0-9_-]{1,128}$" }),
});

export type EdgeProjectFunctionParams = Static<typeof EdgeProjectFunctionParamsSchema>;

export const EdgeFunctionNameParamSchema = Type.Object({
  functionName: Type.String({ pattern: "^[a-zA-Z0-9_-]{1,128}$" }),
});

export type EdgeFunctionNameParam = Static<typeof EdgeFunctionNameParamSchema>;

export const ImmutableFunctionVersionMetadataSchema = Type.Object({
  version: Type.String(),
  verify_jwt: Type.Boolean(),
  artifact_sha256: Type.String(),
});

export type ImmutableFunctionVersionMetadata = Static<typeof ImmutableFunctionVersionMetadataSchema>;
