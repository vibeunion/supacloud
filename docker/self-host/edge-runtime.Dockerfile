FROM rust:1.100.1-bookworm AS builder

RUN apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates \
      pkg-config \
      protobuf-compiler \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY crates ./crates

RUN cargo build --release --locked --manifest-path crates/Cargo.toml \
      -p supacloud-edge-supervisor --bin supacloud-edge-supervisor

FROM debian:bookworm-slim

RUN apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates \
      curl \
    && rm -rf /var/lib/apt/lists/* \
    && groupadd --gid 1000 supacloud \
    && useradd --uid 1000 --gid supacloud --create-home --home-dir /home/supacloud supacloud \
    && mkdir -p /data/functions /etc/supabase/tenants \
    && chown -R supacloud:supacloud /data/functions /etc/supabase/tenants

COPY --from=builder --chmod=0755 /app/crates/target/release/supacloud-edge-supervisor /usr/local/bin/supacloud-edge-supervisor

ENV EDGE_RUNTIME_HOST=0.0.0.0 \
    EDGE_RUNTIME_PORT=9005 \
    SUPACLOUD_FUNCTIONS_DIR=/data/functions \
    TENANTS_DIR=/etc/supabase/tenants

USER supacloud
EXPOSE 9005

CMD ["/usr/local/bin/supacloud-edge-supervisor"]
