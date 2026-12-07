// Generated from crates/jit-gateway/contracts/wire.schema.json by packages/management-api/scripts/rust-gateway-typebox.ts.
// Source of truth: Rust structs annotated with #[derive(JsonSchema)] and #[serde(...)].
// Do not edit. Regenerate with: bun packages/management-api/scripts/rust-gateway-typebox.ts --write

import { Type, type Static } from "typebox";

export const AllowedNetworksInput = Type.Object({
  "ipv4": Type.Optional(Type.Array(Type.String())),
  "ipv6": Type.Optional(Type.Array(Type.String())),
}, { additionalProperties: false });
export type AllowedNetworksInput = Static<typeof AllowedNetworksInput>;

export const BindingInfo = Type.Object({
  "credential_id": Type.String(),
  "expires_at_ms": Type.Integer({ minimum: 0 }),
  "port": Type.Integer({ minimum: 0, maximum: 65535 }),
}, { additionalProperties: false });
export type BindingInfo = Static<typeof BindingInfo>;

export const CreateBindingRequest = Type.Object({
  "allowed_networks": AllowedNetworksInput,
  "credential_id": Type.String(),
  "expires_at_ms": Type.Integer({ minimum: 0 }),
  "port": Type.Integer({ minimum: 0, maximum: 65535 }),
}, { additionalProperties: false });
export type CreateBindingRequest = Static<typeof CreateBindingRequest>;

export const CreateBindingResult = Type.Union([
  Type.Object({
    "bound_port": Type.Integer({ minimum: 0, maximum: 65535 }),
    "credential_id": Type.String(),
    "status": Type.Literal("ok"),
  }, { additionalProperties: false }),
  Type.Object({
    "message": Type.String(),
    "status": Type.Literal("error"),
  }, { additionalProperties: false }),
]);
export type CreateBindingResult = Static<typeof CreateBindingResult>;

export const DeleteBindingResult = Type.Object({
  "credential_id": Type.String(),
  "released": Type.Boolean(),
  "status": Type.Literal("ok"),
}, { additionalProperties: false });
export type DeleteBindingResult = Static<typeof DeleteBindingResult>;

export const GetBindingResult = Type.Union([
  Type.Object({
    "bound_port": Type.Integer({ minimum: 0, maximum: 65535 }),
    "credential_id": Type.String(),
    "status": Type.Literal("ok"),
  }, { additionalProperties: false }),
  Type.Object({
    "message": Type.String(),
    "status": Type.Literal("not_found"),
  }, { additionalProperties: false }),
]);
export type GetBindingResult = Static<typeof GetBindingResult>;

export const ListBindingsResponse = Type.Object({
  "bindings": Type.Array(BindingInfo),
}, { additionalProperties: false });
export type ListBindingsResponse = Static<typeof ListBindingsResponse>;

