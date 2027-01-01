# SupaCloud Framework Performance Benchmark Methodology

[English](framework-performance-benchmark.md) | [简体中文](framework-performance-benchmark.zh-CN.md)

## Objectives

After every core SupaCloud package release or benchmark suite change, a pinned Cloud CI runner (`ubuntu-24.04`) automatically measures same-contract HTTP overhead across SupaCloud's native AOT host and mainstream frameworks to verify two goals:

1. Quantify the overhead convergence of `@supacloud/host` (zero-Elysia native `Bun.serve` route dispatch + `@supacloud/compiler` static TypeBox `Code()` AOT validators + `--compile --bytecode --trim` / `--compile --aot` standalone executables) relative to bare runtimes;
2. Provide a reproducible horizontal comparison across SupaCloud, Hono, Elysia, Gin, Fastify, Express, and NestJS under identical request validation contracts, invalid-input boundary probes, and load drivers.

Performance claims hold only under identical scenarios, identical runners, and repeated measurements. Single-runner CI figures represent a relative framework-overhead signal, not a production capacity claim or SLA. For a full architectural comparison of SupaCloud against NestJS, AdonisJS v6, Elysia, and Fastify across compile-time DI/AOP, zero-eval Native AOT, `.linq`, and `SC4255` database index governance, see [SupaCloud vs. NestJS, AdonisJS, Elysia & Fastify Architecture Comparison](framework-comparison.md).

## Comparison Matrix (9 Same-Contract Paths)

| Path ID | Runtime & Artifact Shape | Validation Mechanism | Role |
| --- | --- | --- | --- |
| `supacloud-bun-native-compiled` | Bun 1.5 `--compile --bytecode --trim` standalone binary | `@supacloud/compiler` static TypeBox `Code()` AOT | Single-binary production delivery baseline |
| `supacloud-bun-native-aot` | Bun 1.5 + `@supacloud/host` | `@supacloud/compiler` static TypeBox `Code()` AOT (`requireStaticValidators: true`) | Native `Bun.serve({ routes })` host baseline |
| `elysia-native-contract-bun` | Bun 1.5 + Elysia 2 native | Elysia 2 TypeBox route schema | Bun internal reference baseline |
| `hono-bun` | Bun 1.5 + Hono 5 | Precompiled TypeBox `Compile()` validator | Lightweight Bun ecosystem peer |
| `gin-go` | Go 1.27 compiled standalone binary | `go-playground/validator` struct tags (pointer fields distinguish zero values) | Compiled language peer |
| `fastify` | Node 24 + Fastify 5 | TypeBox JSON Schema + Ajv (`coerceTypes: false`) | High-throughput Node.js peer |
| `nestjs-node` | Node 24 + NestJS 12 (`@nestjs/platform-node`) | TypeBox validation pipe | Enterprise Node.js framework reference |
| `nestjs-express` | Node 24 + NestJS 12 (`@nestjs/platform-express`) | TypeBox validation pipe | Enterprise Node.js framework reference |
| `express` | Node 24 + Express 5 | TypeBox `Value.Check` middleware | Traditional Node.js baseline |

## Request Scenarios, Dual Load Drivers & Contract Probes

Each round spawns an isolated child process and rotates both framework order and scenario order across three contract-equivalent routes:

- `GET /json` (`static-json`): Static route dispatch and JSON response serialization baseline;
- `GET /params/benchmark` (`path-params`): Path parameter extraction, contract validation, and response serialization;
- `POST /echo` (`json-body`): JSON request body parsing, static TypeBox contract validation, and response serialization.

Before timing begins, every adapter must pass valid boundary values (`0`, empty string `""`) and 5 invalid-payload probes (missing required fields, wrong types, `null`, and malformed JSON must all return `4xx`).

To prevent single-threaded Node `fetch` clients from saturating before high-throughput native servers (`Bun.serve` AOT / `Gin`), full Cloud CI runs produce two auditable report sets:

