# Single container for local development.
# docker/self-host stays one process per service and is not built from this file.

ARG GOTRUE_IMAGE=supabase/gotrue:v2.200.0
ARG VLOGS_IMAGE=victoriametrics/victoria-logs:v1.55.0
ARG BUN_VERSION=1.5.0

FROM ${GOTRUE_IMAGE} AS gotrue-src
FROM ${VLOGS_IMAGE} AS vlogs-src

FROM rust:1.101.0-bookworm AS edge-gateway-builder

RUN apt-get update && apt-get install -y --no-install-recommends \
      pkg-config protobuf-compiler cmake clang \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /build
COPY crates ./crates
COPY scripts/lib ./scripts/lib
COPY crates/meta-db/sql/task-output-journal.sql \
     crates/meta-db/sql/task-output-governance.sql \
     ./crates/meta-db/sql/

RUN cargo build --manifest-path crates/Cargo.toml --locked --release -p supacloud-platformd \
    && install -D -m 0755 crates/target/release/supacloud-platformd /out/supacloud-edge-gateway

FROM rust:1.101.0-bookworm AS postrust-builder

RUN apt-get update && apt-get install -y --no-install-recommends \
        ca-certificates \
        curl \
        patch \
    && rm -rf /var/lib/apt/lists/*

COPY scripts/lib/postrust_pin.sh /usr/local/lib/supacloud/postrust_pin.sh
COPY scripts/lib/rust_zig_build.sh /usr/local/bin/lib/rust_zig_build.sh
COPY scripts/build_supacloud_postrust.sh /usr/local/bin/build_supacloud_postrust.sh
COPY docs/patches/postrust-v6.0.0-graphql-type-names.patch /opt/supacloud/patches/postrust-v6.0.0-graphql-type-names.patch

ENV SUPACLOUD_POSTRUST_PIN=/usr/local/lib/supacloud/postrust_pin.sh \
    SUPACLOUD_POSTRUST_PATCH=/opt/supacloud/patches/postrust-v6.0.0-graphql-type-names.patch \
    SUPACLOUD_POSTRUST_SKIP_RUST_INSTALL=1 \
    OUT_DIR=/out

RUN chmod 0755 /usr/local/bin/build_supacloud_postrust.sh \
    && ok=0 \
    && for attempt in 1 2 3 4 5; do \
         if /usr/local/bin/build_supacloud_postrust.sh; then \
           ok=1; \
           break; \
         fi; \
         echo "postrust build attempt ${attempt} failed" >&2; \
         sleep 5; \
       done \
    && test "$ok" = 1

FROM rust:1.101.0-bookworm AS management

RUN apt-get update && apt-get install -y --no-install-recommends \
      pkg-config protobuf-compiler cmake clang \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /build
COPY crates ./crates
RUN cargo build --release --locked --manifest-path crates/Cargo.toml -p supacloud-platformd

RUN mkdir -p /out /opt/supacloud/scripts/lib \
    && cp /build/crates/target/release/supacloud-platformd /out/supacloud-platformd
COPY --chmod=0755 scripts/lib/postgres_major_upgrade_executor.sh /opt/supacloud/scripts/lib/postgres_major_upgrade_executor.sh
COPY --chmod=0755 scripts/lib/postgres_major_upgrade_provider.sh /opt/supacloud/scripts/lib/postgres_major_upgrade_provider.sh
COPY --chmod=0644 scripts/lib/postgres_major_upgrade_evidence.sh /opt/supacloud/scripts/lib/postgres_major_upgrade_evidence.sh
COPY --chmod=0755 scripts/lib/postgres_major_upgrade_docker_provider.sh /opt/supacloud/scripts/lib/postgres_major_upgrade_docker_provider.sh

FROM oven/bun:${BUN_VERSION} AS edge

WORKDIR /app

COPY package.json bun.lock* ./
COPY packages/edge-runtime/package.json ./packages/edge-runtime/

RUN bun pm fetch && bun install --offline --frozen-lockfile

COPY packages/edge-runtime ./packages/edge-runtime

WORKDIR /app/packages/edge-runtime

FROM rust:1.101.0-bookworm AS data-gateway-builder

RUN apt-get update && apt-get install -y --no-install-recommends \
        ca-certificates \
        pkg-config \
        protobuf-compiler \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY crates ./crates

RUN cargo build --release --locked --manifest-path crates/Cargo.toml \
      -p supacloud-data-gateway --bin supacloud-data-gateway

FROM postgres:19-bookworm
ARG TARGETARCH
ARG PGDG_APT_REPOSITORY=https://apt.postgresql.org/pub/repos/apt

RUN set -eux; \
    if [ -f /etc/apt/sources.list.d/pgdg.list ]; then \
      mv /etc/apt/sources.list.d/pgdg.list /etc/apt/sources.list.d/pgdg.list.disabled; \
    fi; \
    apt-get update; \
    apt-get install -y --no-install-recommends curl ca-certificates gnupg lsb-release libssl3; \
    if [ -f /etc/apt/sources.list.d/pgdg.list.disabled ]; then \
      sed -i -E "s#https?://apt\\.postgresql\\.org/pub/repos/apt#${PGDG_APT_REPOSITORY}#" /etc/apt/sources.list.d/pgdg.list.disabled; \
      mv /etc/apt/sources.list.d/pgdg.list.disabled /etc/apt/sources.list.d/pgdg.list; \
    fi; \
    install -d /etc/apt/keyrings; \
    curl -fsSL https://repo.pigsty.io/key \
      | gpg --batch --yes --dearmor -o /etc/apt/keyrings/pigsty.gpg; \
    echo "deb [signed-by=/etc/apt/keyrings/pigsty.gpg] https://repo.pigsty.io/apt/pgsql/$(. /etc/os-release && echo $VERSION_CODENAME) $(. /etc/os-release && echo $VERSION_CODENAME) main" \
      > /etc/apt/sources.list.d/pigsty-pgsql.list; \
    apt-get update; \
    apt-get install -y --no-install-recommends \
      postgresql-19-cron \
      postgresql-19-documentdb \
      postgresql-19-http \
      postgresql-19-pgaudit \
      postgresql-19-pg-durable \
      postgresql-19-pg-jsonschema \
      postgresql-19-pg-net \
      postgresql-19-pgvector \
      postgresql-19-postgis-3 \
      postgresql-19-pgsodium \
      postgresql-19-hypopg \
      postgresql-19-index-advisor \
      postgresql-19-pg-stat-kcache \
      postgresql-19-pg-plan-filter \
      postgresql-19-pgmq \
      postgresql-19-plpgsql-check \
      postgresql-19-pgtap \
      postgresql-19-supautils \
      postgresql-19-vault \
      postgresql-19-wal2json \
      postgresql-19-wrappers; \
    rm -rf /var/lib/apt/lists/*

COPY docker/self-host/postgres/verify-extensions.sh /usr/local/bin/verify-postgres-extensions
RUN gosu postgres bash /usr/local/bin/verify-postgres-extensions

COPY docker/self-host/postgres/initdb /docker-entrypoint-initdb.d
COPY docker/self-host/postgres/pgsodium_getkey /usr/share/postgresql/19/extension/pgsodium_getkey
COPY docker/self-host/postgres/vault_getkey /usr/share/postgresql/19/extension/vault_getkey
RUN chmod 0755 \
    /usr/share/postgresql/19/extension/pgsodium_getkey \
    /usr/share/postgresql/19/extension/vault_getkey

COPY --from=gotrue-src /usr/local/bin/auth /usr/local/bin/auth
COPY --from=gotrue-src /usr/local/etc/auth /usr/local/etc/auth
COPY --from=vlogs-src /victoria-logs-prod /usr/local/bin/victoria-logs-prod
COPY --from=edge-gateway-builder /out/supacloud-edge-gateway /usr/local/bin/supacloud-edge-gateway
COPY --from=postrust-builder /out/postrust /usr/local/bin/postrust
COPY --from=edge /usr/local/bin/bun /usr/local/bin/bun
COPY --from=management /out/supacloud-platformd /usr/local/bin/supacloud-platformd
RUN ln -sf /usr/local/bin/supacloud-platformd /usr/local/bin/supacloud
COPY --from=management /opt/supacloud/scripts /opt/supacloud/scripts
COPY --from=edge /app /opt/supacloud/edge-app
COPY --from=data-gateway-builder /app/crates/target/release/supacloud-data-gateway /usr/local/bin/supacloud-data-gateway
COPY --chmod=0755 docker/dev/entrypoint.sh /usr/local/bin/supacloud-dev-entrypoint

RUN set -eux; \
    if ! getent group bun >/dev/null; then \
      if getent group 1000 >/dev/null; then groupadd --system bun; else groupadd --gid 1000 bun; fi; \
    fi; \
    if ! id bun >/dev/null 2>&1; then \
      if getent passwd 1000 >/dev/null; then useradd --system --gid bun --create-home --home-dir /home/bun bun; \
      else useradd --uid 1000 --gid bun --create-home --home-dir /home/bun bun; fi; \
    fi; \
    mkdir -p \
      /etc/supabase/tenants \
      /etc/supabase/pgredis-tenants \
      /etc/supacloud/pingap \
      /opt/supacloud/functions \
      /var/lib/supacloud/pingap \
      /var/lib/supacloud/log-collector \
      /victoria-logs-data \
      /data \
      /config; \
    chown bun:bun /etc/supabase/pgredis-tenants; \
    chmod 0755 /usr/local/bin/auth /usr/local/bin/postrust /usr/local/bin/victoria-logs-prod /usr/local/bin/supacloud-edge-gateway /usr/local/bin/supacloud-data-gateway /usr/local/bin/bun

ENV GOTRUE_DB_MIGRATIONS_PATH=/usr/local/etc/auth/migrations \
    PGRST_SERVER_HOST=0.0.0.0 \
    NODE_ENV=development

EXPOSE 80 443 5432 9090 9005
ENTRYPOINT ["/usr/local/bin/supacloud-dev-entrypoint"]
