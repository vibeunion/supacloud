FROM debian:bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates postgresql-client pgbackrest \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /app
RUN mkdir -p /drill
ENTRYPOINT ["/bin/sh", "-c", "echo 'restore drill is served by supacloud-platformd backup workflows' && exit 0"]
