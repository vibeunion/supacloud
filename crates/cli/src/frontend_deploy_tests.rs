use super::*;
use crate::cli_mcp::run_project_cli_in;
use crate::jsonc_context::{discover_project_context_with_flags, extract_global_cli_flags};
use std::sync::{Arc, Mutex};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};

fn vec_args(items: &[&str]) -> Vec<String> {
    items.iter().map(|s| (*s).to_owned()).collect()
}

struct RawHttpReq {
    method: String,
    path_and_query: String,
    headers: BTreeMap<String, String>,
    body: Vec<u8>,
}

async fn read_http_req(stream: &mut TcpStream) -> Option<RawHttpReq> {
    let mut buf = Vec::with_capacity(4096);
    let mut tmp = [0u8; 4096];
    let header_end = loop {
        if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
            break pos + 4;
        }
        let n = stream.read(&mut tmp).await.ok()?;
        if n == 0 {
            return None;
        }
        buf.extend_from_slice(&tmp[..n]);
    };

    let header_str = String::from_utf8_lossy(&buf[..header_end - 4]);
    let mut lines = header_str.lines();
    let req_line = lines.next()?;
    let mut parts = req_line.split_whitespace();
    let method = parts.next()?.to_owned();
    let path_and_query = parts.next()?.to_owned();
    let mut headers = BTreeMap::new();
    for line in lines {
        if let Some((k, v)) = line.split_once(':') {
            headers.insert(k.trim().to_ascii_lowercase(), v.trim().to_owned());
        }
    }
    let content_len = headers
        .get("content-length")
        .and_then(|s| s.parse::<usize>().ok())
        .unwrap_or(0);
    let mut body = buf[header_end..].to_vec();
    while body.len() < content_len {
        let n = stream.read(&mut tmp).await.ok()?;
        if n == 0 {
            break;
        }
        body.extend_from_slice(&tmp[..n]);
    }
    body.truncate(content_len);
    Some(RawHttpReq {
        method,
        path_and_query,
        headers,
        body,
    })
}

async fn write_json_resp(stream: &mut TcpStream, status: u16, reason: &str, payload: Value) {
    let text = payload.to_string();
    let resp = format!(
        "HTTP/1.1 {status} {reason}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{text}",
        text.len()
    );
    let _ = stream.write_all(resp.as_bytes()).await;
}

#[test]
fn context_honors_default_environment_env_overrides_and_retires_bare_dotenv() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();

    // Bare `.env` holds stale/polluted values that must NOT leak into control-plane context (#3583)
    fs::write(
        root.join(".env"),
        "SUPACLOUD_PROJECT_REF=stale_bare_ref\nSUPACLOUD_API_TOKEN=stale_bare_tok\nSUPACLOUD_API_URL=http://stale.invalid\n",
    )
    .unwrap();

    fs::write(
        root.join("supacloud.json"),
        serde_json::to_vec_pretty(&json!({
            "api_url": "https://studio.prod.example",
            "project_ref": "dglewlzugrtygzysqrce",
            "default_environment": "production",
            "context": {
                "environments": {
                    "production": {
                        "project_ref": "dglewlzugrtygzysqrce",
                        "api_url": "https://studio.prod.example",
                        "public": {
                            "VITE_SUPABASE_URL": "https://api.prod.example"
                        }
                    },
                    "staging": {
                        "project_ref": "stg_override_ref_123",
                        "api_url": "https://studio.stg.example"
                    }
                }
            }
        }))
        .unwrap(),
    )
    .unwrap();

    fs::write(
        root.join(".env.supacloud.production"),
        "SUPACLOUD_API_TOKEN=prod_mgmt_tok\nVITE_UNIFIED_AUTH_TOKEN_URL=https://auth.prod.example/auth/v1/oauth/token\n",
    )
    .unwrap();

    // 1. No `--env` flag: `default_environment: "production"` activates `.env.supacloud.production`
    //    and enforces `--confirm-production` write gate.
    let (default_flags, _) = extract_global_cli_flags(&[]);
    let prod_ctx = discover_project_context_with_flags(root, root, &default_flags);
    assert_eq!(prod_ctx.environment.as_deref(), Some("production"));
    assert_eq!(
        prod_ctx.project_ref.as_deref(),
        Some("dglewlzugrtygzysqrce")
    );
    assert_eq!(prod_ctx.api_url, "https://studio.prod.example");
    assert_eq!(prod_ctx.api_token.as_deref(), Some("prod_mgmt_tok"));
    assert_eq!(
        prod_ctx
            .resolved_env_vars
            .get("VITE_SUPABASE_URL")
            .map(String::as_str),
        Some("https://api.prod.example")
    );
    assert_eq!(
        prod_ctx
            .resolved_env_vars
            .get("VITE_UNIFIED_AUTH_TOKEN_URL")
            .map(String::as_str),
        Some("https://auth.prod.example/auth/v1/oauth/token")
    );
    assert!(enforce_project_write_policy(&prod_ctx, true, false, None, &default_flags).is_err());

    // 2. `--env staging`: `context.environments.staging` overrides top-level production `project_ref`
    //    and `api_url`, and bare `.env` token is NOT picked up.
    let (stg_flags, _) = extract_global_cli_flags(&vec_args(&["--env", "staging"]));
    let stg_ctx = discover_project_context_with_flags(root, root, &stg_flags);
    assert_eq!(stg_ctx.environment.as_deref(), Some("staging"));
    assert_eq!(stg_ctx.project_ref.as_deref(), Some("stg_override_ref_123"));
    assert_eq!(stg_ctx.api_url, "https://studio.stg.example");
    assert_eq!(stg_ctx.api_token, None);
}

