FROM rust:1.101.0-bookworm AS builder

RUN apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates \
      pkg-config \
      protobuf-compiler \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY crates ./crates

FROM builder AS mqtt-builder
RUN cargo build --release --locked --manifest-path crates/Cargo.toml \
      -p supacloud-data-gateway --features mqtt-ingress --bin supacloud-mqtt-ingress

FROM builder AS realtime-builder
RUN cargo build --release --locked --manifest-path crates/Cargo.toml \
      -p supacloud-realtime-gateway --bin supacloud-realtime-gateway

FROM builder AS gateway-builder
RUN cargo build --release --locked --manifest-path crates/Cargo.toml \
      -p supacloud-data-gateway --bin supacloud-data-gateway

FROM debian:bookworm-slim AS runtime

RUN apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates \
      curl \
    && rm -rf /var/lib/apt/lists/* \
    && groupadd --gid 1000 bun \
    && useradd --uid 1000 --gid bun --create-home --home-dir /home/bun bun \
    && mkdir -p /etc/supabase/pgredis-tenants \
    && chown bun:bun /etc/supabase/pgredis-tenants

FROM runtime AS mqtt-ingress
COPY --from=mqtt-builder --chmod=0755 /app/crates/target/release/supacloud-mqtt-ingress /usr/local/bin/supacloud-mqtt-ingress
USER bun
CMD ["/usr/local/bin/supacloud-mqtt-ingress"]

FROM runtime AS realtime-gateway
COPY --from=realtime-builder --chmod=0755 /app/crates/target/release/supacloud-realtime-gateway /usr/local/bin/supacloud-realtime-gateway
USER bun
EXPOSE 4000
CMD ["/usr/local/bin/supacloud-realtime-gateway"]

FROM runtime AS gateway
COPY --from=gateway-builder --chmod=0755 /app/crates/target/release/supacloud-data-gateway /usr/local/bin/supacloud-data-gateway

ENV DATA_GATEWAY_BIND_HOST=0.0.0.0 \
    DATA_GATEWAY_PORT=9112 \
    PGREDIS_RUNTIME_TENANTS_DIR=/etc/supabase/pgredis-tenants

USER bun
EXPOSE 9112

CMD ["/usr/local/bin/supacloud-data-gateway"]
