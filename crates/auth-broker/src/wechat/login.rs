use super::provider::*;
use super::state::{load_wechat_project_config, read_wechat_secret_plain};
use super::*;
use crate::tencent_sms::sha256_hex;
use axum::body::Bytes;
use axum::http::{header, HeaderValue};
use serde_json::Map;
use std::time::Duration;
use url::Url;

const GOTRUE_TIMEOUT: Duration = Duration::from_secs(6);

pub fn is_wechat_auth_subpath(subpath: &str) -> bool {
    subpath
        .trim_start_matches('/')
        .split('/')
        .next()
        .is_some_and(|seg| seg.eq_ignore_ascii_case("wechat"))
}

#[derive(Debug, Default, Deserialize)]
struct MiniProgramLoginUserInfo {
    #[serde(default, alias = "nickName")]
    nickname: Option<String>,
    #[serde(default, alias = "avatarUrl")]
    avatar_url: Option<String>,
}

#[derive(Debug, Default, Deserialize)]
struct MiniProgramLoginRequest {
    code: String,
    #[serde(default, alias = "phoneCode")]
    phone_code: Option<String>,
    #[serde(default, alias = "encryptedData")]
    encrypted_data: Option<String>,
    #[serde(default)]
    iv: Option<String>,
    #[serde(default, alias = "nickName")]
    nickname: Option<String>,
    #[serde(default, alias = "avatarUrl")]
    avatar_url: Option<String>,
    #[serde(default, alias = "userInfo")]
    user_info: Option<MiniProgramLoginUserInfo>,
}

#[derive(Debug, Default, Deserialize)]
struct OAuthCodeExchangeRequest {
    code: String,
}

struct IdentityProfile<'a> {
    provider_key: &'static str,
    openid: &'a str,
    unionid: Option<&'a str>,
    verified_phone: Option<&'a str>,
    nickname: Option<&'a str>,
    avatar_url: Option<&'a str>,
    pseudo_email_domain: &'a str,
    legacy_email_domains: &'a [String],
}

fn provider_error_to_response(err: WechatProviderError) -> Response {
    let mut body = json!({
        "error": err.message,
        "message": err.message,
        "code": err.code,
    });
    if let Some(wx_code) = err.wechat_errcode {
        body["wechat_errcode"] = json!(wx_code);
    }
    (err.status, Json(body)).into_response()
}

fn query_param(query: Option<&str>, key: &str) -> Option<String> {
    let q = query?;
    url::form_urlencoded::parse(q.as_bytes())
        .find(|(k, _)| k == key)
        .map(|(_, v)| v.into_owned())
        .filter(|s| !s.trim().is_empty())
}

fn wants_json_response(headers: &HeaderMap, query: Option<&str>) -> bool {
    if query_param(query, "format").is_some_and(|f| f.trim().eq_ignore_ascii_case("json")) {
        return true;
    }
    headers
        .get(header::ACCEPT)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|a| a.contains("application/json") && !a.contains("text/html"))
}

fn wildcard_origin_matches(pattern: &str, candidate: &str) -> bool {
    if !pattern.contains('*') {
        let p = pattern.trim_end_matches('/');
        if candidate == p {
            return true;
        }
        if let (Ok(pu), Ok(cu)) = (Url::parse(p), Url::parse(candidate)) {
            let same_origin = pu.scheme() == cu.scheme()
                && pu.host_str() == cu.host_str()
                && pu.port_or_known_default() == cu.port_or_known_default();
            if same_origin {
                let base_path = pu.path().trim_end_matches('/');
                if base_path.is_empty()
                    || cu.path() == base_path
                    || cu.path().starts_with(&format!("{base_path}/"))
                {
                    return true;
                }
            }
        }
        return false;
    }

    let mut regex_str = String::from("^");
    let chars: Vec<char> = pattern.chars().collect();
    let mut i = 0;
    while i < chars.len() {
        if chars[i] == '*' && i + 1 < chars.len() && chars[i + 1] == '*' {
            regex_str.push_str(".*");
            i += 2;
        } else if chars[i] == '*' {
            regex_str.push_str("[^/?#]*");
            i += 1;
        } else {
            let ch = chars[i];
            if "\\.^$+()[]{}|?".contains(ch) {
                regex_str.push('\\');
            }
            regex_str.push(ch);
            i += 1;
        }
    }
    regex_str.push('$');
    regex::Regex::new(&regex_str)
        .map(|re| re.is_match(candidate))
        .unwrap_or(false)
}

fn validate_redirect_to(
    ctx: &WechatTenantAuthContext,
    requested: Option<&str>,
) -> Result<String, Response> {
    let default_target = ctx
        .site_url
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
        .unwrap_or_else(|| ctx.project_api_url.clone());

    let Some(candidate) = requested.map(str::trim).filter(|s| !s.is_empty()) else {
        return Ok(default_target);
    };
    let Ok(parsed) = Url::parse(candidate) else {
        return Err(json_error(
            StatusCode::FORBIDDEN,
            "WECHAT_REDIRECT_FORBIDDEN",
            "redirect_to must be a valid absolute URL within allowed project origins",
        ));
    };
    if !matches!(parsed.scheme(), "http" | "https") {
        return Err(json_error(
            StatusCode::FORBIDDEN,
            "WECHAT_REDIRECT_FORBIDDEN",
            "redirect_to must use http or https",
        ));
    }

    let mut allowed = Vec::new();
    if let Some(ref site) = ctx.site_url {
        let trimmed = site.trim();
        if !trimmed.is_empty() {
            allowed.push(trimmed.to_owned());
        }
    }
    if let Some(ref list) = ctx.uri_allow_list {
        for item in list.split([',', '\n']) {
            let trimmed = item.trim();
            if !trimmed.is_empty() {
                allowed.push(trimmed.to_owned());
            }
        }
    }
    allowed.push(ctx.project_api_url.clone());

    if allowed
        .iter()
        .any(|pat| wildcard_origin_matches(pat, candidate))
    {
        Ok(candidate.to_owned())
    } else {
        Err(json_error(
            StatusCode::FORBIDDEN,
            "WECHAT_REDIRECT_FORBIDDEN",
            "redirect_to is outside this project's configured site_url / uri_allow_list",
        ))
    }
}

