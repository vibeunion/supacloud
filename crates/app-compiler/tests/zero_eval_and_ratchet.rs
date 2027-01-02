use supacloud_app_compiler::ratchet_ast::{
    count_test_assertions_and_skips, parse_supacloud_config_tree,
};
use supacloud_app_compiler::zero_eval::{
    evaluate_zero_eval_dto, is_allowed_runtime_builtin,
    verify_zero_eval_and_zero_elysia_bundle_source, ZeroEvalVerifyOptions,
};

#[test]
fn zero_eval_allows_pure_esm_and_rejects_dynamic_eval_or_addons() {
    assert!(is_allowed_runtime_builtin("node:crypto"));
    assert!(is_allowed_runtime_builtin("bun:sql"));
    assert!(!is_allowed_runtime_builtin("node:vm"));

    let clean = evaluate_zero_eval_dto(
        r#"import { createHash } from "node:crypto";
export const handler = (x: string) => createHash("sha256").update(x).digest("hex");"#,
        &ZeroEvalVerifyOptions::default(),
    );
    assert!(clean.ok, "unexpected violation: {:?}", clean.violation);
    assert!(clean.violation.is_none());

    let bad_eval = evaluate_zero_eval_dto(
        r#"export const run = (src: string) => eval(src);"#,
        &ZeroEvalVerifyOptions::default(),
    );
    assert!(!bad_eval.ok);
    assert!(bad_eval.violation.is_some());

    let bad_fn = evaluate_zero_eval_dto(
        r#"export const make = (body: string) => new Function(body);"#,
        &ZeroEvalVerifyOptions::default(),
    );
    assert!(!bad_fn.ok);

    assert!(verify_zero_eval_and_zero_elysia_bundle_source(
        r#"export const ok = true;"#
    )
    .is_ok());
    assert!(verify_zero_eval_and_zero_elysia_bundle_source(
        r#"import { Elysia } from "elysia"; export const app = new Elysia();"#
    )
    .is_err());
}

#[test]
fn ratchet_ast_counts_real_assertions_skips_and_parses_config() {
    let test_src = r#"
import { describe, expect, test } from "bun:test";
describe("suite", () => {
  test("real", () => {
    expect(1).toBe(1);
    // expect(2).toBe(2);
    const label = "expect(3).toBe(3)";
    expect(label.length).toBeGreaterThan(0);
  });
  test.skip("skipped", () => {
    expect(4).toBe(4);
  });
});
"#;
    let metrics = count_test_assertions_and_skips("sample.test.ts", test_src);
    assert_eq!(metrics.assertions, 3);
    assert_eq!(metrics.skips, 1);

    let cfg_src = r#"
export default defineSupacloudConfig({
  governance: "enterprise",
  publishAot: true,
});
"#;
    let parsed = parse_supacloud_config_tree(cfg_src).expect("should parse supacloud config");
    assert!(parsed.iter().any(|(k, _)| k == "governance"));
    assert!(parsed.iter().any(|(k, _)| k == "publishAot"));
}
