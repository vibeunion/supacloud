//! Shared platformd process helpers.

use std::path::Path;

pub fn ensure_default_ssl_cert_file() {
    if std::env::var_os("SSL_CERT_FILE").is_some() {
        return;
    }
    for candidate in [
        "/etc/ssl/certs/ca-certificates.crt",
        "/etc/pki/tls/certs/ca-bundle.crt",
        "/etc/ssl/cert.pem",
    ] {
        if Path::new(candidate).is_file() {
            std::env::set_var("SSL_CERT_FILE", candidate);
            break;
        }
    }
}

#[cfg(any(
    feature = "role-api",
    feature = "role-ops-tooling",
    feature = "role-dataplane"
))]
pub fn exit_on_err(res: Result<(), String>) {
    if let Err(err) = res {
        eprintln!("{err}");
        std::process::exit(1);
    }
}

#[cfg(any(
    feature = "role-api",
    feature = "role-ops-tooling",
    feature = "role-opsd"
))]
pub fn exit_on_coded_err(res: Result<(), (i32, String)>) {
    if let Err((code, err)) = res {
        eprintln!("{err}");
        std::process::exit(code);
    }
}

pub fn unsupported_role(personality: &str, role: &str) -> ! {
    eprintln!(
        "personality '{personality}' is not available in this build: enable Cargo feature '{role}'"
    );
    std::process::exit(3);
}

#[cfg(feature = "role-api")]
fn strip_legacy_role_flags_with_warnings(args: &[String]) -> (Vec<String>, Vec<String>) {
    let mut cleaned = Vec::with_capacity(args.len());
    let mut warnings = Vec::new();
    let mut idx = 0;
    while idx < args.len() {
        let cur = args[idx].as_str();
        if cur == "--server" || cur.starts_with("--role=") {
            warnings.push(format!(
                "[deprecated] supacloud-platformd: legacy CLI flag '{cur}' is deprecated and ignored; select runtime personality via subcommand."
            ));
            idx += 1;
            continue;
        }
        if cur == "--role" {
            let skipped = if idx + 1 < args.len() {
                format!("--role {}", args[idx + 1])
            } else {
                "--role".to_owned()
            };
            warnings.push(format!(
                "[deprecated] supacloud-platformd: legacy CLI flag '{skipped}' is deprecated and ignored; select runtime personality via subcommand."
            ));
            idx += if idx + 1 < args.len() { 2 } else { 1 };
            continue;
        }
        cleaned.push(args[idx].clone());
        idx += 1;
    }
    (cleaned, warnings)
}

#[cfg(feature = "role-api")]
pub fn strip_legacy_role_flags(args: &[String]) -> Vec<String> {
    let (cleaned, warnings) = strip_legacy_role_flags_with_warnings(args);
    for warning in warnings {
        eprintln!("{warning}");
    }
    cleaned
}

#[cfg(feature = "role-dataplane")]
pub fn run_geoip_cli(args: &[String]) -> Result<(), String> {
    use base64::Engine;
    match args.first().map(String::as_str).unwrap_or("") {
        "lookup" => {
            let (Some(mmdb_file), Some(ip)) = (args.get(1), args.get(2)) else {
                return Err("usage: supacloud-platformd geoip lookup <mmdb_file> <ip>".to_owned());
            };
            let bytes = std::fs::read(mmdb_file).map_err(|e| e.to_string())?;
            let reader = supacloud_data_gateway::data_kernels::MmdbBinaryReader::from_bytes(bytes)?;
            let record = reader.lookup(ip)?;
            let out = serde_json::json!({
                "metadata": reader.metadata,
                "record": record,
            });
            println!("{}", serde_json::to_string(&out).unwrap());
            Ok(())
        }
        "build-synthetic" => {
            let (Some(spec_json), Some(out_mmdb)) = (args.get(1), args.get(2)) else {
                return Err(
                    "usage: supacloud-platformd geoip build-synthetic <entries.json> <out.mmdb>"
                        .to_owned(),
                );
            };
            let raw = std::fs::read_to_string(spec_json).map_err(|e| e.to_string())?;
            let entries: Vec<supacloud_data_gateway::data_kernels::SyntheticMmdbEntry> =
                serde_json::from_str(&raw).map_err(|e| e.to_string())?;
            let bytes = supacloud_data_gateway::data_kernels::build_synthetic_mmdb(&entries)?;
            if out_mmdb == "-" {
                println!(
                    "{}",
                    base64::engine::general_purpose::STANDARD.encode(&bytes)
                );
            } else {
                std::fs::write(out_mmdb, bytes).map_err(|e| e.to_string())?;
            }
            Ok(())
        }
        other => Err(format!(
            "usage: supacloud-platformd geoip <lookup|build-synthetic> (got '{other}')"
        )),
    }
}

#[cfg(all(test, feature = "role-api"))]
mod tests {
    use super::strip_legacy_role_flags_with_warnings;

    #[test]
    fn strip_legacy_role_flags_reports_warnings_and_preserves_other_args() {
        let args: Vec<String> = [
            "--server",
            "--listen",
            "127.0.0.1:9000",
            "--role=api",
            "--role",
            "dataplane",
            "--config",
            "/etc/supacloud.toml",
            "--role",
        ]
        .into_iter()
        .map(str::to_owned)
        .collect();

        let (cleaned, warnings) = strip_legacy_role_flags_with_warnings(&args);
        assert_eq!(
            cleaned,
            vec![
                "--listen",
                "127.0.0.1:9000",
                "--config",
                "/etc/supacloud.toml"
            ]
        );
        assert_eq!(warnings.len(), 4);
        assert!(warnings[0].contains("--server"));
        assert!(warnings[1].contains("--role=api"));
        assert!(warnings[2].contains("--role dataplane"));
        assert!(warnings[3].contains("--role"));
    }
}
