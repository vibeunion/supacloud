#![forbid(unsafe_code)]

#[tokio::main]
async fn main() {
    supacloud_runtime_core::init_tracing("info,supacloud_edge_supervisor=debug");
    let args: Vec<String> = std::env::args().skip(1).collect();
    let code = supacloud_edge_supervisor::run_edge_supervisor_cli(&args).await;
    if code != 0 {
        std::process::exit(code);
    }
}