fn sanitize_openid_local_part(openid: &str) -> String {
    let mut out = String::with_capacity(openid.len());
    for b in openid.bytes() {
        let ch = b as char;
        if ch.is_ascii_alphanumeric() || matches!(ch, '_' | '-' | '.') {
            out.push(ch.to_ascii_lowercase());
        } else {
            out.push('_');
        }
    }
    if out.is_empty() {
        format!("wx_{}", &sha256_hex(openid)[..16])
    } else {
        out
    }
}

fn candidate_pseudo_emails(
    openid: &str,
    primary_domain: &str,
    legacy_domains: &[String],
) -> Vec<String> {
    let local = sanitize_openid_local_part(openid);
    let mut out = vec![format!("{local}@{primary_domain}")];
    for dom in legacy_domains {
        let candidate = format!("{local}@{dom}");
        if !out.contains(&candidate) {
            out.push(candidate);
        }
    }
    for builtin in DEFAULT_LEGACY_EMAIL_DOMAINS {
        let candidate = format!("{local}@{builtin}");
        if !out.contains(&candidate) {
            out.push(candidate);
        }
    }
    out
}

fn collision_safe_pseudo_email(openid: &str, primary_domain: &str) -> String {
    let local = sanitize_openid_local_part(openid);
    let fp = &sha256_hex(openid)[..10];
    format!("{local}.{fp}@{primary_domain}")
}

fn user_belongs_to_tenant_scope(user: &Value, ctx: &WechatTenantAuthContext) -> bool {
    if !ctx.shared_auth_mode {
        return true;
    }
    user.get("app_metadata")
        .and_then(|m| m.get("source_project_ref"))
        .and_then(Value::as_str)
        .is_some_and(|src| src == ctx.project_ref)
}

