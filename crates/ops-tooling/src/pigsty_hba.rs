//! Native Rust Pigsty Tenant HBA Pairing & Native Access Preserver (`supacloud-platformd patch-pigsty-hba`).
//!
//! Replaces legacy `scripts/lib/patch_pigsty_tenant_hba.py` and `patch_pigsty_tenant_hba.test.py`.

#[cfg(test)]
use ipnet::IpNet;
use regex::Regex;
#[cfg(test)]
use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::io::Write;
#[cfg(test)]
use std::net::IpAddr;
#[cfg(unix)]
use std::os::unix::fs::PermissionsExt;
use std::path::Path;
use std::sync::LazyLock;

pub const AUTHENTICATOR_RULE_MARKER: &str = "SupaCloud tenant authenticator loopback";
pub const DATABASE_ROLE_RULE_MARKER: &str = "SupaCloud tenant database role loopback";
pub const AUTHENTICATOR_REJECT_MARKER: &str = "SupaCloud reject unpaired authenticator loopback";
pub const DATABASE_ROLE_REJECT_MARKER: &str = "SupaCloud reject unpaired database role loopback";

pub const TENANT_HBA_RULES: [(&str, &str); 4] = [
    (
        AUTHENTICATOR_RULE_MARKER,
        "user: '\"/^authenticator_[a-z0-9-]+$\"', db: samerole, addr: 127.0.0.1/32, auth: pwd, order: 40",
    ),
    (
        DATABASE_ROLE_RULE_MARKER,
        "user: '\"/^role_[a-z0-9-]+$\"', db: samerole, addr: 127.0.0.1/32, auth: pwd, order: 41",
    ),
    (
        AUTHENTICATOR_REJECT_MARKER,
        "user: '\"/^authenticator_[a-z0-9-]+$\"', db: all, addr: 127.0.0.1/32, auth: reject, order: 42",
    ),
    (
        DATABASE_ROLE_REJECT_MARKER,
        "user: '\"/^role_[a-z0-9-]+$\"', db: all, addr: 127.0.0.1/32, auth: reject, order: 43",
    ),
];

static PG_HBA_SECTION_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?m)^([ ]*)pg_hba_rules:[ ]*(?:#.*)?$").expect("pg_hba_rules regex")
});

static DOCKER_RULE_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"(?m)^(?P<prefix>[ \t]*-[ \t]*\{[ \t]*user:[ \t]*all[ \t]*,[ \t]*db:[ \t]*(?:postgres|_supabase)[ \t]*,[ \t]*addr:[ \t]*)172\.16\.0\.0/12(?P<suffix>[ \t]*,[ \t]*auth:[ \t]*pwd[ \t]*,[ \t]*title:[ \t]*'allow (?:internal )?access from local docker networks'[ \t]*,[ \t]*order:[ \t]*50[ \t]*\}[ \t]*)$",
    )
    .expect("docker rule regex")
});

static ETL_BYPASSRLS_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"(?m)^(?P<prefix>[ \t]*-[ \t]*\{[ \t]*name:[ \t]*supabase_etl_admin[ \t]*,[^}\n]*,[ \t]*bypassrls:[ \t]*)true(?P<suffix>[ \t]*,[^}\n]*\}[ \t]*)$",
    )
    .expect("etl bypassrls regex")
});

static TIMESCALEDB_EXT_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r#"(?m)^[ \t]*-[ \t]*\{[ \t]*name:[ \t]*['"]?timescaledb['"]?(?:[ \t]*,[ \t]*schema:[ \t]*['"]?extensions['"]?)?[ \t]*\}[ \t]*(?:#[^\n]*)?\r?\n?"#,
    )
    .expect("timescaledb ext regex")
});

