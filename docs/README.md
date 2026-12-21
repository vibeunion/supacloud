# SupaCloud Documentation

[English](./README.md) | [简体中文](./README.zh-CN.md)

## Quick Links

- [Project Introduction](./project-introduction.md) - Comprehensive Chinese introduction to the platform, architecture, workflows, boundaries, and operations
- [CLI Guide](./cli-guide.md) - User CLI vs admin CLI entrypoints and command boundaries
- [Project Endpoint Projection](./project-endpoint-projection.md) - Authoritative API/Auth/Studio origins and project/Admin read boundaries
- [Deploy Guide](./deploy-guide.md) - Complete deployment guide
- [Deploy API](./deploy-api.md) - Deployment API reference
- [Configuration Example](./supacloud.yml.example) - Configuration file example
- [Project Bootstrap Example](./project-bootstrap.yml.example) - Minimal project provisioning input
- [Self-Hosted Stable Baseline](./self-hosted-stable-baseline.md) - Primary product boundary, supported profile, acceptance gates, and evidence states
- [Deployment Profiles](./deployment-profiles.md) - Solo, Podman single-node, Pigsty and cluster boundaries
- [Offline Air-Gap Delivery](./offline-airgap-delivery.md) - Signed complete Linux amd64/arm64 bundles, external PostgreSQL mode, release downloads, upgrades and rollback ([中文](./offline-airgap-delivery.zh-CN.md))
- [Podman Single-Node to Cluster Migration](./podman-cluster-migration.md) - Quadlet boundary and cluster handoff
- [SupaCloud vs Supabase](./supacloud-vs-supabase.md) - Product positioning and feature comparison
- [Database Environment Promotion](./database-environment-promotion.md) - Local, preview, staging, and production migration workflow

## Vibecoding

- [Vibecoding Golden Paths](./vibecoding-golden-paths.md) - Single entry point, conventional structure, generators, AI context and executable diagnostics ([中文](./vibecoding-golden-paths.zh-CN.md))
- [Vibecoding Lite agent contract](./vibecoding-lite-agent-contract.md) - One database per worktree, JSON handoff, migration ledger, plan-only production MCP, and required RLS completion
- [Vibecoding Default Policy](./vibecoding-default-policy.md) - Best-path defaults, explicit alternatives and AI decision boundaries ([中文](./vibecoding-default-policy.zh-CN.md))
- [Engineering Goals](./engineering-goals.md) - Ownership contract and implementation priorities ([中文](./engineering-goals.zh-CN.md))
- [Type Safety](./type-safety.md) - Compiler-enforced type and governance boundaries

## Architecture

- [Multi-Tenant Architecture](./architecture-multi-tenant.md) - Multi-tenant architecture design
- [Multi-Tenant Management](./multi-tenant-management.md) - Management API specification, auth boundaries, and operational hardening
- [Enterprise Architecture Readiness](./enterprise-architecture-readiness.md) - Infrastructure boundaries, SLO model, recovery acceptance, and release governance ([中文](./enterprise-architecture-readiness.zh-CN.md))
- [Encore Alignment Roadmap](./encore-alignment-roadmap.md) - Proposed next-stage application model, local run entry, execution timeline, dev console/MCP and full-app preview (PROPOSAL)
- [Application Lifecycle and Tiered Diagnostics Roadmap](./application-lifecycle-and-diagnostics.md) - Architectural evaluation, application-level lifecycle, tiered diagnostic views, and adoption boundaries (PROPOSAL)

## Deployment

- [Deploy Guide](./deploy-guide.md) - Full deployment guide
- [Deploy API](./deploy-api.md) - Deployment API documentation
- [CI/CD Integration](./ci-cd-integration.md) - CI/CD integration with GitHub webhooks
- [Frontend Hosting](./frontend-hosting.md) - SupaCloud Pages static site hosting
- [Release Control Automation & Canary Spec](./release-control-automation-spec.md) - Proposed contracts for headless PKCE canary, batch function releases, and CAS rollback primitives

## Authentication

