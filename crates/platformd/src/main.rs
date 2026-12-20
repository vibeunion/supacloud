#![forbid(unsafe_code)]

mod linux_acceptance;
mod offline_bundle;

use std::path::Path;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum DaemonPersonality {
    Opsd,
    DataGateway,
    WorkerSupervisor,
    JitGateway,
    EdgeGateway,
    BuildOfflineBundle,
    LinuxDeliveryAcceptance,
}

fn detect_personality(
    argv0: &str,
    first_arg: Option<&str>,
) -> Result<(DaemonPersonality, bool), String> {
    if matches!(first_arg, Some("build-offline-bundle")) {
        return Ok((DaemonPersonality::BuildOfflineBundle, true));
    }
    if matches!(first_arg, Some("linux-delivery-acceptance")) {
        return Ok((DaemonPersonality::LinuxDeliveryAcceptance, true));
    }

    let bin_name = Path::new(argv0)
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or(argv0);

    match bin_name {
        "supacloud-opsd" | "opsd" => return Ok((DaemonPersonality::Opsd, false)),
        "supacloud-data-gateway" | "data-gateway" => {
            return Ok((DaemonPersonality::DataGateway, false))
        }
        "supacloud-worker-supervisor" | "worker-supervisor" => {
            return Ok((DaemonPersonality::WorkerSupervisor, false))
        }
        "supacloud-jit-gateway" | "jit-gateway" => {
            return Ok((DaemonPersonality::JitGateway, false))
        }
        "linux-delivery-acceptance" => {
            return Ok((DaemonPersonality::LinuxDeliveryAcceptance, false))
        }
        name if name == "edge-gateway"
            || name == "supacloud-pingap"
            || name.starts_with("supacloud-edge-gateway") =>
        {
            return Ok((DaemonPersonality::EdgeGateway, false))
        }
        _ => {}
    }

    match first_arg.unwrap_or("") {
        "opsd" | "supacloud-opsd" => Ok((DaemonPersonality::Opsd, true)),
        "data-gateway" | "supacloud-data-gateway" => Ok((DaemonPersonality::DataGateway, true)),
        "worker-supervisor" | "supacloud-worker-supervisor" => {
            Ok((DaemonPersonality::WorkerSupervisor, true))
        }
        "jit-gateway" | "supacloud-jit-gateway" => Ok((DaemonPersonality::JitGateway, true)),
        "edge-gateway" | "supacloud-edge-gateway" | "pingap" => {
            Ok((DaemonPersonality::EdgeGateway, true))
        }
        other => Err(format!(
            "Usage: supacloud-platformd <opsd|data-gateway|worker-supervisor|jit-gateway|edge-gateway|build-offline-bundle|linux-delivery-acceptance> [args...] (got '{other}')"
        )),
    }
}

fn ensure_default_ssl_cert_file() {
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

fn main() {
    ensure_default_ssl_cert_file();
    let args: Vec<String> = std::env::args().collect();
    let argv0 = args
        .first()
        .map(String::as_str)
        .unwrap_or("supacloud-platformd");
    let first_arg = args.get(1).map(String::as_str);

    let (personality, consumed_subcommand) = match detect_personality(argv0, first_arg) {
        Ok(p) => p,
        Err(msg) => {
            eprintln!("{msg}");
            std::process::exit(2);
        }
    };

    if personality == DaemonPersonality::EdgeGateway {
        let mut edge_args = Vec::with_capacity(args.len());
        edge_args.push("supacloud-edge-gateway".to_owned());
        let skip = if consumed_subcommand { 2 } else { 1 };
        edge_args.extend(args.into_iter().skip(skip));
        if let Err(err) = supacloud_pingap_edge::run_edge_gateway_from_iter(edge_args) {
            eprintln!("{err}");
            std::process::exit(1);
        }
        return;
    }

    let forwarded_args: Vec<String> = if consumed_subcommand {
        args.into_iter().skip(2).collect()
    } else {
        args.into_iter().skip(1).collect()
    };

    if personality == DaemonPersonality::BuildOfflineBundle {
        if let Err(err) = offline_bundle::run_build_offline_bundle_cli(&forwarded_args) {
            eprintln!("{err}");
            std::process::exit(1);
        }
        return;
    }

    let rt = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .expect("failed to initialize Tokio runtime");

    rt.block_on(async move {
        match personality {
            DaemonPersonality::Opsd => {
                supacloud_runtime_core::init_tracing("info,supacloud_opsd=debug");
                supacloud_opsd::entry::run_opsd_with_args(&forwarded_args).await;
            }
            DaemonPersonality::DataGateway => {
                supacloud_data_gateway::run_data_gateway_from_env().await;
            }
            DaemonPersonality::WorkerSupervisor => {
                supacloud_worker_supervisor::run_worker_supervisor_from_env().await;
            }
            DaemonPersonality::JitGateway => {
                supacloud_jit_gateway::run_jit_gateway_from_env().await;
            }
            DaemonPersonality::LinuxDeliveryAcceptance => {
                if let Err(err) =
                    linux_acceptance::run_linux_delivery_acceptance_cli(&forwarded_args).await
                {
                    eprintln!("{err}");
                    std::process::exit(1);
                }
            }
            DaemonPersonality::EdgeGateway | DaemonPersonality::BuildOfflineBundle => {
                unreachable!()
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolves_personality_from_symlink_argv0_or_subcommand() {
        assert_eq!(
            detect_personality("/usr/local/bin/supacloud-data-gateway", None).unwrap(),
            (DaemonPersonality::DataGateway, false)
        );
        assert_eq!(
            detect_personality("/usr/local/bin/supacloud-edge-gateway", Some("-t")).unwrap(),
            (DaemonPersonality::EdgeGateway, false)
        );
        assert_eq!(
            detect_personality(
                "/usr/local/bin/supacloud-edge-gateway",
                Some("linux-delivery-acceptance")
            )
            .unwrap(),
            (DaemonPersonality::LinuxDeliveryAcceptance, true)
        );
        assert_eq!(
            detect_personality("supacloud-platformd", Some("build-offline-bundle")).unwrap(),
            (DaemonPersonality::BuildOfflineBundle, true)
        );
        assert_eq!(
            detect_personality("/tmp/acceptance/linux-delivery-acceptance", None).unwrap(),
            (DaemonPersonality::LinuxDeliveryAcceptance, false)
        );
        assert!(detect_personality("supacloud-platformd", Some("unknown")).is_err());
    }
}
