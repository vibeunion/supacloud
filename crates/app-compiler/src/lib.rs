#![forbid(unsafe_code)]
//! Pure-Rust multi-threaded Oxc AST data-plane engine for SupaCloud's App Compiler (`@supacloud/compiler`),
//! Release Saga Stage-2 derivation (`supacloud-opsd`), and Standalone bundle loader (`supacloud-standalone`).
//!
//! Architectural Split:
//! - **Sunk into Rust (`supacloud-app-compiler`, `oxc_parser 0.158.0`)**: High-throughput, pure-syntax,
//!   multi-file AST passes (architecture governance summaries, `.svelte`/`.vue` `<script>` extraction,
//!   `SC4108` value-import scanning, `SC4253` legacy AOT package & CJS detection, `SC4254` JSC monomorphic
//!   object-shape scanning, `SC4249` cyclomatic complexity & LOC metrics, `SC4230`/`SC4236` config & test
//!   assertion ratchets, `$(meta)` structural syntax-pattern search, and Stage-1/2 zero-eval/zero-Elysia/portability gates).
//! - **Retained in Bun/TypeScript (`@supacloud/compiler` + Go-native `tsgo` TS7)**: Cross-file `ts.TypeChecker`
//!   semantic DI graph & Effect `<A, E, R>` analysis, ZenStack v3 `.zmodel` / GraphQL schema compilation,
//!   and 38 monomorphic TypeScript AOT artifact emitters.

pub mod aot_shapes;
pub mod arch_summary;
pub mod batch;
mod linq_expr;
pub mod linq_sql;
pub mod metrics;
pub mod ratchet_ast;
pub mod span_utils;
pub mod telemetry_aot;
pub mod zero_eval;

pub use batch::{
    execute_batch_ast_request, run_app_compiler_cli, BatchAstRequest, BatchAstResponse,
    BatchFileAstResult, BatchRequestedOps, BatchSourceFile, BATCH_PROTOCOL_SCHEMA,
};

#[cfg(test)]
mod tests {
    use super::*;
    use crate::aot_shapes::{LegacyAotScanOptions, MonomorphicShapeScanOptions};
    use crate::zero_eval::verify_zero_eval_and_zero_elysia_bundle_source;
    use serde_json::Value;

    #[test]
    fn conforms_to_shared_zero_eval_golden_vectors() {
        let raw = include_str!("../../contracts/contracts/zero-eval-bundle.vectors.json");
        let doc: Value = serde_json::from_str(raw).expect("valid zero-eval-bundle.vectors.json");
        for case in doc["cases"].as_array().expect("cases array") {
            let name = case["name"].as_str().unwrap_or("<unnamed>");
            let code = case["code"].as_str().expect("code string");
            let expected = case["expected"].as_str().expect("expected outcome");
            let actual = match verify_zero_eval_and_zero_elysia_bundle_source(code) {
                Ok(()) => "ok",
                Err("APPLICATION_DELIVERY_TIER_ELYSIA_FORBIDDEN") => "reject_elysia",
                Err(_) => "reject_zero_eval",
            };
            assert_eq!(actual, expected, "zero-eval vector '{name}' mismatch");
        }
    }

