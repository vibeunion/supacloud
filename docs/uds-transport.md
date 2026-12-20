# SupaCloud local service transports

SupaCloud keeps TCP/HTTP as the default transport so self-hosted containers,
cross-host deployments, and Kubernetes continue to work unchanged. On a single
host, internal daemons can opt into Unix Domain Sockets (UDS) by setting the
service endpoint override to a unix: path.

## Endpoint format

The shared Rust transport layer exposes ServiceEndpoint and accepts:

- http://127.0.0.1:9112 or https://host:port for TCP
- unix:///run/supacloud/data-gateway.sock
- /run/supacloud/data-gateway.sock as a shorthand

When an endpoint override is absent, the existing *_BIND_HOST and
*_PORT variables remain authoritative.

## Server settings

The data gateway and worker supervisor already expose optional UDS listeners:

- DATA_GATEWAY_UDS_PATH
- WORKER_SUPERVISOR_UDS_PATH

The listeners create their parent directory, refuse to unlink a non-socket file,
set mode 0660, and remove the socket on graceful shutdown. Mount the socket
directory into both containers when using Docker or Podman. With systemd, use a
private RuntimeDirectory or a dedicated directory owned by the service user.

UDS is same-host only. Keep TCP/HTTP/TLS for management API calls, external
databases, object storage, Redis, and cross-node traffic. The endpoint
abstraction lets callers select UDS without embedding transport-specific details
in business handlers.