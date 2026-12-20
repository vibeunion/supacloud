use crate::config::PLATFORM_VERSION;
use crate::server::StudioHostState;
use axum::body::Body;
use axum::extract::{Path as AxumPath, State};
use axum::http::{HeaderMap, Method, Request, StatusCode, Uri};
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::sync::Arc;
use supacloud_control_bff::classify_postgres_sql;
use supacloud_meta_db::AuthPrincipal;

pub const MCP_MAX_BODY_BYTES: usize = 64 * 1024;
pub const MCP_PROTOCOL_VERSION: &str = "2025-06-18";

#[derive(Debug, Deserialize)]
struct JsonRpcRequest {
    jsonrpc: String,
    #[serde(default)]
    id: Value,
    method: String,
    #[serde(default)]
    params: Value,
}

#[derive(Debug, Serialize)]
struct JsonRpcResponse {
    jsonrpc: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    id: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    result: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<JsonRpcError>,
}

#[derive(Debug, Serialize)]
struct JsonRpcError {
    code: i32,
    message: String,
}

fn rpc_ok(id: Value, result: Value) -> Response {
    (
        StatusCode::OK,
        Json(JsonRpcResponse {
            jsonrpc: "2.0",
            id: Some(id),
            result: Some(result),
            error: None,
        }),
    )
        .into_response()
}

fn rpc_err(
    status: StatusCode,
    id: Option<Value>,
    code: i32,
    message: impl Into<String>,
) -> Response {
    (
        status,
        Json(JsonRpcResponse {
            jsonrpc: "2.0",
            id,
            result: None,
            error: Some(JsonRpcError {
                code,
                message: message.into(),
            }),
        }),
    )
        .into_response()
}

pub async fn post_mcp_global(
    State(state): State<Arc<StudioHostState>>,
    uri: Uri,
    headers: HeaderMap,
    req: Request<Body>,
) -> Response {
    handle_mcp_request(state, uri, headers, None, false, req).await
}

pub async fn post_mcp_project(
    State(state): State<Arc<StudioHostState>>,
    AxumPath(project_ref): AxumPath<String>,
    uri: Uri,
    headers: HeaderMap,
    req: Request<Body>,
) -> Response {
    handle_mcp_request(state, uri, headers, Some(project_ref), false, req).await
}

pub async fn post_mcp_developer_project(
    State(state): State<Arc<StudioHostState>>,
    AxumPath(project_ref): AxumPath<String>,
    uri: Uri,
    headers: HeaderMap,
    req: Request<Body>,
) -> Response {
    handle_mcp_request(state, uri, headers, Some(project_ref), true, req).await
}