#[derive(Default)]
struct MockServerState {
    fn_deploys: Vec<Value>,
    fn_patches: Vec<Value>,
    fn_deletes: Vec<String>,
    fn_version: Option<(u64, String)>,
    fe_active_tree: Option<(String, String, String)>,
    fe_plan_calls: usize,
    fe_blobs: BTreeMap<String, Vec<u8>>,
    fe_activations: Vec<Value>,
}

#[tokio::test]
async fn edge_functions_deploy_sends_prebundled_sha256_verify_jwt_and_resolves_auto_cas() {
    let state = Arc::new(Mutex::new(MockServerState::default()));
    let app_state = state.clone();

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        while let Ok((mut stream, _)) = listener.accept().await {
            let st = app_state.clone();
            tokio::spawn(async move {
                let Some(req) = read_http_req(&mut stream).await else {
                    return;
                };
                let (path, query) = req
                    .path_and_query
                    .split_once('?')
                    .unwrap_or((&req.path_and_query, ""));
                match (req.method.as_str(), path) {
                    ("GET", "/v1/projects/dglewlzugrtygzysqrce/functions/artifacts") => {
                        let ver = st.lock().unwrap().fn_version.clone();
                        if let Some((v, act)) = ver {
                            write_json_resp(
                                &mut stream,
                                200,
                                "OK",
                                json!({
                                    "slug": "artifacts",
                                    "version": v,
                                    "activation_id": act,
                                    "verify_jwt": false
                                }),
                            )
                            .await;
                        } else {
                            write_json_resp(
                                &mut stream,
                                404,
                                "Not Found",
                                json!({ "code": "404", "message": "not found" }),
                            )
                            .await;
                        }
                    }
                    ("POST", "/v1/projects/dglewlzugrtygzysqrce/functions/artifacts") => {
                        let body: Value = serde_json::from_slice(&req.body).unwrap();
                        let (next_v, next_act, vj) = {
                            let mut guard = st.lock().unwrap();
                            guard.fn_deploys.push(body.clone());
                            let nv = guard.fn_version.as_ref().map(|(v, _)| v + 1).unwrap_or(1);
                            let na = format!("act-v{nv}");
                            guard.fn_version = Some((nv, na.clone()));
                            let vj = body
                                .get("verify_jwt")
                                .and_then(Value::as_bool)
                                .unwrap_or(true);
                            (nv, na, vj)
                        };
                        write_json_resp(
                            &mut stream,
                            200,
                            "OK",
                            json!({
                                "slug": "artifacts",
                                "version": next_v.to_string(),
                                "activation_id": next_act,
                                "verify_jwt": vj
                            }),
                        )
                        .await;
                    }
                    ("PATCH", "/v1/projects/dglewlzugrtygzysqrce/functions/artifacts/config") => {
                        let body: Value = serde_json::from_slice(&req.body).unwrap();
                        st.lock().unwrap().fn_patches.push(body);
                        write_json_resp(&mut stream, 200, "OK", json!({ "ok": true })).await;
                    }
                    ("DELETE", "/v1/projects/dglewlzugrtygzysqrce/functions/artifacts") => {
                        st.lock()
                            .unwrap()
                            .fn_deletes
                            .push(format!("artifacts?{query}"));
                        write_json_resp(&mut stream, 200, "OK", json!({ "deleted": true })).await;
                    }
                    _ => {
                        write_json_resp(&mut stream, 404, "Not Found", json!({})).await;
                    }
                }
            });
        }
    });

    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    fs::write(
        root.join("supacloud.json"),
        serde_json::to_vec(&json!({
            "api_url": format!("http://{addr}"),
            "project_ref": "dglewlzugrtygzysqrce",
            "default_environment": "production"
        }))
        .unwrap(),
    )
    .unwrap();
    fs::write(
        root.join(".env.supacloud.production"),
        "SUPACLOUD_API_TOKEN=tok_edge_test\n",
    )
    .unwrap();

    let bundle_dir = root.join("dist/functions");
    fs::create_dir_all(&bundle_dir).unwrap();
    let bundle_code = "export default { async fetch() { return new Response('ok'); } };\n";
    let bundle_sha = sha256_hex(bundle_code.as_bytes());
    fs::write(bundle_dir.join("artifacts.js"), bundle_code).unwrap();

    // 1. First deploy (404 absent -> auto-cas resolves absent/legacy) with --verify-jwt false
    let code1 = run_project_cli_in(
        &vec_args(&[
            "--env",
            "production",
            "--confirm-production",
            "dglewlzugrtygzysqrce",
            "edge_functions",
            "deploy",
            "--ref",
            "dglewlzugrtygzysqrce",
            "--slug",
            "artifacts",
            "--prebundled-path",
            "dist/functions/artifacts.js",
            "--expected-sha256",
            &bundle_sha,
            "--auto-cas",
            "--verify-jwt",
            "false",
        ]),
        root,
        root,
    )
    .await;
    assert_eq!(code1, 0);

    // 2. Second deploy (200 existing v1/act-v1 -> auto-cas resolves "1"/"act-v1") with --verify-jwt true
    let code2 = run_project_cli_in(
        &vec_args(&[
            "--env",
            "production",
            "--confirm-production",
            "dglewlzugrtygzysqrce",
            "edge_functions",
            "deploy",
            "--ref",
            "dglewlzugrtygzysqrce",
            "--slug",
            "artifacts",
            "--prebundled-path",
            "dist/functions/artifacts.js",
            "--expected-sha256",
            &bundle_sha,
            "--auto-cas",
            "--verify-jwt",
            "true",
        ]),
        root,
        root,
    )
    .await;
    assert_eq!(code2, 0);

    // 3. Config patch & delete with --auto-cas
    let code3 = run_project_cli_in(
        &vec_args(&[
            "--confirm-production",
            "dglewlzugrtygzysqrce",
            "edge_functions",
            "config",
            "--slug",
            "artifacts",
            "--verify-jwt",
            "false",
            "--auto-cas",
        ]),
        root,
        root,
    )
    .await;
    assert_eq!(code3, 0);

    let code4 = run_project_cli_in(
        &vec_args(&[
            "--confirm-production",
            "dglewlzugrtygzysqrce",
            "edge_functions",
            "delete",
            "--slug",
            "artifacts",
            "--auto-cas",
        ]),
        root,
        root,
    )
    .await;
    assert_eq!(code4, 0);

    let guard = state.lock().unwrap();
    assert_eq!(guard.fn_deploys.len(), 2);
    assert_eq!(guard.fn_deploys[0]["prebundled"], json!(true));
    assert_eq!(guard.fn_deploys[0]["expected_sha256"], json!(bundle_sha));
    assert_eq!(guard.fn_deploys[0]["verify_jwt"], json!(false));
    assert_eq!(
        guard.fn_deploys[0]["expected_active_version"],
        json!("absent")
    );
    assert_eq!(
        guard.fn_deploys[0]["expected_activation_id"],
        json!("legacy")
    );

    assert_eq!(guard.fn_deploys[1]["prebundled"], json!(true));
    assert_eq!(guard.fn_deploys[1]["verify_jwt"], json!(true));
    assert_eq!(guard.fn_deploys[1]["expected_active_version"], json!("1"));
    assert_eq!(
        guard.fn_deploys[1]["expected_activation_id"],
        json!("act-v1")
    );

    assert_eq!(guard.fn_patches[0]["verify_jwt"], json!(false));
    assert_eq!(
        guard.fn_patches[0]["expected_activation_id"],
        json!("act-v2")
    );
    assert_eq!(
        guard.fn_deletes[0],
        "artifacts?expected_activation_id=act-v2"
    );
}