fn user_stored_openid(user: &Value) -> Option<&str> {
    let meta = user.get("user_metadata")?;
    meta.get("openid")
        .or_else(|| meta.get("wechat_openid"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
}

fn user_stored_unionid(user: &Value) -> Option<&str> {
    user.get("user_metadata")?
        .get("unionid")
        .or_else(|| user.get("user_metadata")?.get("wechat_unionid"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
}

fn extract_users_array(payload: &Value) -> Vec<Value> {
    if let Some(arr) = payload.get("users").and_then(Value::as_array) {
        return arr.clone();
    }
    if let Some(arr) = payload.as_array() {
        return arr.clone();
    }
    Vec::new()
}

async fn query_gotrue_users_filtered(
    http: &reqwest::Client,
    ctx: &WechatTenantAuthContext,
    filter: &str,
) -> Result<Vec<Value>, Response> {
    let base = ctx.gotrue_base_url.trim_end_matches('/');
    let mut url = Url::parse(&format!("{base}/admin/users")).map_err(|_| {
        json_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "INVALID_GOTRUE_URL",
            "Invalid upstream GoTrue URL",
        )
    })?;
    url.query_pairs_mut()
        .append_pair("page", "1")
        .append_pair("per_page", "100");
    if !filter.is_empty() {
        url.query_pairs_mut().append_pair("filter", filter);
    }

    let resp = http
        .get(url)
        .timeout(GOTRUE_TIMEOUT)
        .header(
            "authorization",
            format!("Bearer {}", ctx.gotrue_admin_token),
        )
        .header("apikey", &ctx.gotrue_admin_token)
        .header("x-supacloud-project-ref", &ctx.authority_project_ref)
        .send()
        .await
        .map_err(|_| {
            json_error(
                StatusCode::SERVICE_UNAVAILABLE,
                "GOTRUE_UNAVAILABLE",
                "Tenant GoTrue runtime is temporarily unavailable",
            )
        })?;
    if !resp.status().is_success() {
        return Err(json_error(
            StatusCode::BAD_GATEWAY,
            "GOTRUE_ADMIN_LIST_FAILED",
            format!("GoTrue admin user lookup returned HTTP {}", resp.status()),
        ));
    }
    let body: Value = resp.json().await.unwrap_or_else(|_| json!({}));
    Ok(extract_users_array(&body))
}

enum ExistingUserResolution {
    Matched(Box<Value>),
    CaseCollisionDetected,
    NotFound,
}

async fn find_existing_wechat_gotrue_user(
    http: &reqwest::Client,
    ctx: &WechatTenantAuthContext,
    profile: &IdentityProfile<'_>,
    candidate_emails: &[String],
) -> Result<ExistingUserResolution, Response> {
    let local_filter = sanitize_openid_local_part(profile.openid);
    let mut pool = query_gotrue_users_filtered(http, ctx, &local_filter).await?;

    if let Some(phone) = profile.verified_phone {
        let phone_digits = phone.trim_start_matches('+');
        if let Ok(phone_matches) = query_gotrue_users_filtered(http, ctx, phone_digits).await {
            for u in phone_matches {
                let uid = u.get("id").and_then(Value::as_str).unwrap_or("");
                if !uid.is_empty()
                    && !pool
                        .iter()
                        .any(|e| e.get("id").and_then(Value::as_str) == Some(uid))
                {
                    pool.push(u);
                }
            }
        }
    }

    if let Some(unionid) = profile.unionid {
        if pool.is_empty() {
            if let Ok(first_page) = query_gotrue_users_filtered(http, ctx, "").await {
                pool = first_page;
            }
        }
        for user in &pool {
            if !user_belongs_to_tenant_scope(user, ctx) {
                continue;
            }
            if user_stored_unionid(user) == Some(unionid) {
                return Ok(ExistingUserResolution::Matched(Box::new(user.clone())));
            }
        }
    }

    for user in &pool {
        if !user_belongs_to_tenant_scope(user, ctx) {
            continue;
        }
        if user_stored_openid(user) == Some(profile.openid) {
            return Ok(ExistingUserResolution::Matched(Box::new(user.clone())));
        }
    }

    let mut saw_case_collision = false;
    for email_candidate in candidate_emails {
        for user in &pool {
            if !user_belongs_to_tenant_scope(user, ctx) {
                continue;
            }
            let Some(user_email) = user.get("email").and_then(Value::as_str) else {
                continue;
            };
            if user_email.trim().eq_ignore_ascii_case(email_candidate) {
                if let Some(stored_oid) = user_stored_openid(user) {
                    if stored_oid != profile.openid {
                        saw_case_collision = true;
                        continue;
                    }
                }
                return Ok(ExistingUserResolution::Matched(Box::new(user.clone())));
            }
        }
    }

    if let Some(phone) = profile.verified_phone {
        let wanted_digits = phone.trim_start_matches('+');
        for user in &pool {
            if !user_belongs_to_tenant_scope(user, ctx) {
                continue;
            }
            let Some(user_phone) = user.get("phone").and_then(Value::as_str) else {
                continue;
            };
            if user_phone.trim().trim_start_matches('+') == wanted_digits {
                return Ok(ExistingUserResolution::Matched(Box::new(user.clone())));
            }
        }
    }

    if saw_case_collision {
        Ok(ExistingUserResolution::CaseCollisionDetected)
    } else {
        Ok(ExistingUserResolution::NotFound)
    }
}

fn build_merged_user_metadata(existing: Option<&Value>, profile: &IdentityProfile<'_>) -> Value {
    let mut meta = existing
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    meta.insert(
        "openid".to_owned(),
        Value::String(profile.openid.to_owned()),
    );
    meta.insert(
        "wechat_openid".to_owned(),
        Value::String(profile.openid.to_owned()),
    );
    meta.insert(
        "wechat_provider".to_owned(),
        Value::String(profile.provider_key.to_owned()),
    );
    if let Some(uid) = profile.unionid.filter(|s| !s.is_empty()) {
        meta.insert("unionid".to_owned(), Value::String(uid.to_owned()));
        meta.insert("wechat_unionid".to_owned(), Value::String(uid.to_owned()));
    }
    if let Some(nick) = profile.nickname.filter(|s| !s.is_empty()) {
        meta.entry("nickname".to_owned())
            .or_insert_with(|| Value::String(nick.to_owned()));
        meta.entry("full_name".to_owned())
            .or_insert_with(|| Value::String(nick.to_owned()));
    }
    if let Some(avatar) = profile.avatar_url.filter(|s| !s.is_empty()) {
        meta.entry("avatar_url".to_owned())
            .or_insert_with(|| Value::String(avatar.to_owned()));
    }
    Value::Object(meta)
}

fn build_merged_app_metadata(
    existing: Option<&Value>,
    profile: &IdentityProfile<'_>,
    ctx: &WechatTenantAuthContext,
) -> Value {
    let mut app = existing
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    if ctx.shared_auth_mode {
        for forbidden in ["role", "platform_admin", "is_super_admin"] {
            app.remove(forbidden);
        }
        app.insert(
            "source_project_ref".to_owned(),
            Value::String(ctx.project_ref.clone()),
        );
    }
    app.entry("provider".to_owned())
        .or_insert_with(|| Value::String(profile.provider_key.to_owned()));
    let mut providers: Vec<String> = app
        .get("providers")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .map(str::to_owned)
                .collect()
        })
        .unwrap_or_default();
    if !providers.iter().any(|p| p == profile.provider_key) {
        providers.push(profile.provider_key.to_owned());
    }
    app.insert("providers".to_owned(), json!(providers));
    Value::Object(app)
}

fn extract_hashed_token_from_generate_link(payload: &Value) -> Option<String> {
    if let Some(tok) = payload
        .get("hashed_token")
        .and_then(Value::as_str)
        .or_else(|| {
            payload
                .get("properties")
                .and_then(|p| p.get("hashed_token"))
                .and_then(Value::as_str)
        })
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        return Some(tok.to_owned());
    }
    let link = payload
        .get("action_link")
        .and_then(Value::as_str)
        .or_else(|| {
            payload
                .get("properties")
                .and_then(|p| p.get("action_link"))
                .and_then(Value::as_str)
        })?;
    let parsed = Url::parse(link).ok()?;
    parsed
        .query_pairs()
        .find(|(k, _)| k == "token" || k == "token_hash")
        .map(|(_, v)| v.into_owned())
        .filter(|s| !s.trim().is_empty())
}

