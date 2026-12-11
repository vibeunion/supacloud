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

FROM rust:1.100.1-bookworm AS postrust-builder

RUN apt-get update && apt-get install -y --no-install-recommends \
        ca-certificates \
        curl \
        patch \
    && rm -rf /var/lib/apt/lists/*

COPY scripts/lib/postrust_pin.sh /usr/local/lib/supacloud/postrust_pin.sh
COPY scripts/build_supacloud_postrust.sh /usr/local/bin/build_supacloud_postrust.sh
COPY docs/patches/postrust-v3.5.0-null-rpc-plus-query.patch /opt/supacloud/patches/postrust-v3.5.0-null-rpc-plus-query.patch

ENV SUPACLOUD_POSTRUST_PIN=/usr/local/lib/supacloud/postrust_pin.sh \
    SUPACLOUD_POSTRUST_PATCH=/opt/supacloud/patches/postrust-v3.5.0-null-rpc-plus-query.patch \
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
COPY --chmod=0644 scripts/lib/postgres_major_upgrade_evidence.sh /opt/supacloud/scripts/lib/postgres_major_upgrade_evidence.sh
COPY --chmod=0755 scripts/lib/postgres_major_upgrade_docker_provider.sh /opt/supacloud/scripts/lib/postgres_major_upgrade_docker_provider.sh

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
