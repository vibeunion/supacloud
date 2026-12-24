# SupaCloud Multi-tenant Management Solution and Management API Technical Specification

This document details the technical solution design for multi-project management based on Pigsty architecture and the complete technical specification for Management API.

---

## 1. Architecture Overview

Multiple Supabase projects are run with logical isolation by sharing infrastructure (Pigsty PostgreSQL, the SupaCloud Pingap gateway, and object storage).

```
┌─────────────────────────────────────────────────────────────┐
│                    Management API (:9090)                    │
│              Bun + Elysia + Dependency Injection             │
├─────────────────────────────────────────────────────────────┤
│                                                              │
│  ┌──────────────┐  ┌──────────────┐  ┌──────────────┐       │
│  │ JwtService   │  │ DbService    │  │ StorageSvc   │       │
│  └──────────────┘  └──────────────┘  └──────────────┘       │
│         │                 │                 │                │
│         ▼                 ▼                 ▼                │
│  ┌──────────────┐  ┌──────────────┐  ┌──────────────┐       │
│  │jwt_manager.sh│  │db_manager.sh │  │storage_mgr.sh│       │
│  └──────────────┘  └──────────────┘  └──────────────┘       │
│                                                              │
├─────────────────────────────────────────────────────────────┤
│                    Shared Infrastructure                     │
│  ┌────────────┐  ┌────────────┐  ┌────────────┐             │
│  │ PostgreSQL │  │   Pingap    │  │ Obj Storage│             │
│  │  (Pigsty)  │  │  Gateway   │  │(JuiceFS/…) │             │
│  └────────────┘  └────────────┘  └────────────┘             │
└─────────────────────────────────────────────────────────────┘
```

---

## 2. Data Isolation Strategy

### 2.1 Database Isolation (PostgreSQL)

Each project has its own logical database and user in the Pigsty cluster.

| Resource | Naming Convention | Example |
|----------|-------------------|---------|
| Project Database | `supa_<project_ref>` | `supa_abc123` |
| Project Role | `role_<project_ref>` | `role_abc123` |
| Permissions | `role_<ref>` and `authenticator_<ref>` can connect only to `supa_<ref>` | `REVOKE CONNECT` from `PUBLIC` and `supabase_realtime_admin`, then `GRANT CONNECT` to those two roles. Pigsty HBA uses `samerole` so those logins are admitted only to the database whose name they are members of, then rejects other loopback matches. A Pigsty regenerate can restore an unpaired pattern; re-apply as documented in the [operator checklist](self-hosted-stable-baseline.md). |

### 2.2 Metadata Storage

Dedicated `supacloud_meta` database stores project lifecycle information. Database passwords, JWT secrets, anon keys, service-role keys, and project S3 secret keys are stored only in `*_encrypted` columns. The matching plaintext columns are nullable leftovers and are cleared on startup after a successful encrypt. `anon_key_hash` and `service_role_key_hash` are lookup hashes. The opaque `secret_key` is already stored as `secret_key_hash` plus `secret_key_encrypted`. Create responses can still return a secret once from process memory.

```sql
CREATE DATABASE supacloud_meta;

CREATE TABLE projects (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    ref VARCHAR(20) UNIQUE NOT NULL,
    name VARCHAR(100) NOT NULL,
    db_name VARCHAR(63) NOT NULL,
    db_user VARCHAR(63) NOT NULL,
    db_password VARCHAR(100),
    db_password_encrypted TEXT,
    jwt_secret VARCHAR(100),
    jwt_secret_encrypted TEXT,
    anon_key TEXT,
    anon_key_encrypted TEXT,
    anon_key_hash TEXT,
    service_role_key TEXT,
    service_role_key_encrypted TEXT,
    service_role_key_hash TEXT,
    s3_bucket VARCHAR(63) NOT NULL,
    s3_access_key VARCHAR(100),
    s3_secret_key VARCHAR(100),
    s3_secret_key_encrypted TEXT,
    region VARCHAR(50) DEFAULT 'local',
    status VARCHAR(20) DEFAULT 'creating',
    config JSONB DEFAULT '{}',
    created_at TIMESTAMPTZ DEFAULT NOW(),
    updated_at TIMESTAMPTZ DEFAULT NOW(),
    deleted_at TIMESTAMPTZ
);

CREATE INDEX idx_projects_ref ON projects(ref);
CREATE INDEX idx_projects_status ON projects(status);
```