pub fn render_inventory(content: &str) -> Result<Option<String>, String> {
    let mut updated = content.to_owned();
    let mut missing_rules: Vec<(&str, &str)> = Vec::new();

    for (marker, fields) in TENANT_HBA_RULES {
        let pattern = format!(
            r#"(?m)^(?P<indent>[ ]*)-[ ]*\{{[^\n]*title:[ ]*['"]{marker_esc}['"][^\n]*\}}[ ]*$"#,
            marker_esc = regex::escape(marker)
        );
        let rule_re = Regex::new(&pattern).map_err(|e| e.to_string())?;
        if let Some(caps) = rule_re.captures(&updated) {
            let indent = caps.name("indent").map_or("", |m| m.as_str());
            let rendered = format!("{indent}- {{ {fields}, title: '{marker}' }}");
            let m = caps.get(0).expect("full match");
            let mut next = String::with_capacity(updated.len() + rendered.len());
            next.push_str(&updated[..m.start()]);
            next.push_str(&rendered);
            next.push_str(&updated[m.end()..]);
            updated = next;
        } else {
            missing_rules.push((marker, fields));
        }
    }

    if missing_rules.is_empty() {
        return Ok(if updated != content {
            Some(updated)
        } else {
            None
        });
    }

    let sections: Vec<_> = PG_HBA_SECTION_RE.captures_iter(&updated).collect();
    if sections.len() != 1 {
        return Err(format!(
            "expected one multiline pg_hba_rules section, found {}",
            sections.len()
        ));
    }
    let section_match = sections[0].get(0).expect("section match");
    let indent = format!("{}  ", &sections[0][1]);
    let rendered_rules: String = missing_rules
        .iter()
        .map(|(marker, fields)| format!("{indent}- {{ {fields}, title: '{marker}' }}"))
        .collect::<Vec<_>>()
        .join("\n");

    let mut out = String::with_capacity(updated.len() + rendered_rules.len() + 2);
    out.push_str(&updated[..section_match.end()]);
    out.push('\n');
    out.push_str(&rendered_rules);
    out.push_str(&updated[section_match.end()..]);
    Ok(Some(out))
}

pub fn strip_timescaledb_from_pg_libs(content: &str) -> String {
    static PG_LIBS_PREFIX_RE: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"^([ \t]*pg_libs:[ \t]*)(.*)$").expect("pg_libs prefix"));

    let mut out = String::with_capacity(content.len());
    for chunk in content.split_inclusive('\n') {
        let (line, ending) = if let Some(stripped) = chunk.strip_suffix("\r\n") {
            (stripped, "\r\n")
        } else if let Some(stripped) = chunk.strip_suffix('\n') {
            (stripped, "\n")
        } else {
            (chunk, "")
        };

        let Some(caps) = PG_LIBS_PREFIX_RE.captures(line) else {
            out.push_str(chunk);
            continue;
        };
        let prefix = &caps[1];
        let rest = &caps[2];
        let parsed: Option<(&str, &str, &str)> = if let Some(after_q) = rest.strip_prefix('\'') {
            after_q
                .find('\'')
                .map(|end| ("'", &after_q[..end], &after_q[end + 1..]))
        } else if let Some(after_q) = rest.strip_prefix('"') {
            after_q
                .find('"')
                .map(|end| ("\"", &after_q[..end], &after_q[end + 1..]))
        } else {
            let comment_start = rest.find('#').unwrap_or(rest.len());
            let raw_val = &rest[..comment_start];
            let trailing_ws_len = raw_val.len() - raw_val.trim_end_matches([' ', '\t']).len();
            let split_at = comment_start - trailing_ws_len;
            if raw_val.contains('\'') || raw_val.contains('"') {
                None
            } else {
                Some(("", &rest[..split_at], &rest[split_at..]))
            }
        };

        if let Some((quote, body, comment)) = parsed {
            let comment_trimmed = comment.trim_start_matches([' ', '\t']);
            if comment_trimmed.is_empty() || comment_trimmed.starts_with('#') {
                let libs: Vec<&str> = body
                    .split(',')
                    .map(str::trim)
                    .filter(|s| !s.is_empty() && *s != "timescaledb")
                    .collect();
                out.push_str(prefix);
                out.push_str(quote);
                out.push_str(&libs.join(", "));
                out.push_str(quote);
                out.push_str(comment);
                out.push_str(ending);
                continue;
            }
        }
        out.push_str(chunk);
    }
    out
}

