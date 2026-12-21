# Engineering Goals

[English](engineering-goals.md) | [简体中文](engineering-goals.zh-CN.md)

Status: architecture contract and implementation priorities, not a completion claim.
Updated: 2026-10-04

## Outcome

Help teams run and maintain multiple isolated projects on their own
infrastructure with reliable installation, delivery, upgrades, and recovery.
Then help developers and AI build business features with less repeated
infrastructure code, earlier feedback, and explicit ownership. Optimize for
verifiable platform and business changes, not the number of decorators,
packages, or generated files.

The primary goal is a dependable self-hosted platform. The supporting goals are
reliable application foundations, convenient vibe coding, earlier error
detection through types and compilation, and maintainability through module
boundaries and static AOP.

## Product priority

1. Full Platform: project isolation, delivery, operations, upgrades, and
   recovery on the supported self-hosted profile.
2. Admin, Web Console, and project CLI: the standard interfaces for operating
   that platform without repository access.
3. Business feature-slice framework, compiler, SDK, and AI tooling: the forced
   vibecoding default from `app init` (`minimal`, alias `app`). Explicit
   `--template client` stays supabase-js only; `--template model-command` stays
   the ZenStack recipe. The stack must not become a Management API provision
   prerequisite. The default data-plane client remains `@supabase/supabase-js`.
4. Lite: a separate bounded single-project and local-first runtime.

## Ownership

| Layer | Owns | Does not own |
| --- | --- | --- |
| SupAuth, external unified user center | Product-facing unified login and user-center integration, backed by GoTrue authentication, sessions and token issuance | Application object relationships or business workflow decisions |
| Application framework | Metadata/contracts in `@supacloud/app`, static analysis and generation in `@supacloud/compiler`, zero-Elysia native execution in `@supacloud/host` (with optional compatibility adapter `@supacloud/elysia`) | A second identity provider, arbitrary dynamic interception, universal business models |
| SupaCloud platform | Project isolation, control-plane RBAC, database/runtime lifecycle, delivery and operational primitives | Copies of each application's membership or workflow database |
| Business application | Domain contracts, authoritative relationships, object permissions, state transitions and transactional persistence | Password verification, token issuance or a duplicated unified user center |

SupAuth is a separately integrated dependency for enterprise unified identity,
not a mandatory dependency for compiling applications or running local tests.
The existing platform GoTrue and Lite Auth modes are separate supported modes;
this contract does not remove them or silently migrate their users.
See [Authorization Boundary](authorization-boundary.md).

## Existing Foundations And Remaining Proof

The following are source-level integration points, not evidence of production
acceptance or a newly published release.

| Goal | Existing foundation | Next required proof |
| --- | --- | --- |
| Reliable foundations | Command governance adapters, workflow/queue primitives and memory sandbox | Durable database integration, concurrency, rollback and failure tests for each adopted business flow |
| Vibe coding | Application starter, compiler JSON diagnostics and Context Pack | Representative feature creation and repair using local context; never include credentials or live user data |
| Earlier detection | Static dependency/governance checks, generated code type checking and route schemas | Negative fixtures for each supported diagnostic; runtime tests for external data and database races |
| Large-project maintenance | Module contracts and explicit module/route/command/job aspects | Execution-order and failure-path tests, ownership rules and inspectable generated code |

Use existing package boundaries. Do not introduce an aggregate framework,
a general workflow engine or a second schema source solely to satisfy these goals.

## Unified Identity Contract

For enterprise applications using SupAuth:

1. Delegate login and session handling to the approved SupAuth integration.
   Do not implement password storage, token signing or refresh flows in business modules.
2. The trusted host verifies credentials before constructing runtime request
   identity. Bind validation to configured issuer, audience and allowed signing
   algorithms/keys, including token expiry. Never use an unverified decoded token,
   request body or user-supplied identity header as authority.
3. Map the verified issuer and subject to application-local access context.
   A unified subject does not automatically confer access to every project.
   Do not assume a local `auth.users` row exists in a shared-auth dependent.
4. Resolve object relationships and workflow permissions from current application
   data. Keep platform RBAC, token database roles and business roles distinct.
5. Deny protected access when identity cannot be verified; never fall back to a
   demo identity, local login or a service-role bypass. Whether a previously
   issued token remains verifiable during an outage follows the configured
   verification/cache policy, not a blanket outage bypass.
