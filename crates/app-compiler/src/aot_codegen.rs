//! Pure-Rust Semantic IR Analyzer & Ahead-of-Time (AOT) Codegen Pipeline for `@supacloud/compiler`.
//!
//! Replaces `packages/compiler/src/{analyze,generate,route-schema-aot,typebox-aot,http-decoder-aot,data-catalog-generators}.ts`.
//! Note: This compiler is a 100% non-business build-time AST/IR toolchain (`type:compiler`);
//! it emits zero-`any` TypeScript & OpenAPI 3.1 artifacts consumed by user business applications.

use crate::scanner::{ApplicationGraph, CompilerDiagnostic};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::Path;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CompiledModelIr {
    pub name: String,
    pub soft_delete_field: Option<String>,
    pub optimistic_lock: bool,
    pub audit_enabled: bool,
    pub realtime_mode: Option<String>,
    pub outbox_spec: Option<String>,
    pub transitions_spec: Option<String>,
    pub hybrid_search_spec: Option<String>,
    pub approval_spec: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CompiledRouteIr {
    pub operation_id: String,
    pub method: String,
    pub openapi_path: String,
    pub raw_path: String,
    pub path_params: Vec<String>,
    pub permissions: Vec<String>,
    pub source_file: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CompiledApplicationIr {
    pub models: Vec<CompiledModelIr>,
    pub routes: Vec<CompiledRouteIr>,
    pub permissions: Vec<String>,
    pub diagnostics: Vec<CompilerDiagnostic>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AotGeneratedBundle {
    pub bundle_sha256: String,
    pub routes_aot_ts: String,
    pub decoders_aot_ts: String,
    pub data_catalog_aot_ts: String,
    pub openapi_31_json: Value,
}

fn extract_path_params_and_openapi_path(raw_path: &str) -> (String, Vec<String>) {
    let mut params = Vec::new();
    let mut segs = Vec::new();
    for seg in raw_path.split('/') {
        if seg.is_empty() {
            continue;
        }
        if let Some(name) = seg.strip_prefix(':') {
            params.push(name.to_owned());
            segs.push(format!("{{{name}}}"));
        } else if seg.starts_with('{') && seg.ends_with('}') && seg.len() > 2 {
            let name = &seg[1..seg.len() - 1];
            params.push(name.to_owned());
            segs.push(seg.to_owned());
        } else {
            segs.push(seg.to_owned());
        }
    }
    let openapi_path = if segs.is_empty() {
        "/".to_owned()
    } else {
        format!("/{}", segs.join("/"))
    };
    (openapi_path, params)
}

fn build_operation_id(method: &str, openapi_path: &str) -> String {
    let cleaned: Vec<String> = openapi_path
        .split('/')
        .filter(|s| !s.is_empty())
        .map(|s| {
            s.trim_matches(|c| c == '{' || c == '}')
                .replace(['-', '.'], "_")
        })
        .collect();
    if cleaned.is_empty() {
        format!("{}_root", method.to_ascii_lowercase())
    } else {
        format!("{}_{}", method.to_ascii_lowercase(), cleaned.join("_"))
    }
}

pub fn analyze_semantic_ir(graph: &ApplicationGraph) -> CompiledApplicationIr {
    let mut diagnostics = graph.diagnostics.clone();

    let mut models = Vec::with_capacity(graph.models.len());
    let mut sorted_model_names = graph.models.clone();
    sorted_model_names.sort();
    sorted_model_names.dedup();

    for name in sorted_model_names {
        let mut ir = CompiledModelIr {
            name: name.clone(),
            soft_delete_field: None,
            optimistic_lock: false,
            audit_enabled: false,
            realtime_mode: None,
            outbox_spec: None,
            transitions_spec: None,
            hybrid_search_spec: None,
            approval_spec: None,
        };
        for dir in graph.zmodel_directives.iter().filter(|d| d.model == name) {
            match dir.key.as_str() {
                "softDelete" => ir.soft_delete_field = Some(dir.value.clone()),
                "optimisticLock" => ir.optimistic_lock = dir.value == "true",
                "audit" => ir.audit_enabled = dir.value == "true",
                "realtime" => ir.realtime_mode = Some(dir.value.clone()),
                "outbox" => ir.outbox_spec = Some(dir.value.clone()),
                "transitions" => ir.transitions_spec = Some(dir.value.clone()),
                "hybridSearch" => ir.hybrid_search_spec = Some(dir.value.clone()),
                "approval" => ir.approval_spec = Some(dir.value.clone()),
                _ => {}
            }
        }
        models.push(ir);
    }

    let mut seen_routes = BTreeSet::new();
    let mut routes = Vec::with_capacity(graph.routes.len());
    for r in &graph.routes {
        let (openapi_path, path_params) = extract_path_params_and_openapi_path(&r.path);
        let sig = (r.method.clone(), openapi_path.clone());
        if !seen_routes.insert(sig) {
            diagnostics.push(CompilerDiagnostic {
                code: "SC_DUPLICATE_ROUTE".to_owned(),
                severity: "error".to_owned(),
                file: r.file.clone(),
                message: format!("Duplicate route signature '{} {}'", r.method, openapi_path),
            });
        }
        if matches!(r.method.as_str(), "POST" | "PUT" | "PATCH" | "DELETE")
            && r.permissions.is_empty()
        {
            diagnostics.push(CompilerDiagnostic {
                code: "SC_MUTATING_ROUTE_UNPROTECTED".to_owned(),
                severity: "warning".to_owned(),
                file: r.file.clone(),
                message: format!(
                    "Mutating route '{} {}' declares no @Permission('<resource>:<action>') guard",
                    r.method, openapi_path
                ),
            });
        }
        routes.push(CompiledRouteIr {
            operation_id: build_operation_id(&r.method, &openapi_path),
            method: r.method.clone(),
            openapi_path,
            raw_path: r.path.clone(),
            path_params,
            permissions: r.permissions.clone(),
            source_file: r.file.clone(),
        });
    }
    routes.sort_by(|a, b| {
        a.openapi_path
            .cmp(&b.openapi_path)
            .then(a.method.cmp(&b.method))
    });

    let mut permissions = graph.permissions.clone();
    permissions.sort();
    permissions.dedup();

    CompiledApplicationIr {
        models,
        routes,
        permissions,
        diagnostics,
    }
}

pub fn emit_aot_bundle(ir: &CompiledApplicationIr) -> AotGeneratedBundle {
    // 1. routes.aot.gen.ts
    let mut routes_ts = String::from(
        "// Auto-generated by supacloud-compiler (Rust AOT). DO NOT EDIT.\n\n\
         export interface CompiledRouteDescriptor {\n  \
           readonly operationId: string;\n  \
           readonly method: string;\n  \
           readonly path: string;\n  \
           readonly pathParams: readonly string[];\n  \
           readonly permissions: readonly string[];\n\
         }\n\n\
         export const COMPILED_ROUTES: readonly CompiledRouteDescriptor[] = [\n",
    );
    for r in &ir.routes {
        let params_lit: Vec<String> = r.path_params.iter().map(|p| format!("\"{p}\"")).collect();
        let perms_lit: Vec<String> = r.permissions.iter().map(|p| format!("\"{p}\"")).collect();
        routes_ts.push_str(&format!(
            "  {{ operationId: \"{}\", method: \"{}\", path: \"{}\", pathParams: [{}], permissions: [{}] }},\n",
            r.operation_id,
            r.method,
            r.raw_path,
            params_lit.join(", "),
            perms_lit.join(", ")
        ));
    }
    routes_ts.push_str("] as const;\n");

    // 2. decoders.aot.gen.ts (zero-regex branch-direct path & JSON payload guards)
    let mut decoders_ts = String::from(
        "// Auto-generated zero-regex HTTP request decoders by supacloud-compiler (Rust AOT).\n\n\
         export function assertNonEmptyParam(name: string, raw: string | undefined): string {\n  \
           if (typeof raw !== \"string\" || raw.length === 0) {\n    \
             throw new Error(`Missing required path parameter: ${name}`);\n  \
           }\n  \
           return raw;\n\
         }\n\n\
         export const ROUTE_PARAM_DECODERS = {\n",
    );
    for r in &ir.routes {
        if r.path_params.is_empty() {
            decoders_ts.push_str(&format!(
                "  \"{}\"(_params: Readonly<Record<string, string | undefined>>): Readonly<Record<string, never>> {{ return {{}}; }},\n",
                r.operation_id
            ));
        } else {
            let fields_type: Vec<String> = r
                .path_params
                .iter()
                .map(|p| format!("readonly {p}: string"))
                .collect();
            let fields_extract: Vec<String> = r
                .path_params
                .iter()
                .map(|p| format!("{p}: assertNonEmptyParam(\"{p}\", params[\"{p}\"])"))
                .collect();
            decoders_ts.push_str(&format!(
                "  \"{}\"(params: Readonly<Record<string, string | undefined>>): {{ {} }} {{ return {{ {} }}; }},\n",
                r.operation_id,
                fields_type.join("; "),
                fields_extract.join(", ")
            ));
        }
    }
    decoders_ts.push_str("} as const;\n");

    // 3. data-catalog.aot.gen.ts
    let mut catalog_ts = String::from(
        "// Auto-generated ZModel Data Catalog by supacloud-compiler (Rust AOT).\n\n\
         export interface CompiledModelCatalogEntry {\n  \
           readonly model: string;\n  \
           readonly softDeleteField: string | null;\n  \
           readonly optimisticLock: boolean;\n  \
           readonly auditEnabled: boolean;\n  \
           readonly realtimeMode: string | null;\n  \
           readonly outboxSpec: string | null;\n  \
           readonly transitionsSpec: string | null;\n  \
           readonly hybridSearchSpec: string | null;\n  \
           readonly approvalSpec: string | null;\n\
         }\n\n\
         export const COMPILED_DATA_CATALOG: Readonly<Record<string, CompiledModelCatalogEntry>> = {\n",
    );
    let opt_lit = |v: &Option<String>| match v {
        Some(s) => format!("\"{}\"", s.replace('"', "\\\"")),
        None => "null".to_owned(),
    };
    for m in &ir.models {
        catalog_ts.push_str(&format!(
            "  \"{}\": {{ model: \"{}\", softDeleteField: {}, optimisticLock: {}, auditEnabled: {}, realtimeMode: {}, outboxSpec: {}, transitionsSpec: {}, hybridSearchSpec: {}, approvalSpec: {} }},\n",
            m.name,
            m.name,
            opt_lit(&m.soft_delete_field),
            m.optimistic_lock,
            m.audit_enabled,
            opt_lit(&m.realtime_mode),
            opt_lit(&m.outbox_spec),
            opt_lit(&m.transitions_spec),
            opt_lit(&m.hybrid_search_spec),
            opt_lit(&m.approval_spec),
        ));
    }
    catalog_ts.push_str("} as const;\n");

    // 4. openapi.aot.gen.json (OpenAPI 3.1.0)
    let mut paths_map: BTreeMap<String, Map<String, Value>> = BTreeMap::new();
    for r in &ir.routes {
        let params_json: Vec<Value> = r
            .path_params
            .iter()
            .map(|p| {
                json!({
                    "name": p,
                    "in": "path",
                    "required": true,
                    "schema": { "type": "string" }
                })
            })
            .collect();
        let op = json!({
            "operationId": r.operation_id,
            "parameters": params_json,
            "x-supacloud-permissions": r.permissions,
            "responses": {
                "200": { "description": "OK" }
            }
        });
        paths_map
            .entry(r.openapi_path.clone())
            .or_default()
            .insert(r.method.to_ascii_lowercase(), op);
    }
    let openapi_paths: Map<String, Value> = paths_map
        .into_iter()
        .map(|(k, v)| (k, Value::Object(v)))
        .collect();
    let openapi_31_json = json!({
        "openapi": "3.1.0",
        "info": {
            "title": "SupaCloud Compiled Application API",
            "version": "1.0.0"
        },
        "paths": Value::Object(openapi_paths)
    });

    let mut hasher = Sha256::new();
    hasher.update(routes_ts.as_bytes());
    hasher.update(decoders_ts.as_bytes());
    hasher.update(catalog_ts.as_bytes());
    hasher.update(openapi_31_json.to_string().as_bytes());

    AotGeneratedBundle {
        bundle_sha256: hex::encode(hasher.finalize()),
        routes_aot_ts: routes_ts,
        decoders_aot_ts: decoders_ts,
        data_catalog_aot_ts: catalog_ts,
        openapi_31_json,
    }
}

pub fn write_aot_bundle_to_dir(
    bundle: &AotGeneratedBundle,
    out_dir: &Path,
) -> Result<Vec<String>, String> {
    fs::create_dir_all(out_dir)
        .map_err(|e| format!("failed to create '{}': {e}", out_dir.display()))?;
    let files = [
        ("routes.aot.gen.ts", bundle.routes_aot_ts.clone()),
        ("decoders.aot.gen.ts", bundle.decoders_aot_ts.clone()),
        (
            "data-catalog.aot.gen.ts",
            bundle.data_catalog_aot_ts.clone(),
        ),
        (
            "openapi.aot.gen.json",
            serde_json::to_string_pretty(&bundle.openapi_31_json).unwrap_or_default(),
        ),
    ];
    let mut written = Vec::with_capacity(files.len());
    for (name, content) in files {
        let p = out_dir.join(name);
        fs::write(&p, content).map_err(|e| format!("failed to write '{}': {e}", p.display()))?;
        written.push(p.to_string_lossy().into_owned());
    }
    Ok(written)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::scanner::{scan_typescript_source, scan_zmodel_source};

    #[test]
    fn analyzes_semantic_ir_and_emits_zero_any_aot_bundle() {
        let mut graph = ApplicationGraph::default();
        scan_zmodel_source(
            "schema.zmodel",
            r#"
model Invoice {
  id String @id
  @@meta("supacloud:audit", "true")
  @@meta("supacloud:softDelete", "deletedAt")
}
"#,
            &mut graph,
        );
        scan_typescript_source(
            "src/features/invoices/controller.ts",
            r#"
@Controller("invoices")
export class InvoicesController {
  @Permission("invoices:approve")
  @Post(":invoiceId/approve")
  approve() {}
}
"#,
            &mut graph,
        );

        let ir = analyze_semantic_ir(&graph);
        assert_eq!(ir.models.len(), 1);
        assert!(ir.models[0].audit_enabled);
        assert_eq!(ir.routes[0].path_params, vec!["invoiceId"]);
        assert_eq!(ir.routes[0].openapi_path, "/invoices/{invoiceId}/approve");

        let bundle = emit_aot_bundle(&ir);
        assert!(bundle
            .routes_aot_ts
            .contains("post_invoices_invoiceId_approve"));
        assert!(bundle
            .decoders_aot_ts
            .contains("assertNonEmptyParam(\"invoiceId\""));
        assert!(bundle.data_catalog_aot_ts.contains("\"Invoice\":"));
        assert!(!bundle.routes_aot_ts.contains(": any"));
        assert!(!bundle.decoders_aot_ts.contains(": any"));
        assert_eq!(bundle.openapi_31_json["openapi"], "3.1.0");
    }
}
