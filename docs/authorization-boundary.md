# Authorization Boundary

## Decision

SupaCloud owns platform control-plane RBAC. Business applications own
relationship-based authorization (ReBAC) and workflow authorization in their
own PostgreSQL database.

SupAuth is the external unified user-center dependency for enterprise applications.
Its platform authorization product and compatibility surface sits over SupaCloud
RBAC; it is not a second RBAC database or a centralized ReBAC/PDP service.
GoTrue remains the underlying authentication, session and token authority.
Unified identity does not imply shared business permissions across applications.

## Ownership

| Capability | Authority | SupaCloud responsibility |
| --- | --- | --- |
| Enterprise unified user center | External SupAuth integration, backed by GoTrue | Provide trusted integration boundaries; do not duplicate application login/user centers |
| Platform roles and permissions | SupaCloud Management API | Persist, version, audit, and expose project-scoped RBAC |
| Organization and application assignments | SupaCloud Management API | Validate targets and provide management APIs |
| RBAC projection | SupaCloud -> GoTrue metadata through the approved bridge | Preserve project isolation and bounded claims |
| Business relationships | Application PostgreSQL schema | Provide the database and transaction substrate; do not copy facts into platform RBAC |
| Workflow authorization | Application RPCs and RLS | Preserve state-machine, maker-checker, ownership, and concurrency rules |
| Identity and tokens | GoTrue | Keep authentication, sessions, MFA, JWT signing, and standard claims |

## Residual cluster roles

`supabase_auth_admin` and `supabase_admin` stay cluster-wide LOGIN roles with
those names. GoTrue and Realtime require them. Do not rename or scope-reduce
them in application code. Pigsty owns `pg_hba.conf`. PostgreSQL matches user
and database patterns separately; CONNECT grants remain the binding. Do not
rewrite `pg_hba.conf` to change tenant isolation.

## Runtime Rules

- Management API and runtime command adapters may enforce coarse permission
  strings such as `reports.export` or `users.read`.
- A business application must resolve current relationship facts locally for
  object-level decisions such as project membership, assignment, ownership, or
  reviewer separation.
- RLS and `SECURITY DEFINER` command functions remain the final boundary for
  database reads and writes.
- UI capability checks are hints only; they never replace API, RPC, or RLS
  authorization.
- Revocation of business relationships takes effect with the application
  transaction and must not wait for JWT refresh.

## Control-plane slice

Organization teams can grant an existing project collaborator role to a project
in that organization and optionally narrow it with a capability allowlist.
That grant writes a `project_collaborators` row only when the organization
member has a GoTrue `user_id` and no other collaborator row already exists.
It is platform membership, not a copy of application ReBAC.

SAML administration is the existing GoTrue provider proxy. SCIM is not
implemented. AWS KMS appears only as an `aws:kms:arn` field on a project JWT
signing key; SupaCloud does not call a KMS provider. See
[Enterprise governance](enterprise-governance.md).

## Explicit Non-Goals

SupaCloud must not:

- store copied application memberships, assignments, or workflow relationships;
- make JWT `role` represent a business role;
- require applications to call a remote ReBAC service for every database row;
- replace application-owned state-machine and audit decisions with platform RBAC.

SupAuth and SupaCloud should expose reusable contracts, adapters, projection
helpers, and conformance checks, but the business application's own facts
remain authoritative for ReBAC.

## Integration Contract

SupAuth documents the product-facing projection and application-local
authorization kit. SupaCloud provides the Management API, runtime boundary,
GoTrue integration, and PostgreSQL/RLS substrate. Independent applications
can use the framework contracts without installing SupAuth or moving their business
authorization data into SupaCloud. Enterprise applications using unified identity
connect to the external SupAuth center rather than installing a user center in
every application. Framework-only local tests do not require that dependency.

