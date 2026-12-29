use crate::crypto::{hash_secret_api_key, SECRET_API_KEY_PREFIX};
use crate::projects::ProjectCatalogStore;
use crate::studio_session::{
    is_cli_session_token, CliSessionScope, StudioSessionManager, STUDIO_SESSION_COOKIE,
};
use http::{HeaderMap, Method};
use percent_encoding::percent_decode_str;
use serde::{Deserialize, Serialize};
use std::sync::Arc;
use supacloud_runtime_core::security::{constant_time_str_eq, system_time_to_ms};
use url::Url;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum AdminAuthSource {
    Bearer,
    Cookie,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub enum AuthPrincipal {
    Master,
    Admin {
        source: AdminAuthSource,
        principal_id: String,
    },
    Project {
        project_ref: String,
        principal_id: String,
    },
}

impl AuthPrincipal {
    pub fn role_str(&self) -> &'static str {
        match self {
            Self::Master => "master",
            Self::Admin { .. } => "admin",
            Self::Project { .. } => "project",
        }
    }

    pub fn principal_id(&self) -> &str {
        match self {
            Self::Master => "master",
            Self::Admin { principal_id, .. } | Self::Project { principal_id, .. } => principal_id,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AuthFailure {
    pub status: u16,
    pub error: String,
}

/// Reads and percent-decodes `__Host-supacloud_session` from `Cookie` headers
/// via [`cookie::Cookie::split_parse`], unwrapping quoted values and continuing
/// past malformed sibling cookies.
pub fn read_studio_session_token(headers: &HeaderMap) -> Option<String> {
    for val in headers.get_all(http::header::COOKIE) {
        let Ok(raw_cookie) = val.to_str() else {
            continue;
        };
        for parsed in cookie::Cookie::split_parse(raw_cookie) {
            let Ok(c) = parsed else {
                continue;
            };
            if c.name() != STUDIO_SESSION_COOKIE {
                continue;
            }
            let raw_val = c.value();
            let raw_val = raw_val
                .strip_prefix('"')
                .and_then(|value| value.strip_suffix('"'))
                .unwrap_or(raw_val);
            if raw_val.is_empty() {
                continue;
            }
            if let Ok(decoded) = percent_decode_str(raw_val).decode_utf8() {
                let token = decoded.into_owned();
                if !token.is_empty() {
                    return Some(token);
                }
            }
        }
    }
    None
}

/// Verifies that the browser `Origin` header matches the target `Host` header and effective scheme.
///
/// Mirrors `isSameOriginStudioRequest()` in `packages/management-api/src/middleware/auth.ts`:
/// deliberately ignores `X-Forwarded-Host` so a direct attacker cannot forge it to bypass CSRF checks.
pub fn is_same_origin_studio_request(
    headers: &HeaderMap,
    uri_scheme: Option<&str>,
    uri_authority: Option<&str>,
) -> bool {
    let Some(origin_raw) = headers
        .get(http::header::ORIGIN)
        .and_then(|v| v.to_str().ok())
    else {
        return false;
    };
    let Ok(origin_url) = Url::parse(origin_raw) else {
        return false;
    };
    let Some(origin_host_str) = origin_url.host_str() else {
        return false;
    };
    let origin_authority = match origin_url.port() {
        Some(port) => format!("{origin_host_str}:{port}"),
        None => origin_host_str.to_owned(),
    };

    let expected_host = headers
        .get(http::header::HOST)
        .and_then(|v| v.to_str().ok())
        .or(uri_authority)
        .unwrap_or("");
    if expected_host.is_empty() {
        return false;
    }

    let expected_proto = headers
        .get("x-forwarded-proto")
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.split(',').next())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or(uri_scheme)
        .unwrap_or("http")
        .trim_end_matches(':')
        .to_ascii_lowercase();

    origin_authority.eq_ignore_ascii_case(expected_host.trim())
        && origin_url.scheme().eq_ignore_ascii_case(&expected_proto)
}

/// Mirrors `isCrossOriginBrowserRequest()` in `packages/management-api/src/routes/studio-auth.ts`.
pub fn is_cross_origin_browser_request(
    headers: &HeaderMap,
    uri_scheme: Option<&str>,
    uri_authority: Option<&str>,
) -> bool {
    if headers.contains_key(http::header::ORIGIN)
        && !is_same_origin_studio_request(headers, uri_scheme, uri_authority)
    {
        return true;
    }
    if let Some(fetch_site) = headers
        .get("sec-fetch-site")
        .and_then(|v| v.to_str().ok())
        .map(|s| s.trim().to_ascii_lowercase())
    {
        if !fetch_site.is_empty() && fetch_site != "same-origin" && fetch_site != "none" {
            return true;
        }
    }
    false
}

/// Extracts `:ref` from `/v1/projects/{ref}` or `/v1/projects/{ref}/...` or `/platform/projects/{ref}`.
pub fn extract_project_ref_from_path(pathname: &str) -> Option<&str> {
    for prefix in [
        "/v1/projects/",
        "/v1/storage/",
        "/api/platform/projects/",
        "/platform/projects/",
    ] {
        if let Some(rest) = pathname.strip_prefix(prefix) {
            let candidate = rest.split('/').next().unwrap_or("");
            if !candidate.is_empty() {
                return Some(candidate);
            }
        }
    }
    None
}

/// Resolves client IP safely from `X-Real-IP`, `X-Forwarded-For`, or fallback peer socket string.
pub fn resolve_client_ip(headers: &HeaderMap, fallback_peer: Option<&str>) -> String {
    if let Some(real_ip) = headers
        .get("x-real-ip")
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        return real_ip.to_owned();
    }
    if let Some(xff) = headers
        .get("x-forwarded-for")
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.split(',').next())
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        return xff.to_owned();
    }
    fallback_peer.unwrap_or("127.0.0.1").to_owned()
}

