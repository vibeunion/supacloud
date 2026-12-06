# Single container for local development.
# docker/self-host stays one process per service and is not built from this file.

ARG GOTRUE_IMAGE=supabase/gotrue:v2.199.0
ARG VLOGS_IMAGE=victoriametrics/victoria-logs:v1.55.0
ARG BUN_VERSION=1.4.5

FROM ${GOTRUE_IMAGE} AS gotrue-src
FROM ${VLOGS_IMAGE} AS vlogs-src

FROM caddy:2.11.9-builder@sha256:cda07fe9d82728c7ac44d844306d435e98131423dc7b114f05a8a8ecfff94707 AS caddy-builder

ARG GOPROXY=https://proxy.golang.org,direct
ENV GOTOOLCHAIN=go1.27.1

RUN set -eux; \
    ok=0; \
    for attempt in 1 2 3 4 5; do \
      if go version \
        && GOBIN=/usr/bin go install github.com/caddyserver/xcaddy/cmd/xcaddy@v0.4.7 \
        && xcaddy build v2.11.9 \
            --with github.com/mholt/caddy-ratelimit@5625512f24f6f59d6f64fb3aafe5eecff0b286db \
            --with github.com/caddyserver/cache-handler@07d7af2130699eb840e1f4ed49ef817da4201c2e \
            --with github.com/darkweak/storages/simplefs/caddy@81250fe6fc63358ff9f12faa72b01f36e48ed60c \
            --with github.com/darkweak/storages/badger/caddy@v0.0.23 \
            --output /usr/bin/caddy; then \
        ok=1; \
        break; \
      fi; \
      echo "caddy build attempt ${attempt} failed" >&2; \
      sleep 5; \
    done; \
    test "$ok" = 1

FROM rust:1.100.0-bookworm AS postrust-builder

