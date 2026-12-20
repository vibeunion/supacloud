FROM rust:1.100.1-bookworm AS builder

RUN apt-get update && apt-get install -y --no-install-recommends \
      pkg-config protobuf-compiler cmake clang \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /build
COPY crates ./crates
COPY scripts/lib ./scripts/lib
COPY packages/management-api/src/db/task-output-journal.sql \
     packages/management-api/src/db/task-output-governance.sql \
     ./packages/management-api/src/db/

RUN cargo build --manifest-path crates/Cargo.toml --locked --release -p supacloud-platformd \
    && install -D -m 0755 crates/target/release/supacloud-platformd /out/supacloud-edge-gateway

FROM debian:bookworm-slim

RUN apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates curl wget \
    && rm -rf /var/lib/apt/lists/* \
    && mkdir -p /etc/supacloud/pingap /var/lib/supacloud/pingap /var/supacloud/frontends /var/supacloud/application-state

COPY --from=builder /out/supacloud-edge-gateway /usr/local/bin/supacloud-edge-gateway

ENV SUPACLOUD_GATEWAY_ADMIN_ADDR=0.0.0.0:2019 \
    SUPACLOUD_GATEWAY_CONFIG_PATH=/etc/supacloud/pingap/pingap.toml \
    SUPACLOUD_GATEWAY_STATE_DIR=/var/lib/supacloud/pingap \
    SUPACLOUD_FRONTEND_DIR=/var/supacloud/frontends \
    SUPACLOUD_APPLICATION_STATE_DIR=/var/supacloud/application-state

EXPOSE 80 443 2019

ENTRYPOINT ["/usr/local/bin/supacloud-edge-gateway", "-c", "/etc/supacloud/pingap/pingap.toml"]
