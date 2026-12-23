#![forbid(unsafe_code)]

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let rt = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .expect("failed to initialize Tokio runtime");
    let code = rt.block_on(supacloud_standalone::run_standalone_cli(&args));
    if code != 0 {
        std::process::exit(code);
    }
}
