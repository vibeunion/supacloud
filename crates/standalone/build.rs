use std::env;
use std::fs;
use std::path::PathBuf;

fn main() {
    println!("cargo:rerun-if-env-changed=SUPACLOUD_EMBED_RUNTIME_BUNDLE");
    let out_dir = PathBuf::from(env::var("OUT_DIR").expect("OUT_DIR is set by Cargo"));
    let target_file = out_dir.join("embedded_runtime.scr1");

    if let Ok(bundle_path) = env::var("SUPACLOUD_EMBED_RUNTIME_BUNDLE") {
        let trimmed = bundle_path.trim();
        if !trimmed.is_empty() {
            println!("cargo:rerun-if-changed={trimmed}");
            let bytes = fs::read(trimmed).unwrap_or_else(|e| {
                panic!("failed to read SUPACLOUD_EMBED_RUNTIME_BUNDLE at '{trimmed}': {e}")
            });
            fs::write(&target_file, bytes).expect("failed to stage embedded_runtime.scr1");
            return;
        }
    }

    fs::write(&target_file, b"").expect("failed to write empty embedded_runtime.scr1");
}
