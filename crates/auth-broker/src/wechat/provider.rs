use aes::Aes128;
use axum::http::StatusCode;
use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use base64::Engine as _;
use cbc::cipher::{block_padding::Pkcs7, BlockDecryptMut, KeyIvInit};
use parking_lot::Mutex;
use serde::Deserialize;
use serde_json::Value;
use std::collections::BTreeMap;
use std::fmt;
use std::sync::LazyLock;
use std::time::{Duration, Instant};
use url::Url;

use crate::tencent_sms::sha256_hex;

type Aes128CbcDec = cbc::Decryptor<Aes128>;

const WECHAT_HTTP_TIMEOUT: Duration = Duration::from_secs(6);
const ACCESS_TOKEN_CACHE_TTL: Duration = Duration::from_secs(5400); // 90m (< WeChat 7200s TTL)

type TokenCacheKey = (String, String, String);
static ACCESS_TOKEN_CACHE: LazyLock<Mutex<BTreeMap<TokenCacheKey, (String, Instant)>>> =
    LazyLock::new(|| Mutex::new(BTreeMap::new()));

#[derive(Debug, Clone)]
pub struct WechatProviderError {
    pub status: StatusCode,
    pub code: &'static str,
    pub message: String,
    pub wechat_errcode: Option<i64>,
}

impl fmt::Display for WechatProviderError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}: {}", self.code, self.message)
    }
}

/// Server-only Mini-Program `code2Session` output.
///
/// `session_key` is intentionally scrubbed from `Debug` and has no `Serialize` derive so it
/// can never leak into HTTP responses or logs.
#[derive(Clone)]
pub struct MiniProgramCodeSession {
    pub openid: String,
    pub unionid: Option<String>,
    session_key: String,
}

impl MiniProgramCodeSession {
    pub(crate) fn session_key(&self) -> &str {
        &self.session_key
    }
}

impl fmt::Debug for MiniProgramCodeSession {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("MiniProgramCodeSession")
            .field("openid", &self.openid)
            .field("unionid", &self.unionid)
            .field("session_key", &"[REDACTED]")
            .finish()
    }
}

#[derive(Debug, Clone)]
pub struct WechatOAuthExchangeResult {
    pub openid: String,
    pub unionid: Option<String>,
    pub nickname: Option<String>,
    pub avatar_url: Option<String>,
    pub scope: String,
}

#[derive(Debug, Deserialize)]
struct JsCode2SessionRaw {
    #[serde(default)]
    errcode: Option<i64>,
    #[serde(default)]
    errmsg: Option<String>,
    #[serde(default)]
    openid: Option<String>,
    #[serde(default)]
    unionid: Option<String>,
    #[serde(default)]
    session_key: Option<String>,
}

#[derive(Debug, Deserialize)]
struct CgiBinTokenRaw {
    #[serde(default)]
    errcode: Option<i64>,
    #[serde(default)]
    errmsg: Option<String>,
    #[serde(default)]
    access_token: Option<String>,
    #[serde(default)]
    expires_in: Option<u64>,
}

#[derive(Debug, Deserialize)]
struct GetPhoneNumberRaw {
    #[serde(default)]
    errcode: Option<i64>,
    #[serde(default)]
    errmsg: Option<String>,
    #[serde(default)]
    phone_info: Option<WechatPhoneInfoRaw>,
}

#[derive(Debug, Deserialize)]
struct WechatPhoneInfoRaw {
    #[serde(rename = "phoneNumber", default)]
    phone_number: Option<String>,
    #[serde(rename = "purePhoneNumber", default)]
    pure_phone_number: Option<String>,
    #[serde(rename = "countryCode", default)]
    country_code: Option<String>,
}

#[derive(Debug, Deserialize)]
struct OAuthAccessTokenRaw {
    #[serde(default)]
    errcode: Option<i64>,
    #[serde(default)]
    errmsg: Option<String>,
    #[serde(default)]
    access_token: Option<String>,
    #[serde(default)]
    openid: Option<String>,
    #[serde(default)]
    unionid: Option<String>,
    #[serde(default)]
    scope: Option<String>,
}

#[derive(Debug, Deserialize)]
struct OAuthUserInfoRaw {
    #[serde(default)]
    errcode: Option<i64>,
    #[serde(default)]
    nickname: Option<String>,
    #[serde(default)]
    headimgurl: Option<String>,
    #[serde(default)]
    unionid: Option<String>,
}