6. Keep request identity and authorization separate. Re-evaluate business
   permission on idempotent replay; a cached success must not bypass revocation.

The runtime provides `createSupAuthRequestContext` and the starter exports
`createSupAuthApp` for signature verification and application-local access
resolution. See the [runtime recipe](../packages/elysia/README.md#external-supauth-identity).
Local tests use real signatures with synthetic keys and HTTP requests; real
SupAuth sessions and application database acceptance remain deployment gates.
This does not claim that a user-center instance has been installed or migrated.

## Static AOP Contract

Declare aspects explicitly at supported module, route, command and job boundaries.
Use existing command governance for authorization, idempotency, transactions and
audit rather than duplicating these mechanisms in unrelated aspects.

Keep business decisions in domain code. Require deterministic, inspectable
execution order and tests for early rejection, exceptions and cleanup. An aspect
must not invoke the business handler twice or silently retry a write. Transaction
and audit atomicity must be provided by durable adapters, not inferred from the
presence of a decorator. Response validation can fail after commit; read the
durable receipt instead of blindly retrying.

## Implementation Order

1. Complete the [Self-Hosted Stable Baseline](self-hosted-stable-baseline.md):
   one supported profile, clean installation, two-project operation, a
   stateful upgrade, and an independent recovery drill.
2. Adopt this ownership contract in root documentation and the generated
   starter. The default scaffold is the compiler/Effect stack (`minimal`) with
   `@supabase/supabase-js` as the data-plane client. Feature Slice starts from
   that default; `--template client` is supabase-js only;
   `--template model-command` remains the ZenStack recipe. Platform provision
   stays independent from compiling that stack.
3. Complete a supported SupAuth host-adapter recipe with verified identity,
   project-local access resolution, and authenticated multi-application tests.
4. For one real business command, verify durable authorization, concurrency,
   idempotency, transaction, and audit behavior together.
5. Add compiler checks only for statically provable mistakes, with actionable
   diagnostics and negative fixtures; keep runtime checks for external facts.
6. Exercise AI-assisted feature creation/repair and multi-module AOP behavior,
   and record whether repeated work actually decreases with the business-slice
   baseline. Extend shared capabilities only when this exposes repeatable value.

## Default Business-Slice Path

`app init` without a template writes the forced compiler/Effect stack
(`minimal`: `@supacloud/app`, `@supacloud/compiler`, Elysia, Effect) with
`@supabase/supabase-js` as the data-plane client. Explicit
`--template client` is supabase-js only and does not install that stack.
Management API project provision does not compile an application or interpret
Effect.

Governed TypeScript features continue from that default with
`app generate --kind feature`, or from `--template model-command` when ZenStack
HTTP/worker commands are required. The generator keeps the database-derived
model, Query, Command, contracts, permission declarations, version and
idempotency boundaries, receipt recovery, job status, client, tests, and
delivery checks in one inspectable slice. The database, migrations, RLS, RPCs,
and domain state tables remain the sole source of truth.

Applications may still use `--template client` or remain outside the framework,
and the platform must not reject an application that does not use it. The
framework is the forced vibecoding default, not a provision-time compiler.

Static AOP and the existing Angular-style DI contracts are frozen. Do not add
runtime pointcuts or new Angular surface. Encore alignment is a proposal in
[Encore Alignment Roadmap](encore-alignment-roadmap.md) and must not drive
provision or the default starter.

## Local Implementation

- External identity adapter with pinned HTTPS trust, asymmetric verification,
  application-local access, cross-project denial and no forwarded-identity fallback.
- Guarded command/transaction/idempotency/job continuations and metadata-only
  execution observation; durable adapters remain application responsibilities.
- Invalid command mode diagnostics with explicit semantic fixes. Compilation
  defaults to preserving good artifacts when errors exist.
- Directional context packs, aspect source files, relevant diagnostics and static
  execution plans; the starter includes the production identity entry and repair loop.

Package tests and the packed starter gate verify these local contracts. They do
not establish production SupAuth sessions, PostgreSQL/RLS guarantees, publication
or deployment. The implementation order above remains the adoption sequence for
each real business application, not a request to duplicate its domain database.

## Acceptance Criteria

```gherkin
Feature: Verifiable enterprise application development
  Scenario: Local development has no identity-center dependency
    Given a new starter project without SupAuth credentials
    When the developer runs the documented local verification
    Then compilation and deterministic tests can run without SupAuth
    And the memory demo cannot serve as the production identity adapter

  Scenario: Unified login does not grant cross-application access
    Given a verified SupAuth subject with membership only in application A
    When the subject requests a protected resource in application B
    Then application B denies access without business side effects
    And an unverifiable credential never falls back to a demo identity

  Scenario: Permission revocation applies to a replay
    Given a successful command receipt and subsequently revoked local permission
    When the caller repeats the command with the same idempotency key
    Then authorization rejects the request before returning the cached success

  Scenario: Static mistakes preserve working artifacts
    Given working compiler output
    When a change introduces an unresolved dependency or dynamic aspect reference
    Then compilation reports a diagnostic identifying the mistake
    And working generated artifacts are not replaced

  Scenario: AOP failure does not duplicate a business operation
    Given an explicit aspect chain and durable command adapters
    When execution fails around a business operation
    Then the operation is not automatically executed a second time
    And committed outcomes are resolved using durable receipts
```

## Related Contracts

- [Application Architecture](application-architecture.md)
- [Application Starter](application-starter.md)
- [Application Platform Primitives](application-platform-primitives.md)
- [Compiler](../packages/compiler/README.md)
- [Runtime And Static AOP](../packages/elysia/README.md)
- [Enterprise Operational Readiness](enterprise-architecture-readiness.md)

## Async model, streams and governance

[ADR-2026-10-02-ASYNC](adr/2026-10-02-async-stream-governance.md) supersedes the
previous all-starter RxJS recommendation. New asynchronous business contracts use
Promise results; event consumption and byte transport prefer AsyncIterable and
Web Streams. RxJS remains supported for complex internal event composition and
explicit reactive/Angular integration entries, not as the universal business model.

Preserve the project-bound `@supacloud/js` client, native Promise/PromiseLike
calls and durable task-output acknowledgement semantics. Governance applies to
controlled capabilities, not arbitrary code; cancellation is not rollback.

The ADR is approved, but template changes, architecture gates and optional
installation-graph separation are tracked as phased work, not completed by this
documentation change. Existing dependencies, public reactive entries and current
starter behavior remain until their implementation and compatibility checks pass.
See [Reactive integration](reactive-development.md) for the current adapters.

### Verified Closure Snapshot (`feat/compiler-host-bytecode-aot`)

- Unified `@supacloud/compiler` default `hostTarget` to `"bun-native"` with compile-time static schema gates (`SC4101` / `SC4102`), static `headers`/`cookie` decoders, and single-pass `normalize` response projection shared across `@supacloud/host` and `@supacloud/elysia`.
- Established `--compile --bytecode --trim --format=esm` as the default standalone binary profile alongside universal zero-eval bundle verification and sandboxed Stage-2 derived binary compilation (`compileDerivedDeliveryBinary`) with OS/arch/libc (`glibc` vs `musl`) and Bun toolchain attestation.
- Converged framework command ledger, session GUC, and PGMQ queries to frozen `Bun.sql` templates in `@supacloud/db` and hardened `@supacloud/db-zenstack` (`BunPostgresDialect` capabilities, transaction-local `SET LOCAL ROLE` & `statement_timeout`, and live PostgreSQL + PGMQ acceptance coverage).
- **Waves A–E AOT specialization (verified)**: compile-time `directInvokerZeroArg` / `directInvokerPositional`, auto-promotion of undecorated stateless `@Controller` classes to `"application"` singleton scope, zero-Fiber synchronous `runCompiledEffectSyncOrAsync` + `responses: { 200 }` fast serialization, compile-time `CLIENT_STATIC_RESPONSE_DECODERS` in `generated/client.ts`, zero-allocation headers/cookie decoders, zero-escape and hoisted-set response serializers, pre-encoded immutable framework error frames, `pureAot` (`--define __SUPACLOUD_PURE_AOT__=true`) elimination of runtime TypeBox `Value.Check` / `Value.Clean`, `compileSupacloudCompilerBinary` (`supacloudc`), synchronous zero-arg/positional Bun-native dispatch with `staticRoutes` and Linux `SO_REUSEPORT` cluster supervision, single-RTT `BUN_SESSION_SQL.setSessionContext` / `ZENSTACK_SESSION_SQL.setSessionContext`, single-RTT atomic CTE `COMMAND_LEDGER_SQL.insertReceiptWithAudit` / `insertAndCompleteAudit`, and `createCompiledReadQuery` zero-ORM reads.
