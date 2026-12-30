FROM postgres:19-bookworm
ARG TARGETARCH
ARG PGDG_APT_REPOSITORY=https://apt.postgresql.org/pub/repos/apt

RUN set -eux; \
    if [ -f /etc/apt/sources.list.d/pgdg.list ]; then \
      mv /etc/apt/sources.list.d/pgdg.list /etc/apt/sources.list.d/pgdg.list.disabled; \
    fi; \
    apt-get update; \
    apt-get install -y --no-install-recommends curl ca-certificates gnupg lsb-release; \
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
      postgresql-19-partman \
      postgresql-19-pgmq \
      postgresql-19-plpgsql-check \
      postgresql-19-pgtap \
      postgresql-19-supautils \
      postgresql-19-vault \
      postgresql-19-wal2json \
      postgresql-19-wrappers; \
    rm -rf /var/lib/apt/lists/*

COPY verify-extensions.sh /usr/local/bin/verify-postgres-extensions
RUN gosu postgres bash /usr/local/bin/verify-postgres-extensions

COPY initdb /docker-entrypoint-initdb.d
COPY pgsodium_getkey /usr/share/postgresql/19/extension/pgsodium_getkey
COPY vault_getkey /usr/share/postgresql/19/extension/vault_getkey
RUN chmod 0755 \
    /usr/share/postgresql/19/extension/pgsodium_getkey \
    /usr/share/postgresql/19/extension/vault_getkey