    #[test]
    fn conforms_to_shared_app_compiler_ast_golden_vectors() {
        let raw = include_str!("../../contracts/contracts/app-compiler-ast.vectors.json");
        let doc: Value = serde_json::from_str(raw).expect("valid app-compiler-ast.vectors.json");

        for case in doc["archSummaryCases"]
            .as_array()
            .expect("archSummaryCases")
        {
            let name = case["name"].as_str().unwrap();
            let file = case["file"].as_str().unwrap();
            let code = case["code"].as_str().unwrap();
            let summary = arch_summary::analyze_arch_source_file(file, code);
            let actual = serde_json::to_value(&summary).unwrap();
            for (k, exp_val) in case["expect"].as_object().unwrap() {
                assert_eq!(
                    &actual[k], exp_val,
                    "archSummary '{name}' field '{k}' mismatch"
                );
            }
        }

        for case in doc["monomorphicShapeCases"]
            .as_array()
            .expect("monomorphicShapeCases")
        {
            let name = case["name"].as_str().unwrap();
            let file = case["file"].as_str().unwrap();
            let code = case["code"].as_str().unwrap();
            let violations = aot_shapes::scan_monomorphic_shapes_ast(
                file,
                code,
                MonomorphicShapeScanOptions::default(),
            );
            let actual_kinds: Vec<&str> = violations.iter().map(|v| v.kind.as_str()).collect();
            let expected_kinds: Vec<&str> = case["expectedKinds"]
                .as_array()
                .unwrap()
                .iter()
                .map(|v| v.as_str().unwrap())
                .collect();
            assert_eq!(
                actual_kinds, expected_kinds,
                "monomorphic '{name}' mismatch"
            );
        }

        for case in doc["legacyAotCases"].as_array().expect("legacyAotCases") {
            let name = case["name"].as_str().unwrap();
            let file = case["file"].as_str().unwrap();
            let code = case["code"].as_str().unwrap();
            let violations = aot_shapes::scan_legacy_aot_and_cjs_ast(
                file,
                code,
                &LegacyAotScanOptions::default(),
            );
            let actual = serde_json::to_value(&violations).unwrap();
            assert_eq!(
                actual.as_array().unwrap().len(),
                case["expectedCount"].as_u64().unwrap() as usize,
                "legacyAot '{name}' count mismatch: {actual}"
            );
            if let Some(exp_autofix) = case.get("expectedFirstAutofixKind").and_then(Value::as_str)
            {
                assert_eq!(
                    violations[0].autofix.as_ref().map(|a| a.kind.as_str()),
                    Some(exp_autofix),
                    "legacyAot '{name}' autofix mismatch"
                );
            }
        }

        for case in doc["testAssertionCases"]
            .as_array()
            .expect("testAssertionCases")
        {
            let name = case["name"].as_str().unwrap();
            let code = case["code"].as_str().unwrap();
            let res = ratchet_ast::count_test_assertions_and_skips("sample.test.ts", code);
            assert_eq!(
                res.assertions,
                case["assertions"].as_u64().unwrap() as usize,
                "testAssertion '{name}' assertions"
            );
            assert_eq!(
                res.skips,
                case["skips"].as_u64().unwrap() as usize,
                "testAssertion '{name}' skips"
            );
        }

        for case in doc["metricsCases"].as_array().expect("metricsCases") {
            let name = case["name"].as_str().unwrap();
            let file = case["file"].as_str().unwrap();
            let code = case["code"].as_str().unwrap();
            let res = metrics::compute_file_class_metrics(file, code);
            assert_eq!(res.classes.len(), 1, "metrics '{name}' expected 1 class");
            let cls = &res.classes[0];
            assert_eq!(
                cls.constructor_param_count,
                case["constructorParams"].as_u64().unwrap() as usize
            );
            let method_name = case["method"].as_str().unwrap();
            let m = cls.methods.get(method_name).expect("method present");
            assert_eq!(
                m.cyclomatic_complexity,
                case["cyclomaticComplexity"].as_u64().unwrap() as usize,
                "metrics '{name}' complexity"
            );
            assert_eq!(
                m.statements,
                case["statements"].as_u64().unwrap() as usize,
                "metrics '{name}' statements"
            );
        }

        for case in doc["syntaxSearchCases"]
            .as_array()
            .expect("syntaxSearchCases")
        {
            let name = case["name"].as_str().unwrap();
            let file = case["file"].as_str().unwrap();
            let code = case["code"].as_str().unwrap();
            let pattern = case["pattern"].as_str().unwrap();
            let matches = metrics::search_syntax_pattern_in_source(file, code, pattern);
            assert_eq!(
                matches.len(),
                case["expectedMatches"].as_u64().unwrap() as usize,
                "syntaxSearch '{name}' count"
            );
            if let Some(exp_bindings) = case.get("firstBindings") {
                assert_eq!(
                    &serde_json::to_value(&matches[0].bindings).unwrap(),
                    exp_bindings,
                    "syntaxSearch '{name}' bindings"
                );
            }
        }

        if let Some(linq_cases) = doc.get("linqCases").and_then(Value::as_array) {
            for case in linq_cases {
                let name = case["name"].as_str().unwrap();
                let code = case["code"].as_str().unwrap();
                let req: linq_sql::LinqCompileRequest =
                    serde_json::from_value(case["request"].clone()).unwrap();
                let out = linq_sql::compile_linq_content_map(code, &req);
                assert!(
                    out.diagnostics.is_empty(),
                    "linq '{name}' unexpected diags: {:?}",
                    out.diagnostics
                );
                assert_eq!(
                    out.compiled_sql.as_deref(),
                    case["expectedSql"].as_str(),
                    "linq '{name}' compiled SQL"
                );
                for snippet in case["expectedTsSnippets"].as_array().unwrap() {
                    let s = snippet.as_str().unwrap();
                    assert!(
                        out.virtual_type_script.contains(s),
                        "linq '{name}' virtual TS missing '{s}' in:\n{}",
                        out.virtual_type_script
                    );
                }
                if let Some(exp_plan) = case.get("expectedQueryAccessPlan") {
                    assert_eq!(
                        &serde_json::to_value(&out.query_access_plan).unwrap(),
                        exp_plan,
                        "linq '{name}' queryAccessPlan mismatch"
                    );
                }
                assert!(
                    verify_zero_eval_and_zero_elysia_bundle_source(&out.runtime_java_script)
                        .is_ok(),
                    "linq '{name}' runtime JS must pass zero-eval gate"
                );
            }
        }

        if let Some(logdef_cases) = doc.get("logdefCases").and_then(Value::as_array) {
            for case in logdef_cases {
                let name = case["name"].as_str().unwrap();
                let code = case["code"].as_str().unwrap();
                let out = telemetry_aot::compile_logdef_content_map(code, "utf-16");
                assert!(
                    out.diagnostics.is_empty(),
                    "logdef '{name}' unexpected diags: {:?}",
                    out.diagnostics
                );
                for snippet in case["expectedTsSnippets"].as_array().unwrap() {
                    let s = snippet.as_str().unwrap();
                    assert!(
                        out.virtual_type_script.contains(s),
                        "logdef '{name}' virtual TS missing '{s}'"
                    );
                }
                for snippet in case["expectedJsSnippets"].as_array().unwrap() {
                    let s = snippet.as_str().unwrap();
                    assert!(
                        out.runtime_java_script.contains(s),
                        "logdef '{name}' runtime JS missing '{s}'"
                    );
                }
                assert!(
                    verify_zero_eval_and_zero_elysia_bundle_source(&out.runtime_java_script)
                        .is_ok(),
                    "logdef '{name}' runtime JS must pass zero-eval gate"
                );
            }
        }
    }

