//! Atomic Grafana `[server]` `/grafana/` subpath INI rewriter & snapshot rollback.
//!
//! Exact 1:1 Rust port of `packages/management-api/src/grafana-subpath.ts`.

use regex::Regex;
use std::collections::BTreeSet;
use std::fs::{self, OpenOptions};
use std::io::Write;
#[cfg(unix)]
use std::os::unix::fs::{MetadataExt, OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::sync::LazyLock;
use uuid::Uuid;

static SECTION_HEADER_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^\s*\[[^\]]+\]\s*(?:[;#].*)?$").expect("section regex"));
static SERVER_SECTION_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)^\s*\[server\]\s*(?:[;#].*)?$").expect("server regex"));
static ROOT_URL_SETTING_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)^\s*root_url\s*=.*$").expect("root_url regex"));
static GRAFANA_ROOT_URL_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)=\s*\S*/grafana/\s*$").expect("grafana root_url regex"));
static SERVE_FROM_SUB_PATH_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)^\s*serve_from_sub_path\s*=.*$").expect("serve_from_sub_path regex")
});

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GrafanaConfigSnapshot {
    pub path: PathBuf,
    pub content: Vec<u8>,
    pub mode: u32,
    pub uid: u32,
    pub gid: u32,
}

fn setting_insertion_index(section_lines: &[String]) -> usize {
    let mut idx = section_lines.len();
    while idx > 0 && section_lines[idx - 1].trim().is_empty() {
        idx -= 1;
    }
    idx
}

fn set_server_setting<F>(
    section_lines: &[String],
    pattern: &Regex,
    render: F,
    setting_name: &str,
) -> Result<Vec<String>, String>
where
    F: Fn(Option<&str>) -> String,
{
    let matches: Vec<usize> = section_lines
        .iter()
        .enumerate()
        .filter_map(|(i, line)| pattern.is_match(line).then_some(i))
        .collect();
    if matches.len() > 1 {
        return Err(format!(
            "Grafana [server] contains duplicate {setting_name} settings"
        ));
    }
    let mut updated = section_lines.to_vec();
    if matches.is_empty() {
        let insert_at = setting_insertion_index(&updated);
        updated.insert(insert_at, render(None));
        return Ok(updated);
    }
    let pos = matches[0];
    let replacement = render(Some(&updated[pos]));
    updated[pos] = replacement;
    Ok(updated)
}

pub fn render_grafana_subpath_config(source: &str) -> Result<String, String> {
    let newline = if source.contains("\r\n") {
        "\r\n"
    } else {
        "\n"
    };
    let trailing_newline = source.ends_with('\n');
    let mut lines: Vec<String> = source
        .split('\n')
        .map(|l| l.strip_suffix('\r').unwrap_or(l).to_owned())
        .collect();
    if trailing_newline {
        lines.pop();
    }

    let server_start = lines
        .iter()
        .position(|line| SERVER_SECTION_RE.is_match(line))
        .ok_or_else(|| "Grafana config does not contain a [server] section".to_owned())?;
    let server_end = lines
        .iter()
        .enumerate()
        .skip(server_start + 1)
        .find_map(|(idx, line)| SECTION_HEADER_RE.is_match(line).then_some(idx))
        .unwrap_or(lines.len());

    let mut server_lines = lines[server_start + 1..server_end].to_vec();
    server_lines = set_server_setting(
        &server_lines,
        &ROOT_URL_SETTING_RE,
        |current| match current {
            Some(existing) if GRAFANA_ROOT_URL_RE.is_match(existing) => existing.to_owned(),
            _ => "root_url = /grafana/".to_owned(),
        },
        "root_url",
    )?;
    server_lines = set_server_setting(
        &server_lines,
        &SERVE_FROM_SUB_PATH_RE,
        |_| "serve_from_sub_path = true".to_owned(),
        "serve_from_sub_path",
    )?;

    let mut out = Vec::with_capacity(lines.len() + 2);
    out.extend_from_slice(&lines[..=server_start]);
    out.extend(server_lines);
    out.extend_from_slice(&lines[server_end..]);
    let rendered = out.join(newline);
    Ok(if trailing_newline {
        format!("{rendered}{newline}")
    } else {
        rendered
    })
}

fn capture_single_snapshot(path: &Path) -> Result<Option<GrafanaConfigSnapshot>, String> {
    let meta = match fs::symlink_metadata(path) {
        Ok(m) => m,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(e.to_string()),
    };
    #[cfg(unix)]
    {
        if !meta.file_type().is_file() || meta.nlink() != 1 {
            return Err(format!(
                "Grafana config must be a direct regular file: {}",
                path.display()
            ));
        }
    }
    #[cfg(not(unix))]
    {
        if !meta.is_file() {
            return Err(format!(
                "Grafana config must be a direct regular file: {}",
                path.display()
            ));
        }
    }
    let content = fs::read(path).map_err(|e| e.to_string())?;
    #[cfg(unix)]
    let (mode, uid, gid) = (meta.mode() & 0o777, meta.uid(), meta.gid());
    #[cfg(not(unix))]
    let (mode, uid, gid) = (0o640, 0, 0);
    Ok(Some(GrafanaConfigSnapshot {
        path: path.to_path_buf(),
        content,
        mode,
        uid,
        gid,
    }))
}

