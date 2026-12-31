//! AST-grade Stage-2 zero-eval, zero-Elysia, and `pureAot` fallback verifier delegated to
//! `supacloud-app-compiler` (`#![forbid(unsafe_code)]`).

pub use supacloud_app_compiler::zero_eval::{
    generated_application_has_aot_fallbacks_ast, verify_self_contained_zero_eval_bundle,
    ZeroEvalVerifyOptions,
};

#[cfg(test)]
mod tests {
    use crate::stage2_derivation::verify_zero_eval_and_zero_elysia_js;
    use serde_json::Value;

    #[test]
    fn stage2_zero_eval_verifier_conforms_to_shared_golden_vectors() {
        let raw = include_str!("../../contracts/contracts/zero-eval-bundle.vectors.json");
        let doc: Value = serde_json::from_str(raw).expect("valid zero-eval-bundle.vectors.json");
        for case in doc["cases"].as_array().expect("cases array") {
            let name = case["name"].as_str().unwrap_or("<unnamed>");
            let code = case["code"].as_str().expect("code string");
            let expected = case["expected"].as_str().expect("expected outcome");
            let actual = match verify_zero_eval_and_zero_elysia_js(code) {
                Ok(()) => "ok",
                Err(ref e) if e == "APPLICATION_DELIVERY_TIER_ELYSIA_FORBIDDEN" => "reject_elysia",
                Err(_) => "reject_zero_eval",
            };
            assert_eq!(actual, expected, "zero-eval vector '{name}' mismatch");
        }
    }
}
