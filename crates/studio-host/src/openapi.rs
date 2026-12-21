use crate::config::PLATFORM_VERSION;
use axum::http::{header, HeaderValue, StatusCode};
use axum::response::{Html, IntoResponse, Response};
use axum::Json;
use schemars::{schema_for, JsonSchema};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use supacloud_contracts::release_v2::{ReleaseReceiptV2, ReleaseScopeV2};
use supacloud_control_bff::CONTROL_BFF_DOCUMENTED_ROUTES;
use supacloud_meta_db::STUDIO_SESSION_COOKIE;

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct ApiErrorEnvelope {
    pub error: String,
    pub message: String,
    pub code: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct HealthStatusPayload {
    pub status: String,
    pub timestamp: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct StudioLoginPayload {
    pub username: String,
    pub password: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct SqlStudioQueryPayload {
    pub query: String,
    pub read_only: Option<bool>,
}

fn insert_schema<T: JsonSchema>(schemas: &mut Map<String, Value>, name: &str) {
    if let Ok(val) = serde_json::to_value(schema_for!(T)) {
        schemas.insert(name.to_owned(), val);
    }
}

pub fn build_openapi_document() -> Value {
    let mut schemas = Map::new();
    insert_schema::<ApiErrorEnvelope>(&mut schemas, "ApiErrorEnvelope");
    insert_schema::<HealthStatusPayload>(&mut schemas, "HealthStatusPayload");
    insert_schema::<StudioLoginPayload>(&mut schemas, "StudioLoginPayload");
    insert_schema::<SqlStudioQueryPayload>(&mut schemas, "SqlStudioQueryPayload");
    insert_schema::<ReleaseScopeV2>(&mut schemas, "ReleaseScopeV2");
    insert_schema::<ReleaseReceiptV2>(&mut schemas, "ReleaseReceiptV2");

    let mut paths = Map::new();

    // Built-in Studio Host gateway routes
    let gateway_routes: &[(&str, &str, &str, &str, bool)] = &[
        (
            "get",
            "/health",
            "system",
            "Liveness and draining probe",
            false,
        ),
        (
            "get",
            "/version",
            "system",
            "Control-plane binary version",
            false,
        ),
        (
            "get",
            "/v1/version",
            "system",
            "Control-plane API v1 version",
            false,
        ),
        (
            "get",
            "/metrics",
            "monitor",
            "Prometheus exposition metrics",
            false,
        ),
        (
            "get",
            "/api/bootstrap/status",
            "system",
            "Bootstrap setup status",
            false,
        ),
        (
            "post",
            "/auth/login",
            "auth",
            "Authenticate Studio administrator session",
            false,
        ),
        (
            "post",
            "/auth/refresh",
            "auth",
            "Rotate active Studio session cookie",
            true,
        ),
        (
            "get",
            "/auth/session",
            "auth",
            "Inspect active Studio session",
            true,
        ),
        (
            "post",
            "/auth/logout",
            "auth",
            "Revoke active Studio session",
            true,
        ),
        (
            "get",
            "/auth/cli/session",
            "auth",
            "Inspect CLI bearer session",
            true,
        ),
        (
            "post",
            "/auth/cli/logout",
            "auth",
            "Revoke CLI bearer session",
            true,
        ),
        (
            "post",
            "/mcp",
            "mcp",
            "Stateless Streamable-HTTP MCP JSON-RPC 2.0 endpoint",
            true,
        ),
        (
            "get",
            "/ws/tasks",
            "tasks",
            "Authenticated task event WebSocket stream",
            true,
        ),
    ];

    for &(method, path, tag, summary, secured) in gateway_routes {
        let entry = paths
            .entry(path.to_owned())
            .or_insert_with(|| Value::Object(Map::new()));
        if let Value::Object(ref mut methods_map) = entry {
            let mut op = serde_json::json!({
                "tags": [tag],
                "summary": summary,
                "responses": {
                    "200": { "description": "Successful response" },
                    "401": {
                        "description": "Unauthorized",
                        "content": {
                            "application/json": {
                                "schema": { "$ref": "#/components/schemas/ApiErrorEnvelope" }
                            }
                        }
                    }
                }
            });
            if secured {
                op["security"] = serde_json::json!([
                    { "bearerAuth": [] },
                    { "cookieAuth": [] }
                ]);
            }
            methods_map.insert(method.to_owned(), op);
        }
    }

    // Control-BFF documented routes (Waves 14-16)
    for route in CONTROL_BFF_DOCUMENTED_ROUTES {
        let entry = paths
            .entry(route.openapi_path.to_owned())
            .or_insert_with(|| Value::Object(Map::new()));
        if let Value::Object(ref mut methods_map) = entry {
            let mut parameters = Vec::new();
            for segment in route.openapi_path.split('/') {
                if let Some(inner) = segment.strip_prefix('{').and_then(|s| s.strip_suffix('}')) {
                    parameters.push(serde_json::json!({
                        "name": inner,
                        "in": "path",
                        "required": true,
                        "schema": { "type": "string" }
                    }));
                }
            }
            let mut op = serde_json::json!({
                "tags": [route.tag],
                "summary": route.summary,
                "security": [
                    { "bearerAuth": [] },
                    { "cookieAuth": [] }
                ],
                "responses": {
                    "200": { "description": "Successful control-plane response" },
                    "401": { "description": "Unauthorized" },
                    "403": { "description": "Forbidden by collaborator RBAC or CSRF guard" }
                }
            });
            if !parameters.is_empty() {
                op["parameters"] = Value::Array(parameters);
            }
            methods_map.insert(route.method.to_owned(), op);
        }
    }

    serde_json::json!({
        "openapi": "3.0.3",
        "info": {
            "title": "SupaCloud Control-Plane & Studio API",
            "version": PLATFORM_VERSION,
            "description": "Single-binary Rust Axum control-plane API (supacloud-platformd api)"
        },
        "tags": [
            { "name": "system", "description": "Liveness, version, and bootstrap status" },
            { "name": "organizations", "description": "Organizations, RBAC members, and teams" },
            { "name": "projects", "description": "Project lifecycle, branches, SQL Studio, and pg-meta" },
            { "name": "auth", "description": "Studio session auth and tenant GoTrue management" },
            { "name": "security", "description": "API keys, AES-256-GCM secrets, audit, and egress policies" },
            { "name": "frontend", "description": "Applications, frontend deployments, and release sagas" },
            { "name": "tasks", "description": "Background tasks, WebSocket stream, and scheduled functions" },
            { "name": "backups", "description": "Logical and physical PostgreSQL 18 backups" },
            { "name": "extensions", "description": "PostgreSQL extension catalog" },
            { "name": "webhook", "description": "Database and platform webhooks" },
            { "name": "monitor", "description": "Diagnostics, metrics, error tracking, usage, and health" },
            { "name": "scaling", "description": "Tenant capacity and autoscaling policies" },
            { "name": "maintenance", "description": "Offline bundles and fenced mutations" },
            { "name": "mcp", "description": "Stateless Streamable-HTTP Model Context Protocol server" }
        ],
        "paths": Value::Object(paths),
        "components": {
            "securitySchemes": {
                "bearerAuth": {
                    "type": "http",
                    "scheme": "bearer",
                    "description": "Master token, sc_cli_* CLI session token, or sb_secret_* project API key"
                },
                "cookieAuth": {
                    "type": "apiKey",
                    "in": "cookie",
                    "name": STUDIO_SESSION_COOKIE,
                    "description": "HttpOnly SameSite=Strict Studio administrator session cookie"
                }
            },
            "schemas": Value::Object(schemas)
        }
    })
}

pub async fn get_swagger_json() -> Response {
    (
        StatusCode::OK,
        [(
            header::CACHE_CONTROL,
            HeaderValue::from_static("public, max-age=60"),
        )],
        Json(build_openapi_document()),
    )
        .into_response()
}

pub async fn get_swagger_ui() -> Html<&'static str> {
    Html(
        r#"<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <title>SupaCloud Control-Plane OpenAPI</title>
  </head>
  <body>
    <main data-openapi-url="/swagger/json">
      <h1>SupaCloud Control-Plane OpenAPI 3.0.3</h1>
      <p>Machine-readable specification: <a href="/swagger/json">/swagger/json</a></p>
    </main>
  </body>
</html>"#,
    )
}
