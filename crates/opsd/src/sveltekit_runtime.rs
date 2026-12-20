//! Native Rust SvelteKit SSR Runtime Preparation & Hardened Systemd Unit Renderer.
//!
//! Replaces legacy `packages/management-api/src/services/frontend-runtime.ts`.

use serde::{Deserialize, Serialize};
use std::fs;
#[cfg(unix)]
use std::os::unix::fs::symlink;
use std::path::{Component, Path, PathBuf};

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SvelteKitSystemdUnitInput {
    pub service_name: String,
    pub runtime_user: String,
    pub description: String,
    pub build_dir: String,
    pub env_file: String,
    pub port: u16,
}

pub fn assert_systemd_value<'a>(value: &'a str, label: &str) -> Result<&'a str, String> {
    if value.is_empty() || value.contains(['\r', '\n']) {
        return Err(format!("{label} contains unsupported systemd characters"));
    }
    Ok(value)
}

fn require_regular_file(path: &Path, message: &str) -> Result<(), String> {
    if fs::metadata(path).is_ok_and(|m| m.is_file()) {
        Ok(())
    } else {
        Err(message.to_owned())
    }
}

fn require_directory(path: &Path, message: &str) -> Result<(), String> {
    if fs::metadata(path).is_ok_and(|m| m.is_dir()) {
        Ok(())
    } else {
        Err(message.to_owned())
    }
}

fn normalize_absolute(path: &Path) -> Result<PathBuf, String> {
    let joined = if path.is_absolute() {
        path.to_path_buf()
    } else {
        std::env::current_dir()
            .map_err(|e| e.to_string())?
            .join(path)
    };
    let mut out = PathBuf::new();
    for comp in joined.components() {
        match comp {
            Component::RootDir => out.push("/"),
            Component::CurDir => {}
            Component::ParentDir => {
                out.pop();
            }
            Component::Normal(s) => out.push(s),
            Component::Prefix(p) => out.push(p.as_os_str()),
        }
    }
    Ok(out)
}

fn relative_path_between(from_dir: &Path, to_path: &Path) -> Result<PathBuf, String> {
    let from_abs = normalize_absolute(from_dir)?;
    let to_abs = normalize_absolute(to_path)?;
    let from_comps: Vec<_> = from_abs.components().collect();
    let to_comps: Vec<_> = to_abs.components().collect();
    let common = from_comps
        .iter()
        .zip(to_comps.iter())
        .take_while(|(a, b)| a == b)
        .count();
    let mut rel = PathBuf::new();
    for _ in common..from_comps.len() {
        rel.push("..");
    }
    for comp in &to_comps[common..] {
        rel.push(comp.as_os_str());
    }
    if rel.as_os_str().is_empty() {
        rel.push(".");
    }
    Ok(rel)
}

pub fn prepare_sveltekit_runtime(source_dir: &Path, build_dir: &Path) -> Result<(), String> {
    let entrypoint = build_dir.join("index.js");
    let package_json = source_dir.join("package.json");
    let source_modules = source_dir.join("node_modules");
    let runtime_modules = build_dir.join("node_modules");

    require_regular_file(
        &entrypoint,
        "SvelteKit SSR requires @sveltejs/adapter-node output at build/index.js; use framework=sveltekit-static for adapter-static output",
    )?;
    require_regular_file(
        &package_json,
        "SvelteKit SSR requires the project package.json",
    )?;
    require_directory(
        &source_modules,
        "SvelteKit SSR production dependencies are missing; keep install_command enabled",
    )?;

    fs::copy(&package_json, build_dir.join("package.json")).map_err(|e| e.to_string())?;
    if let Ok(meta) = fs::symlink_metadata(&runtime_modules) {
        if meta.file_type().is_symlink() || meta.is_file() {
            fs::remove_file(&runtime_modules).map_err(|e| e.to_string())?;
        } else {
            fs::remove_dir_all(&runtime_modules).map_err(|e| e.to_string())?;
        }
    }
    let rel_target = relative_path_between(build_dir, &source_modules)?;
    #[cfg(unix)]
    symlink(&rel_target, &runtime_modules).map_err(|e| e.to_string())?;
    #[cfg(not(unix))]
    let _ = rel_target;
    Ok(())
}

pub fn render_sveltekit_systemd_unit(input: &SvelteKitSystemdUnitInput) -> Result<String, String> {
    let service_name = assert_systemd_value(&input.service_name, "Service name")?;
    let runtime_user = assert_systemd_value(&input.runtime_user, "Runtime user")?;
    let description = assert_systemd_value(&input.description, "Description")?;
    let build_dir = assert_systemd_value(&input.build_dir, "Build directory")?;
    let env_file = assert_systemd_value(&input.env_file, "Environment file")?;
    let entrypoint = Path::new(build_dir).join("index.js");

    Ok(format!(
        "\
[Unit]
Description=SupaCloud Frontend SSR: {description}
After=network.target

[Service]
Type=simple
User={runtime_user}
Group={runtime_user}
WorkingDirectory={build_dir}
NoNewPrivileges=true
PrivateTmp=true
ProtectHome=true
ProtectSystem=full
LockPersonality=true
RestrictSUIDSGID=true
RestrictRealtime=true
CapabilityBoundingSet=
AmbientCapabilities=
Environment=\"PORT={port}\"
Environment=\"NODE_ENV=production\"
Environment=\"PROTOCOL_HEADER=x-forwarded-proto\"
Environment=\"HOST_HEADER=x-forwarded-host\"
Environment=\"PORT_HEADER=x-forwarded-port\"
EnvironmentFile={env_file}
ExecStart=/usr/bin/env node {entrypoint}
Restart=always
RestartSec=5
LimitNOFILE=65536
SyslogIdentifier={service_name}

[Install]
WantedBy=multi-user.target
",
        port = input.port,
        entrypoint = entrypoint.display()
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn prepares_sveltekit_runtime_and_renders_hardened_systemd_unit() {
        let tmp = tempfile::tempdir().unwrap();
        let src = tmp.path().join("source");
        let bld = tmp.path().join("build");
        fs::create_dir_all(src.join("node_modules/pkg")).unwrap();
        fs::create_dir_all(&bld).unwrap();
        fs::write(src.join("package.json"), "{\"type\":\"module\"}\n").unwrap();
        fs::write(bld.join("index.js"), "console.log('ssr');\n").unwrap();

        prepare_sveltekit_runtime(&src, &bld).unwrap();
        assert!(bld.join("package.json").is_file());
        #[cfg(unix)]
        {
            let link = fs::read_link(bld.join("node_modules")).unwrap();
            assert_eq!(link, PathBuf::from("../source/node_modules"));
        }

        let unit = render_sveltekit_systemd_unit(&SvelteKitSystemdUnitInput {
            service_name: "supacloud-frontend-demo-web".to_owned(),
            runtime_user: "supacloud-demo".to_owned(),
            description: "Demo App (demo/web)".to_owned(),
            build_dir: "/var/supacloud/frontends/demo/web/build".to_owned(),
            env_file: "/var/supacloud/frontends/demo/web/.env".to_owned(),
            port: 31234,
        })
        .unwrap();
        assert!(unit.contains(
            "ExecStart=/usr/bin/env node /var/supacloud/frontends/demo/web/build/index.js"
        ));
        assert!(unit.contains("Environment=\"PROTOCOL_HEADER=x-forwarded-proto\""));
        assert!(assert_systemd_value("bad\nline", "Description").is_err());
    }
}