    #[test]
    fn multithreaded_batch_executes_deterministically_in_input_order() {
        let files: Vec<BatchSourceFile> = (0..16)
            .map(|idx| BatchSourceFile {
                file: format!("src/features/f{idx}/controller.ts"),
                content: format!(
                    "import {{ Controller, Get }} from '@supacloud/app/core';\n\
                     @Controller('/f{idx}')\n\
                     export class Feature{idx}Controller {{\n\
                       constructor(private readonly svc: unknown) {{}}\n\
                       @Get('/')\n\
                       get(flag: boolean) {{ return flag ? {{ ok: true, id: {idx} }} : {{ ok: false, id: {idx} }}; }}\n\
                     }}\n"
                ),
            })
            .collect();
        let req = BatchAstRequest {
            request_id: Some("batch-16".to_owned()),
            files,
            ops: BatchRequestedOps {
                arch_summary: true,
                class_metrics: true,
                value_imports: true,
                monomorphic_shapes: Some(MonomorphicShapeScanOptions::default()),
                ..BatchRequestedOps::default()
            },
            max_threads: Some(4),
        };
        let resp = execute_batch_ast_request(&req);
        assert_eq!(resp.files.len(), 16);
        for (idx, item) in resp.files.iter().enumerate() {
            assert_eq!(item.file, format!("src/features/f{idx}/controller.ts"));
            assert!(item.arch_summary.as_ref().unwrap().parsed_ok);
            assert_eq!(
                item.class_metrics.as_ref().unwrap().classes[0].class_name,
                format!("Feature{idx}Controller")
            );
            assert!(item
                .monomorphic_shape_violations
                .as_ref()
                .unwrap()
                .is_empty());
        }
    }
}