The host must construct request identity from verified credentials, resolve
application-local access separately, and deny access when verification fails.
See [Engineering Goals](engineering-goals.md#unified-identity-contract) for the
integration and failure contract. The runtime's `createSupAuthRequestContext`
and starter's `createSupAuthApp` provide verification integration; applications
still supply local access resolution and durable authorization.

See SupAuth's
[`docs/application-authorization-kit.md`](https://github.com/vibeunion/supauth/blob/main/docs/application-authorization-kit.md)
for the application-local adapter contract.

### External-projection ReBAC SQL

An application that already owns its membership, role and relationship ledger
uses `emitRebacExternalProjectionSql` from `@supacloud/db`, not the managed
`emitRebacModuleSql` ledger mode. It requires the application-owned seven-column
`TEXT` `effective_permission_grants` view described by
`@supauth/authorization-postgres`, and emits only the standard preflight,
`authorization_allowed_scope_ids` helper and RLS policies. It does not create
`supacloud_memberships`, `supacloud_resource_grants`, `supacloud_access_requests`
or any `supacloud_*` function.

The projection view and its source facts remain application-owned. Switching an
existing managed deployment to external-projection mode is an explicit ownership
migration: the forward generator does not drop previously created `supacloud_*`
tables, views or functions, and the application must remove them deliberately.
The declarative ZModel / `app-schema-diff` path currently emits managed-ledger
ReBAC only; external-projection mode is a library-level adoption API until a
source-level mode is defined for that path.

### Managed-ledger ReBAC v1.2 capabilities

When an application adopts the managed `emitRebacModuleSql` ledger in `@supacloud/db`, all runtime authorization executes inside PostgreSQL without an external gRPC policy sidecar or dual-write consistency token plumbing:

- **Parent-child domain symmetry (`parentDomain`)**: Child tables inherit uncorrelated `IN (SELECT ...)` RLS directly from their parent root domain without per-child tuple duplication, and `supacloud_explain_access`, `supacloud_request_resource_access`, `supacloud_grant_resource_access`, `supacloud_revoke_resource_access`, `supacloud_batch_check_access`, and `supacloud_list_resource_subjects` resolve child resources symmetrically (exposing `inheritedFrom: { domainType, domainId }` and routing access requests to the governing parent resource).
- **Vectorized 1-roundtrip `BatchCheck`**: `supacloud_batch_check_access(domain_type, domain_ids, permissions)`, `createSqlBatchAuthzPort` (`@supacloud/app`), and `createBatchResourceAccessStore` (`@supacloud/app-svelte`) evaluate effective permission sets across a page of resource IDs in one database roundtrip.
- **Reverse subject lookup ("Who Has Access")**: `supacloud_list_resource_subjects(domain_type, domain_id, permission)` and `createSqlResourceSubjectsPort` (`@supacloud/app`) allow authorized administrators (`grantableByRoles`) and delegated resource owners (`grantableByRelations`) to inspect effective collaborators, grant sources (`owner`, `direct_grant`, `group:<type>:<id>`, `role:<duty_role>`), expirations, and active `deny` overrides.
- **Direct push sharing, revocation, and time-boxed TTL grants**: `supacloud_grant_resource_access`, `supacloud_revoke_resource_access`, and `supacloud_decide_resource_access(..., p_expires_at)` support direct user/group sharing and optional expiration timestamps while blocking delegated privilege escalation (no delegated `deny` overrides, wildcard grants, or self-grants). Expired grants surface `expiredGrantAt` in `supacloud_explain_access` and `<PermissionBoundary>` for 1-click renewal.
- **Compile-time static policy verification**: `analyzeRebacSpecInvariants(spec)` detects unreachable `RBAC ∩ ReBAC` relation permissions, unreachable RLS policy permissions, unindexed duty-scope permissions, and orphan delegated/default relations before SQL migrations run.

### Compile-time ReBAC static governance (Metalama alignment)

To mirror Metalama's compile-time verification over an external policy engine without introducing runtime proxies, reflection, or a separate PDP sidecar, `@supacloud/app` and `@supacloud/compiler` layer static AOP and Fabric governance directly over the PostgreSQL-native ReBAC v1.2 substrate:

- **Built-in guard aspect (`rebacGuardAspect` / `createRebacGuardAspect`)**: Exported from root `@supacloud/app` (keeping `@supacloud/app/core`, `/execution`, and `/aspects` free of `@supauth/authorization-core`). Configured with `effectKind: "guard"`, `role: "authz"`, `optionsStrategy: "merge"`, `inheritable: true`, `scope: "application"`, `deps: [RESOURCE_AUTHZ_EXPLAIN_PORT]`, and `eligibility: { requireAuth: true, forbidInsideTransaction: true }`.
- **`CommandAuthorizer` vs `rebacGuardAspect` boundary**: Durable transactional `@Command` writes (`transaction: "required"`) remain exclusively governed by `CommandAuthorizer` + PostgreSQL RLS / `SECURITY DEFINER`. `SC4035` (`aspect-ineligible-target`) rejects weaving `rebacGuardAspect` inside transactional `@Command`s or onto unauthenticated `auth: "public"` routes (use `ifEligible: true` in Fabrics for selective weaving).
- **Static contract & ZModel catalog verification**:
  - `SC4040` (`rebac-missing-contract`): Missing resolved `domainType` or `permission`.
  - `SC4041` (`rebac-unknown-resource-param`): `resourceParam` does not match declared route/job inputs or has a non-string schema type.
  - `SC4042` (`rebac-catalog-mismatch`): Explicit `domainType` / `permission` (or `<domain>:<action>` typo) does not exist in ZModel `supacloud:rebac` / `supacloud:rebacRoles`.
  - `SC4043` (`rebac-spec-invariant`): `analyzeRebacSpecInvariants(spec)` findings surfaced directly in `supacloud-compiler check` and live LSP diagnostics for `.zmodel` files.
- **Fabric shorthand & ratchet**: `fabric.verify.requireRebacGovernance` lowers to command permission enforcement (`SC4202`) plus `require-operation-aspects` (`SC4241`, `requireRoles: ["authz"]`, `skipPublicRoutes: true`, `exemptCommandBoundRoutes: true`), protected against weakening/removal by `checkGovernanceRatchet` (`SC4230`).
- **Observability & source materialization**: `inspectApplicationAspects`, `renderAspectDiffPreview`, and LSP hover cards display the resolved ReBAC domain, permission, resource parameter, and enforcement mechanism (`command-authorizer` / `authz-aspect` / `decorator-metadata`).