1. **`go-loadgen` (primary report `report.json` / `report.md`)**: Go `net/http` keep-alive concurrent load generator (default concurrency `64`), verifying full JSON response equality and recording client CPU utilization;
2. **`node-fetch` (historical longitudinal baseline `report-node-fetch.json` / `report-node-fetch.md`)**: Node 24 native `fetch` client (concurrency `32`), preserving comparability with historical reports.

## Cloud PostgreSQL 18 + ES256 Real User Auth Benchmark (`db-auth`)

Loopback database-free benchmarks isolate HTTP routing and validation overhead only. To measure end-to-end production-grade auth pipelines, `benchmarks/framework-comparison/db-auth/` mounts a `postgres:18` service container on `ubuntu-24.04` Cloud CI runners and benchmarks all 9 paths **without cross-request signature or session-row caching**.

### Business & Security Contract Invariants

Before each round, the harness initializes `auth_users` and `auth_sessions` and verifies security probes (tampered signatures, revoked sessions, and disabled accounts must return `401`; unauthorized scopes must return `403`; malformed bodies must return `4xx`):

- `GET /auth/me` (`auth-me`): Strictly parses `Authorization: Bearer`, verifies WebCrypto `ES256 (ECDSA P-256)` asymmetric signatures and RFC 7515/7519 claims, executes a live PostgreSQL 18 `auth_sessions INNER JOIN auth_users` query (`revoked_at IS NULL AND expires_at > NOW() AND u.is_active = TRUE`), materializes a frozen request identity context (`Object.isFrozen(identity)`, `Object.isFrozen(access.permissions)`, and non-enumerable `accessToken`), and returns the user profile;
- `POST /auth/profile` (`auth-profile-update`): Full `ES256` verification, RBAC permission check (`profile:write`), static request body contract validation, live PostgreSQL 18 session join, and `UPDATE auth_users ... RETURNING` persistence;
- `POST /auth/login` (`auth-login`): Request body validation, PostgreSQL 18 account lookup, `PBKDF2-HMAC-SHA256` (1,000 iterations + constant-time comparison) password verification, `INSERT INTO auth_sessions` write, and `ES256` private-key JWT issuance.

### Cloud CI Measured Results (GitHub Actions Run `51860821603`)

Environment: `linux/x64` (`AMD EPYC 9V45 96-Core Processor`, 4 vCPU, `ubuntu-24.04`) + `postgres:18`, median of `3,000 requests × 5 rotated rounds`, `go-loadgen` keep-alive concurrency `64`, warmup `300` requests, DB pool cap `32`, `0` errors across all 27 cells. Artifact sizes: `supacloud-stage2-aot` Stage-1 `.aot.ts` `1,226.9 KiB`, standalone binary `61.94 MiB`; `supacloud-bytecode` `87.33 MiB`; `gin-go` `29.81 MiB`.

#### 1. `GET /auth/me` (ES256 Verification + Live PG18 Session Join)

| Framework / Runtime | Median RPS | P50 (ms) | P95 (ms) | P99 (ms) | Errors |
| :--- | ---: | ---: | ---: | ---: | ---: |
| **SupaCloud Stage-2 Native `--aot` (`.aot.ts` + `Bun.SQL`)** | **16,248.1** | 3.759 | **6.047** | **8.078** | 0 |
| **SupaCloud Bytecode + FTL JIT (`Bun.SQL`)** | **16,131.7** | **3.715** | 6.577 | 8.239 | 0 |
| **SupaCloud Native Host (`Bun.serve` + `Bun.SQL`)** | **15,754.2** | 3.762 | 6.953 | 8.860 | 0 |
| Hono 5 (`Bun 1.5` + `Bun.SQL`) | 15,416.3 | 3.900 | 6.770 | 8.602 | 0 |
| Elysia 2 (`Bun 1.5` + `Bun.SQL`) | 14,802.8 | 4.064 | 6.835 | 8.087 | 0 |
| Gin 1.11 (`Go 1.27` + `database/sql pq`) | 14,288.0 | 3.865 | 9.207 | 13.107 | 0 |
| NestJS 12 (`Node 24` + `pg.Pool`) | 9,659.1 | 6.383 | 9.157 | 10.421 | 0 |
| Fastify 5 (`Node 24` + `pg.Pool`) | 7,732.0 | 7.478 | 13.526 | 19.299 | 0 |
| Express 5 (`Node 24` + `pg.Pool`) | 7,528.7 | 7.824 | 11.434 | 13.361 | 0 |