pub fn normalize_wechat_phone(
    pure_phone: Option<&str>,
    full_phone: Option<&str>,
    country_code: Option<&str>,
) -> Option<String> {
    let digits_only = |s: &str| -> String { s.chars().filter(|c| c.is_ascii_digit()).collect() };
    if let Some(full) = full_phone.map(str::trim).filter(|s| s.starts_with('+')) {
        let d = digits_only(full);
        if (8..=15).contains(&d.len()) {
            return Some(format!("+{d}"));
        }
    }
    let raw_num = pure_phone
        .or(full_phone)
        .map(digits_only)
        .filter(|d| !d.is_empty())?;
    let cc = country_code
        .map(digits_only)
        .filter(|d| !d.is_empty())
        .unwrap_or_else(|| "86".to_owned());
    let stripped = if cc != "86" && raw_num.starts_with('0') {
        raw_num.trim_start_matches('0')
    } else {
        raw_num.as_str()
    };
    let combined = if stripped.starts_with(&cc) && stripped.len() > 11 {
        stripped.to_owned()
    } else {
        format!("{cc}{stripped}")
    };
    ((8..=15).contains(&combined.len())).then(|| format!("+{combined}"))
}

fn map_wechat_errcode(errcode: i64, errmsg: Option<&str>, context: &str) -> WechatProviderError {
    let msg = errmsg.unwrap_or("WeChat upstream error");
    let status = match errcode {
        40013 | 40125 => StatusCode::BAD_GATEWAY, // invalid appid / appsecret configuration
        40029 | 40163 | 40226 => StatusCode::UNAUTHORIZED, // invalid / used / high-risk code
        45011 | -1 => StatusCode::TOO_MANY_REQUESTS,
        _ => StatusCode::BAD_REQUEST,
    };
    WechatProviderError {
        status,
        code: "WECHAT_UPSTREAM_REJECTED",
        message: format!("{context} failed (errcode {errcode}): {msg}"),
        wechat_errcode: Some(errcode),
    }
}

pub async fn exchange_miniprogram_code(
    http: &reqwest::Client,
    api_base: &str,
    app_id: &str,
    app_secret: &str,
    js_code: &str,
) -> Result<MiniProgramCodeSession, WechatProviderError> {
    let trimmed_code = js_code.trim();
    if trimmed_code.is_empty() || trimmed_code.len() > 256 {
        return Err(WechatProviderError {
            status: StatusCode::BAD_REQUEST,
            code: "INVALID_WECHAT_CODE",
            message: "WeChat Mini-Program login code is required".to_owned(),
            wechat_errcode: None,
        });
    }
    let base = api_base.trim_end_matches('/');
    let mut url = Url::parse(&format!("{base}/sns/jscode2session")).map_err(|e| {
        WechatProviderError {
            status: StatusCode::INTERNAL_SERVER_ERROR,
            code: "INVALID_WECHAT_API_BASE",
            message: format!("Invalid WeChat API base URL: {e}"),
            wechat_errcode: None,
        }
    })?;
    url.query_pairs_mut()
        .append_pair("appid", app_id)
        .append_pair("secret", app_secret)
        .append_pair("js_code", trimmed_code)
        .append_pair("grant_type", "authorization_code");

    let resp = http
        .get(url)
        .timeout(WECHAT_HTTP_TIMEOUT)
        .send()
        .await
        .map_err(|e| WechatProviderError {
            status: StatusCode::BAD_GATEWAY,
            code: "WECHAT_API_UNREACHABLE",
            message: format!("Failed to reach WeChat jscode2session endpoint: {e}"),
            wechat_errcode: None,
        })?;
    let parsed: JsCode2SessionRaw = resp.json().await.map_err(|e| WechatProviderError {
        status: StatusCode::BAD_GATEWAY,
        code: "WECHAT_INVALID_RESPONSE",
        message: format!("Invalid JSON from WeChat jscode2session: {e}"),
        wechat_errcode: None,
    })?;

    if let Some(code) = parsed.errcode.filter(|c| *c != 0) {
        return Err(map_wechat_errcode(
            code,
            parsed.errmsg.as_deref(),
            "WeChat jscode2session",
        ));
    }
    let openid = parsed
        .openid
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty())
        .ok_or_else(|| WechatProviderError {
            status: StatusCode::BAD_GATEWAY,
            code: "WECHAT_MISSING_OPENID",
            message: "WeChat jscode2session returned no openid".to_owned(),
            wechat_errcode: None,
        })?;
    let unionid = parsed
        .unionid
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty());
    let session_key = parsed
        .session_key
        .map(|s| s.trim().to_owned())
        .unwrap_or_default();

    Ok(MiniProgramCodeSession {
        openid,
        unionid,
        session_key,
    })
}

