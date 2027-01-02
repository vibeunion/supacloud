ARG RUST_IMAGE=rust:1.100.1-bookworm
ARG DEBIAN_IMAGE=debian:bookworm-slim
FROM ${RUST_IMAGE} AS builder

ARG INSTALL_DOCKER_PROVIDER=false

RUN apt-get update && apt-get install -y --no-install-recommends \
      pkg-config protobuf-compiler cmake clang \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /build
COPY crates ./crates
RUN cargo build --manifest-path crates/Cargo.toml --locked --release -p supacloud-platformd

FROM ${DEBIAN_IMAGE}

ARG INSTALL_DOCKER_PROVIDER=false

RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl python3 \
    && if [ "$INSTALL_DOCKER_PROVIDER" = "true" ]; then \
         install -m 0755 -d /etc/apt/keyrings \
         && curl -fsSL https://download.docker.com/linux/debian/gpg -o /etc/apt/keyrings/docker.asc \
         && echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/debian $(. /etc/os-release && echo "$VERSION_CODENAME") stable" > /etc/apt/sources.list.d/docker.list \
         && apt-get update \
         && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends docker-ce-cli docker-compose-plugin; \
       fi \
    && rm -rf /var/lib/apt/lists/*

RUN mkdir -p /etc/supabase/pgredis-tenants /opt/supacloud

COPY --from=builder /build/crates/target/release/supacloud-platformd /usr/local/bin/supacloud-platformd
RUN ln -sf /usr/local/bin/supacloud-platformd /usr/local/bin/supacloud \
    && ln -sf /usr/local/bin/supacloud-platformd /usr/local/bin/supacloud-opsd \
    && ln -sf /usr/local/bin/supacloud-platformd /usr/local/bin/supacloud-worker-supervisor

COPY --chmod=0755 scripts/lib/postgres_major_upgrade_executor.sh /opt/supacloud/scripts/lib/postgres_major_upgrade_executor.sh
COPY --chmod=0755 scripts/lib/postgres_major_upgrade_provider.sh /opt/supacloud/scripts/lib/postgres_major_upgrade_provider.sh
COPY --chmod=0644 scripts/lib/postgres_major_upgrade_evidence.sh /opt/supacloud/scripts/lib/postgres_major_upgrade_evidence.sh
COPY --chmod=0755 scripts/lib/postgres_major_upgrade_docker_provider.sh /opt/supacloud/scripts/lib/postgres_major_upgrade_docker_provider.sh
COPY --chmod=0755 docker/self-host/management-api-entrypoint.sh /usr/local/bin/supacloud-management-entrypoint

WORKDIR /opt/supacloud

EXPOSE 9090

ENV PORT=9090
ENV NODE_ENV=production

ENTRYPOINT ["/usr/local/bin/supacloud-management-entrypoint"]
