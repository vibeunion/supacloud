//! Top-level multicall CLI compatibility flags independent of argv[0].

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TopLevelAction {
    Version,
    SystemdUnitHelperSha256,
    PostrustLauncherSha256,
    ControlPlaneUpgradePreflight,
}

pub fn parse_top_level_action(args: &[String]) -> Option<TopLevelAction> {
    if args.len() != 2 {
        return None;
    }
    match args[1].as_str() {
        "--version" => Some(TopLevelAction::Version),
        "--systemd-unit-helper-sha256" => Some(TopLevelAction::SystemdUnitHelperSha256),
        "--postrust-launcher-sha256" => Some(TopLevelAction::PostrustLauncherSha256),
        "--control-plane-upgrade-preflight" => Some(TopLevelAction::ControlPlaneUpgradePreflight),
        _ => None,
    }
}

#[cfg(feature = "role-ops-tooling")]
pub fn handle_top_level_action(action: TopLevelAction) -> Option<i32> {
    match action {
        TopLevelAction::Version => {
            println!("SupaCloud Version: {}", env!("CARGO_PKG_VERSION"));
            Some(0)
        }
        TopLevelAction::SystemdUnitHelperSha256 => {
            println!(
                "SupaCloud systemd-unit helper SHA-256: {}",
                supacloud_ops_tooling::host_install_upgrade::systemd_unit_broker_sha256()
            );
            Some(0)
        }
        TopLevelAction::PostrustLauncherSha256 => {
            println!(
                "SupaCloud Postrust launcher SHA-256: {}",
                supacloud_ops_tooling::host_install_upgrade::postrust_launcher_sha256()
            );
            Some(0)
        }
        TopLevelAction::ControlPlaneUpgradePreflight => {
            let rt = match tokio::runtime::Builder::new_multi_thread()
                .enable_all()
                .build()
            {
                Ok(rt) => rt,
                Err(error) => {
                    eprintln!("failed to initialize Tokio runtime: {error}");
                    return Some(1);
                }
            };
            Some(rt.block_on(async {
                match supacloud_ops_tooling::host_install_upgrade::run_upgrade_cli(&[
                    "--control-plane-upgrade-preflight".to_owned(),
                ])
                .await
                {
                    Ok(()) => 0,
                    Err(error) => {
                        eprintln!("{error}");
                        1
                    }
                }
            }))
        }
    }
}

#[cfg(not(feature = "role-ops-tooling"))]
pub fn handle_top_level_action(action: TopLevelAction) -> Option<i32> {
    match action {
        TopLevelAction::Version => {
            println!("SupaCloud Version: {}", env!("CARGO_PKG_VERSION"));
            Some(0)
        }
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_only_exact_top_level_flags() {
        let args = |value: &str| vec!["/tmp/runner".to_owned(), value.to_owned()];
        assert_eq!(
            parse_top_level_action(&args("--version")),
            Some(TopLevelAction::Version)
        );
        assert_eq!(
            parse_top_level_action(&args("--systemd-unit-helper-sha256")),
            Some(TopLevelAction::SystemdUnitHelperSha256)
        );
        assert_eq!(
            parse_top_level_action(&args("--postrust-launcher-sha256")),
            Some(TopLevelAction::PostrustLauncherSha256)
        );
        assert_eq!(
            parse_top_level_action(&args("--control-plane-upgrade-preflight")),
            Some(TopLevelAction::ControlPlaneUpgradePreflight)
        );
        assert_eq!(parse_top_level_action(&args("upgrade")), None);
        assert_eq!(
            parse_top_level_action(&[
                "/tmp/runner".to_owned(),
                "--version".to_owned(),
                "extra".to_owned()
            ]),
            None
        );
    }
}