### 2.3 Storage Isolation

- **Bucket Naming**: `supa-<project_ref>`
- **Credentials**: Independent Access Key / Secret Key per project
- **Supported Backends**: JuiceFS (default), RustFS, Garage, MinIO, External S3

### 2.4 DNS and Routing Isolation

Dynamic Vhost generation via Pingap Edge Gateway Admin API-driven routing. Management API publishes Pingap routes programmatically.

| Domain Pattern | Routing Target |
|----------------|----------------|
| `api.example.com` | Shared Pingap Gateway |
| `studio.example.com` | Shared Studio Console |
| `<project>.api.example.com` | Pingap + Tenant Header |

---

## 3. JWT Security Isolation

### 3.1 Independent Keys

Each project generates a unique `JWT_SECRET` (32+ characters) during initialization.

### 3.2 Key Derivation

```
JWT_SECRET → ANON_KEY (role: anon, exp: 10 years)
JWT_SECRET → SERVICE_ROLE_KEY (role: service_role, exp: 10 years)
```

### 3.3 OAuth/OIDC Migration

Projects can be migrated to the Supabase-compatible OAuth 2.1 / OIDC Provider model through:

```http
POST /v1/projects/:ref/auth/oauth-server/migrate
```

Migration is project-scoped and writes ES256 `JWT_KEYS` / `JWT_JWKS` material into the project's Auth config. GoTrue signs new OIDC tokens with `GOTRUE_JWT_KEYS`, and SupaCloud admin proxy calls use short-lived ES256 `service_role` tokens instead of requiring HS256 in `JWT_KEYS`; Postrust, Storage, Realtime, SDK proxy, and Management API validators verify through the project JWKS.

Existing `anon` and `service_role` API keys remain project-scoped and verifiable during migration. They are not shared across projects or accounts.

### 3.4 Pingap Gateway Integration

Pingap dynamically routes requests for different projects based on `Host` header and the route JSON published by Management API.

---

## 4. Management API Specification

### 4.1 Authentication

- **Master Token**: Stored in `/etc/supabase/master-token.env`
- **Header**: `Authorization: Bearer <MASTER_TOKEN>`
- **Project Scoped Access**: project service-role tokens can access only their own `/v1/projects/:ref/*` routes.
- **Function Management Reads**: `/v1/projects/:ref/functions*` management endpoints require project service-role or admin authentication. Public `/functions/v1/*` runtime invokes are separate and keep the standard Supabase function auth model.

### 4.2 API Endpoints

#### Project Management

| Method | Endpoint | Description |
|--------|----------|-------------|
| GET | `/v1/projects` | Get all projects list |
| POST | `/v1/projects` | Create new project |
| GET | `/v1/projects/:ref` | Get project details |
| DELETE | `/v1/projects/:ref` | Delete project (soft delete) |
| GET | `/v1/projects/:ref/settings` | Get project config |
| PUT | `/v1/projects/:ref/settings` | Update project config |
| GET | `/v1/projects/:ref/dashboard/summary` | Cached dashboard aggregate for web console hot path |
| GET | `/v1/projects/:ref/status` | Get project running status |
| POST | `/v1/projects/:ref/restart` | Restart project services |
| GET | `/v1/projects/:ref/services` | List service status, including Postrust desired/actual state and last error |
| GET | `/v1/projects/:ref/services/postrust/status` | Get Postrust-only runtime status |
| POST | `/v1/projects/:ref/services/postrust/start` | Set Postrust desired state to running and start/repair the unit |
| POST | `/v1/projects/:ref/services/postrust/stop` | Set Postrust desired state to stopped and stop/disable the unit |
| POST | `/v1/projects/:ref/services/postrust/restart` | Restart only the Postrust unit |
| GET | `/v1/projects/:ref/types/typescript`| Get database TS types (for CLI) |
| PATCH| `/v1/projects/:ref/config/auth` | Set Auth/OAuth/SMTP providers |
| GET | `/v1/projects/:ref/secrets` | Control sensitive variables like edge functions |