async fn fetch_miniprogram_access_token(
    http: &reqwest::Client,
    api_base: &str,
    app_id: &str,
    app_secret: &str,
    force_refresh: bool,
) -> Result<String, WechatProviderError> {
    let base = api_base.trim_end_matches('/').to_owned();
    let cache_key = (base.clone(), app_id.to_owned(), sha256_hex(app_secret));
    if !force_refresh {
        let guard = ACCESS_TOKEN_CACHE.lock();
        if let Some((tok, exp)) = guard.get(&cache_key) {
            if Instant::now() < *exp {
                return Ok(tok.clone());
            }
        }
    }

    let mut url =
        Url::parse(&format!("{base}/cgi-bin/token")).map_err(|e| WechatProviderError {
            status: StatusCode::INTERNAL_SERVER_ERROR,
            code: "INVALID_WECHAT_API_BASE",
            message: format!("Invalid WeChat API base URL: {e}"),
            wechat_errcode: None,
        })?;
    url.query_pairs_mut()
        .append_pair("grant_type", "client_credential")
        .append_pair("appid", app_id)
        .append_pair("secret", app_secret);

    let resp = http
        .get(url)
        .timeout(WECHAT_HTTP_TIMEOUT)
        .send()
        .await
        .map_err(|e| WechatProviderError {
            status: StatusCode::BAD_GATEWAY,
            code: "WECHAT_API_UNREACHABLE",
            message: format!("Failed to reach WeChat cgi-bin/token: {e}"),
            wechat_errcode: None,
        })?;
    let parsed: CgiBinTokenRaw = resp.json().await.map_err(|e| WechatProviderError {
        status: StatusCode::BAD_GATEWAY,
        code: "WECHAT_INVALID_RESPONSE",
        message: format!("Invalid JSON from WeChat cgi-bin/token: {e}"),
        wechat_errcode: None,
    })?;
    if let Some(code) = parsed.errcode.filter(|c| *c != 0) {
        return Err(map_wechat_errcode(
            code,
            parsed.errmsg.as_deref(),
            "WeChat cgi-bin/token",
        ));
    }
    let token = parsed
        .access_token
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty())
        .ok_or_else(|| WechatProviderError {
            status: StatusCode::BAD_GATEWAY,
            code: "WECHAT_MISSING_ACCESS_TOKEN",
            message: "WeChat cgi-bin/token returned no access_token".to_owned(),
            wechat_errcode: None,
        })?;

    let ttl = parsed
        .expires_in
        .map(|secs| Duration::from_secs(secs.saturating_sub(300).max(60)))
        .unwrap_or(ACCESS_TOKEN_CACHE_TTL);
    let mut guard = ACCESS_TOKEN_CACHE.lock();
    if guard.len() >= 1024 {
        let now = Instant::now();
        guard.retain(|_, (_, exp)| *exp > now);
    }
    guard.insert(cache_key, (token.clone(), Instant::now() + ttl));
    Ok(token)
}