async fn resolve_or_create_ferriskey_wechat_session(
    http: &reqwest::Client,
    ctx: &WechatTenantAuthContext,
    realm: &str,
    profile: &IdentityProfile<'_>,
) -> Result<(Value, bool), Response> {
    use crate::ferriskey::{
        FerrisKeyBrokerClient, FerrisKeyRealmEndpoints, FerrisKeyTokenExchangeRequest,
        FerrisKeyUserUpsertInput,
    };

    let candidates = candidate_pseudo_emails(
        profile.openid,
        profile.pseudo_email_domain,
        profile.legacy_email_domains,
    );
    let endpoints = FerrisKeyRealmEndpoints::new(&ctx.gotrue_base_url, realm);
    let fk = FerrisKeyBrokerClient::new(http.clone(), endpoints, &ctx.gotrue_admin_token);
    let local_filter = sanitize_openid_local_part(profile.openid);

    let mut pool = fk
        .list_users_filtered(&local_filter)
        .await
        .map_err(|e| json_error(e.status, e.code, e.message))?;
    if let Some(phone) = profile.verified_phone {
        if let Ok(phone_list) = fk.list_users_filtered(phone.trim_start_matches('+')).await {
            for u in phone_list {
                let uid = u.get("id").and_then(Value::as_str).unwrap_or("");
                if !uid.is_empty()
                    && !pool
                        .iter()
                        .any(|e| e.get("id").and_then(Value::as_str) == Some(uid))
                {
                    pool.push(u);
                }
            }
        }
    }
    if profile.unionid.is_some() && pool.is_empty() {
        if let Ok(all_first) = fk.list_users_filtered("").await {
            pool = all_first;
        }
    }

    let mut matched_user: Option<Value> = None;
    let mut saw_collision = false;
    if let Some(unionid) = profile.unionid {
        matched_user = pool
            .iter()
            .find(|u| user_stored_unionid(u) == Some(unionid))
            .cloned();
    }
    if matched_user.is_none() {
        matched_user = pool
            .iter()
            .find(|u| user_stored_openid(u) == Some(profile.openid))
            .cloned();
    }
    if matched_user.is_none() {
        'email_scan: for email_candidate in &candidates {
            for u in &pool {
                if let Some(ue) = u.get("email").and_then(Value::as_str) {
                    if ue.trim().eq_ignore_ascii_case(email_candidate) {
                        if let Some(stored_oid) = user_stored_openid(u) {
                            if stored_oid != profile.openid {
                                saw_collision = true;
                                continue;
                            }
                        }
                        matched_user = Some(u.clone());
                        break 'email_scan;
                    }
                }
            }
        }
    }
    if matched_user.is_none() {
        if let Some(phone) = profile.verified_phone {
            let digits = phone.trim_start_matches('+');
            matched_user = pool
                .iter()
                .find(|u| {
                    u.get("phone")
                        .and_then(Value::as_str)
                        .is_some_and(|p| p.trim().trim_start_matches('+') == digits)
                })
                .cloned();
        }
    }

    let matched_existing = matched_user.is_some();
    let existing_id = matched_user
        .as_ref()
        .and_then(|u| u.get("id").and_then(Value::as_str))
        .map(str::to_owned);
    let target_email = matched_user
        .as_ref()
        .and_then(|u| u.get("email").and_then(Value::as_str))
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
        .unwrap_or_else(|| {
            if saw_collision {
                collision_safe_pseudo_email(profile.openid, profile.pseudo_email_domain)
            } else {
                candidates[0].clone()
            }
        });
    let effective_phone = profile.verified_phone.map(str::to_owned).or_else(|| {
        matched_user
            .as_ref()
            .and_then(|u| u.get("phone").and_then(Value::as_str))
            .map(str::to_owned)
    });

    let upserted = fk
        .create_or_update_user(
            existing_id.as_deref(),
            &FerrisKeyUserUpsertInput {
                preserved_id: None,
                username: target_email.clone(),
                email: Some(target_email),
                email_verified: true,
                phone: effective_phone.clone(),
                phone_verified: effective_phone.is_some(),
                firstname: profile.nickname.map(str::to_owned),
                lastname: None,
                enabled: true,
                user_metadata: build_merged_user_metadata(
                    matched_user.as_ref().and_then(|u| u.get("user_metadata")),
                    profile,
                ),
                app_metadata: build_merged_app_metadata(
                    matched_user.as_ref().and_then(|u| u.get("app_metadata")),
                    profile,
                    ctx,
                ),
            },
        )
        .await
        .map_err(|e| json_error(e.status, e.code, e.message))?;

    let Some(user_id) = upserted
        .get("id")
        .and_then(Value::as_str)
        .or(existing_id.as_deref())
    else {
        return Err(json_error(
            StatusCode::BAD_GATEWAY,
            "FERRISKEY_INVALID_USER",
            "FerrisKey user upsert response did not include an id",
        ));
    };

    let broker_client_id = ctx
        .ferriskey_broker_client_id
        .clone()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| format!("{realm}-supacloud-broker"));
    let broker_client_secret = ctx
        .ferriskey_broker_client_secret
        .clone()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| ctx.gotrue_admin_token.clone());

    let mut session_json = fk
        .exchange_token_rfc8693(&FerrisKeyTokenExchangeRequest {
            client_id: broker_client_id,
            client_secret: broker_client_secret,
            subject_user_id: user_id.to_owned(),
            scope: "openid profile email offline_access".to_owned(),
            amr: vec![profile.provider_key.to_owned()],
            aal: "aal1".to_owned(),
        })
        .await
        .map_err(|e| json_error(e.status, e.code, e.message))?;

    if let Some(obj) = session_json.as_object_mut() {
        obj.remove("session_key");
        obj.entry("token_type".to_owned())
            .or_insert_with(|| Value::String("bearer".to_owned()));
        obj.insert("user".to_owned(), upserted);
        obj.insert(
            "wechat".to_owned(),
            json!({
                "provider": profile.provider_key,
                "openid": profile.openid,
                "unionid": profile.unionid,
                "phone_bound": profile.verified_phone.is_some(),
                "legacy_user_matched": matched_existing,
                "engine": "ferriskey",
            }),
        );
    }
    Ok((session_json, matched_existing))
}