#[cfg(unix)]
#[tokio::test]
async fn native_deploy_builds_frontend_stages_cas_blobs_activates_and_short_circuits_unchanged() {
    let state = Arc::new(Mutex::new(MockServerState::default()));
    let app_state = state.clone();

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        while let Ok((mut stream, _)) = listener.accept().await {
            let st = app_state.clone();
            tokio::spawn(async move {
                let Some(req) = read_http_req(&mut stream).await else {
                    return;
                };
                let base = "/v1/projects/dglewlzugrtygzysqrce/frontend/deployments/6b9a154b";
                if req.method == "GET" && req.path_and_query == base {
                    write_json_resp(
                        &mut stream,
                        200,
                        "OK",
                        json!({
                            "id": "6b9a154b",
                            "project_ref": "dglewlzugrtygzysqrce",
                            "name": "seagoo-ai-web",
                            "framework": "sveltekit-static",
                            "output_dir": "build"
                        }),
                    )
                    .await;
                } else if req.method == "GET"
                    && req.path_and_query == format!("{base}/active-release")
                {
                    let active = st.lock().unwrap().fe_active_tree.clone();
                    let payload = if let Some((rel_id, act_id, tree_sha)) = active {
                        json!({
                            "project_ref": "dglewlzugrtygzysqrce",
                            "deployment_id": "6b9a154b",
                            "active_release_id": rel_id,
                            "active_activation_id": act_id,
                            "releases": [{ "release_id": rel_id, "tree_sha256": tree_sha }]
                        })
                    } else {
                        json!({
                            "project_ref": "dglewlzugrtygzysqrce",
                            "deployment_id": "6b9a154b",
                            "active_release_id": Value::Null,
                            "active_activation_id": Value::Null,
                            "releases": []
                        })
                    };
                    write_json_resp(&mut stream, 200, "OK", payload).await;
                } else if req.method == "POST"
                    && req.path_and_query == format!("{base}/releases/plan")
                {
                    let body: Value = serde_json::from_slice(&req.body).unwrap();
                    let entries: Vec<FrontendManifestEntry> =
                        serde_json::from_value(body["files"].clone()).unwrap();
                    let tree_sha = compute_frontend_tree_sha256(&entries).unwrap();
                    let missing = {
                        let mut guard = st.lock().unwrap();
                        guard.fe_plan_calls += 1;
                        let mut m = Vec::new();
                        let mut seen = BTreeSet::new();
                        for e in &entries {
                            if seen.insert(e.sha256.clone())
                                && !guard.fe_blobs.contains_key(&e.sha256)
                            {
                                m.push(json!({ "sha256": e.sha256, "size": e.size }));
                            }
                        }
                        m
                    };
                    write_json_resp(
                        &mut stream,
                        200,
                        "OK",
                        json!({
                            "schema": "supacloud.frontend-blob-plan.v1",
                            "project_ref": "dglewlzugrtygzysqrce",
                            "deployment_id": "6b9a154b",
                            "tree_sha256": tree_sha,
                            "file_count": entries.len(),
                            "missing_blobs": missing,
                            "existing_release_id": Value::Null
                        }),
                    )
                    .await;
                } else if req.method == "PUT"
                    && req
                        .path_and_query
                        .starts_with(&format!("{base}/releases/blobs/"))
                {
                    let blob_sha = req.path_and_query.rsplit('/').next().unwrap().to_owned();
                    assert_eq!(
                        req.headers
                            .get("x-supacloud-content-sha256")
                            .map(String::as_str),
                        Some(blob_sha.as_str())
                    );
                    assert_eq!(sha256_hex(&req.body), blob_sha);
                    st.lock()
                        .unwrap()
                        .fe_blobs
                        .insert(blob_sha.clone(), req.body.clone());
                    write_json_resp(
                        &mut stream,
                        201,
                        "Created",
                        json!({
                            "project_ref": "dglewlzugrtygzysqrce",
                            "deployment_id": "6b9a154b",
                            "created": true,
                            "blob": { "sha256": blob_sha, "size_bytes": req.body.len() }
                        }),
                    )
                    .await;
                } else if req.method == "POST"
                    && req.path_and_query == format!("{base}/releases/assemble")
                {
                    let body: Value = serde_json::from_slice(&req.body).unwrap();
                    let entries: Vec<FrontendManifestEntry> =
                        serde_json::from_value(body["files"].clone()).unwrap();
                    let tree_sha = compute_frontend_tree_sha256(&entries).unwrap();
                    write_json_resp(
                        &mut stream,
                        201,
                        "Created",
                        json!({
                            "project_ref": "dglewlzugrtygzysqrce",
                            "deployment_id": "6b9a154b",
                            "release": {
                                "release_id": "f".repeat(64),
                                "tree_sha256": tree_sha
                            }
                        }),
                    )
                    .await;
                } else if req.method == "POST" && req.path_and_query.ends_with("/activate") {
                    let body: Value = serde_json::from_slice(&req.body).unwrap();
                    let rel_id = "f".repeat(64);
                    let act_id = body["mutation_id"].as_str().unwrap().to_owned();
                    {
                        let mut guard = st.lock().unwrap();
                        guard.fe_activations.push(body);
                        let mut entries = Vec::new();
                        for (sha, bytes) in &guard.fe_blobs {
                            let p = if String::from_utf8_lossy(bytes).contains("<html") {
                                "index.html"
                            } else {
                                "assets/env.txt"
                            };
                            entries.push(FrontendManifestEntry {
                                path: p.to_owned(),
                                sha256: sha.clone(),
                                size: bytes.len() as u64,
                            });
                        }
                        let tree_sha = compute_frontend_tree_sha256(&entries).unwrap();
                        guard.fe_active_tree = Some((rel_id.clone(), act_id.clone(), tree_sha));
                    }
                    write_json_resp(
                        &mut stream,
                        200,
                        "OK",
                        json!({
                            "ok": true,
                            "project_ref": "dglewlzugrtygzysqrce",
                            "deployment_id": "6b9a154b",
                            "active_release_id": rel_id,
                            "activation_id": act_id
                        }),
                    )
                    .await;
                } else {
                    write_json_resp(&mut stream, 404, "Not Found", json!({})).await;
                }
            });
        }
    });

    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    fs::create_dir_all(root.join("app/web")).unwrap();

    fs::write(
        root.join("supacloud.json"),
        serde_json::to_vec_pretty(&json!({
            "api_url": format!("http://{addr}"),
            "project_ref": "dglewlzugrtygzysqrce",
            "default_environment": "production",
            "frontend": {
                "id": "6b9a154b",
                "name": "seagoo-ai-web",
                "root": "app/web",
                "buildCommand": "mkdir -p build/assets && printf '<html>ok</html>' > build/index.html && printf '%s|%s|%s|%s' \"$VITE_SUPABASE_URL\" \"$VITE_SUPABASE_ANON_KEY\" \"$VITE_UNIFIED_AUTH_TOKEN_URL\" \"${SUPACLOUD_API_TOKEN:-}\" > build/assets/env.txt",
                "outputDirectory": "build",
                "buildEnv": [
                    "VITE_SUPABASE_ANON_KEY",
                    "VITE_SUPABASE_URL",
                    "VITE_UNIFIED_AUTH_TOKEN_URL"
                ]
            },
            "context": {
                "environments": {
                    "production": {
                        "project_ref": "dglewlzugrtygzysqrce",
                        "api_url": format!("http://{addr}"),
                        "public": {
                            "VITE_SUPABASE_URL": "https://api.ai.xigu.team"
                        }
                    }
                }
            }
        }))
        .unwrap(),
    )
    .unwrap();

    fs::write(
        root.join(".env.supacloud.production"),
        "SUPACLOUD_API_TOKEN=secret_mgmt_tok\nVITE_UNIFIED_AUTH_TOKEN_URL=https://auth.ai.xigu.team/auth/v1/oauth/token\n",
    )
    .unwrap();
    fs::write(
        root.join("app/web/.env.local"),
        "VITE_SUPABASE_ANON_KEY=sb_publishable_demo_123\n",
    )
    .unwrap();

    // 1. Full build + blob stage + CAS activate
    let exit1 = run_project_cli_in(
        &vec_args(&[
            "--env",
            "production",
            "--confirm-production",
            "dglewlzugrtygzysqrce",
            "deploy",
        ]),
        root,
        root,
    )
    .await;
    assert_eq!(exit1, 0);

    let built_env = fs::read_to_string(root.join("app/web/build/assets/env.txt")).unwrap();
    assert_eq!(
        built_env,
        "https://api.ai.xigu.team|sb_publishable_demo_123|https://auth.ai.xigu.team/auth/v1/oauth/token|"
    );

    // 2. Re-deploy with `--skip-build` hits unchanged short-circuit without calling `/releases/plan`
    let exit2 = run_project_cli_in(
        &vec_args(&[
            "--env",
            "production",
            "--confirm-production",
            "dglewlzugrtygzysqrce",
            "deploy",
            "--skip-build",
        ]),
        root,
        root,
    )
    .await;
    assert_eq!(exit2, 0);

    let guard = state.lock().unwrap();
    assert_eq!(guard.fe_plan_calls, 1);
    assert_eq!(guard.fe_blobs.len(), 2);
    assert_eq!(guard.fe_activations.len(), 1);
    assert_eq!(
        guard.fe_activations[0]["expected_active_release_id"],
        json!("absent")
    );
    assert_eq!(
        guard.fe_activations[0]["expected_activation_id"],
        json!("absent")
    );
}