pub fn strip_timescaledb_from_pg_databases(content: &str) -> String {
    TIMESCALEDB_EXT_RE.replace_all(content, "").into_owned()
}

pub fn preserve_native_access(content: &str, previous: &str) -> Result<Option<String>, String> {
    let mut updated = DOCKER_RULE_RE
        .replace_all(content, "${prefix}172.17.0.0/16${suffix}")
        .into_owned();
    updated = ETL_BYPASSRLS_RE
        .replace_all(&updated, "${prefix}false${suffix}")
        .into_owned();
    updated = strip_timescaledb_from_pg_libs(&updated);
    updated = strip_timescaledb_from_pg_databases(&updated);

    let previous_had_canonical = TENANT_HBA_RULES
        .iter()
        .all(|(marker, _)| previous.contains(marker))
        && matches!(render_inventory(previous), Ok(None));
    if previous_had_canonical {
        if let Some(reapplied) = render_inventory(&updated)? {
            updated = reapplied;
        }
    }

    Ok(if updated != content {
        Some(updated)
    } else {
        None
    })
}

pub fn atomic_write_preserving_mode(path: &Path, content: &str) -> Result<(), String> {
    let meta = fs::metadata(path).map_err(|e| e.to_string())?;
    let parent = path
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    let file_name = path
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("pigsty.yml");
    let mut temp = tempfile::Builder::new()
        .prefix(&format!(".{file_name}."))
        .tempfile_in(parent)
        .map_err(|e| e.to_string())?;
    #[cfg(unix)]
    {
        let mode = meta.permissions().mode() & 0o7777;
        temp.as_file()
            .set_permissions(fs::Permissions::from_mode(mode))
            .map_err(|e| e.to_string())?;
    }
    #[cfg(not(unix))]
    let _ = meta;
    temp.write_all(content.as_bytes())
        .map_err(|e| e.to_string())?;
    temp.flush().map_err(|e| e.to_string())?;
    temp.as_file().sync_all().map_err(|e| e.to_string())?;
    temp.persist(path).map_err(|e| e.error.to_string())?;
    Ok(())
}

#[cfg(test)]
fn parse_flow_mapping(body: &str) -> BTreeMap<String, String> {
    let mut fields = BTreeMap::new();
    let bytes = body.as_bytes();
    let mut idx = 0usize;
    while idx < bytes.len() {
        while idx < bytes.len() && matches!(bytes[idx], b' ' | b'\t' | b',') {
            idx += 1;
        }
        if idx >= bytes.len() {
            break;
        }
        let Some(rel_colon) = body[idx..].find(':') else {
            break;
        };
        let key = body[idx..idx + rel_colon].trim().to_owned();
        idx += rel_colon + 1;
        while idx < bytes.len() && matches!(bytes[idx], b' ' | b'\t') {
            idx += 1;
        }
        if idx < bytes.len() && bytes[idx] == b'\'' {
            idx += 1;
            let mut val = String::new();
            while idx < bytes.len() {
                if bytes[idx] == b'\'' && idx + 1 < bytes.len() && bytes[idx + 1] == b'\'' {
                    val.push('\'');
                    idx += 2;
                    continue;
                }
                if bytes[idx] == b'\'' {
                    idx += 1;
                    break;
                }
                let ch = body[idx..].chars().next().expect("char");
                val.push(ch);
                idx += ch.len_utf8();
            }
            fields.insert(key, val);
            continue;
        }
        let start = idx;
        while idx < bytes.len() && bytes[idx] != b',' {
            idx += 1;
        }
        fields.insert(key, body[start..idx].trim().to_owned());
    }
    fields
}

