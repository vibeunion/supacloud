# Build, Governance & Verification Scripts (`scripts/`)

Repository build orchestrators, static architecture gates, documentation parity verifiers, and single-file Standalone/offline bundle packagers:

## 1. Documentation & Architecture Governance Gates

| Script | Purpose |
| --- | --- |
| `scripts/check-readme-docs.mjs` & `scripts/readme-docs.test.mjs` | Verifies trilingual `README.{md,zh-CN.md,es-ES.md}` & `docs/platform-operations*.md` code-block parity, section ordering, local links/fragments, benchmark tables, and deterministic SVG diagrams |
| `scripts/readme-diagrams.mjs` & `scripts/update-readme-benchmark.mjs` | Renders all 12 localized architecture/benchmark SVGs from `docs/assets/readme/labels.json` and `docs/benchmarks/framework-comparison-latest.json` |
| `scripts/check_diagnostic_docs.ts` | Enforces 1:1 coverage between all `239` active compiler/governance/database/type-safety `SC` diagnostic codes and `docs/errors/SC*.md` + `docs/errors/README.md` |
| `scripts/check_workspace_boundaries.ts` | Enforces package/crate dependency directions, Angular-free `@supacloud/app/core`, ZenStack isolation in `@supacloud/db-zenstack`, and dual-ledger separation |
| `scripts/check_strict_governance.ts` & `scripts/check_platform_source.ts` | Enforces strict TypeScript flags, Effect version alignment, starter defaults, and zero explicit `any` / `@ts-ignore` across production sources |

## 2. Binary, Media & Offline Packaging Builders

| Script | Purpose |
| --- | --- |
| `scripts/build-standalone-single-file.ts` | Packs `supacloud-standalone` (`crates/standalone`) with the embedded `SCR1` BunJS + `@supacloud/host` worker and `/_studio` bundle |
| `scripts/build-aot-barrels.mjs` | Generates and validates type-preserving `.aot.ts` package barrels for leading `"aot"` export conditions |
| `scripts/build_supacloud_rust_ops.sh` & `scripts/cutover_rust_ops.sh` | Builds static musl Rust control/data-plane binaries (`platformd`, `opsd`, `data-gateway`, `worker-supervisor`) and executes planned-downtime host cutovers |
| `scripts/build_supacloud_{edge_gateway,realtime_gateway,jit_gateway,postrust}.sh` | Builds Pingap edge gateway, pure-Rust Realtime gateway, JIT DB proxy, and patched Postrust `v6.0.0` artifacts |
| `scripts/build_supacloud_{image,pdf,office,openxml,media_tools}.sh` | Builds `supacloud-image-gateway` (optional `--candle` safetensors vision), PDF helper, and sandboxed Office/OpenXML document helpers |
| `scripts/vibecoding-eval.ts` | End-to-end Vibecoding benchmark and diagnostic repair-loop evaluation harness |

## 3. Identity Migration Utilities

| Script | Purpose |
| --- | --- |
| `scripts/import_legacy_php_users.ts` & `scripts/import_legacy_php_users.test.ts` | Offline legacy PHP user-export planner for FerrisKey OIDC: validates bcrypt hashes, maps legacy IDs to deterministic SupaCloud UUIDs, emits `migrate-ferriskey` request / `ferris-ctl import-supabase-users` CSV / ID map / redacted report artifacts without contacting the network |

See [CONTRIBUTING.md](../CONTRIBUTING.md), [docs/legacy-php-auth-migration.md](../docs/legacy-php-auth-migration.md), and [docs/rust-ops-cutover.md](../docs/rust-ops-cutover.md).