async fn handle_mcp_request(
    state: Arc<StudioHostState>,
    uri: Uri,
    headers: HeaderMap,
    scoped_project: Option<String>,
    developer_profile: bool,
    req: Request<Body>,
) -> Response {
    let auth_path = match &scoped_project {
        Some(project_ref) => format!("/v1/projects/{project_ref}"),
        None => "/v1/projects".to_owned(),
    };

    let principal = match state
        .auth
        .resolve_request(
            &Method::POST,
            &auth_path,
            &headers,
            uri.scheme_str(),
            uri.authority().map(|a| a.as_str()),
        )
        .await
    {
        Ok(p) => p,
        Err(f) => {
            let status = StatusCode::from_u16(f.status).unwrap_or(StatusCode::UNAUTHORIZED);
            return rpc_err(status, Some(Value::Null), -32001, f.error);
        }
    };

    if scoped_project.is_none() && matches!(principal, AuthPrincipal::Project { .. }) {
        return rpc_err(
            StatusCode::FORBIDDEN,
            Some(Value::Null),
            -32003,
            "Project-scoped token must target /mcp/projects/{project_ref}",
        );
    }

    let Ok(body_bytes) = axum::body::to_bytes(req.into_body(), MCP_MAX_BODY_BYTES).await else {
        return rpc_err(
            StatusCode::PAYLOAD_TOO_LARGE,
            Some(Value::Null),
            -32700,
            format!("MCP request body exceeds {MCP_MAX_BODY_BYTES} bytes limit"),
        );
    };

    let parsed: JsonRpcRequest = match serde_json::from_slice(&body_bytes) {
        Ok(p) => p,
        Err(err) => {
            return rpc_err(
                StatusCode::BAD_REQUEST,
                Some(Value::Null),
                -32700,
                format!("Invalid JSON-RPC payload: {err}"),
            );
        }
    };

    if parsed.jsonrpc != "2.0" {
        return rpc_err(
            StatusCode::BAD_REQUEST,
            Some(parsed.id),
            -32600,
            "jsonrpc version must be '2.0'",
        );
    }

    // JSON-RPC notifications without an explicit id return 202 Accepted
    if parsed.method.starts_with("notifications/") {
        return StatusCode::ACCEPTED.into_response();
    }

    match parsed.method.as_str() {
        "initialize" => rpc_ok(
            parsed.id,
            serde_json::json!({
                "protocolVersion": MCP_PROTOCOL_VERSION,
                "capabilities": {
                    "tools": { "listChanged": false },
                    "resources": { "listChanged": false },
                },
                "serverInfo": {
                    "name": if developer_profile {
                        "supacloud-mcp-developer"
                    } else {
                        "supacloud-mcp"
                    },
                    "version": PLATFORM_VERSION,
                }
            }),
        ),
        "ping" => rpc_ok(parsed.id, serde_json::json!({})),
        "tools/list" => {
            let mut tools = vec![
                serde_json::json!({
                    "name": "list_projects",
                    "description": "List active SupaCloud projects visible to the caller",
                    "inputSchema": {
                        "type": "object",
                        "properties": {},
                        "additionalProperties": false
                    }
                }),
                serde_json::json!({
                    "name": "classify_sql",
                    "description": "Parse and classify PostgreSQL 18 SQL safety before execution",
                    "inputSchema": {
                        "type": "object",
                        "properties": {
                            "sql": { "type": "string" }
                        },
                        "required": ["sql"],
                        "additionalProperties": false
                    }
                }),
            ];
            if scoped_project.is_some() {
                tools.push(serde_json::json!({
                    "name": "get_project_status",
                    "description": "Inspect scoped project status and PostgreSQL database coordinates",
                    "inputSchema": {
                        "type": "object",
                        "properties": {},
                        "additionalProperties": false
                    }
                }));
            }
            rpc_ok(parsed.id, serde_json::json!({ "tools": tools }))
        }
        "resources/list" => rpc_ok(
            parsed.id,
            serde_json::json!({
                "resources": [
                    {
                        "uri": "supacloud://openapi/v3",
                        "name": "SupaCloud Control-Plane OpenAPI 3.0.3",
                        "mimeType": "application/json"
                    }
                ]
            }),
        ),
        "tools/call" => {
            let tool_name = parsed
                .params
                .get("name")
                .and_then(Value::as_str)
                .unwrap_or("");
            let args = parsed
                .params
                .get("arguments")
                .cloned()
                .unwrap_or_else(|| serde_json::json!({}));

            match tool_name {
                "list_projects" => {
                    let mut list = state.projects.list_projects().await;
                    {
                        let mem = state.bff_state.mem.lock();
                        for (k, v) in &mem.projects {
                            if !list.iter().any(|p| &p.project_ref == k) {
                                list.push(v.clone());
                            }
                        }
                    }
                    if let Some(ref only_ref) = scoped_project {
                        list.retain(|p| &p.project_ref == only_ref);
                    }
                    let text = serde_json::to_string(&list).unwrap_or_else(|_| "[]".to_owned());
                    rpc_ok(
                        parsed.id,
                        serde_json::json!({
                            "content": [{ "type": "text", "text": text }],
                            "isError": false,
                        }),
                    )
                }
                "classify_sql" => {
                    let sql = args.get("sql").and_then(Value::as_str).unwrap_or("");
                    match classify_postgres_sql(sql) {
                        Ok(report) => rpc_ok(
                            parsed.id,
                            serde_json::json!({
                                "content": [{
                                    "type": "text",
                                    "text": serde_json::to_string(&report).unwrap_or_default()
                                }],
                                "isError": false,
                            }),
                        ),
                        Err(err) => rpc_ok(
                            parsed.id,
                            serde_json::json!({
                                "content": [{ "type": "text", "text": err }],
                                "isError": true,
                            }),
                        ),
                    }
                }
                "get_project_status" => {
                    let Some(ref project_ref) = scoped_project else {
                        return rpc_err(
                            StatusCode::BAD_REQUEST,
                            Some(parsed.id),
                            -32602,
                            "get_project_status requires a project-scoped MCP endpoint",
                        );
                    };
                    let found = match state.projects.get_project(project_ref).await {
                        Some(p) => Some(p),
                        None => state
                            .bff_state
                            .mem
                            .lock()
                            .projects
                            .get(project_ref)
                            .cloned(),
                    };
                    let payload = serde_json::json!({
                        "project_ref": project_ref,
                        "found": found.is_some(),
                        "project": found,
                    });
                    rpc_ok(
                        parsed.id,
                        serde_json::json!({
                            "content": [{
                                "type": "text",
                                "text": payload.to_string(),
                            }],
                            "isError": false,
                        }),
                    )
                }
                other => rpc_err(
                    StatusCode::BAD_REQUEST,
                    Some(parsed.id),
                    -32601,
                    format!("Unknown MCP tool: {other}"),
                ),
            }
        }
        other => rpc_err(
            StatusCode::BAD_REQUEST,
            Some(parsed.id),
            -32601,
            format!("Method not found: {other}"),
        ),
    }
}