#[cfg(test)]
pub fn hba_rules(content: &str) -> Vec<BTreeMap<String, String>> {
    let mut rules = Vec::new();
    for line in content.lines() {
        let stripped = line.trim();
        if !stripped.starts_with("- {") || !stripped.contains('}') {
            continue;
        }
        if let (Some(start), Some(end)) = (stripped.find('{'), stripped.rfind('}')) {
            if start < end {
                rules.push(parse_flow_mapping(&stripped[start + 1..end]));
            }
        }
    }
    rules
}

#[cfg(test)]
fn name_matches(field: &str, name: &str) -> Option<bool> {
    if field == "samerole" {
        return None;
    }
    if field == "all" {
        return Some(true);
    }
    let raw = if field.len() >= 2 && field.starts_with('"') && field.ends_with('"') {
        &field[1..field.len() - 1]
    } else {
        field
    };
    if let Some(after_slash) = raw.strip_prefix('/') {
        let pattern = after_slash.strip_suffix('/').unwrap_or(after_slash);
        return Some(Regex::new(pattern).is_ok_and(|re| re.is_match(name)));
    }
    Some(raw == name)
}

#[cfg(test)]
fn addr_matches(addr: &str, client: &str) -> bool {
    if matches!(addr, "all" | "world" | "0.0.0.0/0") {
        return true;
    }
    if addr == "localhost" {
        return matches!(client, "127.0.0.1" | "::1");
    }
    if let (Ok(ip), Ok(net)) = (client.parse::<IpAddr>(), addr.parse::<IpNet>()) {
        return net.contains(&ip);
    }
    addr == client
}

#[cfg(test)]
pub fn decide_hba(
    content: &str,
    user: &str,
    database: &str,
    members: &BTreeMap<String, BTreeSet<String>>,
    client: &str,
) -> &'static str {
    let mut ordered: Vec<(usize, BTreeMap<String, String>)> =
        hba_rules(content).into_iter().enumerate().collect();
    ordered.sort_by_key(|(idx, rule)| {
        let ord = rule
            .get("order")
            .and_then(|s| s.parse::<i64>().ok())
            .unwrap_or(0);
        (ord, *idx)
    });

    for (_, rule) in ordered {
        let user_field = rule.get("user").map_or("", String::as_str);
        if name_matches(user_field, user) == Some(false) {
            continue;
        }
        let db_field = rule.get("db").map_or("", String::as_str);
        match name_matches(db_field, database) {
            None => {
                if !members.get(user).is_some_and(|set| set.contains(database)) {
                    continue;
                }
            }
            Some(false) => continue,
            Some(true) => {}
        }
        let addr_field = rule.get("addr").map_or("all", String::as_str);
        if !addr_matches(addr_field, client) {
            continue;
        }
        if matches!(
            rule.get("auth").map_or("", String::as_str),
            "reject" | "deny"
        ) {
            return "reject";
        }
        return "allow";
    }
    "no-match"
}

pub fn patch_inventory_file<F>(path: &Path, render: F) -> Result<bool, String>
where
    F: FnOnce(&str) -> Result<Option<String>, String>,
{
    let content = fs::read_to_string(path).map_err(|e| e.to_string())?;
    let Some(updated) = render(&content)? else {
        return Ok(false);
    };
    atomic_write_preserving_mode(path, &updated)?;
    Ok(true)
}