pub async fn exchange_miniprogram_phone_code(
    http: &reqwest::Client,
    api_base: &str,
    app_id: &str,
    app_secret: &str,
    phone_code: &str,
) -> Result<String, WechatProviderError> {
    let trimmed_code = phone_code.trim();
    if trimmed_code.is_empty() || trimmed_code.len() > 256 {
        return Err(WechatProviderError {
            status: StatusCode::BAD_REQUEST,
            code: "INVALID_WECHAT_PHONE_CODE",
            message: "WeChat Mini-Program phone_code is invalid".to_owned(),
            wechat_errcode: None,
        });
    }
    let base = api_base.trim_end_matches('/');
    for attempt in 0..2 {
        let access_token = fetch_miniprogram_access_token(
            http,
            api_base,
            app_id,
            app_secret,
            attempt > 0,
        )
        .await?;
        let mut url = Url::parse(&format!("{base}/wxa/business/getuserphonenumber")).map_err(
            |e| WechatProviderError {
                status: StatusCode::INTERNAL_SERVER_ERROR,
                code: "INVALID_WECHAT_API_BASE",
                message: format!("Invalid WeChat phone endpoint URL: {e}"),
                wechat_errcode: None,
            },
        )?;
        url.query_pairs_mut()
            .append_pair("access_token", &access_token);

        let resp = http
            .post(url)
            .timeout(WECHAT_HTTP_TIMEOUT)
            .json(&serde_json::json!({ "code": trimmed_code }))
            .send()
            .await
            .map_err(|e| WechatProviderError {
                status: StatusCode::BAD_GATEWAY,
                code: "WECHAT_API_UNREACHABLE",
                message: format!("Failed to reach WeChat getuserphonenumber: {e}"),
                wechat_errcode: None,
            })?;
        let parsed: GetPhoneNumberRaw = resp.json().await.map_err(|e| WechatProviderError {
            status: StatusCode::BAD_GATEWAY,
            code: "WECHAT_INVALID_RESPONSE",
            message: format!("Invalid JSON from WeChat getuserphonenumber: {e}"),
            wechat_errcode: None,
        })?;
        if let Some(code) = parsed.errcode.filter(|c| *c != 0) {
            if attempt == 0 && matches!(code, 40001 | 40014 | 42001) {
                continue;
            }
            return Err(map_wechat_errcode(
                code,
                parsed.errmsg.as_deref(),
                "WeChat getuserphonenumber",
            ));
        }
        let Some(info) = parsed.phone_info else {
            return Err(WechatProviderError {
                status: StatusCode::BAD_GATEWAY,
                code: "WECHAT_MISSING_PHONE_INFO",
                message: "WeChat getuserphonenumber returned no phone_info".to_owned(),
                wechat_errcode: None,
            });
        };
        return normalize_wechat_phone(
            info.pure_phone_number.as_deref(),
            info.phone_number.as_deref(),
            info.country_code.as_deref(),
        )
        .ok_or_else(|| WechatProviderError {
            status: StatusCode::BAD_REQUEST,
            code: "WECHAT_INVALID_PHONE_NUMBER",
            message: "WeChat returned an unparseable phone number".to_owned(),
            wechat_errcode: None,
        });
    }
    Err(WechatProviderError {
        status: StatusCode::BAD_GATEWAY,
        code: "WECHAT_ACCESS_TOKEN_REFRESH_FAILED",
        message: "Failed to refresh WeChat Mini-Program access_token".to_owned(),
        wechat_errcode: None,
    })
}