#[derive(Clone)]
pub struct ControlPlaneAuthResolver {
    master_token: Option<String>,
    sessions: StudioSessionManager,
    projects: Arc<dyn ProjectCatalogStore>,
}

impl ControlPlaneAuthResolver {
    pub fn new(
        master_token: Option<String>,
        sessions: StudioSessionManager,
        projects: Arc<dyn ProjectCatalogStore>,
    ) -> Self {
        Self {
            master_token: master_token.filter(|s| !s.trim().is_empty()),
            sessions,
            projects,
        }
    }

    pub fn sessions(&self) -> &StudioSessionManager {
        &self.sessions
    }

    pub fn master_token(&self) -> Option<&str> {
        self.master_token.as_deref()
    }

    pub fn projects(&self) -> &Arc<dyn ProjectCatalogStore> {
        &self.projects
    }

    pub async fn resolve_request(
        &self,
        method: &Method,
        pathname: &str,
        headers: &HeaderMap,
        uri_scheme: Option<&str>,
        uri_authority: Option<&str>,
    ) -> Result<AuthPrincipal, AuthFailure> {
        let now_ms = system_time_to_ms(std::time::SystemTime::now());
        self.resolve_request_at(method, pathname, headers, uri_scheme, uri_authority, now_ms)
            .await
    }

