//! Project Collaborator RBAC capability-family resolution and role permission matrix.
//!
//! Mirrors `CAPABILITY_FAMILY_RULES` and `delegatedProjectCapability` in
//! `packages/management-api/src/middleware/auth.ts`.

use http::Method;
use regex::Regex;
use serde::{Deserialize, Serialize};
use std::sync::LazyLock;

static RBAC_USER_OR_ORG_ROLES_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^/(?:auth/users/[^/]+/(?:roles|permissions|organizations)|organizations/[^/]+/roles)(?:/|$)")
        .expect("rbac regex")
});
static ENV_DEPLOYMENTS_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^/environments/[A-Za-z0-9_-]{1,64}/deployments(?:/|$)")
        .expect("env deployments regex")
});

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum CollaboratorRole {
    Owner,
    Admin,
    Member,
    Viewer,
}

impl CollaboratorRole {
    pub fn parse(raw: &str) -> Option<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "owner" => Some(Self::Owner),
            "admin" => Some(Self::Admin),
            "member" => Some(Self::Member),
            "viewer" => Some(Self::Viewer),
            _ => None,
        }
    }

    pub fn grants_by_default(self, capability: &str) -> bool {
        match self {
            Self::Owner | Self::Admin => true,
            Self::Member => {
                capability.ends_with(".read")
                    || matches!(
                        capability,
                        "operations.manage"
                            | "database.migrations.manage"
                            | "applications.manage"
                            | "webhooks.manage"
                            | "webhooks.replay"
                            | "audit.write"
                    )
            }
            Self::Viewer => capability.ends_with(".read"),
        }
    }
}

fn path_matches_prefix(pathname: &str, prefix: &str) -> bool {
    pathname == prefix
        || (pathname.starts_with(prefix) && pathname.as_bytes().get(prefix.len()) == Some(&b'/'))
}

fn is_read_method(method: &Method) -> bool {
    matches!(*method, Method::GET | Method::HEAD)
}

struct FamilyRule {
    prefixes: &'static [&'static str],
    read: &'static str,
    manage: &'static str,
}

const FAMILY_RULES: &[FamilyRule] = &[
    FamilyRule {
        prefixes: &["/rbac"],
        read: "roles.read",
        manage: "roles.manage",
    },
    FamilyRule {
        prefixes: &["/organizations"],
        read: "organizations.read",
        manage: "organizations.manage",
    },
    FamilyRule {
        prefixes: &["/collaborators", "/collaborator-invitations"],
        read: "tenant.members.read",
        manage: "tenant.members.manage",
    },
    FamilyRule {
        prefixes: &["/auth/oauth-clients"],
        read: "applications.read",
        manage: "applications.manage",
    },
    FamilyRule {
        prefixes: &["/auth/users"],
        read: "users.read",
        manage: "users.manage",
    },
    FamilyRule {
        prefixes: &[
            "/auth/providers",
            "/auth/custom-providers",
            "/auth/supported-providers",
            "/auth/studio/providers",
            "/auth/sso",
            "/auth/china",
            "/auth/wechat",
        ],
        read: "connectors.read",
        manage: "connectors.manage",
    },
    FamilyRule {
        prefixes: &[
            "/auth/config",
            "/auth/hooks",
            "/auth/factors",
            "/auth/oauth-server",
            "/control-secrets",
            "/database/webhooks",
            "/network-restrictions",
        ],
        read: "security.read",
        manage: "security.manage",
    },
    FamilyRule {
        prefixes: &["/capabilities", "/auth/runtime"],
        read: "tenant.capabilities.read",
        manage: "tenant.capabilities.manage",
    },
    FamilyRule {
        prefixes: &["/domains", "/custom-hostname", "/vanity-subdomain"],
        read: "tenant.domains.read",
        manage: "tenant.domains.manage",
    },
    FamilyRule {
        prefixes: &[
            "/settings",
            "/api-keys",
            "/auth/import-supabase",
            "/config",
            "/gateway",
            "/secrets",
            "/auth/templates",
            "/postrust",
            "/pgbouncer",
        ],
        read: "tenant.config.read",
        manage: "tenant.config.manage",
    },
    FamilyRule {
        prefixes: &["/database/migrations"],
        read: "database.migrations.read",
        manage: "database.migrations.manage",
    },
    FamilyRule {
        prefixes: &[
            "/advisors",
            "/notebooks",
            "/applications",
            "/auto-branching",
            "/backups",
            "/branches",
            "/dashboard",
            "/database",
            "/diagnostics",
            "/cache",
            "/dev-sessions",
            "/extensions",
            "/frontend",
            "/functions",
            "/log-drains",
            "/logs",
            "/pg-meta",
            "/releases",
            "/scaling",
            "/mutations",
            "/pipelines",
            "/scheduled-functions",
            "/services",
            "/storage",
            "/tail",
            "/task-events",
            "/tasks",
            "/types",
        ],
        read: "operations.read",
        manage: "operations.manage",
    },
    FamilyRule {
        prefixes: &[
            "/studio-metrics",
            "/pause",
            "/restore",
            "/restart",
            "/read-replicas",
            "/endpoint",
            "/upgrade",
            "/upgrade-status",
            "/enforced",
        ],
        read: "project.read",
        manage: "project.manage",
    },
];

