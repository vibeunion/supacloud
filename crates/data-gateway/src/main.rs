#![forbid(unsafe_code)]

#[tokio::main]
async fn main() {
    supacloud_data_gateway::run_data_gateway_from_env().await;
}
