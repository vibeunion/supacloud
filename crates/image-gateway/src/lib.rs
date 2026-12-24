pub mod animation;
pub mod cache;
pub mod config;
pub mod detections;
pub mod dssim;
pub mod engine;
pub mod error;
pub mod hdr;
pub mod imgproxy;
pub mod info_meta;
pub mod legacy_query;
pub mod media;
pub mod metadata;
pub mod metrics;
pub mod parser;
pub mod server;
pub mod types;
pub mod watermark;

#[cfg(feature = "candle")]
pub const VERSION_BANNER: &str = concat!(
    "supacloud-image ",
    env!("CARGO_PKG_VERSION"),
    " (rust+candle)"
);

#[cfg(not(feature = "candle"))]
pub const VERSION_BANNER: &str = concat!("supacloud-image ", env!("CARGO_PKG_VERSION"), " (rust)");
