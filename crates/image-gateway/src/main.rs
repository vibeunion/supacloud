#[cfg(all(target_os = "linux", target_env = "musl"))]
#[global_allocator]
static GLOBAL_ALLOCATOR: mimalloc::MiMalloc = mimalloc::MiMalloc;

use std::process::ExitCode;

use supacloud_image_gateway::config::ImgproxyConfig;
use supacloud_image_gateway::server::build_router;
use supacloud_image_gateway::VERSION_BANNER;
use supacloud_runtime_core::{init_tracing, resolve_socket_addr, shutdown_signal};
use tokio::net::TcpListener;

#[tokio::main]
async fn main() -> ExitCode {
    let mut args = std::env::args().skip(1);
    if let Some(arg) = args.next() {
        if arg == "--version" || arg == "-V" {
            println!("{VERSION_BANNER}");
            return ExitCode::SUCCESS;
        }
    }

    init_tracing("supacloud_image=info");

    let config = match ImgproxyConfig::from_env() {
        Ok(cfg) => cfg,
        Err(err) => {
            eprintln!("Invalid image gateway configuration: {err}");
            return ExitCode::FAILURE;
        }
    };

    if !config.pdfium_library_path.is_empty() && !supacloud_image_core::pdf::is_pdfium_compiled() {
        tracing::warn!(
            pdfium_library_path = %config.pdfium_library_path,
            "IMGPROXY_PDFIUM_LIBRARY_PATH is set, but this binary was built without the optional `pdfium` feature; built-in pure-Rust hayro will be used for PDF rendering and the unused variable can be removed from /etc/supabase/image-service.env"
        );
    }

    let router = match build_router(config) {
        Ok(r) => r,
        Err(err) => {
            eprintln!("Failed to initialize image gateway: {err}");
            return ExitCode::FAILURE;
        }
    };

    let addr = match resolve_socket_addr(
        "IMAGE_SERVICE_HOST",
        &["IMAGE_SERVICE_PORT"],
        "127.0.0.1",
        9010,
    ) {
        Ok(addr) => addr,
        Err(err) => {
            eprintln!("Invalid socket address configuration: {err}");
            return ExitCode::FAILURE;
        }
    };
    let listener = match TcpListener::bind(addr).await {
        Ok(l) => l,
        Err(err) => {
            eprintln!("Failed to bind {addr}: {err}");
            return ExitCode::FAILURE;
        }
    };

    tracing::info!(%addr, version = env!("CARGO_PKG_VERSION"), "supacloud-image listening");

    if let Err(err) = axum::serve(listener, router)
        .with_graceful_shutdown(shutdown_signal())
        .await
    {
        eprintln!("supacloud-image server error: {err}");
        return ExitCode::FAILURE;
    }

    ExitCode::SUCCESS
}