async fn resolve_or_create_user_and_mint_session(
    http: &reqwest::Client,
    ctx: &WechatTenantAuthContext,
    profile: &IdentityProfile<'_>,
) -> Result<(Value, bool), Response> {
    if let Some(realm) = ctx
        .ferriskey_realm
        .as_ref()
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
    {
        return resolve_or_create_ferriskey_wechat_session(http, ctx, realm, profile).await;
    }
    let candidates = candidate_pseudo_emails(
        profile.openid,
        profile.pseudo_email_domain,
        profile.legacy_email_domains,
    );
    let base = ctx.gotrue_base_url.trim_end_matches('/');

    let (target_email, matched_existing) =
        match find_existing_wechat_gotrue_user(http, ctx, profile, &candidates).await? {
            ExistingUserResolution::Matched(existing_user) => {
                let Some(uid) = existing_user.get("id").and_then(Value::as_str) else {
                    return Err(json_error(
                        StatusCode::BAD_GATEWAY,
                        "GOTRUE_INVALID_USER",
                        "GoTrue returned a user record without an id",
                    ));
                };
                let existing_email = existing_user
                    .get("email")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_owned);
                let target_email = existing_email
                    .clone()
                    .unwrap_or_else(|| candidates[0].clone());

                let mut update_body = Map::new();
                if existing_email.is_none() {
                    update_body.insert("email".to_owned(), Value::String(target_email.clone()));
                    update_body.insert("email_confirm".to_owned(), Value::Bool(true));
                }
                if let Some(phone) = profile.verified_phone {
                    let has_phone = existing_user
                        .get("phone")
                        .and_then(Value::as_str)
                        .is_some_and(|p| !p.trim().is_empty());
                    if !has_phone {
                        update_body.insert("phone".to_owned(), Value::String(phone.to_owned()));
                        update_body.insert("phone_confirm".to_owned(), Value::Bool(true));
                    }
                }
                update_body.insert(
                    "user_metadata".to_owned(),
                    build_merged_user_metadata(existing_user.get("user_metadata"), profile),
                );
                update_body.insert(
                    "app_metadata".to_owned(),
                    build_merged_app_metadata(existing_user.get("app_metadata"), profile, ctx),
                );

                let _ = http
                    .put(format!("{base}/admin/users/{uid}"))
                    .timeout(GOTRUE_TIMEOUT)
                    .header(
                        "authorization",
                        format!("Bearer {}", ctx.gotrue_admin_token),
                    )
                    .header("apikey", &ctx.gotrue_admin_token)
                    .header("x-supacloud-project-ref", &ctx.authority_project_ref)
                    .json(&Value::Object(update_body))
                    .send()
                    .await;

                (target_email, true)
            }
            ExistingUserResolution::CaseCollisionDetected => {
                let email =
                    collision_safe_pseudo_email(profile.openid, profile.pseudo_email_domain);
                create_new_gotrue_wechat_user(http, ctx, profile, &email).await?;
                (email, false)
            }
            ExistingUserResolution::NotFound => {
                let email = candidates[0].clone();
                create_new_gotrue_wechat_user(http, ctx, profile, &email).await?;
                (email, false)
            }
        };

    // Mint genuine GoTrue session (`auth.sessions` + `auth.refresh_tokens`) via magiclink token_hash exchange.
    let link_resp = http
        .post(format!("{base}/admin/generate_link"))
        .timeout(GOTRUE_TIMEOUT)
        .header(
            "authorization",
            format!("Bearer {}", ctx.gotrue_admin_token),
        )
        .header("apikey", &ctx.gotrue_admin_token)
        .header("x-supacloud-project-ref", &ctx.authority_project_ref)
        .header("x-forwarded-for", &ctx.client_ip)
        .header("x-real-ip", &ctx.client_ip)
        .json(&json!({
            "type": "magiclink",
            "email": target_email,
        }))
        .send()
        .await
        .map_err(|_| {
            json_error(
                StatusCode::SERVICE_UNAVAILABLE,
                "GOTRUE_UNAVAILABLE",
                "Failed to contact GoTrue admin/generate_link",
            )
        })?;
    if !link_resp.status().is_success() {
        let status = link_resp.status();
        let detail = link_resp.text().await.unwrap_or_default();
        return Err(json_error(
            StatusCode::BAD_GATEWAY,
            "GOTRUE_GENERATE_LINK_FAILED",
            format!("GoTrue admin/generate_link failed with HTTP {status}: {detail}"),
        ));
    }
    let link_json: Value = link_resp.json().await.map_err(|_| {
        json_error(
            StatusCode::BAD_GATEWAY,
            "GOTRUE_INVALID_RESPONSE",
            "GoTrue admin/generate_link returned invalid JSON",
        )
    })?;
    let Some(token_hash) = extract_hashed_token_from_generate_link(&link_json) else {
        return Err(json_error(
            StatusCode::BAD_GATEWAY,
            "GOTRUE_MISSING_TOKEN_HASH",
            "GoTrue admin/generate_link returned no hashed_token",
        ));
    };

    let mut verify_req = http
        .post(format!("{base}/verify"))
        .timeout(GOTRUE_TIMEOUT)
        .header("apikey", &ctx.gotrue_anon_token)
        .header("authorization", format!("Bearer {}", ctx.gotrue_anon_token))
        .header("x-supacloud-project-ref", &ctx.authority_project_ref)
        .header("x-forwarded-for", &ctx.client_ip)
        .header("x-real-ip", &ctx.client_ip);
    if let Some(ref proto) = ctx.forwarded_proto {
        verify_req = verify_req.header("x-forwarded-proto", proto);
    }

    let verify_resp = verify_req
        .json(&json!({
            "type": "magiclink",
            "token_hash": token_hash,
        }))
        .send()
        .await
        .map_err(|_| {
            json_error(
                StatusCode::SERVICE_UNAVAILABLE,
                "GOTRUE_UNAVAILABLE",
                "Failed to contact GoTrue /verify endpoint",
            )
        })?;
    if !verify_resp.status().is_success() {
        let status = verify_resp.status();
        let detail = verify_resp.text().await.unwrap_or_default();
        return Err(json_error(
            StatusCode::BAD_GATEWAY,
            "GOTRUE_SESSION_VERIFY_FAILED",
            format!("GoTrue /verify failed with HTTP {status}: {detail}"),
        ));
    }
    let mut session_json: Value = verify_resp.json().await.map_err(|_| {
        json_error(
            StatusCode::BAD_GATEWAY,
            "GOTRUE_INVALID_RESPONSE",
            "GoTrue /verify returned invalid session JSON",
        )
    })?;
    if let Some(obj) = session_json.as_object_mut() {
        obj.remove("session_key");
        obj.insert(
            "wechat".to_owned(),
            json!({
                "provider": profile.provider_key,
                "openid": profile.openid,
                "unionid": profile.unionid,
                "phone_bound": profile.verified_phone.is_some(),
                "legacy_user_matched": matched_existing,
            }),
        );
    }
    Ok((session_json, matched_existing))
}

