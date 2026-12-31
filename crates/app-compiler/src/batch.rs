//! Coarse-grained multi-threaded (`std::thread::scope`) batch AST execution engine & CLI modes.
//!
//! Enforces the "No Chatty Boundary" architecture rule: `@supacloud/compiler` submits an entire
//! project's file batch in a single JSON payload; each file is parsed **once** into an arena
//! `oxc_allocator::Allocator` and all requested pure-syntax AST passes run over that single
//! `oxc_ast::ast::Program` in parallel across CPU cores.

use crate::aot_shapes::{
    extract_value_imports_from_program, scan_legacy_aot_from_program,
    scan_monomorphic_shapes_from_program, LegacyAotScanOptions, LegacyAotViolation,
    MonomorphicShapeScanOptions, MonomorphicShapeViolation, ValueImportRef,
};
use crate::arch_summary::{analyze_arch_source_file, analyze_arch_source_from_program, ArchSourceSummary};
use crate::linq_sql::{compile_linq_content_map, CompiledContentMapDto, LinqCompileRequest};
use crate::metrics::{
    compute_class_metrics_from_program, search_syntax_pattern_in_source, FileClassMetrics,
    SyntaxPatternMatch,
};
use crate::ratchet_ast::{
    count_test_assertions_from_program, parse_supacloud_config_from_program, ConfigAstValue,
    TestAssertionMetrics,
};
use crate::span_utils::{
    extract_sfc_script_preserving_lines, sha256_hex, source_type_for_file, LineIndex,
};
use crate::telemetry_aot::compile_logdef_content_map;
use crate::zero_eval::{
    check_portable_bundle_ast, evaluate_zero_eval_dto, ZeroEvalCheckOutcome, ZeroEvalVerifyOptions,
};
use oxc_allocator::Allocator;
use oxc_parser::Parser;
use oxc_span::SourceType;
use serde::{Deserialize, Serialize};
use std::fs;
use std::io::{self, BufRead, Read, Write};

