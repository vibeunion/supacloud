//! Architecture module-boundary presets & OpenAPI 3.0/3.1 breaking-change detector.

use crate::scanner::CompilerDiagnostic;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::path::{Component, Path, PathBuf};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum BoundaryPreset {
    ModularMonolith,
    FeatureSlices,
    VerticalSlices,
    AngularEnterprise,
    CleanArchitecture,
    DomainDriven,
}

impl BoundaryPreset {
    pub fn parse(raw: &str) -> Option<Self> {
        match raw.trim() {
            "modular-monolith" => Some(Self::ModularMonolith),
            "feature-slices" => Some(Self::FeatureSlices),
            "vertical-slices" => Some(Self::VerticalSlices),
            "angular-enterprise" | "angular" => Some(Self::AngularEnterprise),
            "clean-architecture" => Some(Self::CleanArchitecture),
            "domain-driven" => Some(Self::DomainDriven),
            _ => None,
        }
    }
}

fn resolve_relative_import(from_file: &str, spec: &str) -> Option<String> {
    if !spec.starts_with('.') {
        return None;
    }
    let parent = Path::new(from_file)
        .parent()
        .unwrap_or_else(|| Path::new(""));
    let joined = parent.join(spec);
    let mut norm = PathBuf::new();
    for comp in joined.components() {
        match comp {
            Component::CurDir => {}
            Component::ParentDir => {
                norm.pop();
            }
            Component::Normal(s) => norm.push(s),
            _ => {}
        }
    }
    Some(norm.to_string_lossy().replace('\\', "/"))
}

fn slice_segment<'a>(path: &'a str, marker: &str) -> Option<(&'a str, &'a str)> {
    let idx = path.find(marker)?;
    let after = &path[idx + marker.len()..];
    let mut parts = after.split('/');
    let slice = parts.next()?;
    let next = parts.next().unwrap_or("");
    Some((slice, next))
}