pub fn run_patch_pigsty_hba_cli(args: &[String]) -> Result<(), (i32, String)> {
    if matches!(args.len(), 2 | 3) && args[0] == "--preserve-native-access" {
        let previous = if args.len() == 3 {
            fs::read_to_string(&args[2]).map_err(|e| (1, e.to_string()))?
        } else {
            String::new()
        };
        patch_inventory_file(Path::new(&args[1]), |content| {
            preserve_native_access(content, &previous)
        })
        .map(|_| ())
        .map_err(|e| (1, e))
    } else if args.len() == 1 && !args[0].starts_with("--") {
        patch_inventory_file(Path::new(&args[0]), render_inventory)
            .map(|_| ())
            .map_err(|e| (1, e))
    } else {
        Err((
            2,
            "usage: patch-pigsty-hba <pigsty.yml> or patch-pigsty-hba --preserve-native-access <pigsty.yml> [previous-inventory]".to_owned(),
        ))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const SAMPLE_INVENTORY: &str = "\
all:
  vars:
    pg_libs: 'timescaledb, pg_stat_statements, auto_explain' # extensions
    pg_databases:
      - name: postgres
        extensions:
          - { name: timescaledb, schema: extensions }
          - { name: pgcrypto, schema: extensions }
    pg_users:
      - { name: supabase_etl_admin, password: secret, bypassrls: true, replication: true }
    pg_hba_rules:
      - { user: all, db: postgres, addr: 172.16.0.0/12, auth: pwd, title: 'allow internal access from local docker networks', order: 50 }
      - { user: all, db: all, addr: 127.0.0.1/32, auth: pwd, title: 'local loopback fallback', order: 90 }
";

    #[test]
    fn enforces_samerole_tenant_hba_pairing_and_idempotency() {
        let patched = render_inventory(SAMPLE_INVENTORY)
            .unwrap()
            .expect("must patch");
        assert_eq!(render_inventory(&patched).unwrap(), None);

        let mut members = BTreeMap::new();
        members.insert(
            "authenticator_alpha".to_owned(),
            BTreeSet::from(["supa_alpha".to_owned()]),
        );
        members.insert(
            "role_alpha".to_owned(),
            BTreeSet::from(["supa_alpha".to_owned()]),
        );

        assert_eq!(
            decide_hba(
                &patched,
                "authenticator_alpha",
                "supa_alpha",
                &members,
                "127.0.0.1"
            ),
            "allow"
        );
        assert_eq!(
            decide_hba(
                &patched,
                "authenticator_alpha",
                "supa_bravo",
                &members,
                "127.0.0.1"
            ),
            "reject"
        );
        assert_eq!(
            decide_hba(&patched, "role_alpha", "supa_alpha", &members, "127.0.0.1"),
            "allow"
        );
        assert_eq!(
            decide_hba(&patched, "role_alpha", "supa_bravo", &members, "127.0.0.1"),
            "reject"
        );
        assert_eq!(
            decide_hba(&patched, "postgres", "postgres", &members, "127.0.0.1"),
            "allow"
        );
    }

    #[test]
    fn preserve_native_access_narrows_docker_cidr_disables_etl_bypassrls_and_strips_timescaledb() {
        let updated = preserve_native_access(SAMPLE_INVENTORY, "")
            .unwrap()
            .expect("must update");
        assert!(updated.contains("172.17.0.0/16"));
        assert!(!updated.contains("172.16.0.0/12"));
        assert!(updated.contains("bypassrls: false"));
        assert!(updated.contains("pg_libs: 'pg_stat_statements, auto_explain' # extensions"));
        assert!(!updated.contains("timescaledb"));
        assert!(!updated.contains(AUTHENTICATOR_RULE_MARKER));

        let prev_with_pairing = render_inventory(SAMPLE_INVENTORY).unwrap().unwrap();
        let reapplied = preserve_native_access(SAMPLE_INVENTORY, &prev_with_pairing)
            .unwrap()
            .expect("must update with pairing");
        assert!(reapplied.contains(AUTHENTICATOR_RULE_MARKER));
    }

    #[test]
    fn fails_closed_when_pg_hba_rules_section_is_missing_or_duplicated() {
        assert!(render_inventory("all:\n  vars: {}\n").is_err());
        let dup = "pg_hba_rules:\npg_hba_rules:\n";
        assert!(render_inventory(dup).is_err());
    }
}
