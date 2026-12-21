#![forbid(unsafe_code)]

use supacloud_runtime_core::init_tracing;

#[tokio::main]
async fn main() {
    init_tracing("info,supacloud_opsd=debug");
    let raw_args: Vec<String> = std::env::args().skip(1).collect();
    supacloud_opsd::entry::run_opsd_with_args(&raw_args).await;
}
