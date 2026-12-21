#![forbid(unsafe_code)]

#[tokio::main]
async fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let code = supacloud_lite_server::run_lite_server_cli(&args).await;
    if code != 0 {
        std::process::exit(code);
    }
}
