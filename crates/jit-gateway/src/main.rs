#![forbid(unsafe_code)]

#[tokio::main]
async fn main() {
    supacloud_jit_gateway::run_jit_gateway_from_env().await;
}
