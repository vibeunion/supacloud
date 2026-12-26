/**
 * Backwards-compatible root barrel for `@supacloud/db`.
 *
 * Prefer targeted subpath imports to keep runtime bundles isolated from build-time
 * governance and SQL AST tooling:
 * - `@supacloud/db/runtime`: pure runtime database primitives (no `libpg-query`, `node:fs`, or `typescript`)
 * - `@supacloud/db/governance`: build-time/CLI governance, lint, reconciliation, and codegen APIs
 */

export * from "./runtime";
export * from "./governance";