#### Key Management

| Method | Endpoint | Description |
|--------|----------|-------------|
| GET | `/v1/projects/:ref/api-keys` | Get project API keys |

#### Operational Hardening

- Database list routes normalize pagination inputs before constructing SQL `LIMIT/OFFSET`, so malformed values fall back to safe defaults instead of producing 500 responses.
- Storage signed upload URLs are one-time tokens. The Management API atomically consumes each token with delete-and-return semantics before accepting the upload body.
- Storage object size metadata is cast defensively; non-numeric `metadata->>'size'` values are treated as zero for dashboard and list calculations.
- Storage metadata writes can register a physical compensation action, allowing the service to remove newly copied/uploaded objects if the metadata transaction fails after the physical write.
- Postrust desired state is stored in dedicated project runtime columns and reconciled against systemd actual state. The first version is explicit lifecycle management only; it does not idle-pause active projects, so REST request-path performance is unchanged.

### 4.3 Request/Response Examples

#### POST /v1/projects

**Request**:
```json
{
  "name": "My Project",
  "region": "local"
}
```

**Response**:
```json
{
  "id": "550e8400-e29b-41d4-a716-446655440000",
  "ref": "abc123xyz",
  "name": "My Project",
  "status": "creating",
  "created_at": "2025-01-29T12:00:00Z"
}
```

#### GET /v1/projects/:ref/api-keys

**Response**:
```json
{
  "anon_key": "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.REDACTED_EXAMPLE",
  "service_role_key": "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.REDACTED_EXAMPLE"
}
```

---

## 5. Modular Scripts

### 5.1 Script Location

```
/opt/supacloud/scripts/lib/
├── storage_manager.sh # Storage management (JuiceFS/S3)
├── s3_manager.sh      # Storage backend management
├── backup_manager.sh  # Backup operations
├── ha_manager.sh      # High availability
└── security_manager.sh # Firewall & SSL
```

### 5.2 Script Interface

#### storage_manager.sh

```bash
# Create project bucket
storage_manager.sh create <project_ref>

# Delete project bucket
storage_manager.sh delete <project_ref>

# Get credentials
storage_manager.sh credentials <project_ref>
```

#### Gateway routing

Pingap routing is no longer managed through a standalone shell helper. The Management API publishes tenant routes, rate limiting, CORS, and TLS state directly to the Pingap Edge Gateway Admin API.

---

## 6. Deployment Configuration

### 6.1 Systemd Service

```ini
[Unit]
Description=SupaCloud Management API Server
After=network.target patroni.service
Wants=patroni.service

[Service]
Type=simple
EnvironmentFile=-/etc/supabase/management-api.env
ExecStartPre=/opt/supacloud/scripts/pre_start_recovery.sh
ExecStart=/usr/local/bin/supacloud
Restart=on-failure
RestartSec=10

[Install]
WantedBy=multi-user.target
```

### 6.2 Environment Variables

```bash
# /etc/supabase/management-api.env
PORT=9090
DATABASE_URL=postgresql://postgres:password@localhost:5432/supacloud_meta
MASTER_TOKEN=your-secure-master-token
SCRIPTS_PATH=/opt/supacloud/scripts/lib
# Capacity-safe defaults; omit unless an operator has measured headroom.
POSTRUST_DB_POOL=5
POSTRUST_DB_POOL_ACQUISITION_TIMEOUT=10
GOTRUE_DB_MAX_POOL_SIZE=2
MANAGEMENT_DB_POOL=5
MANAGEMENT_PROJECT_DB_POOL=2
MANAGEMENT_PROJECT_ROLE_DB_POOL=1
MANAGEMENT_PROJECT_POOL_CACHE_SIZE=5
```