RUN apt-get update && apt-get install -y --no-install-recommends \
        ca-certificates \
        curl \
        patch \
    && rm -rf /var/lib/apt/lists/*

COPY scripts/lib/postrust_pin.sh /usr/local/lib/supacloud/postrust_pin.sh
COPY scripts/build_supacloud_postrust.sh /usr/local/bin/build_supacloud_postrust.sh
COPY docs/patches/postrust-v3.4.0-null-rpc-args.patch /opt/supacloud/patches/postrust-v3.4.0-null-rpc-args.patch

ENV SUPACLOUD_POSTRUST_PIN=/usr/local/lib/supacloud/postrust_pin.sh \
    SUPACLOUD_POSTRUST_PATCH=/opt/supacloud/patches/postrust-v3.4.0-null-rpc-args.patch \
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

FROM rust:bookworm AS durable-builder
ARG TARGETARCH
RUN set -eux; mkdir -p /out; \
    if [ "$TARGETARCH" = arm64 ]; then \
      apt-get update; \
      apt-get install -y --no-install-recommends ca-certificates curl gnupg git pkg-config libssl-dev libclang-dev clang; \
      curl -fsSL https://www.postgresql.org/media/keys/ACCC4CF8.asc \
        | gpg --batch --yes --dearmor -o /usr/share/keyrings/postgresql.gpg; \
      echo "deb [signed-by=/usr/share/keyrings/postgresql.gpg] https://apt.postgresql.org/pub/repos/apt bookworm-pgdg main" \
        > /etc/apt/sources.list.d/pgdg.list; \
      apt-get update; \
      apt-get install -y --no-install-recommends postgresql-18 postgresql-server-dev-18; \
      cargo install --locked cargo-pgrx --version 0.16.1; \
      git init /src; \
      git -C /src fetch --depth 1 https://github.com/microsoft/pg_durable.git 5bbbe46216f9cf1a20a4a14fd16eb9a5b8723656; \
      git -C /src checkout --detach FETCH_HEAD; \
      test "$(git -C /src rev-parse HEAD)" = 5bbbe46216f9cf1a20a4a14fd16eb9a5b8723656; \
      make -C /src package PG_CONFIG=/usr/lib/postgresql/18/bin/pg_config; \
      make -C /src install PG_CONFIG=/usr/lib/postgresql/18/bin/pg_config DESTDIR=/out; \
    fi

FROM oven/bun:${BUN_VERSION} AS management

WORKDIR /app

COPY package.json bun.lock* ./
COPY packages/management-api/package.json ./packages/management-api/
COPY packages/delivery/package.json ./packages/delivery/
COPY packages/db/package.json ./packages/db/
COPY packages/contracts/package.json ./packages/contracts/

RUN bun pm fetch && bun install --offline --frozen-lockfile

RUN mkdir -p /etc/supabase/pgredis-tenants \
    && chown bun:bun /etc/supabase/pgredis-tenants

COPY packages/management-api ./packages/management-api
COPY packages/delivery ./packages/delivery
COPY packages/db ./packages/db
COPY packages/contracts ./packages/contracts
COPY scripts/copy-dual-declarations.mjs /app/scripts/copy-dual-declarations.mjs
COPY --chmod=0755 scripts/lib/postgres_major_upgrade_executor.sh /opt/supacloud/scripts/lib/postgres_major_upgrade_executor.sh
COPY --chmod=0755 scripts/lib/postgres_major_upgrade_provider.sh /opt/supacloud/scripts/lib/postgres_major_upgrade_provider.sh

WORKDIR /app/packages/management-api

RUN cd /app/packages/contracts && bun install --frozen-lockfile && bun run build
RUN cd /app/packages/db && bun install --frozen-lockfile && bun run build
# The dev container runs this package from source. `bun run build` also runs prebuild and the web console.
RUN bun install --frozen-lockfile

FROM oven/bun:${BUN_VERSION} AS edge

WORKDIR /app

COPY package.json bun.lock* ./
COPY packages/edge-runtime/package.json ./packages/edge-runtime/

RUN bun pm fetch && bun install --offline --frozen-lockfile

COPY packages/edge-runtime ./packages/edge-runtime

WORKDIR /app/packages/edge-runtime

FROM oven/bun:${BUN_VERSION} AS pgredis

WORKDIR /app/packages/pgredis-runtime

COPY packages/pgredis-runtime/package.json packages/pgredis-runtime/bun.lock ./
RUN bun pm fetch && bun install --offline --frozen-lockfile

COPY packages/pgredis-runtime ./

FROM postgres:18-bookworm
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
    curl -fsSL https://documentdb.io/documentdb-archive-keyring.gpg \
      | gpg --batch --yes --dearmor -o /usr/share/keyrings/documentdb-archive-keyring.gpg; \
    echo "deb [signed-by=/usr/share/keyrings/documentdb-archive-keyring.gpg] https://documentdb.io/deb stable deb12" \
      > /etc/apt/sources.list.d/documentdb.list; \
    apt-get update; \
    apt-get install -y --no-install-recommends \
      postgresql-18-cron \
      postgresql-18-documentdb \
      postgresql-18-http \
      postgresql-18-pgaudit \
      postgresql-18-pg-jsonschema \
      postgresql-18-pg-net \
      postgresql-18-pgvector \
      postgresql-18-postgis-3 \
      postgresql-18-pgsodium \
      postgresql-18-hypopg \
      postgresql-18-index-advisor \
      postgresql-18-pg-stat-kcache \
      postgresql-18-pg-plan-filter \
      postgresql-18-pgmq \
      postgresql-18-plpgsql-check \
      postgresql-18-pgtap \
      postgresql-18-supautils \
      postgresql-18-vault \
      postgresql-18-wal2json \
      postgresql-18-wrappers; \
    rm -rf /var/lib/apt/lists/*

COPY --from=durable-builder /out/ /

RUN set -eux; \
    if [ "$TARGETARCH" = amd64 ]; then \
      curl --http1.1 -fsSL --retry 5 --retry-all-errors --retry-delay 2 --connect-timeout 15 --max-time 300 \
        https://github.com/microsoft/pg_durable/releases/download/v0.2.8/pg-durable-postgresql-18_0.2.8-1_amd64.deb \
        -o /tmp/pg_durable.deb; \
      echo '090028f59b003613b150e61ccd5cdbebe70e69e65361913ad29b1f0b6af9e2bb  /tmp/pg_durable.deb' | sha256sum -c -; \
      apt-get install -y --no-install-recommends /tmp/pg_durable.deb; \
    fi; \
    rm -rf /var/lib/apt/lists/* /tmp/pg_durable.deb

COPY docker/self-host/postgres/verify-extensions.sh /usr/local/bin/verify-postgres-extensions
RUN gosu postgres bash /usr/local/bin/verify-postgres-extensions

COPY docker/self-host/postgres/initdb /docker-entrypoint-initdb.d
COPY docker/self-host/postgres/pgsodium_getkey /usr/share/postgresql/18/extension/pgsodium_getkey
COPY docker/self-host/postgres/vault_getkey /usr/share/postgresql/18/extension/vault_getkey
RUN chmod 0755 \
    /usr/share/postgresql/18/extension/pgsodium_getkey \
    /usr/share/postgresql/18/extension/vault_getkey

COPY --from=gotrue-src /usr/local/bin/auth /usr/local/bin/auth
COPY --from=gotrue-src /usr/local/etc/auth /usr/local/etc/auth
COPY --from=vlogs-src /victoria-logs-prod /usr/local/bin/victoria-logs-prod
COPY --from=caddy-builder /usr/bin/caddy /usr/bin/caddy
COPY --from=postrust-builder /out/postrust /usr/local/bin/postrust
COPY --from=management /usr/local/bin/bun /usr/local/bin/bun
COPY --from=management /app /opt/supacloud/app
COPY --from=management /opt/supacloud/scripts /opt/supacloud/scripts
COPY --from=edge /app /opt/supacloud/edge-app
COPY --from=pgredis /app/packages/pgredis-runtime /opt/supacloud/pgredis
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
      /etc/caddy \
      /etc/supabase/tenants \
      /etc/supabase/pgredis-tenants \
      /etc/supacloud/caddy \
      /opt/supacloud/functions \
      /tmp/supacloud-caddy \
      /var/lib/supacloud/log-collector \
      /victoria-logs-data \
      /data \
      /config; \
    chown bun:bun /etc/supabase/pgredis-tenants; \
    chmod 0755 /usr/local/bin/auth /usr/local/bin/postrust /usr/local/bin/victoria-logs-prod /usr/bin/caddy /usr/local/bin/bun

ENV GOTRUE_DB_MIGRATIONS_PATH=/usr/local/etc/auth/migrations \
    PGRST_SERVER_HOST=0.0.0.0 \
    NODE_ENV=development

EXPOSE 80 443 5432 9090 9005
ENTRYPOINT ["/usr/local/bin/supacloud-dev-entrypoint"]
