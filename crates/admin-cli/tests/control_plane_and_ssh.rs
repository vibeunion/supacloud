use supacloud_admin_cli::control_plane::{
    encode_path_segment, extract_global_flags, render_admin_completion,
};
use supacloud_admin_cli::ssh_transport::{
    build_openssh_command_args, redact_sensitive_text, sanitize_remote_arg,
    validate_ssh_fingerprint,
};
use supacloud_admin_cli::stores::AdminHostEntry;

fn sample_host(hostname: &str, fingerprint: &str) -> AdminHostEntry {
    AdminHostEntry {
        alias: "prod".to_owned(),
        hostname: hostname.to_owned(),
        port: 2222,
        user: "ops".to_owned(),
        ssh_host_fingerprint: fingerprint.to_owned(),
        identity_file: Some("/home/ops/.ssh/id_ed25519".to_owned()),
    }
}

#[test]
fn global_flags_and_path_encoding_work_deterministically() {
    let raw = vec![
        "--env".to_owned(),
        "staging".to_owned(),
        "--host".to_owned(),
        "prod".to_owned(),
        "--ref".to_owned(),
        "proj_1".to_owned(),
        "--json".to_owned(),
        "backups".to_owned(),
        "list".to_owned(),
    ];
    let (flags, rest) = extract_global_flags(&raw);
    assert_eq!(flags.env.as_deref(), Some("staging"));
    assert_eq!(flags.host_alias.as_deref(), Some("prod"));
    assert_eq!(flags.project_ref.as_deref(), Some("proj_1"));
    assert!(flags.json);
    assert_eq!(rest, vec!["backups".to_owned(), "list".to_owned()]);

    assert_eq!(encode_path_segment("proj/a b?c"), "proj%2Fa%20b%3Fc");
    assert!(render_admin_completion("bash")
        .unwrap()
        .contains("supacloud-admin"));
    assert!(render_admin_completion("zsh")
        .unwrap()
        .contains("supacloud-admin"));
    assert!(render_admin_completion("invalid-shell").is_err());
}

#[test]
fn ssh_transport_validates_fingerprints_quotes_args_and_redacts_secrets() {
    let valid_fp = "SHA256:47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU";
    assert!(validate_ssh_fingerprint(valid_fp).is_ok());
    assert!(validate_ssh_fingerprint("MD5:aa:bb").is_err());
    assert!(validate_ssh_fingerprint("SHA256:short").is_err());

    assert_eq!(
        sanitize_remote_arg("hello'world").unwrap(),
        "'hello'\"'\"'world'"
    );
    assert!(sanitize_remote_arg("").is_err());
    assert!(sanitize_remote_arg("bad\narg").is_err());

    let host = sample_host("10.0.0.12", valid_fp);
    let args = build_openssh_command_args(
        &host,
        Some(std::path::Path::new("/tmp/known_hosts")),
        &[
            "systemctl".to_owned(),
            "status".to_owned(),
            "supacloud".to_owned(),
        ],
    )
    .unwrap();
    assert!(args.contains(&"BatchMode=yes".to_owned()));
    assert!(args.contains(&"StrictHostKeyChecking=yes".to_owned()));
    assert!(args.contains(&"--".to_owned()));
    assert!(args.contains(&"ops@10.0.0.12".to_owned()));

    let redacted = redact_sensitive_text(
        "DATABASE_URL=postgres://admin:secret@db/main Authorization: Bearer tok123456 ok",
    );
    assert!(!redacted.contains("secret"));
    assert!(!redacted.contains("tok123456"));
}
