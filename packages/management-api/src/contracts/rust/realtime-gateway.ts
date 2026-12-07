// Generated from crates/realtime-gateway/contracts/wire.schema.json by packages/management-api/scripts/rust-gateway-typebox.ts.
// Source of truth: Rust structs annotated with #[derive(JsonSchema)] and #[serde(...)].
// Do not edit. Regenerate with: bun packages/management-api/scripts/rust-gateway-typebox.ts --write

import { Type, type Static } from "typebox";

export const PostgresCdcSettings = Type.Object({
  "db_host": Type.Optional(Type.Union([
    Type.String(),
    Type.Null(),
  ])),
  "db_name": Type.Optional(Type.Union([
    Type.String(),
    Type.Null(),
  ])),
  "db_password": Type.Optional(Type.Union([
    Type.String(),
    Type.Null(),
  ])),
  "db_pool": Type.Optional(Type.Union([
    Type.Union([
      Type.Integer(),
      Type.String(),
    ]),
    Type.Null(),
  ])),
  "db_port": Type.Optional(Type.Union([
    Type.Union([
      Type.Integer(),
      Type.String(),
    ]),
    Type.Null(),
  ])),
  "db_user": Type.Optional(Type.Union([
    Type.String(),
    Type.Null(),
  ])),
  "poll_interval_ms": Type.Optional(Type.Union([
    Type.Union([
      Type.Integer(),
      Type.String(),
    ]),
    Type.Null(),
  ])),
  "poll_max_changes": Type.Optional(Type.Union([
    Type.Union([
      Type.Integer(),
      Type.String(),
    ]),
    Type.Null(),
  ])),
  "poll_max_record_bytes": Type.Optional(Type.Union([
    Type.Union([
      Type.Integer(),
      Type.String(),
    ]),
    Type.Null(),
  ])),
  "publication": Type.Optional(Type.Union([
    Type.String(),
    Type.Null(),
  ])),
  "region": Type.Optional(Type.Union([
    Type.String(),
    Type.Null(),
  ])),
  "slot_name": Type.Optional(Type.Union([
    Type.String(),
    Type.Null(),
  ])),
  "ssl_enforced": Type.Optional(Type.Union([
    Type.Boolean(),
    Type.Null(),
  ])),
  "subcriber_pool_size": Type.Optional(Type.Union([
    Type.Union([
      Type.Integer(),
      Type.String(),
    ]),
    Type.Null(),
  ])),
  "subs_pool_size": Type.Optional(Type.Union([
    Type.Union([
      Type.Integer(),
      Type.String(),
    ]),
    Type.Null(),
  ])),
}, { additionalProperties: false });
export type PostgresCdcSettings = Static<typeof PostgresCdcSettings>;

export const TenantConfig = Type.Object({
  "db_host": Type.Optional(Type.String()),
  "db_name": Type.Optional(Type.String()),
  "db_password": Type.Optional(Type.String()),
  "db_port": Type.Optional(Type.Integer({ minimum: 0, maximum: 65535 })),
  "db_user": Type.Optional(Type.String()),
  "external_id": Type.Optional(Type.Union([
    Type.String(),
    Type.Null(),
  ])),
  "id": Type.String(),
  "jwt_jwks": Type.Optional(Type.Union([
    Type.Object({
      "keys": Type.Array(Type.Unknown()),
    }, { additionalProperties: false }),
    Type.Null(),
  ])),
  "jwt_secret": Type.String(),
  "poll_interval_ms": Type.Optional(Type.Integer({ minimum: 0 })),
  "poll_max_changes": Type.Optional(Type.Integer()),
  "poll_max_record_bytes": Type.Optional(Type.Integer()),
  "publication": Type.Optional(Type.String()),
  "slot_name": Type.Optional(Type.Union([
    Type.String(),
    Type.Null(),
  ])),
}, { additionalProperties: false });
export type TenantConfig = Static<typeof TenantConfig>;

export const TenantRegistrationExtension = Type.Object({
  "settings": Type.Optional(PostgresCdcSettings),
  "type": Type.String(),
}, { additionalProperties: false });
export type TenantRegistrationExtension = Static<typeof TenantRegistrationExtension>;

export const TenantRegistrationBody = Type.Object({
  "extensions": Type.Optional(Type.Array(TenantRegistrationExtension)),
  "external_id": Type.Optional(Type.Union([
    Type.String(),
    Type.Null(),
  ])),
  "jwt_jwks": Type.Optional(Type.Union([
    Type.Object({
      "keys": Type.Array(Type.Unknown()),
    }, { additionalProperties: false }),
    Type.Null(),
  ])),
  "jwt_secret": Type.String(),
  "name": Type.Optional(Type.Union([
    Type.String(),
    Type.Null(),
  ])),
}, { additionalProperties: false });
export type TenantRegistrationBody = Static<typeof TenantRegistrationBody>;

export const TenantRegistrationEnvelope = Type.Object({
  "tenant": TenantRegistrationBody,
}, { additionalProperties: false });
export type TenantRegistrationEnvelope = Static<typeof TenantRegistrationEnvelope>;