#### 2. `POST /auth/profile` & `POST /auth/login`

| Framework / Runtime | `POST /auth/profile` Median RPS (P50 / P95 / P99 ms) | `POST /auth/login` Median RPS (P50 / P95 / P99 ms) | Errors |
| :--- | ---: | ---: | ---: |
| **SupaCloud Native Host (`Bun.serve` + `Bun.SQL`)** | **4,215.5** (12.444 / 35.849 / 50.948) | **7,260.4** (8.648 / 12.828 / 15.210) | 0 |
| **SupaCloud Stage-2 Native `--aot` (`.aot.ts` + `Bun.SQL`)** | **4,029.6** (13.079 / 38.762 / 54.056) | **7,289.3** (8.114 / 12.870 / 15.477) | 0 |
| **SupaCloud Bytecode + FTL JIT (`Bun.SQL`)** | **4,052.6** (12.932 / 37.832 / 56.100) | **7,023.9** (8.525 / 13.715 / 17.891) | 0 |
| Hono 5 (`Bun 1.5` + `Bun.SQL`) | 4,178.5 (12.449 / 36.932 / 53.397) | 6,678.1 (8.271 / 13.887 / 17.572) | 0 |
| Elysia 2 (`Bun 1.5` + `Bun.SQL`) | 3,814.1 (13.426 / 39.881 / 57.750) | 7,655.7 (8.059 / 12.252 / 14.058) | 0 |
| Gin 1.11 (`Go 1.27` + `database/sql pq`) | 4,011.1 (13.637 / 34.591 / 47.360) | 5,935.6 (10.098 / 18.471 / 22.422) | 0 |
| Fastify 5 (`Node 24` + `pg.Pool`) | 3,613.2 (15.711 / 30.477 / 41.296) | 4,628.4 (13.436 / 19.478 / 22.169) | 0 |
| NestJS 12 (`Node 24` + `pg.Pool`) | 3,598.5 (16.228 / 27.753 / 35.302) | 4,012.5 (14.994 / 21.900 / 29.914) | 0 |
| Express 5 (`Node 24` + `pg.Pool`) | 3,482.7 (15.787 / 25.949 / 75.988) | 3,649.9 (16.935 / 23.749 / 28.159) | 0 |

## CI & Release Automation Pipeline

`.github/workflows/framework-comparison.yml` (loopback HTTP overhead & automatic README sync) and `.github/workflows/framework-db-auth-benchmark.yml` (PostgreSQL 18 + ES256 user auth benchmark) jointly enforce continuous verification:

1. **`workflow_run` (triggered when `Release Please` completes on `main`)**: Works around GitHub's restriction where `GITHUB_TOKEN` release events do not cascade into `on: release` workflows; whenever `chore: release main` merges and publishes `compiler`, `app`, `host`, `edge-runtime`, or `supacloud`, Cloud CI runs the full comparison automatically;
2. **`workflow_dispatch` (on-demand Cloud CI runs)**: Both workflows accept custom `ref`, `requests`, `rounds`, and `concurrency` inputs on pinned `ubuntu-24.04` runners and upload downloadable report artifacts (`framework-comparison.yml` also supports `sync_readme=true` to open an automated PR refreshing the trilingual READMEs and SVG diagrams);
3. **`release` (`published`)**: Covers manual or recovery releases matching `host-v*`, `app-v*`, `compiler-v*`, `supacloud-v*`, `edge-runtime-v*`, and `management-api-v*`;
4. **`pull_request` (when core runtime or benchmark files change)**: `framework-comparison.yml` runs a 9-adapter contract smoke check; changes touching `packages/{host,compiler,db}/**` or `benchmarks/framework-comparison/**` trigger `framework-db-auth-benchmark.yml` against a live `postgres:18` service container across 5 rotated rounds and publish a structured Check-Run summary plus report artifacts.
