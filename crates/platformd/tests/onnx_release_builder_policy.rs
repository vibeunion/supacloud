//! Guards the ONNX release builder against regressing to a newer glibc floor.
//!
//! The prebuilt ONNX Runtime archive references `__libc_single_threaded`
//! (glibc 2.32), so the ONNX image binaries must be built on glibc >= 2.32 but
//! <= 2.34 to stay inside the Management API asset compatibility baseline.
//! Ubuntu 22.04 (glibc 2.35) emitted `GLIBC_2.35` references and broke release
//! publication; keep the builder pinned to Ubuntu 21.10 (GCC 11 + glibc 2.34).

const ONNX_BUILDER: &str = include_str!("../../../scripts/build_supacloud_image_onnx_container.sh");

#[test]
fn onnx_release_builder_stays_on_glibc_2_34() {
    assert!(ONNX_BUILDER.contains("ubuntu:21.10"));
    assert!(ONNX_BUILDER.contains("old-releases.ubuntu.com/ubuntu impish"));
    assert!(ONNX_BUILDER.contains("Acquire::Check-Valid-Until=false"));
    assert!(ONNX_BUILDER.contains("jammy-updates"));
    assert!(ONNX_BUILDER.contains("libgcc-11-dev-arm64-cross"));
    assert!(!ONNX_BUILDER.contains("ubuntu:22.04"));
    assert!(!ONNX_BUILDER.contains("ubuntu:24.04"));
}
