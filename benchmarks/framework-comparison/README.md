# Framework comparison benchmark

This benchmark compares the same small HTTP contract across SupaCloud's runtime
hosts and native mainstream framework installations:

- **SupaCloud native AOT binary** (`@supacloud/host` compiled with `bun build --compile --bytecode --trim --format=esm`);
- **SupaCloud native `Bun.serve` host** (`@supacloud/host` with `requireStaticValidators: true` and compiler-emitted static TypeBox `Code()` AOT route validators);
- **Native Elysia 2** on Bun with the same TypeBox contracts;
- **Hono 5** on Bun with precompiled TypeBox `Compile()` checks;
- **Gin** on Go 1.27 (`go-playground/validator` tags);
- **Fastify 5** on Node 24 (TypeBox JSON Schema + Ajv `coerceTypes: false`);
- **NestJS 12** on `@nestjs/platform-node` and `@nestjs/platform-express`;
- **Express 5** on Node 24 (TypeBox `Value.Check` middleware).

Every adapter validates the same request contract; an unvalidated bare transport
baseline is excluded. Before each run, `generate.mjs` parses `controller.ts` AST
with `@supacloud/compiler` to emit static TypeBox `Code()` route validators
(`__aotValidate_Params`, `__aotValidate_Body`) and positional direct invokers,
and verifies zero `eval` / `new Function` in the generated module.

Every adapter starts in a fresh child process each round, rotating adapter and
scenario order across rounds. Before timing, every adapter must accept zero and
empty strings (`{"value":0,"label":""}`) and reject missing, null, malformed and
incorrectly typed body fields with HTTP 4xx.

Two load client drivers are supported via `--client`:

- `--client go-loadgen`: compiled Go `net/http` keep-alive load generator (`loadgen/`), avoiding single-thread Node `fetch` client saturation on multi-core hosts while enforcing exact JSON payload equality;
- `--client node-fetch` (default): single-process Node `fetch` client preserved for historical comparability.

Run locally after installing Bun 1.5+, Node 24+ and Go 1.26+:

```sh
for package in contracts delivery commands db compiler app host; do
  (cd "packages/$package" && bun install --frozen-lockfile && bun run build)
done
cd benchmarks/framework-comparison
bun install --frozen-lockfile
node --test test/*.test.mjs
node runner.mjs --client go-loadgen --requests 10000 --rounds 5 --concurrency 64 --output report.json
node runner.mjs --client node-fetch --requests 10000 --rounds 5 --concurrency 32 --output report-node-fetch.json
```

Use `--only supacloud-bun-native-compiled,supacloud-bun-native-aot,hono-bun,gin-go`
for a focused ablation run. The root `runner.mjs` report is a relative
framework-overhead signal, excluding database, TLS, network, authentication,
logging and domain workloads.

## PostgreSQL 18 + ES256 User Authentication Suite (`db-auth/`)

`db-auth/` benchmarks realistic authenticated user workloads against a live
PostgreSQL 18 instance (`postgres:18`, max pool size `32`) without caching JWT
verification outcomes or database session rows across requests:

- **`GET /auth/me`** (`auth-me`): strict `Bearer` token extraction, WebCrypto
  asymmetric `ES256 (ECDSA P-256)` signature and RFC 7515/7519 claims validation,
  live PostgreSQL 18 `auth_sessions INNER JOIN auth_users` revocation and
  active-account check (`revoked_at IS NULL AND expires_at > NOW() AND u.is_active = TRUE`),
  and frozen request identity context creation (`Object.isFrozen(identity)` and
  `Object.isFrozen(access.permissions)` with non-enumerable `accessToken`);
- **`POST /auth/profile`** (`auth-profile-update`): `ES256` verification, RBAC
  permission check (`profile:write`), body validation, live PostgreSQL 18
  session check and `UPDATE auth_users ... RETURNING`;
- **`POST /auth/login`** (`auth-login`): body validation, PostgreSQL 18 user
  lookup, constant-time `PBKDF2-HMAC-SHA256` (`1,000` iterations) password
  verification, `INSERT INTO auth_sessions` and `ES256` JWT signing.

### Cloud CI Baseline (GitHub Actions Run `51860821603`)

Environment: `ubuntu-24.04` (`linux/x64`, 4-vCPU `AMD EPYC 9V45 96-Core Processor`)
with `postgres:18`, `3,000 requests × 5 rotated rounds`, `go-loadgen` keep-alive
concurrency `64`, warmup `300`, DB pool max `32`, `0` errors across all 27 cells
(standalone artifacts: `supacloud-stage2-aot` Stage-1 `1,226.9 KiB` / binary
`61.94 MiB`, `supacloud-bytecode` `87.33 MiB`, `gin-go` `29.81 MiB`).

#### `GET /auth/me` (ES256 JWT + PG18 Live Session Join)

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

#### `POST /auth/profile` & `POST /auth/login`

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

Cloud CI workflow: `.github/workflows/framework-db-auth-benchmark.yml` (`DATABASE_URL`
pointing to a PostgreSQL 18 instance, executed via
`node db-auth/runner.mjs --requests 3000 --rounds 5 --concurrency 64 --output db-auth-report.json`).
