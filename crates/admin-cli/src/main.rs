#![forbid(unsafe_code)]

#[tokio::main]
async fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let code = supacloud_admin_cli::run_admin_cli(&args).await;
    if code != 0 {
        std::process::exit(code);
    }
}