/// Decrypts legacy WeChat Mini-Program `encryptedData` + `iv` using the server-held 16-byte
/// `session_key` (AES-128-CBC with PKCS#7 padding) and enforces `watermark.appid == expected_app_id`.
pub fn decrypt_miniprogram_encrypted_phone(
    session_key_b64: &str,
    encrypted_data_b64: &str,
    iv_b64: &str,
    expected_app_id: &str,
) -> Result<String, WechatProviderError> {
    let key = BASE64_STANDARD
        .decode(session_key_b64.trim())
        .ok()
        .filter(|b| b.len() == 16)
        .ok_or_else(|| WechatProviderError {
            status: StatusCode::BAD_GATEWAY,
            code: "WECHAT_INVALID_SESSION_KEY",
            message: "WeChat session_key is missing or not 128-bit Base64".to_owned(),
            wechat_errcode: None,
        })?;
    let iv = BASE64_STANDARD
        .decode(iv_b64.trim())
        .ok()
        .filter(|b| b.len() == 16)
        .ok_or_else(|| WechatProviderError {
            status: StatusCode::BAD_REQUEST,
            code: "INVALID_WECHAT_IV",
            message: "iv must be Base64-encoded 16 bytes".to_owned(),
            wechat_errcode: None,
        })?;
    let cipher_bytes = BASE64_STANDARD
        .decode(encrypted_data_b64.trim())
        .ok()
        .filter(|b| !b.is_empty() && b.len() % 16 == 0 && b.len() <= 64 * 1024)
        .ok_or_else(|| WechatProviderError {
            status: StatusCode::BAD_REQUEST,
            code: "INVALID_WECHAT_ENCRYPTED_DATA",
            message: "encrypted_data must be valid AES-128-CBC Base64 ciphertext".to_owned(),
            wechat_errcode: None,
        })?;

    let decryptor = Aes128CbcDec::new_from_slices(&key, &iv).map_err(|_| WechatProviderError {
        status: StatusCode::BAD_REQUEST,
        code: "INVALID_WECHAT_CIPHER_KEY",
        message: "Failed to initialize AES-128-CBC decryptor".to_owned(),
        wechat_errcode: None,
    })?;
    let plain = decryptor
        .decrypt_padded_vec_mut::<Pkcs7>(&cipher_bytes)
        .map_err(|_| WechatProviderError {
            status: StatusCode::BAD_REQUEST,
            code: "WECHAT_DECRYPT_FAILED",
            message: "Failed to decrypt WeChat encrypted_data with current session_key".to_owned(),
            wechat_errcode: None,
        })?;
    let payload: Value = serde_json::from_slice(&plain).map_err(|_| WechatProviderError {
        status: StatusCode::BAD_REQUEST,
        code: "WECHAT_DECRYPT_INVALID_JSON",
        message: "Decrypted WeChat payload is not valid JSON".to_owned(),
        wechat_errcode: None,
    })?;

    let watermark_appid = payload
        .get("watermark")
        .and_then(|w| w.get("appid"))
        .and_then(Value::as_str)
        .unwrap_or("");
    if watermark_appid != expected_app_id {
        return Err(WechatProviderError {
            status: StatusCode::FORBIDDEN,
            code: "WECHAT_WATERMARK_MISMATCH",
            message: "Decrypted WeChat watermark.appid does not match this Mini-Program".to_owned(),
            wechat_errcode: None,
        });
    }

    normalize_wechat_phone(
        payload.get("purePhoneNumber").and_then(Value::as_str),
        payload.get("phoneNumber").and_then(Value::as_str),
        payload.get("countryCode").and_then(Value::as_str),
    )
    .ok_or_else(|| WechatProviderError {
        status: StatusCode::BAD_REQUEST,
        code: "WECHAT_INVALID_PHONE_NUMBER",
        message: "Decrypted WeChat payload does not contain a valid phone number".to_owned(),
        wechat_errcode: None,
    })
}

pub fn build_mp_authorize_url(
    open_base: &str,
    app_id: &str,
    redirect_uri: &str,
    scope: &str,
    state_param: &str,
) -> Result<String, WechatProviderError> {
    let base = open_base.trim_end_matches('/');
    let mut url = Url::parse(&format!("{base}/connect/oauth2/authorize")).map_err(|e| {
        WechatProviderError {
            status: StatusCode::INTERNAL_SERVER_ERROR,
            code: "INVALID_WECHAT_OPEN_BASE",
            message: format!("Invalid WeChat Open base URL: {e}"),
            wechat_errcode: None,
        }
    })?;
    let clean_scope = if scope == "snsapi_base" {
        "snsapi_base"
    } else {
        "snsapi_userinfo"
    };
    url.query_pairs_mut()
        .append_pair("appid", app_id)
        .append_pair("redirect_uri", redirect_uri)
        .append_pair("response_type", "code")
        .append_pair("scope", clean_scope)
        .append_pair("state", state_param);
    url.set_fragment(Some("wechat_redirect"));
    Ok(url.into())
}

pub fn build_open_qrconnect_url(
    open_base: &str,
    app_id: &str,
    redirect_uri: &str,
    state_param: &str,
) -> Result<String, WechatProviderError> {
    let base = open_base.trim_end_matches('/');
    let mut url =
        Url::parse(&format!("{base}/connect/qrconnect")).map_err(|e| WechatProviderError {
            status: StatusCode::INTERNAL_SERVER_ERROR,
            code: "INVALID_WECHAT_OPEN_BASE",
            message: format!("Invalid WeChat Open base URL: {e}"),
            wechat_errcode: None,
        })?;
    url.query_pairs_mut()
        .append_pair("appid", app_id)
        .append_pair("redirect_uri", redirect_uri)
        .append_pair("response_type", "code")
        .append_pair("scope", "snsapi_login")
        .append_pair("state", state_param);
    url.set_fragment(Some("wechat_redirect"));
    Ok(url.into())
}