- [OAuth Providers](./oauth-providers.md) - OAuth provider configuration
- [OAuth 2.1 / OIDC Provider](./oauth-oidc-provider.md) - Project-scoped OAuth server migration, discovery, JWKS, and OAuth client management
- [Enterprise governance](./enterprise-governance.md) - Organization teams, collaborator capability allowlists, audit export, key rotation, and the SSO, SCIM, and BYOK gaps
- [GoTrue v2.200.0 adoption review](./gotrue-v2.200-adoption.md) - Current stable pin, checksums, and the hook/metrics/OAuth client fixes
- [GoTrue v2.199.0 adoption review](./gotrue-v2.199-adoption.md) - Previous pin; checksums and the custom OAuth client-auth migration
- [GoTrue v2.198.0 adoption review](./gotrue-v2.198-adoption.md) - Older pin; why the v2.199.0 release candidate was not adopted
- [GoTrue v2.191.0 to v2.193.0 Historical Upgrade Baseline](./gotrue-v2.193-upgrade.md) - Historical checksums, additive migration read-back, opt-in provider linking, MFA acceptance, and rollback boundary
- [China OAuth Integration](./china-oauth-integration.md) - China OAuth (WeChat, Alipay, DingTalk)
- [WeChat Auth Integration](./wechat-auth-integration.md) - WeChat Mini Program login

## Operations

- [CLI Guide](./cli-guide.md) - `@supacloud/cli` and `@supacloud/admin`
- [Optional AI Operations MCP](./mcp-ai-operations.md) - Streamable HTTP MCP server, tools, capabilities, and plan-only policy ([中文](./mcp-ai-operations.zh-CN.md))
- [AI Operations MCP Test Requirements](./mcp-ai-operations-test-requirements.en.md) - Protocol, authorization, safety, and testing requirements ([中文](./mcp-ai-operations-test-requirements.md))
- [Pigsty Backup Operations](./pigsty-backup-operations.md) - pgBackRest inventory verification, PITR planning, and recovery drills ([中文](./pigsty-backup-operations.zh-CN.md))
- [Observability](./observability.en.md) - VictoriaLogs + in-process collector baseline, Prometheus metrics, and SLO definitions ([中文](./observability.md))
- [Project Endpoint Projection](./project-endpoint-projection.md) - Fixed endpoint schema, commands, and readiness limitations
- [Postrust Runtime Lifecycle](./postrust-runtime-lifecycle.md) - Component-level Postrust desired state, pause/resume/status, and reconciliation
- [pgredis Runtime](./pgredis-runtime.md) - Private cache data plane, control-plane APIs, Web Console operations, and safety boundaries
- [Control-plane brief outage](./control-plane-outage.md) - Single-node SLO for authenticated REST, Auth, Storage, and Functions while the Management API listener is down
- [Platform Component Upgrade Notes](./platform-component-upgrade-notes.md) - Breaking changes, migrations, optional features, and rollback notes for current runtime components
- [Native Realtime Release](./realtime-native-release.md) - CI-only OTP releases, signed tar.zst bundles, and Solo/Full Platform asset boundaries
- [Realtime Compatibility Scope](./realtime-compatibility.md) - Pinned v2.150.0 contract, private-channel RLS, database broadcasts, and explicit non-goals
- [Image Service imgproxy Compatibility](./image-service-imgproxy-compatibility.zh-CN.md) - URL protocol, PDF rendering, supported transforms, and explicit Pro/non-goal boundaries
- [Upgrade to Pigsty 4.7](./upgrade-to-pigsty-4.7.md) - Current Pigsty v4.7.0 / PostgreSQL 19 pin and upgrade validation
- [Historical Pigsty 4.6 upgrade](./upgrade-to-pigsty-4.6.md) - Previous pin, kept for hosts moving from the 4.6 baseline
- [Historical Pigsty 4.5 upgrade](./upgrade-to-pigsty-4.5.md) - Historical pin for hosts moving from the 4.5 baseline
- [Historical Pigsty 4.4 compatibility migration](./upgrade-to-pigsty-4.4.md) - Analytics and Supabase compatibility migration background
- [PostgreSQL 4.4 Upgrade](./upgrade-postgres-docker-4.4.md) - Historical containerized PostgreSQL compatibility and major-version safety guide
- [PostgreSQL Major Upgrade](./postgres-major-upgrade.md) - Evidence contract, Docker self-host provider, local 18-to-19 drill, and production acceptance boundary
- [Troubleshooting Podman DNS](./troubleshooting-podman-dns.md) - Podman DNS troubleshooting
- [AWS PrivateLink](./aws-privatelink.md) - Local single-region attachment plan. The shipped provider does not call AWS.

## Development