`POSTRUST_DB_POOL` is also honored by the legacy tenant runtime generator,
which uses the same default of `5`. Because Postrust enables
`db-channel-enabled = true` and runs its `PgListener` via
`PgListener::connect_with(&pool)`, one slot in the pool is held persistently
for schema-reload notifications; a default of `5` leaves 4 request connections
per tenant (instead of 2 under the previous default of `3`) while keeping
per-tenant PostgreSQL connection consumption bounded. `POSTRUST_DB_POOL_ACQUISITION_TIMEOUT`
defaults to `10` seconds. When raising `POSTRUST_DB_POOL` further, budget
`active_tenants * (POSTRUST_DB_POOL + GOTRUE_DB_MAX_POOL_SIZE)` plus management
pools within PostgreSQL `max_connections`.

The Management API runtime reconciler rolls `POSTRUST_DB_POOL` through active,
running, Management-API-managed tenant `.conf` files one tenant at a time after
an upgrade. It restarts Postrust and waits for health; if the candidate is
unhealthy, it restores the exact prior file ownership, mode, and content before
restarting the prior configuration. The first failed migration stops further
pool changes in that sweep and backs off that pool version for one hour,
preventing a cross-tenant restart storm. Stopped projects and unmanaged
configuration files are not changed. These pool settings budget connections
within the existing PostgreSQL capacity; they do not change PostgreSQL
`max_connections`.

Application hosts using `createBunSqlHost` keep the 12-connection per-process
cap, but Bun now closes idle pooled connections after 60 seconds and retires
them after 30 minutes by default. The PostgreSQL image and `pg_tune.sh` budget
`max_connections = 300` with `reserved_connections = 10`, and
`supabase_auth_admin` is granted `pg_use_reserved_connections` so GoTrue can
still authenticate when ordinary slots are saturated. Existing clusters receive
that grant idempotently from `scripts/pre_start_recovery.sh`; changing
`max_connections` or `reserved_connections` requires a PostgreSQL restart.

`GOTRUE_DB_MAX_POOL_SIZE` bounds each tenant GoTrue runtime's direct auth
database connections. It is rendered by both the Management API runtime
generator and the legacy shell generator so auth tenants do not fall back to
GoTrue's unlimited pool default after provisioning or repair.

`MANAGEMENT_DB_POOL` limits the `supacloud_meta` pool. Project database access
uses separate admin and tenant-role pools capped by
`MANAGEMENT_PROJECT_DB_POOL` and `MANAGEMENT_PROJECT_ROLE_DB_POOL`. At most
`MANAGEMENT_PROJECT_POOL_CACHE_SIZE` pools of each kind remain cached, so the
defaults bound cached project access to fifteen potential connections in total.
The admin pool retains two slots so one long-running tenant operation cannot
starve every other Management API query for that project.

---

## 7. Monitoring and Logging

### 7.1 Prometheus Metrics

All metrics have `project_ref` label:

```
supacloud_project_requests_total{project_ref="abc123"}
supacloud_project_db_connections{project_ref="abc123"}
supacloud_project_storage_bytes{project_ref="abc123"}
```

### 7.2 Log Format

```json
{
  "timestamp": "2025-01-29T12:00:00Z",
  "level": "info",
  "project_ref": "abc123",
  "message": "Project created successfully"
}
```

---

## 8. Error Handling and Rollback

### 8.1 Project Creation Flow

```
1. Generate project_ref
2. Insert into projects table (status: creating)
3. Create database → Rollback on failure
4. Create storage bucket → Rollback database on failure
5. Generate JWT keys
6. Configure Pingap routing
7. Update status: active
```

### 8.2 Rollback Strategy

- Database creation failed: Delete projects record only
- Storage creation failed: Delete database + projects record
- Routing config failed: Delete storage + database + projects record

---

## 9. Implementation Path

| Phase | Goal | Output |
|-------|------|--------|
| 1 | Basic API + Database layer | Runnable CRUD API |
| 2 | Shell script integration | Complete project creation flow |
| 3 | Pingap dynamic routing | Multi-tenant domain support |
| 4 | Monitoring integration | Grafana multi-project dashboard |
| 5 | CLI segmentation | Separate operator and project-user workflows |

---

## 10. CLI Segmentation

SupaCloud now splits human operators into two explicit command-line surfaces:

- `@supacloud/cli` / `supacloud` for project-scoped workflows
- `@supacloud/admin` / `supacloud-admin` for installation, SSH, and platform operations

This keeps project deploy/log/database tasks separate from tenant lifecycle and server management.