    pub async fn resolve_request_at(
        &self,
        method: &Method,
        pathname: &str,
        headers: &HeaderMap,
        uri_scheme: Option<&str>,
        uri_authority: Option<&str>,
        now_ms: u64,
    ) -> Result<AuthPrincipal, AuthFailure> {
        let Some(auth_val) = headers.get(http::header::AUTHORIZATION) else {
            let Some(cookie_token) = read_studio_session_token(headers) else {
                return Err(AuthFailure {
                    status: 401,
                    error: "Missing Authorization header".to_owned(),
                });
            };
            let Some(session) = self.sessions.verify_at(&cookie_token, now_ms).await else {
                return Err(AuthFailure {
                    status: 401,
                    error: "Missing Authorization header".to_owned(),
                });
            };
            if !matches!(*method, Method::GET | Method::HEAD | Method::OPTIONS)
                && !is_same_origin_studio_request(headers, uri_scheme, uri_authority)
            {
                return Err(AuthFailure {
                    status: 403,
                    error: "Cross-origin session request denied".to_owned(),
                });
            }
            return Ok(AuthPrincipal::Admin {
                source: AdminAuthSource::Cookie,
                principal_id: session.username,
            });
        };

        let Ok(auth_str) = auth_val.to_str() else {
            return Err(AuthFailure {
                status: 401,
                error: "Invalid Authorization format".to_owned(),
            });
        };
        let Some(raw_token) = auth_str.strip_prefix("Bearer ") else {
            return Err(AuthFailure {
                status: 401,
                error: "Invalid Authorization format".to_owned(),
            });
        };
        let token = raw_token.trim();
        if token.is_empty() {
            return Err(AuthFailure {
                status: 401,
                error: "Invalid token".to_owned(),
            });
        }

        if let Some(ref master) = self.master_token {
            if constant_time_str_eq(token, master) {
                return Ok(AuthPrincipal::Master);
            }
        }

        if is_cli_session_token(token) {
            let Some(cli_session) = self.sessions.verify_cli_at(token, now_ms).await else {
                return Err(AuthFailure {
                    status: 401,
                    error: "Invalid token".to_owned(),
                });
            };
            return match (cli_session.scope, cli_session.project_ref) {
                (CliSessionScope::Admin, _) => Ok(AuthPrincipal::Admin {
                    source: AdminAuthSource::Bearer,
                    principal_id: format!("cli:{}", cli_session.username),
                }),
                (CliSessionScope::Project, Some(scoped_ref)) => {
                    let path_ref = extract_project_ref_from_path(pathname);
                    if path_ref != Some(scoped_ref.as_str()) {
                        return Err(AuthFailure {
                            status: 403,
                            error: format!(
                                "Token scoped strictly to project {scoped_ref}, cannot access {pathname}"
                            ),
                        });
                    }
                    Ok(AuthPrincipal::Project {
                        principal_id: format!("cli:{}:{scoped_ref}", cli_session.username),
                        project_ref: scoped_ref,
                    })
                }
                _ => Err(AuthFailure {
                    status: 401,
                    error: "Invalid token".to_owned(),
                }),
            };
        }

        if token.starts_with(SECRET_API_KEY_PREFIX) {
            let key_hash = hash_secret_api_key(token);
            if let Some(project_ref) = self
                .projects
                .find_active_ref_by_secret_hash(&key_hash)
                .await
            {
                let path_ref = extract_project_ref_from_path(pathname);
                if path_ref != Some(project_ref.as_str()) {
                    return Err(AuthFailure {
                        status: 403,
                        error: format!(
                            "Token scoped strictly to project {project_ref}, cannot access {pathname}"
                        ),
                    });
                }
                return Ok(AuthPrincipal::Project {
                    principal_id: format!("project:{project_ref}"),
                    project_ref,
                });
            }
        }

        Err(AuthFailure {
            status: 401,
            error: "Invalid token".to_owned(),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use http::HeaderValue;

    #[test]
    fn enforces_same_origin_and_ignores_forged_x_forwarded_host() {
        let mut headers = HeaderMap::new();
        headers.insert(
            http::header::HOST,
            HeaderValue::from_static("studio.supacloud.example"),
        );
        headers.insert("x-forwarded-proto", HeaderValue::from_static("https"));
        headers.insert(
            http::header::ORIGIN,
            HeaderValue::from_static("https://studio.supacloud.example"),
        );
        assert!(is_same_origin_studio_request(&headers, Some("http"), None));
        assert!(!is_cross_origin_browser_request(
            &headers,
            Some("http"),
            None
        ));

        // Attacker injects forged X-Forwarded-Host while Origin is evil.example
        headers.insert("x-forwarded-host", HeaderValue::from_static("evil.example"));
        headers.insert(
            http::header::ORIGIN,
            HeaderValue::from_static("https://evil.example"),
        );
        assert!(!is_same_origin_studio_request(
            &headers,
            Some("https"),
            None
        ));
        assert!(is_cross_origin_browser_request(
            &headers,
            Some("https"),
            None
        ));
    }

    #[test]
    fn read_studio_session_token_unwraps_quotes_and_skips_malformed_siblings() {
        let mut headers = HeaderMap::new();
        headers.append(
            http::header::COOKIE,
            HeaderValue::from_static("broken_no_equals; __Host-supacloud_session=%FF"),
        );
        headers.append(
            http::header::COOKIE,
            HeaderValue::from_static("theme=dark; __Host-supacloud_session=\"sess%2Btoken%3D1\""),
        );
        assert_eq!(
            read_studio_session_token(&headers).as_deref(),
            Some("sess+token=1")
        );
    }
}
