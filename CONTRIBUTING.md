# Contributing to SupaCloud

## License & Intellectual Property

New contributions to SupaCloud project-owned code are submitted under
Apache-2.0, as described in [LICENSE](LICENSE) and [NOTICE](NOTICE). Submit only work you have
the right to contribute under those terms, and identify third-party code
and preserve its original license and attribution.

Contributors retain their copyright. This policy does not transfer copyright,
authorize future proprietary relicensing, or retroactively establish consent
for earlier contributions.

Previously released versions retain the permissions granted with those
versions. Third-party code remains under its original license and attribution.

## 1. Local Development Toolchain & Environment Prerequisites

SupaCloud combines a **29-crate pure-Rust workspace** (`crates/`) with a **22-package TypeScript/Bun workspace** (`packages/`). Install the pinned toolchains before developing locally:

| Tool | Required Version | Source of Truth & Role |
| --- | --- | --- |
| **Bun** | `1.5.0` | [`.bun-version`](.bun-version) & root `package.json` (`packageManager: "bun@1.5.0"`). Runs TypeScript builds, `@supacloud/compiler`, `@supacloud/host`, Edge Runtime, and unit tests. |
| **Node.js** | `>= 22` | Runs ESM package policy gates (`.github/scripts/esm-package-policy.mjs`) and README SVG/parity checks (`scripts/check-readme-docs.mjs`). |
| **Rust (`rustup`)** | `1.97.1` (`clippy`, `rustfmt`) | [`rust-toolchain.toml`](rust-toolchain.toml). Compiles `crates/*` daemons, CLIs, gateways, and `supacloud-standalone`. |
| **Zig (Linux cross/musl builds)** | Optional locally (CI-pinned) | `scripts/lib/rust_zig_build.sh` & `scripts/check_glibc_baseline.sh`. Used only when cross-compiling static musl Linux release binaries. |
| **PostgreSQL 18 / 19 binaries** | Optional (`SUPACLOUD_STARTER_POSTGRES_BIN`) | Point `SUPACLOUD_STARTER_POSTGRES_BIN=/path/to/postgresql/bin` to run disposable local PostgreSQL integration tests (such as `@supacloud/db-zenstack` transaction atomicity and `scripts/check_app_starter.ts`); tests skip live-PG cases explicitly when unset. |

## 2. Worktree Isolation & Shared-Checkout Rules

1. **Dedicated Git Worktrees (`.workspace/<task>`)**: Create an isolated worktree per feature or fix (`git worktree add -b feat/<topic> .workspace/<topic> origin/main`) so parallel builds, temporary `.supacloud/` Standalone state, and uncommitted edits in other checkouts never collide.
2. **One Database per Worktree**: When testing against `supacloud-standalone` or `supacloud lite dev`, keep each worktree bound to its own `.supacloud/` Unix-socket PostgreSQL directory; never share a mutable development database across concurrent branches.
3. **Strict Scope Discipline**: Touch only files required by your change (implementation, generated contracts, documentation, and focused regression tests). Do not perform repository-wide formatting sweeps, and never introduce `any`, `@ts-ignore`, `@ts-nocheck`, `eval`, or `new Function`.

## 3. Workspace Build & Governance Commands

From the repository root:

```bash
# Build workspace TypeScript packages in topological dependency order
bun run workspace:build

# Verify workspace dependency boundaries, source invariants, and strict governance
bun run check:boundaries
bun run check:platform-source
bun run check:strict-governance
bun run check:esm

# Verify public API snapshots and compiler diagnostic documentation (docs/errors/SC*.md)
bun run check:public-api
bun run check:diagnostic-docs

# Regenerate & verify trilingual READMEs, 12 deterministic SVGs, and operations parity
node scripts/readme-diagrams.mjs
node scripts/check-readme-docs.mjs
node --test scripts/readme-docs.test.mjs
```

For Rust crates (`crates/Cargo.toml`):

```bash
cargo metadata --manifest-path crates/Cargo.toml --locked --no-deps
cargo fmt --manifest-path crates/Cargo.toml --all -- --check
cargo clippy --manifest-path crates/Cargo.toml -p <crate-name> --all-targets --locked -- -D warnings
cargo test --manifest-path crates/Cargo.toml -p <crate-name> --locked
```

## 4. Daily Verification & Evidence Reporting

- **Focused Verification**: For daily code changes, run **one directly relevant test file**, any contract/codegen check affected by your edit, and `git diff --check`. Do not run full monorepo test suites or `verify:standalone` on every small iteration.
- **Documentation Changes**: Verify trilingual parity (`README.md`, `README.zh-CN.md`, `README.es-ES.md`, and `docs/platform-operations*.md` via `node scripts/check-readme-docs.mjs`), diagnostic page parity (`bun run check:diagnostic-docs`), local Markdown link validity, and `git diff --check` (see [docs/translation-policy.md](docs/translation-policy.md) and [AGENTS.md](AGENTS.md)).
- **Evidence Separation (`合码≠上线`)**: Report local unit/compile checks, PR merge, package/binary publication, database migration, and real-host deployment acceptance separately. Passing local tests or merging to `main` never constitutes production deployment evidence.
