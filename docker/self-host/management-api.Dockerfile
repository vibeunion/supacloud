ARG BUN_VERSION=1.4.5
FROM oven/bun:${BUN_VERSION}

ARG INSTALL_DOCKER_PROVIDER=false

WORKDIR /app

# Opt-in tooling for the PostgreSQL major-upgrade Docker provider. The default
# image is unchanged; docker-compose.major-upgrade.yml sets this build argument.
RUN if [ "$INSTALL_DOCKER_PROVIDER" = "true" ]; then \
      apt-get update \
      && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends ca-certificates curl python3 \
      && install -m 0755 -d /etc/apt/keyrings \
      && curl -fsSL https://download.docker.com/linux/debian/gpg -o /etc/apt/keyrings/docker.asc \
      && echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/debian $(. /etc/os-release && echo "$VERSION_CODENAME") stable" > /etc/apt/sources.list.d/docker.list \
      && apt-get update \
      && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends docker-ce-cli docker-compose-plugin \
      && rm -rf /var/lib/apt/lists/*; \
    fi

COPY package.json bun.lock* ./
COPY packages/management-api/package.json ./packages/management-api/package.json
COPY packages/delivery/package.json ./packages/delivery/package.json
COPY packages/db/package.json ./packages/db/package.json
COPY packages/contracts/package.json ./packages/contracts/package.json
COPY packages/web-console/package.json ./packages/web-console/package.json

RUN bun pm fetch && bun install --offline --frozen-lockfile

RUN mkdir -p /etc/supabase/pgredis-tenants \
    && chown bun:bun /etc/supabase/pgredis-tenants

COPY packages/management-api ./packages/management-api
COPY packages/delivery ./packages/delivery
COPY packages/db ./packages/db
COPY packages/contracts ./packages/contracts
COPY packages/supacloud-js ./packages/supacloud-js
COPY packages/worker/scripts/roles.ts packages/worker/scripts/scheduler.ts packages/worker/scripts/control.ts ./packages/worker/scripts/
COPY packages/web-console ./packages/web-console
COPY scripts/copy-dual-declarations.mjs ./scripts/copy-dual-declarations.mjs
COPY --chmod=0755 scripts/lib/postgres_major_upgrade_executor.sh /opt/supacloud/scripts/lib/postgres_major_upgrade_executor.sh
COPY --chmod=0755 scripts/lib/postgres_major_upgrade_provider.sh /opt/supacloud/scripts/lib/postgres_major_upgrade_provider.sh
COPY --chmod=0644 scripts/lib/postgres_major_upgrade_evidence.sh /opt/supacloud/scripts/lib/postgres_major_upgrade_evidence.sh
COPY --chmod=0755 scripts/lib/postgres_major_upgrade_docker_provider.sh /opt/supacloud/scripts/lib/postgres_major_upgrade_docker_provider.sh
COPY --chmod=0755 docker/self-host/management-api-entrypoint.sh /usr/local/bin/supacloud-management-entrypoint

RUN cd /app/packages/contracts && bun install --frozen-lockfile && bun run build
RUN cd /app/packages/db && bun install --frozen-lockfile && bun run build
RUN cd /app/packages/management-api && bun install --frozen-lockfile
# web-console resolves delivery's source imports from delivery's own tree.
RUN cd /app/packages/delivery && bun install --frozen-lockfile
RUN cd /app/packages/web-console && bun install && bun run build

WORKDIR /app/packages/management-api

EXPOSE 9090

ENV PORT=9090
ENV NODE_ENV=production

ENTRYPOINT ["/usr/local/bin/supacloud-management-entrypoint"]