pub const BATCH_PROTOCOL_SCHEMA: &str = "supacloud.app-compiler.ast-batch.v1";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BatchSourceFile {
    pub file: String,
    pub content: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct PortabilityScanOptions {
    pub label: String,
    pub host_prefixes: Vec<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct BatchRequestedOps {
    pub arch_summary: bool,
    pub class_metrics: bool,
    pub value_imports: bool,
    pub test_assertions: bool,
    pub supacloud_config: bool,
    pub legacy_aot: Option<LegacyAotScanOptions>,
    pub monomorphic_shapes: Option<MonomorphicShapeScanOptions>,
    pub zero_eval: Option<ZeroEvalVerifyOptions>,
    pub portability: Option<PortabilityScanOptions>,
    pub syntax_pattern: Option<String>,
    pub linq_compile: Option<LinqCompileRequest>,
    pub logdef_encoding: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BatchAstRequest {
    #[serde(default)]
    pub request_id: Option<String>,
    pub files: Vec<BatchSourceFile>,
    #[serde(default)]
    pub ops: BatchRequestedOps,
    #[serde(default)]
    pub max_threads: Option<usize>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BatchFileAstResult {
    pub file: String,
    pub sha256: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub arch_summary: Option<ArchSourceSummary>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub class_metrics: Option<FileClassMetrics>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub value_imports: Option<Vec<ValueImportRef>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub test_assertions: Option<TestAssertionMetrics>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub supacloud_config: Option<Option<Vec<(String, ConfigAstValue)>>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub legacy_aot_violations: Option<Vec<LegacyAotViolation>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub monomorphic_shape_violations: Option<Vec<MonomorphicShapeViolation>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub zero_eval: Option<ZeroEvalCheckOutcome>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub portability_error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub syntax_matches: Option<Vec<SyntaxPatternMatch>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub content_map: Option<CompiledContentMapDto>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BatchAstResponse {
    pub schema: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub request_id: Option<String>,
    pub files: Vec<BatchFileAstResult>,
}

fn process_single_file(item: &BatchSourceFile, ops: &BatchRequestedOps) -> BatchFileAstResult {
    let digest = sha256_hex(item.content.as_bytes());
    let content_map = if let Some(linq_req) = &ops.linq_compile {
        Some(compile_linq_content_map(&item.content, linq_req))
    } else {
        ops.logdef_encoding
            .as_ref()
            .map(|enc| compile_logdef_content_map(&item.content, enc))
    };
    let has_ts_ast_ops = ops.arch_summary
        || ops.class_metrics
        || ops.value_imports
        || ops.test_assertions
        || ops.supacloud_config
        || ops.legacy_aot.is_some()
        || ops.monomorphic_shapes.is_some()
        || ops.zero_eval.is_some()
        || ops.portability.is_some()
        || ops.syntax_pattern.is_some();
    if !has_ts_ast_ops {
        return BatchFileAstResult {
            file: item.file.clone(),
            sha256: digest,
            content_map,
            ..BatchFileAstResult::default()
        };
    }
    let prepared = extract_sfc_script_preserving_lines(&item.file, &item.content);
    let lines = LineIndex::new(&prepared);
    let preferred = source_type_for_file(&item.file);

    let alloc = Allocator::default();
    let primary = Parser::new(&alloc, &prepared, preferred).parse();

    let tsx_alloc = Allocator::default();
    let use_tsx = (!primary.diagnostics.is_empty() || primary.fatal_error) && !preferred.is_jsx();
    let tsx_fallback = use_tsx.then(|| {
        Parser::new(
            &tsx_alloc,
            &prepared,
            SourceType::tsx().with_module(true),
        )
        .parse()
    });

    let active_parsed = match &tsx_fallback {
        Some(tsx)
            if !tsx.fatal_error
                && (primary.fatal_error || tsx.diagnostics.len() < primary.diagnostics.len()) =>
        {
            tsx
        }
        _ => &primary,
    };

    let program = &active_parsed.program;
    let fatal = active_parsed.fatal_error;

    let arch_summary = if ops.arch_summary {
        if prepared.trim().is_empty() {
            Some(ArchSourceSummary::default())
        } else if !fatal {
            Some(analyze_arch_source_from_program(program, &lines, &prepared))
        } else {
            // Handles synthetic classless controller snippets via wrapped class recovery.
            Some(analyze_arch_source_file(&item.file, &item.content))
        }
    } else {
        None
    };

    let class_metrics = ops
        .class_metrics
        .then(|| compute_class_metrics_from_program(program, &lines, &item.content));

    let value_imports = ops
        .value_imports
        .then(|| extract_value_imports_from_program(program, &lines));

    let test_assertions = ops.test_assertions.then(|| {
        if prepared.trim().is_empty() || fatal {
            TestAssertionMetrics::default()
        } else {
            count_test_assertions_from_program(program)
        }
    });

    let supacloud_config = ops.supacloud_config.then(|| {
        if prepared.trim().is_empty() || fatal {
            None
        } else {
            parse_supacloud_config_from_program(program, &lines)
        }
    });

    let legacy_aot_violations = ops
        .legacy_aot
        .as_ref()
        .map(|cfg| scan_legacy_aot_from_program(&item.file, program, &lines, cfg));

    let monomorphic_shape_violations = ops
        .monomorphic_shapes
        .map(|cfg| scan_monomorphic_shapes_from_program(&item.file, program, &lines, cfg));

    let zero_eval = ops
        .zero_eval
        .as_ref()
        .map(|cfg| evaluate_zero_eval_dto(&item.content, cfg));

    let portability_error = ops.portability.as_ref().and_then(|cfg| {
        let label = if cfg.label.is_empty() {
            item.file.as_str()
        } else {
            cfg.label.as_str()
        };
        check_portable_bundle_ast(&item.content, label, &cfg.host_prefixes).err()
    });

    let syntax_matches = ops
        .syntax_pattern
        .as_ref()
        .map(|pat| search_syntax_pattern_in_source(&item.file, &item.content, pat));

    BatchFileAstResult {
        file: item.file.clone(),
        sha256: digest,
        arch_summary,
        class_metrics,
        value_imports,
        test_assertions,
        supacloud_config,
        legacy_aot_violations,
        monomorphic_shape_violations,
        zero_eval,
        portability_error,
        syntax_matches,
        content_map,
    }
}

/// Executes a coarse-grained batch AST request across bounded scoped worker threads.
pub fn execute_batch_ast_request(req: &BatchAstRequest) -> BatchAstResponse {
    let total = req.files.len();
    if total == 0 {
        return BatchAstResponse {
            schema: BATCH_PROTOCOL_SCHEMA.to_owned(),
            request_id: req.request_id.clone(),
            files: Vec::new(),
        };
    }

    let hw_threads = std::thread::available_parallelism()
        .map(usize::from)
        .unwrap_or(4);
    let max_threads = req.max_threads.unwrap_or(8).clamp(1, 16);
    let worker_count = total.min(hw_threads).min(max_threads);

    if worker_count <= 1 || total <= 2 {
        let files = req
            .files
            .iter()
            .map(|f| process_single_file(f, &req.ops))
            .collect();
        return BatchAstResponse {
            schema: BATCH_PROTOCOL_SCHEMA.to_owned(),
            request_id: req.request_id.clone(),
            files,
        };
    }

    let chunk_size = total.div_ceil(worker_count);
    let mut results = Vec::with_capacity(total);
    std::thread::scope(|scope| {
        let mut handles = Vec::with_capacity(worker_count);
        for chunk in req.files.chunks(chunk_size) {
            let ops_ref = &req.ops;
            handles.push(scope.spawn(move || {
                chunk
                    .iter()
                    .map(|f| process_single_file(f, ops_ref))
                    .collect::<Vec<_>>()
            }));
        }
        for handle in handles {
            if let Ok(part) = handle.join() {
                results.extend(part);
            }
        }
    });

    BatchAstResponse {
        schema: BATCH_PROTOCOL_SCHEMA.to_owned(),
        request_id: req.request_id.clone(),
        files: results,
    }
}

fn find_flag_value(args: &[String], flag: &str) -> Option<String> {
    let mut idx = 0;
    while idx < args.len() {
        if args[idx] == flag {
            return args.get(idx + 1).cloned();
        }
        if let Some(val) = args[idx].strip_prefix(&format!("{flag}=")) {
            return Some(val.to_owned());
        }
        idx += 1;
    }
    None
}

/// Unified CLI entrypoint for `supacloud-app-compiler`, `supacloud-platformd app-compiler`,
/// and `supacloud app ast-engine`.
pub fn run_app_compiler_cli(args: &[String]) -> i32 {
    let sub = args.first().map(String::as_str).unwrap_or("batch");
    match sub {
        "help" | "--help" | "-h" => {
            println!(
                "supacloud-app-compiler (pure-Rust Oxc AST data-plane engine)\n\n\
                 Modes:\n  \
                   batch [--input <req.json>]   Execute a coarse-grained multi-file AST batch (stdin -> stdout JSON)\n  \
                   worker                       Persistent NDJSON stdio worker loop for watch/LSP/compiler sessions\n  \
                   zero-eval [<bundle.js>]      Verify zero-eval, zero-Elysia, and self-contained bundle AST\n  \
                   --version                    Print engine protocol schema version"
            );
            0
        }
        "--version" | "-V" | "version" => {
            println!(
                "{}",
                serde_json::json!({
                    "engine": "supacloud-app-compiler",
                    "schema": BATCH_PROTOCOL_SCHEMA,
                    "oxcVersion": "0.158.0",
                })
            );
            0
        }
        "batch" => {
            let raw = match find_flag_value(&args[1..], "--input") {
                Some(path) => match fs::read_to_string(&path) {
                    Ok(s) => s,
                    Err(e) => {
                        eprintln!("failed to read --input '{path}': {e}");
                        return 1;
                    }
                },
                None => {
                    let mut buf = String::new();
                    if let Err(e) = io::stdin().read_to_string(&mut buf) {
                        eprintln!("failed to read batch JSON from stdin: {e}");
                        return 1;
                    }
                    buf
                }
            };
            let req: BatchAstRequest = match serde_json::from_str(&raw) {
                Ok(r) => r,
                Err(e) => {
                    eprintln!("invalid BatchAstRequest JSON: {e}");
                    return 2;
                }
            };
            let resp = execute_batch_ast_request(&req);
            let mut stdout = io::stdout().lock();
            if let Err(e) = serde_json::to_writer(&mut stdout, &resp) {
                eprintln!("failed to write BatchAstResponse JSON: {e}");
                return 1;
            }
            let _ = writeln!(stdout);
            let _ = stdout.flush();
            0
        }
        "worker" => {
            let stdin = io::stdin();
            let mut stdout = io::stdout().lock();
            for line_res in stdin.lock().lines() {
                let Ok(line) = line_res else {
                    break;
                };
                let trimmed = line.trim();
                if trimmed.is_empty() {
                    continue;
                }
                if trimmed == "\"shutdown\"" || trimmed == "{\"op\":\"shutdown\"}" {
                    break;
                }
                match serde_json::from_str::<BatchAstRequest>(trimmed) {
                    Ok(req) => {
                        let resp = execute_batch_ast_request(&req);
                        if serde_json::to_writer(&mut stdout, &resp).is_err() {
                            break;
                        }
                        if writeln!(stdout).is_err() || stdout.flush().is_err() {
                            break;
                        }
                    }
                    Err(e) => {
                        let err_payload = serde_json::json!({
                            "schema": BATCH_PROTOCOL_SCHEMA,
                            "error": format!("invalid BatchAstRequest JSON: {e}"),
                        });
                        if serde_json::to_writer(&mut stdout, &err_payload).is_err() {
                            break;
                        }
                        if writeln!(stdout).is_err() || stdout.flush().is_err() {
                            break;
                        }
                    }
                }
            }
            0
        }
        "zero-eval" => {
            let src = match args.get(1).filter(|a| !a.starts_with('-')) {
                Some(path) => match fs::read_to_string(path) {
                    Ok(s) => s,
                    Err(e) => {
                        eprintln!("failed to read '{path}': {e}");
                        return 1;
                    }
                },
                None => {
                    let mut buf = String::new();
                    if let Err(e) = io::stdin().read_to_string(&mut buf) {
                        eprintln!("failed to read stdin: {e}");
                        return 1;
                    }
                    buf
                }
            };
            let outcome = evaluate_zero_eval_dto(&src, &ZeroEvalVerifyOptions::default());
            println!(
                "{}",
                serde_json::to_string(&outcome).unwrap_or_default()
            );
            if outcome.ok {
                0
            } else {
                1
            }
        }
        other => {
            eprintln!("unknown supacloud-app-compiler subcommand '{other}' (expected batch|worker|zero-eval)");
            2
        }
    }
}
