//! Project-scoped `services` subcommand router for `supacloud-cli`.

use crate::control_plane::{outcome_to_result, require_project_ref, ControlPlaneHttp};
use crate::jsonc_context::{
    encode_path_segment, enforce_project_write_policy, find_flag_value, parse_json_payload_arg,
    GlobalCliFlags, LinkedProjectContext,
};
use serde_json::{json, Value};

pub async fn run_services_command(
    sub_args: &[String],
    ctx: &LinkedProjectContext,
    flags: &GlobalCliFlags,
) -> Result<Value, (i32, String)> {
    let action = sub_args.first().map(String::as_str).unwrap_or("list");
    let http = ControlPlaneHttp::from_context(ctx)?;
    if action == "storage_status" {
        return outcome_to_result(http.get("/v1/platform/storage/status").await);
    }
    let r = require_project_ref(ctx, sub_args, 1)?;
    let enc_r = encode_path_segment(&r);

    match action {
        "list" => outcome_to_result(http.get(&format!("/v1/projects/{enc_r}/services")).await),
        "inspect" => {
            let svc = find_flag_value(sub_args, &["--service"])
                .ok_or_else(|| (2, "missing --service <name>".to_owned()))?;
            outcome_to_result(
                http.get(&format!(
                    "/v1/projects/{enc_r}/services/{}",
                    encode_path_segment(&svc)
                ))
                .await,
            )
        }
        "control" => {
            enforce_project_write_policy(ctx, true, false, Some(&r), flags).map_err(|e| (1, e))?;
            let svc = find_flag_value(sub_args, &["--service"])
                .ok_or_else(|| (2, "missing --service <name>".to_owned()))?;
            let op = find_flag_value(sub_args, &["--action", "--op"])
                .unwrap_or_else(|| "restart".to_owned());
            outcome_to_result(
                http.post(
                    &format!(
                        "/v1/projects/{enc_r}/services/{}/{}",
                        encode_path_segment(&svc),
                        encode_path_segment(&op)
                    ),
                    Some(&json!({})),
                )
                .await,
            )
        }
        "logs" => {
            let svc = find_flag_value(sub_args, &["--service"]).unwrap_or_default();
            let qs = if svc.is_empty() {
                "?limit=200".to_owned()
            } else {
                format!("?limit=200&service={}", encode_path_segment(&svc))
            };
            outcome_to_result(http.get(&format!("/v1/projects/{enc_r}/logs{qs}")).await)
        }
        "metrics" => outcome_to_result(
            http.get(&format!("/v1/projects/{enc_r}/runtime-snapshot"))
                .await,
        ),
        "postrust_status" => outcome_to_result(
            http.get(&format!("/v1/projects/{enc_r}/services/postrust/status"))
                .await,
        ),
        "postrust_restart" => {
            enforce_project_write_policy(ctx, true, false, Some(&r), flags).map_err(|e| (1, e))?;
            outcome_to_result(
                http.post(
                    &format!("/v1/projects/{enc_r}/services/postrust/restart"),
                    Some(&json!({})),
                )
                .await,
            )
        }
        "auth_config" => {
            outcome_to_result(http.get(&format!("/v1/projects/{enc_r}/auth/config")).await)
        }
        "update_auth_config" => {
            enforce_project_write_policy(ctx, true, false, Some(&r), flags).map_err(|e| (1, e))?;
            let body = parse_json_payload_arg(sub_args).map_err(|e| (2, e))?;
            outcome_to_result(
                http.patch(&format!("/v1/projects/{enc_r}/auth/config"), Some(&body))
                    .await,
            )
        }
        "gateway_routes" => outcome_to_result(
            http.get(&format!("/v1/projects/{enc_r}/gateway/routes"))
                .await,
        ),
        other => Err((2, format!("unsupported services action '{other}'"))),
    }
}
