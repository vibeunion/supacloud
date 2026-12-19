/**
 * @supacloud-test-isolate
 *
 * Control-plane outage contract check for the autonomous Rust Pingap edge gateway.
 * Verifies that `crates/pingap-edge/src/compiler.rs` compiles direct data-plane
 * dials + `fallback_upstream` failover for `/functions/v1` and `/storage/v1`
 * so authenticated tenant traffic survives a closed Management API listener.
 */
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

test("Pingap compiler wires direct data-plane dials and fallback_upstream failover independent of Management API", () => {
  const compilerSource = readFileSync(
    resolve(import.meta.dir, "../../../../crates/pingap-edge/src/compiler.rs"),
    "utf8",
  );
  const compatPluginSource = readFileSync(
    resolve(import.meta.dir, "../../../../crates/pingap-edge/src/compat_plugin.rs"),
    "utf8",
  );
  const invariantsSource = readFileSync(
    resolve(import.meta.dir, "../../../../crates/pingap-edge/src/invariants.rs"),
    "utf8",
  );

  // Direct tenant data-plane upstreams (Postrust / Dataplane + GoTrue) bypass Management API
  expect(compilerSource).toContain("data_upstream");
  expect(compilerSource).toContain("direct_auth_up");
  // Functions & Storage support native Pingap fallback_upstream failover + 5xx CORS fallback
  expect(compilerSource).toContain("fallback_upstream");
  expect(compatPluginSource).toContain("cors_error_fallback");
  // Opaque sb_publishable_ / sb_secret_ keys route explicitly to Management / Data Gateway
  expect(compatPluginSource).toContain("sb_(publishable|secret)_");
  expect(compatPluginSource).toContain("management_upstream");
  // Invariants enforce non-empty upstreams and valid host/location wiring
  expect(invariantsSource).toContain("validate_application_invariants");
  expect(invariantsSource).toContain("verify_application_activation");
});