/// Resolves the required Collaborator RBAC capability for a `/v1/projects/{ref}...` request.
pub fn resolve_project_route_capability(
    method: &Method,
    pathname: &str,
    query: Option<&str>,
    project_ref: &str,
) -> Option<&'static str> {
    let prefix = format!("/v1/projects/{project_ref}");
    let rel = if pathname == prefix {
        ""
    } else {
        let stripped = pathname.strip_prefix(&prefix)?;
        if !stripped.starts_with('/') {
            return None;
        }
        stripped
    };

    if rel.is_empty() || rel == "/" {
        return Some(if is_read_method(method) {
            "project.read"
        } else {
            "project.manage"
        });
    }

    if path_matches_prefix(rel, "/audit") {
        if path_matches_prefix(rel, "/audit/exports") {
            return Some("audit.export");
        }
        if rel == "/audit/events" && *method == Method::POST {
            return Some("audit.write");
        }
        let include_sensitive = query
            .unwrap_or("")
            .split('&')
            .any(|pair| pair == "include_sensitive=true");
        return Some(if include_sensitive {
            "audit.read_sensitive"
        } else {
            "audit.read"
        });
    }

    if path_matches_prefix(rel, "/webhooks") {
        if rel.ends_with("/replay") && *method == Method::POST {
            return Some("webhooks.replay");
        }
        return Some(if is_read_method(method) {
            "webhooks.read"
        } else {
            "webhooks.manage"
        });
    }

    if RBAC_USER_OR_ORG_ROLES_RE.is_match(rel) {
        return Some(if is_read_method(method) {
            "roles.read"
        } else {
            "roles.manage"
        });
    }

    if ENV_DEPLOYMENTS_RE.is_match(rel) {
        return Some(if is_read_method(method) {
            "operations.read"
        } else {
            "operations.manage"
        });
    }

    for rule in FAMILY_RULES {
        if rule.prefixes.iter().any(|p| path_matches_prefix(rel, p)) {
            return Some(if is_read_method(method) {
                rule.read
            } else {
                rule.manage
            });
        }
    }

    None
}

/// Evaluates whether a collaborator with `role` and optional `capability_allowlist` satisfies `required`.
pub fn collaborator_has_capability(
    role: CollaboratorRole,
    capability_allowlist: Option<&[String]>,
    required: &str,
) -> bool {
    if let Some(allowlist) = capability_allowlist {
        return allowlist.iter().any(|c| c == required);
    }
    role.grants_by_default(required)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn maps_project_routes_to_exact_rbac_capabilities() {
        assert_eq!(
            resolve_project_route_capability(
                &Method::GET,
                "/v1/projects/proj1/audit",
                Some("include_sensitive=true"),
                "proj1"
            ),
            Some("audit.read_sensitive")
        );
        assert_eq!(
            resolve_project_route_capability(
                &Method::POST,
                "/v1/projects/proj1/webhooks/wh_1/replay",
                None,
                "proj1"
            ),
            Some("webhooks.replay")
        );
        assert_eq!(
            resolve_project_route_capability(
                &Method::POST,
                "/v1/projects/proj1/database/migrations",
                None,
                "proj1"
            ),
            Some("database.migrations.manage")
        );
        assert_eq!(
            resolve_project_route_capability(
                &Method::DELETE,
                "/v1/projects/proj1/secrets/API_KEY",
                None,
                "proj1"
            ),
            Some("tenant.config.manage")
        );
        assert_eq!(
            resolve_project_route_capability(
                &Method::PUT,
                "/v1/projects/proj1/auth/templates",
                None,
                "proj1"
            ),
            Some("tenant.config.manage")
        );
        assert_eq!(
            resolve_project_route_capability(
                &Method::POST,
                "/v1/projects/proj1/auth/import-supabase",
                None,
                "proj1"
            ),
            Some("tenant.config.manage")
        );
        assert_eq!(
            resolve_project_route_capability(
                &Method::POST,
                "/v1/projects/proj1/auth/users/generate-link",
                None,
                "proj1"
            ),
            Some("users.manage")
        );
        assert!(collaborator_has_capability(
            CollaboratorRole::Viewer,
            None,
            "operations.read"
        ));
        assert!(!collaborator_has_capability(
            CollaboratorRole::Viewer,
            None,
            "operations.manage"
        ));
    }
}