- [Workspace Tooling](./workspace-tooling.md) - Bun task order for local package builds, starter sync, and source-boundary checks
- [Monorepo Workspace Plan](./workspace-monorepo.md) - Plan and explicit delivery for a repository that builds more than one application
- [Edge Runtime Guide](./edge-runtime-guide.md) - Bun + Elysia Edge Functions runtime architecture
- [Observability](./observability.md) - VictoriaLogs + 内置采集器基线、Grafana 可选运行方式，以及禁止 Logflare 的规范
- [Background Functions](./background-functions.md) - Async Edge Function tasks, retries, logs, and cancellation
- [Background Functions With supabase-js](./background-functions-supabase-js-tutorial.md) - Tenant SDK tutorial for invoke, polling, cancel, DLQ, lifecycle webhooks, and queues
- [Background Functions API Reference](./background-functions-api-reference.md) - Headers, task states, control-plane endpoints, and runtime semantics
- [@supacloud/js](./supacloud-js.md) - Official platform SDK layered on top of `supabase-js`, including tasks, lifecycle webhooks, queues, and OAuth helpers
- [Frontend SDK Integration](./frontend-sdk-integration.md) - One session shared by the platform SDK and generated business clients, without a frontend DI framework
- [Execution Engine Policy](./execution-engine-policy.md) - One execution owner per operation; default Workflows and explicit pgflow/approval integrations
- [Vibecoding Evaluation](./vibecoding-evaluation.md) - Reproducible agent tasks and recorded context, repair, time and scope metrics
- [Queues PGMQ Migration Guide](./queues-pgmq-migration.md) - Migration notes for Supabase Queues compatibility and SupaCloud queue extensions
- [Supabase Ecosystem Capability Matrix](./supabase-ecosystem-capability-matrix.zh-CN.md) - Capability status, governance boundaries, and remaining work
- [pgvector Hybrid Search Starter](./pgvector-hybrid-search.md) - Vector, full-text, RRF, and PGMQ embedding job template
- [Durable Workflows](./durable-workflows.md) - Service-role-only PostgreSQL/PGMQ workflow execution and DBOS design rationale
- [Application Business State Machines](./business-state-machines.md) - Maker-Checker transition RPC, audit, versioning, and XState projection pattern
- [PowerSync Local-First Integration](./powersync-local-first.md) - Self-hosted sync boundary, replication readiness, RLS upload path, ELN conflicts, and cleanup
- [Application Architecture Guide](./application-architecture.md) - Scalable monorepo, migration, Function, worker, and contract boundaries for SupaCloud applications
- [Application Framework](./application-framework.md) - Angular-style modules, compile-time DI, and Elysia runtime (`@supacloud/app` / `compiler` / `elysia`)
- [Framework Performance Benchmark](./framework-performance-benchmark.zh-CN.md) - Release-triggered SupaCloud versus native framework comparison and CI methodology
- [Application Development Context](./application-development-context.md) - A stable, redacted projection of the application graph for the Web Console application view and a future Developer MCP
- [Application Resource Model](./application-resource-model.md) - Logical infrastructure resources, resource uses, and SC8101-SC8105 diagnostics
- [Environment Bindings](./environment-bindings.md) - Static per-environment binding of logical resources, and SC8106-SC8108 diagnostics
- [Release Evidence](./release-evidence.md) - A single read-only summary of one immutable delivery target and its separate rollback paths
- [Route Contract Migration](./route-contract-migration.md) - Schema-first routes, generated client decoding, OpenAPI, and Management API registry migration
- [Database Governance](./database-governance.md) - RLS/RPC as first-class resources with catalog reconcile and SQL lint (`@supacloud/db`)
- [Application Platform Primitives](./application-platform-primitives.md) - Custom Postrust schemas, transactional command receipts, and immutable artifact lineage
- [Rust Platform Adoption and PostgREST Boundary](./adr/2026-11-23-rust-platform-adoption.md) - Rust service baseline, control-plane coordination, and data-plane replacement gates
- [Unified Data API and PostgREST Retirement](./adr/2026-11-24-postrust-dataplane-unification.md) - One REST implementation, layered enforcement, switch gates, and rollback boundary

## Product Positioning

- [Self-Hosted Stable Baseline](./self-hosted-stable-baseline.md) - The primary self-hosted multi-project product and its release acceptance contract ([中文](./self-hosted-stable-baseline.zh-CN.md))
- [SupaCloud vs Supabase](./supacloud-vs-supabase.md) - When to choose SupaCloud, Supabase Cloud, or official self-hosted Supabase
