#![forbid(unsafe_code)]

#[tokio::main]
async fn main() {
    supacloud_worker_supervisor::run_worker_supervisor_from_env().await;
}
