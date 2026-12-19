FROM rust:1.100.1-bookworm AS builder

RUN apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates \
      pkg-config \
      protobuf-compiler \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY crates ./crates

RUN cargo build --release --locked --manifest-path crates/Cargo.toml \
      -p supacloud-data-gateway --bin supacloud-data-gateway

FROM debian:bookworm-slim

RUN apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates \
      curl \
    && rm -rf /var/lib/apt/lists/* \
    && groupadd --gid 1000 bun \
    && useradd --uid 1000 --gid bun --create-home --home-dir /home/bun bun \
    && mkdir -p /etc/supabase/pgredis-tenants \
    && chown bun:bun /etc/supabase/pgredis-tenants

COPY --from=builder --chmod=0755 /app/crates/target/release/supacloud-data-gateway /usr/local/bin/supacloud-data-gateway

ENV DATA_GATEWAY_BIND_HOST=0.0.0.0 \
    DATA_GATEWAY_PORT=9112 \
    PGREDIS_RUNTIME_TENANTS_DIR=/etc/supabase/pgredis-tenants

USER bun
EXPOSE 9112

CMD ["/usr/local/bin/supacloud-data-gateway"]