pub async fn exchange_oauth2_code(
    http: &reqwest::Client,
    api_base: &str,
    app_id: &str,
    app_secret: &str,
    code: &str,
    fetch_userinfo: bool,
) -> Result<WechatOAuthExchangeResult, WechatProviderError> {
    let trimmed_code = code.trim();
    if trimmed_code.is_empty() || trimmed_code.len() > 256 {
        return Err(WechatProviderError {
            status: StatusCode::BAD_REQUEST,
            code: "INVALID_WECHAT_CODE",
            message: "WeChat OAuth2 authorization code is required".to_owned(),
            wechat_errcode: None,
        });
    }
    let base = api_base.trim_end_matches('/');
    let mut url = Url::parse(&format!("{base}/sns/oauth2/access_token")).map_err(|e| {
        WechatProviderError {
            status: StatusCode::INTERNAL_SERVER_ERROR,
            code: "INVALID_WECHAT_API_BASE",
            message: format!("Invalid WeChat API base URL: {e}"),
            wechat_errcode: None,
        }
    })?;
    url.query_pairs_mut()
        .append_pair("appid", app_id)
        .append_pair("secret", app_secret)
        .append_pair("code", trimmed_code)
        .append_pair("grant_type", "authorization_code");

    let resp = http
        .get(url)
        .timeout(WECHAT_HTTP_TIMEOUT)
        .send()
        .await
        .map_err(|e| WechatProviderError {
            status: StatusCode::BAD_GATEWAY,
            code: "WECHAT_API_UNREACHABLE",
            message: format!("Failed to reach WeChat sns/oauth2/access_token: {e}"),
            wechat_errcode: None,
        })?;
    let parsed: OAuthAccessTokenRaw = resp.json().await.map_err(|e| WechatProviderError {
        status: StatusCode::BAD_GATEWAY,
        code: "WECHAT_INVALID_RESPONSE",
        message: format!("Invalid JSON from WeChat sns/oauth2/access_token: {e}"),
        wechat_errcode: None,
    })?;
    if let Some(errcode) = parsed.errcode.filter(|c| *c != 0) {
        return Err(map_wechat_errcode(
            errcode,
            parsed.errmsg.as_deref(),
            "WeChat sns/oauth2/access_token",
        ));
    }
    let openid = parsed
        .openid
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty())
        .ok_or_else(|| WechatProviderError {
            status: StatusCode::BAD_GATEWAY,
            code: "WECHAT_MISSING_OPENID",
            message: "WeChat sns/oauth2/access_token returned no openid".to_owned(),
            wechat_errcode: None,
        })?;
    let mut unionid = parsed
        .unionid
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty());
    let scope = parsed.scope.unwrap_or_default();
    let mut nickname = None;
    let mut avatar_url = None;

    let should_pull_profile = fetch_userinfo
        && (scope.contains("snsapi_userinfo") || scope.contains("snsapi_login") || scope.is_empty());
    if should_pull_profile {
        if let Some(access_tok) = parsed.access_token.filter(|s| !s.trim().is_empty()) {
            if let Ok(mut info_url) = Url::parse(&format!("{base}/sns/userinfo")) {
                info_url
                    .query_pairs_mut()
                    .append_pair("access_token", &access_tok)
                    .append_pair("openid", &openid)
                    .append_pair("lang", "zh_CN");
                if let Ok(info_resp) = http.get(info_url).timeout(WECHAT_HTTP_TIMEOUT).send().await
                {
                    if let Ok(info) = info_resp.json::<OAuthUserInfoRaw>().await {
                        if info.errcode.unwrap_or(0) == 0 {
                            nickname = info
                                .nickname
                                .map(|s| s.trim().to_owned())
                                .filter(|s| !s.is_empty());
                            avatar_url = info
                                .headimgurl
                                .map(|s| s.trim().to_owned())
                                .filter(|s| !s.is_empty());
                            if unionid.is_none() {
                                unionid = info
                                    .unionid
                                    .map(|s| s.trim().to_owned())
                                    .filter(|s| !s.is_empty());
                            }
                        }
                    }
                }
            }
        }
    }

    Ok(WechatOAuthExchangeResult {
        openid,
        unionid,
        nickname,
        avatar_url,
        scope,
    })
}