pub fn capture_grafana_config_snapshots(
    paths: &[PathBuf],
) -> Result<Vec<GrafanaConfigSnapshot>, String> {
    let mut seen = BTreeSet::new();
    let mut out = Vec::new();
    for path in paths {
        if !seen.insert(path.clone()) {
            continue;
        }
        if let Some(snap) = capture_single_snapshot(path)? {
            out.push(snap);
        }
    }
    Ok(out)
}

fn replace_grafana_config(snapshot: &GrafanaConfigSnapshot, bytes: &[u8]) -> Result<(), String> {
    let temp_path = PathBuf::from(format!(
        "{}.tmp-{}-{}",
        snapshot.path.display(),
        std::process::id(),
        Uuid::new_v4()
    ));
    let res = (|| -> Result<(), String> {
        let mut opts = OpenOptions::new();
        opts.write(true).create_new(true);
        #[cfg(unix)]
        opts.mode(snapshot.mode);
        let mut f = opts.open(&temp_path).map_err(|e| e.to_string())?;
        f.write_all(bytes).map_err(|e| e.to_string())?;
        f.sync_all().map_err(|e| e.to_string())?;
        drop(f);
        #[cfg(unix)]
        {
            // Preserve ownership when running as root; ignore EPERM for unprivileged unit tests
            // where uid/gid already match the current user.
            let c_path = std::ffi::CString::new(temp_path.to_string_lossy().as_bytes())
                .map_err(|e| e.to_string())?;
            let current_uid = unsafe_free_geteuid();
            if current_uid == 0 && (snapshot.uid != 0 || snapshot.gid != 0) {
                let _ = chown_via_cmd(&temp_path, snapshot.uid, snapshot.gid);
            }
            let _ = c_path;
            fs::set_permissions(&temp_path, fs::Permissions::from_mode(snapshot.mode))
                .map_err(|e| e.to_string())?;
        }
        fs::rename(&temp_path, &snapshot.path).map_err(|e| e.to_string())
    })();
    let _ = fs::remove_file(&temp_path);
    res
}

#[cfg(unix)]
fn unsafe_free_geteuid() -> u32 {
    std::fs::metadata("/proc/self")
        .map(|m| m.uid())
        .unwrap_or(1000)
}

#[cfg(unix)]
fn chown_via_cmd(path: &Path, uid: u32, gid: u32) -> Result<(), String> {
    let status = std::process::Command::new("chown")
        .args([format!("{uid}:{gid}"), path.display().to_string()])
        .status()
        .map_err(|e| e.to_string())?;
    if !status.success() {
        return Err("chown failed".to_owned());
    }
    Ok(())
}

pub fn apply_grafana_subpath_config(snapshots: &[GrafanaConfigSnapshot]) -> Result<bool, String> {
    let mut changed = false;
    for snap in snapshots {
        let current = String::from_utf8(snap.content.clone())
            .map_err(|_| "Grafana config is not valid UTF-8".to_owned())?;
        let rendered = render_grafana_subpath_config(&current)?;
        if rendered == current {
            continue;
        }
        replace_grafana_config(snap, rendered.as_bytes())?;
        changed = true;
    }
    Ok(changed)
}

pub fn restore_grafana_config(snapshot: &GrafanaConfigSnapshot) -> Result<(), String> {
    replace_grafana_config(snapshot, &snapshot.content)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rewrites_grafana_server_section_preserving_custom_subpath_and_newlines() {
        let ini = "[paths]\ndata = /var/lib/grafana\n\n[server]\nhttp_port = 3000\n\n[security]\nadmin_user = admin\n";
        let rendered = render_grafana_subpath_config(ini).unwrap();
        assert!(rendered.contains(
            "[server]\nhttp_port = 3000\nroot_url = /grafana/\nserve_from_sub_path = true\n\n[security]"
        ));

        // Preserves existing custom domain ending with /grafana/
        let custom =
            "[server]\nroot_url = https://ops.example.com/grafana/\nserve_from_sub_path = false\n";
        let rendered_custom = render_grafana_subpath_config(custom).unwrap();
        assert!(rendered_custom.contains("root_url = https://ops.example.com/grafana/"));
        assert!(rendered_custom.contains("serve_from_sub_path = true"));

        // Rejects duplicate root_url
        let dup = "[server]\nroot_url = /a/\nroot_url = /b/\n";
        assert!(render_grafana_subpath_config(dup).is_err());
    }

    #[test]
    fn captures_applies_and_restores_snapshots_atomically() {
        let tmp = tempfile::tempdir().unwrap();
        let cfg_path = tmp.path().join("grafana.ini");
        let original = "[server]\nhttp_port = 3000\n";
        fs::write(&cfg_path, original).unwrap();

        let snaps = capture_grafana_config_snapshots(std::slice::from_ref(&cfg_path)).unwrap();
        assert_eq!(snaps.len(), 1);
        assert!(apply_grafana_subpath_config(&snaps).unwrap());
        let updated = fs::read_to_string(&cfg_path).unwrap();
        assert!(updated.contains("root_url = /grafana/"));

        restore_grafana_config(&snaps[0]).unwrap();
        assert_eq!(fs::read_to_string(&cfg_path).unwrap(), original);
    }
}
