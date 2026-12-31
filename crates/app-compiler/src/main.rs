#![forbid(unsafe_code)]

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let code = supacloud_app_compiler::run_app_compiler_cli(&args);
    if code != 0 {
        std::process::exit(code);
    }
}
