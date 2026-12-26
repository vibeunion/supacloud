//! Guards customer-facing Linux release binaries against reintroducing a host
//! glibc dependency. All release binaries—including the pure-Rust Candle image
//! gateway variant—are statically linked with musl so they run on glibc < 2.28
//! and musl-only hosts without a bundled runtime.

const RELEASE_WORKFLOW: &str = include_str!("../../../.github/workflows/release-please.yml");
const RUST_OPS_WORKFLOW: &str = include_str!("../../../.github/workflows/rust-ops-release.yml");
const RUST_ZIG_BUILD: &str = include_str!("../../../scripts/lib/rust_zig_build.sh");
const EDGE_GATEWAY_BUILD: &str = include_str!("../../../scripts/build_supacloud_edge_gateway.sh");
const GLIBC_BASELINE: &str = include_str!("../../../scripts/check_glibc_baseline.sh");
const RELEASE_MANIFEST: &str = include_str!("../../ops-tooling/src/release_manifest.rs");

#[test]
fn management_release_binaries_are_static_musl() {
    assert!(RELEASE_WORKFLOW.contains("Build release binaries (static musl via cargo-zigbuild)"));
    assert!(RELEASE_WORKFLOW.contains("SUPACLOUD_IMAGE_TARGET=x86_64-unknown-linux-musl"));
    assert!(RELEASE_WORKFLOW.contains("SUPACLOUD_IMAGE_TARGET=aarch64-unknown-linux-musl"));
    assert!(RELEASE_WORKFLOW.contains("bash scripts/build_supacloud_image.sh --all"));
    assert!(RELEASE_WORKFLOW.contains("supacloud-image-candle-linux-amd64"));
    assert!(RELEASE_WORKFLOW.contains("supacloud-image-candle-linux-arm64"));
    assert!(
        RELEASE_WORKFLOW.contains("SUPACLOUD_REALTIME_GATEWAY_TARGET=x86_64-unknown-linux-musl")
    );
    assert!(
        RELEASE_WORKFLOW.contains("SUPACLOUD_REALTIME_GATEWAY_TARGET=aarch64-unknown-linux-musl")
    );
    assert!(RELEASE_WORKFLOW.contains("SUPACLOUD_RUST_OPS_TARGET=x86_64-unknown-linux-musl"));
    assert!(RELEASE_WORKFLOW.contains("SUPACLOUD_RUST_OPS_TARGET=aarch64-unknown-linux-musl"));
    assert!(
        RELEASE_WORKFLOW.contains("EDGE_GATEWAY_BUILD_TARGETS=linux-amd64-musl,linux-arm64-musl")
    );
    assert!(RELEASE_WORKFLOW.contains("--require-static --max-glibc 2.28 dist"));
    assert!(!RELEASE_WORKFLOW.contains("build_supacloud_image_onnx_container.sh"));
    assert!(!RELEASE_WORKFLOW.contains("--skip-pattern '*onnx*'"));
}

#[test]
fn rust_ops_release_binaries_are_static_musl() {
    assert!(RUST_OPS_WORKFLOW.contains("SUPACLOUD_RUST_OPS_TARGET=x86_64-unknown-linux-musl"));
    assert!(RUST_OPS_WORKFLOW.contains("SUPACLOUD_RUST_OPS_TARGET=aarch64-unknown-linux-musl"));
    assert!(RUST_OPS_WORKFLOW.contains("--require-static --max-glibc 2.28"));
}

#[test]
fn build_helpers_support_musl_and_enforce_static_outputs() {
    assert!(RUST_ZIG_BUILD.contains("*-unknown-linux-musl"));
    assert!(RUST_ZIG_BUILD.contains("\"$zig_target\" == *-unknown-linux-gnu"));
    assert!(EDGE_GATEWAY_BUILD.contains("linux-amd64-musl"));
    assert!(EDGE_GATEWAY_BUILD.contains("linux-arm64-musl"));
    assert!(GLIBC_BASELINE.contains("--require-static"));
    assert!(GLIBC_BASELINE.contains("--require-static requires a static musl binary"));
}

#[test]
fn management_release_allowlist_is_sorted() {
    let block = RELEASE_MANIFEST
        .split("const MANAGEMENT_API_ASSETS: &[&str] = &[")
        .nth(1)
        .expect("MANAGEMENT_API_ASSETS block")
        .split("];")
        .next()
        .expect("allowlist end");
    let entries: Vec<&str> = block
        .lines()
        .filter_map(|line| line.trim().strip_prefix('"')?.strip_suffix("\","))
        .collect();
    assert!(!entries.is_empty());
    let mut sorted = entries.clone();
    sorted.sort_unstable();
    assert_eq!(entries, sorted);
}