async fn create_new_gotrue_wechat_user(
    http: &reqwest::Client,
    ctx: &WechatTenantAuthContext,
    profile: &IdentityProfile<'_>,
    email: &str,
) -> Result<(), Response> {
    let base = ctx.gotrue_base_url.trim_end_matches('/');
    let mut create_body = Map::new();
    create_body.insert("email".to_owned(), Value::String(email.to_owned()));
    create_body.insert("email_confirm".to_owned(), Value::Bool(true));
    if let Some(phone) = profile.verified_phone {
        create_body.insert("phone".to_owned(), Value::String(phone.to_owned()));
        create_body.insert("phone_confirm".to_owned(), Value::Bool(true));
    }
    create_body.insert(
        "user_metadata".to_owned(),
        build_merged_user_metadata(None, profile),
    );
    create_body.insert(
        "app_metadata".to_owned(),
        build_merged_app_metadata(None, profile, ctx),
    );

    let resp = http
        .post(format!("{base}/admin/users"))
        .timeout(GOTRUE_TIMEOUT)
        .header(
            "authorization",
            format!("Bearer {}", ctx.gotrue_admin_token),
        )
        .header("apikey", &ctx.gotrue_admin_token)
        .header("x-supacloud-project-ref", &ctx.authority_project_ref)
        .json(&Value::Object(create_body))
        .send()
        .await
        .map_err(|_| {
            json_error(
                StatusCode::SERVICE_UNAVAILABLE,
                "GOTRUE_UNAVAILABLE",
                "Failed to contact GoTrue admin/users",
            )
        })?;
    // If a concurrent login race already created the same email (422), proceed idempotently to generate_link.
    if !resp.status().is_success() && resp.status().as_u16() != 422 {
        let status = resp.status();
        let detail = resp.text().await.unwrap_or_default();
        return Err(json_error(
            StatusCode::BAD_GATEWAY,
            "GOTRUE_CREATE_USER_FAILED",
            format!("GoTrue admin/users creation failed with HTTP {status}: {detail}"),
        ));
    }
    Ok(())
}

fn build_oauth_fragment_redirect(redirect_to: &str, session: &Value) -> Response {
    let access_token = session
        .get("access_token")
        .and_then(Value::as_str)
        .unwrap_or("");
    let refresh_token = session
        .get("refresh_token")
        .and_then(Value::as_str)
        .unwrap_or("");
    let expires_in = session
        .get("expires_in")
        .and_then(Value::as_i64)
        .unwrap_or(3600);
    let token_type = session
        .get("token_type")
        .and_then(Value::as_str)
        .unwrap_or("bearer");

    let mut frag = url::form_urlencoded::Serializer::new(String::new());
    frag.append_pair("access_token", access_token);
    frag.append_pair("refresh_token", refresh_token);
    frag.append_pair("expires_in", &expires_in.to_string());
    frag.append_pair("token_type", token_type);
    let fragment = frag.finish();

    let location = match Url::parse(redirect_to) {
        Ok(mut u) => {
            u.set_fragment(Some(&fragment));
            u.into()
        }
        Err(_) => format!("{redirect_to}#{fragment}"),
    };
    let mut resp = Response::new(axum::body::Body::empty());
    *resp.status_mut() = StatusCode::FOUND;
    if let Ok(hv) = HeaderValue::from_str(&location) {
        resp.headers_mut().insert(header::LOCATION, hv);
    }
    resp
}

fn redirect_response(target_url: &str) -> Response {
    let mut resp = Response::new(axum::body::Body::empty());
    *resp.status_mut() = StatusCode::FOUND;
    if let Ok(hv) = HeaderValue::from_str(target_url) {
        resp.headers_mut().insert(header::LOCATION, hv);
    }
    resp
}