/// Enforces cross-slice encapsulation and clean-architecture inward-dependency rules.
pub fn check_module_boundaries(
    imports: &[(String, String)],
    preset: BoundaryPreset,
) -> Vec<CompilerDiagnostic> {
    let mut out = Vec::new();
    for (from_file, spec) in imports {
        let Some(target) = resolve_relative_import(from_file, spec) else {
            continue;
        };
        match preset {
            BoundaryPreset::FeatureSlices
            | BoundaryPreset::VerticalSlices
            | BoundaryPreset::ModularMonolith
            | BoundaryPreset::AngularEnterprise => {
                for marker in ["features/", "modules/", "slices/", "domains/"] {
                    if let (Some((from_slice, _)), Some((to_slice, to_sub))) = (
                        slice_segment(from_file, marker),
                        slice_segment(&target, marker),
                    ) {
                        if from_slice != to_slice
                            && !to_sub.is_empty()
                            && !to_sub.starts_with("index")
                            && !to_sub.starts_with("public-api")
                        {
                            out.push(CompilerDiagnostic {
                                code: "SC_BOUNDARY_DEEP_SLICE_IMPORT".to_owned(),
                                severity: "error".to_owned(),
                                file: from_file.clone(),
                                message: format!(
                                    "Cross-slice import from '{from_slice}' into private path '{target}' violates encapsulation; import via '{marker}{to_slice}/index' or public-api"
                                ),
                            });
                        }
                    }
                }
            }
            BoundaryPreset::CleanArchitecture | BoundaryPreset::DomainDriven => {
                let in_domain = from_file.contains("/domain/") || from_file.starts_with("domain/");
                let targets_infra_or_ui = target.contains("infrastructure")
                    || target.contains("presentation")
                    || target.contains("adapters")
                    || target.contains("ui");
                if in_domain && targets_infra_or_ui {
                    out.push(CompilerDiagnostic {
                        code: "SC_BOUNDARY_DOMAIN_OUTWARD_DEPENDENCY".to_owned(),
                        severity: "error".to_owned(),
                        file: from_file.clone(),
                        message: format!(
                            "Domain module '{from_file}' must not depend outward on infrastructure/UI layer '{target}'"
                        ),
                    });
                }
            }
        }
    }
    out
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct OpenApiBreakingChange {
    pub code: String,
    pub path: String,
    pub method: Option<String>,
    pub detail: String,
}

const HTTP_METHODS: &[&str] = &["get", "post", "put", "patch", "delete", "options", "head"];

pub fn diff_openapi_documents(base: &Value, current: &Value) -> Vec<OpenApiBreakingChange> {
    let mut changes = Vec::new();
    let Some(base_paths) = base.get("paths").and_then(Value::as_object) else {
        return changes;
    };
    let empty = serde_json::Map::new();
    let curr_paths = current
        .get("paths")
        .and_then(Value::as_object)
        .unwrap_or(&empty);

    for (route_path, base_item) in base_paths {
        let Some(curr_item) = curr_paths.get(route_path) else {
            changes.push(OpenApiBreakingChange {
                code: "OPENAPI_PATH_REMOVED".to_owned(),
                path: route_path.clone(),
                method: None,
                detail: format!("Endpoint path '{route_path}' was removed"),
            });
            continue;
        };

        for &method in HTTP_METHODS {
            let Some(base_op) = base_item.get(method) else {
                continue;
            };
            let Some(curr_op) = curr_item.get(method) else {
                changes.push(OpenApiBreakingChange {
                    code: "OPENAPI_OPERATION_REMOVED".to_owned(),
                    path: route_path.clone(),
                    method: Some(method.to_ascii_uppercase()),
                    detail: format!(
                        "Operation {} {} was removed",
                        method.to_ascii_uppercase(),
                        route_path
                    ),
                });
                continue;
            };

            // Detect newly added required parameters
            let base_req_params: Vec<&str> = base_op
                .get("parameters")
                .and_then(Value::as_array)
                .map(|arr| {
                    arr.iter()
                        .filter(|p| p.get("required").and_then(Value::as_bool) == Some(true))
                        .filter_map(|p| p.get("name").and_then(Value::as_str))
                        .collect()
                })
                .unwrap_or_default();

            if let Some(curr_params) = curr_op.get("parameters").and_then(Value::as_array) {
                for p in curr_params {
                    if p.get("required").and_then(Value::as_bool) == Some(true) {
                        if let Some(name) = p.get("name").and_then(Value::as_str) {
                            if !base_req_params.contains(&name) {
                                changes.push(OpenApiBreakingChange {
                                    code: "OPENAPI_REQUIRED_PARAM_ADDED".to_owned(),
                                    path: route_path.clone(),
                                    method: Some(method.to_ascii_uppercase()),
                                    detail: format!(
                                        "Added required parameter '{name}' to {} {}",
                                        method.to_ascii_uppercase(),
                                        route_path
                                    ),
                                });
                            }
                        }
                    }
                }
            }
        }
    }
    changes
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn catches_cross_slice_private_imports_and_openapi_breaking_removals() {
        let imports = vec![
            (
                "src/features/billing/service.ts".to_owned(),
                "../orders/internal/repo".to_owned(),
            ),
            (
                "src/features/billing/service.ts".to_owned(),
                "../orders/index".to_owned(),
            ),
        ];
        let diags = check_module_boundaries(&imports, BoundaryPreset::FeatureSlices);
        assert_eq!(diags.len(), 1);
        assert_eq!(diags[0].code, "SC_BOUNDARY_DEEP_SLICE_IMPORT");

        let base = json!({
            "openapi": "3.0.3",
            "paths": {
                "/v1/orders": {
                    "get": { "parameters": [] },
                    "post": {}
                }
            }
        });
        let curr = json!({
            "openapi": "3.0.3",
            "paths": {
                "/v1/orders": {
                    "get": {
                        "parameters": [{ "name": "tenant_id", "in": "query", "required": true }]
                    }
                }
            }
        });
        let diff = diff_openapi_documents(&base, &curr);
        assert_eq!(diff.len(), 2);
    }
}
