use std::env;
use std::path::Path;
use std::process::Command;

fn main() {
    println!("cargo:rerun-if-changed=build.rs");
    if env::var_os("CARGO_FEATURE_ONNX").is_some()
        && env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("macos")
    {
        if let Ok(output) = Command::new("clang")
            .arg("--print-file-name=libclang_rt.osx.a")
            .output()
        {
            if output.status.success() {
                let path = String::from_utf8_lossy(&output.stdout).trim().to_string();
                if !path.is_empty() && Path::new(&path).is_file() {
                    println!("cargo:rustc-link-arg-bins={path}");
                    println!("cargo:rustc-link-arg-tests={path}");
                }
            }
        }
    }
}