/// Dispatches native data-plane `/auth/v1/wechat*` login and OAuth2 callback requests.
pub async fn handle_data_plane_wechat_request<S: WechatAuthBrokerState>(
    state: &S,
    ctx: &WechatTenantAuthContext,
    method: Method,
    subpath: &str,
    query: Option<&str>,
    headers: &HeaderMap,
    body: Bytes,
) -> Response {
    let trimmed = subpath.trim_end_matches('/');
    let lower = trimmed.to_ascii_lowercase();
    let cfg = load_wechat_project_config(state, &ctx.project_ref).await;

    // 1. Capability discovery: GET /auth/v1/wechat
    if method == Method::GET && (lower == "/wechat" || lower.is_empty()) {
        let open_ready = cfg.open.enabled
            && !cfg.open.app_id.is_empty()
            && read_wechat_secret_plain(state, &ctx.project_ref, WECHAT_OPEN_SECRET_NAME)
                .await
                .is_some();
        let mini_ready = cfg.miniprogram.enabled
            && !cfg.miniprogram.app_id.is_empty()
            && read_wechat_secret_plain(state, &ctx.project_ref, WECHAT_MINIPROGRAM_SECRET_NAME)
                .await
                .is_some();
        let mp_ready = cfg.mp.enabled
            && !cfg.mp.app_id.is_empty()
            && read_wechat_secret_plain(state, &ctx.project_ref, WECHAT_MP_SECRET_NAME)
                .await
                .is_some();
        return Json(json!({
            "miniprogram": { "enabled": mini_ready, "endpoint": "/auth/v1/wechat/miniprogram" },
            "mp": { "enabled": mp_ready, "endpoint": "/auth/v1/wechat/mp" },
            "open": { "enabled": open_ready, "endpoint": "/auth/v1/wechat/open" },
        }))
        .into_response();
    }

    // 2. Mini-Program native code2Session + phone exchange/decryption: POST /auth/v1/wechat/miniprogram
    if matches!(lower.as_str(), "/wechat/miniprogram" | "/wechat/mini") {
        if method != Method::POST {
            return json_error(
                StatusCode::METHOD_NOT_ALLOWED,
                "METHOD_NOT_ALLOWED",
                "Use POST /auth/v1/wechat/miniprogram with JSON { \"code\": \"...\" }",
            );
        }
        let Some(app_secret) =
            read_wechat_secret_plain(state, &ctx.project_ref, WECHAT_MINIPROGRAM_SECRET_NAME).await
        else {
            return json_error(
                StatusCode::PRECONDITION_FAILED,
                "WECHAT_MINIPROGRAM_NOT_CONFIGURED",
                "WeChat Mini-Program authentication is not configured for this project",
            );
        };
        if !cfg.miniprogram.enabled || cfg.miniprogram.app_id.is_empty() {
            return json_error(
                StatusCode::PRECONDITION_FAILED,
                "WECHAT_MINIPROGRAM_DISABLED",
                "WeChat Mini-Program authentication is disabled for this project",
            );
        }

        let payload: MiniProgramLoginRequest = match serde_json::from_slice(&body) {
            Ok(p) => p,
            Err(e) => {
                return json_error(
                    StatusCode::BAD_REQUEST,
                    "INVALID_JSON_PAYLOAD",
                    format!("Invalid Mini-Program login JSON body: {e}"),
                )
            }
        };

        let wx_session = match exchange_miniprogram_code(
            state.http_client(),
            state.wechat_api_base(),
            &cfg.miniprogram.app_id,
            &app_secret,
            &payload.code,
        )
        .await
        {
            Ok(s) => s,
            Err(err) => return provider_error_to_response(err),
        };

        let verified_phone = if let Some(phone_code) = payload
            .phone_code
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            match exchange_miniprogram_phone_code(
                state.http_client(),
                state.wechat_api_base(),
                &cfg.miniprogram.app_id,
                &app_secret,
                phone_code,
            )
            .await
            {
                Ok(p) => Some(p),
                Err(err) => return provider_error_to_response(err),
            }
        } else if payload
            .encrypted_data
            .as_deref()
            .is_some_and(|s| !s.trim().is_empty())
            || payload.iv.as_deref().is_some_and(|s| !s.trim().is_empty())
        {
            let enc = payload.encrypted_data.as_deref().unwrap_or("");
            let iv = payload.iv.as_deref().unwrap_or("");
            match decrypt_miniprogram_encrypted_phone(
                wx_session.session_key(),
                enc,
                iv,
                &cfg.miniprogram.app_id,
            ) {
                Ok(p) => Some(p),
                Err(err) => return provider_error_to_response(err),
            }
        } else {
            None
        };

        let nickname = payload
            .user_info
            .as_ref()
            .and_then(|u| u.nickname.as_deref())
            .or(payload.nickname.as_deref())
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let avatar_url = payload
            .user_info
            .as_ref()
            .and_then(|u| u.avatar_url.as_deref())
            .or(payload.avatar_url.as_deref())
            .map(str::trim)
            .filter(|s| !s.is_empty());

        let profile = IdentityProfile {
            provider_key: "wechat_miniprogram",
            openid: &wx_session.openid,
            unionid: wx_session.unionid.as_deref(),
            verified_phone: verified_phone.as_deref(),
            nickname,
            avatar_url,
            pseudo_email_domain: &cfg.miniprogram.pseudo_email_domain,
            legacy_email_domains: &cfg.miniprogram.legacy_email_domains,
        };

        return match resolve_or_create_user_and_mint_session(state.http_client(), ctx, &profile)
            .await
        {
            Ok((session_json, _)) => Json(session_json).into_response(),
            Err(resp) => resp,
        };
    }

    // 3. Official Account (MP) & Open Platform (Web QR) OAuth2 authorize + code exchange
    if matches!(lower.as_str(), "/wechat/mp" | "/wechat/open") {
        let is_mp = lower == "/wechat/mp";
        let (enabled, app_id, configured_redirect, secret_name, provider_key, mp_scope) = if is_mp {
            (
                cfg.mp.enabled,
                cfg.mp.app_id.as_str(),
                cfg.mp.redirect_uri.as_str(),
                WECHAT_MP_SECRET_NAME,
                "wechat_mp",
                cfg.mp.scope.as_str(),
            )
        } else {
            (
                cfg.open.enabled,
                cfg.open.app_id.as_str(),
                cfg.open.redirect_uri.as_str(),
                WECHAT_OPEN_SECRET_NAME,
                "wechat_open",
                "snsapi_login",
            )
        };

        let Some(app_secret) = read_wechat_secret_plain(state, &ctx.project_ref, secret_name).await
        else {
            return json_error(
                StatusCode::PRECONDITION_FAILED,
                "WECHAT_PROVIDER_NOT_CONFIGURED",
                format!("{provider_key} authentication is not configured for this project"),
            );
        };
        if !enabled || app_id.is_empty() {
            return json_error(
                StatusCode::PRECONDITION_FAILED,
                "WECHAT_PROVIDER_DISABLED",
                format!("{provider_key} authentication is disabled for this project"),
            );
        }

        if method == Method::POST {
            let payload: OAuthCodeExchangeRequest = match serde_json::from_slice(&body) {
                Ok(p) => p,
                Err(e) => {
                    return json_error(
                        StatusCode::BAD_REQUEST,
                        "INVALID_JSON_PAYLOAD",
                        format!("Invalid WeChat OAuth code exchange JSON body: {e}"),
                    )
                }
            };
            let exchanged = match exchange_oauth2_code(
                state.http_client(),
                state.wechat_api_base(),
                app_id,
                &app_secret,
                &payload.code,
                !is_mp || mp_scope == "snsapi_userinfo",
            )
            .await
            {
                Ok(r) => r,
                Err(err) => return provider_error_to_response(err),
            };
            let profile = IdentityProfile {
                provider_key,
                openid: &exchanged.openid,
                unionid: exchanged.unionid.as_deref(),
                verified_phone: None,
                nickname: exchanged.nickname.as_deref(),
                avatar_url: exchanged.avatar_url.as_deref(),
                pseudo_email_domain: &cfg.miniprogram.pseudo_email_domain,
                legacy_email_domains: &cfg.miniprogram.legacy_email_domains,
            };
            return match resolve_or_create_user_and_mint_session(state.http_client(), ctx, &profile)
                .await
            {
                Ok((session_json, _)) => Json(session_json).into_response(),
                Err(resp) => resp,
            };
        }

        if method == Method::GET {
            let requested_redirect = query_param(query, "redirect_to");
            let validated_redirect = match validate_redirect_to(ctx, requested_redirect.as_deref())
            {
                Ok(r) => r,
                Err(resp) => return resp,
            };

            if let Some(code) = query_param(query, "code") {
                let exchanged = match exchange_oauth2_code(
                    state.http_client(),
                    state.wechat_api_base(),
                    app_id,
                    &app_secret,
                    &code,
                    !is_mp || mp_scope == "snsapi_userinfo",
                )
                .await
                {
                    Ok(r) => r,
                    Err(err) => return provider_error_to_response(err),
                };
                let profile = IdentityProfile {
                    provider_key,
                    openid: &exchanged.openid,
                    unionid: exchanged.unionid.as_deref(),
                    verified_phone: None,
                    nickname: exchanged.nickname.as_deref(),
                    avatar_url: exchanged.avatar_url.as_deref(),
                    pseudo_email_domain: &cfg.miniprogram.pseudo_email_domain,
                    legacy_email_domains: &cfg.miniprogram.legacy_email_domains,
                };
                return match resolve_or_create_user_and_mint_session(
                    state.http_client(),
                    ctx,
                    &profile,
                )
                .await
                {
                    Ok((session_json, _)) => {
                        if wants_json_response(headers, query) {
                            Json(session_json).into_response()
                        } else {
                            build_oauth_fragment_redirect(&validated_redirect, &session_json)
                        }
                    }
                    Err(resp) => resp,
                };
            }

            let state_param = query_param(query, "state").unwrap_or_else(|| "supacloud".to_owned());
            let callback_uri = if !configured_redirect.is_empty() {
                configured_redirect.to_owned()
            } else {
                let mut cb = Url::parse(&format!(
                    "{}/auth/v1{}",
                    ctx.project_api_url.trim_end_matches('/'),
                    lower
                ))
                .unwrap_or_else(|_| {
                    Url::parse("http://localhost/auth/v1/wechat/open").expect("fallback url")
                });
                cb.query_pairs_mut()
                    .append_pair("redirect_to", &validated_redirect);
                cb.into()
            };

            let auth_url_res = if is_mp {
                build_mp_authorize_url(
                    state.wechat_open_base(),
                    app_id,
                    &callback_uri,
                    mp_scope,
                    &state_param,
                )
            } else {
                build_open_qrconnect_url(
                    state.wechat_open_base(),
                    app_id,
                    &callback_uri,
                    &state_param,
                )
            };
            let auth_url = match auth_url_res {
                Ok(u) => u,
                Err(err) => return provider_error_to_response(err),
            };

            if wants_json_response(headers, query) {
                return Json(json!({
                    "provider": provider_key,
                    "url": auth_url,
                    "state": state_param,
                    "callback_uri": callback_uri,
                }))
                .into_response();
            }
            return redirect_response(&auth_url);
        }

        return json_error(
            StatusCode::METHOD_NOT_ALLOWED,
            "METHOD_NOT_ALLOWED",
            "Supported methods are GET and POST",
        );
    }

    json_error(
        StatusCode::NOT_FOUND,
        "WECHAT_ROUTE_NOT_FOUND",
        "Unknown WeChat authentication endpoint; use /auth/v1/wechat/{miniprogram,mp,open}",
    )
}
