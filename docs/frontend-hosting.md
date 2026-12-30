# Frontend Static & SSR Hosting (SupaCloud Pages)

[English](frontend-hosting.md) | [简体中文](frontend-hosting.zh-CN.md)

SupaCloud Pages builds static site, SPA, and managed Node SSR hosting directly into the multi-project platform so frontend builds, immutable previews, runtime public configuration, custom domains, TLS certificates, Edge Functions, and database migrations ship under one project identity and Release Saga.

## 1. Immutable Archive, Preview & CAS Activation Flow

1. **Content-Addressed Packaging**: Running `supacloud frontend deploy --dir ./web/build` (or shipping a unified project release via `supacloud ship deploy`) computes a deterministic SHA-256 archive digest, validates file-count and byte limits, and extracts assets into an immutable release directory via `crates/fs-authority` (`O_NOFOLLOW`, temp-inode `fsync`, atomic directory rename).
2. **Deployment-Addressed Preview Paths**: Before or independent of production pointer cutover, immutable deployments can be inspected cleanly through `supacloud-data-gateway` at `/frontend/v1/projects/{ref}/deployments/{deployment_id}/{*asset_path}`.
3. **Compare-and-Swap (CAS) Activation**: Promoting a release atomically updates `active-release.json` only if the current active digest matches the caller's observed baseline (`409 Conflict` on concurrent race).
4. **Millisecond CAS Rollback**:

   ```bash
   supacloud frontend releases
   supacloud frontend rollback --release_id <previous-release-id>
   ```

   During unified Release Sagas, `supacloud-opsd` automatically rolls `active-release.json` back in reverse-topological order (`Schedules -> Frontend -> Functions`) if post-activation Canary 5xx SLO probes breach.

## 2. Pingap `file_server` Precompression, Cache Rules & Custom Headers

Managed Pingap (`crates/pingap-edge`) serves static Pages directly from `file_server` backed by the Linux kernel page cache—without a gateway disk-cache plugin or request-time HTML/image rewriting—and reverse-proxies SSR deployments to their managed Node processes:

| Asset Category | Pingap `file_server` Serving & `Cache-Control` |
| --- | --- |
| Fingerprinted bundles (`/_app/*`, `/assets/*`) | Serves prebuilt `.br`, `.zst`, or `.gz` sidecars matching `Accept-Encoding` (falling back to negotiated compression); emits `Cache-Control: public, max-age=<ttl>, immutable` under default `public_versioned` |
| Prebuilt `.avif` / `.webp` image sidecars | Serves format variant matching browser `Accept` header with `Vary: Accept` and matching asset `Cache-Control` |
| HTML documents & SPA fallback (`index.html`) | Emits `Cache-Control: no-cache` so clients immediately observe CAS activations and rollbacks |
| Runtime public config & release pointer (`/_supacloud/runtime-config.json`, `/.well-known/supacloud-frontend-release`) | Emits `Cache-Control: no-store` so environment config overlays and version discovery never serve stale CDN copies |
| Missing assets (`404`) | Emits `Cache-Control: no-cache` so transient misses never poison upstream CDNs |

Generate `.br` / `.gz` (and `.avif` / `.webp` media sidecars) during CI builds rather than on the live gateway CPU path, and configure per-project cache modes (`public_versioned` | `public` | `disabled`) in Web Console **Settings → Delivery optimization** (`GET/PATCH /v1/projects/:ref/config/delivery-optimization`).

### HTTP-to-HTTPS Redirect, Custom Response Headers & Per-Path Cache Rules

- **HTTP-to-HTTPS Redirect (`https_redirect`)**: Published sites redirect plaintext HTTP with `308 Permanent Redirect` to `https://{host}{uri}` by default while keeping `/.well-known/acme-challenge*` on plaintext HTTP for ACME HTTP-01 validation. Pass `{"https_redirect": false}` on `POST/PATCH /v1/projects/:ref/frontend/deployments` or `supacloud frontend update --id <deployment-id> --https-redirect false` when plaintext HTTP serving is required.
- **`response_headers` & `cache_rules`**: Static deployments accept up to 32 custom response headers (layered atop default `X-Content-Type-Options` and `Referrer-Policy`, rejecting control characters) and up to 32 ordered `cache_rules` (`exact` path or trailing `*` prefix, overriding non-immutable routes):

  ```json
  {
    "response_headers": {
      "Content-Security-Policy": "default-src 'self'; frame-ancestors 'self' https://app.example.team",
      "Permissions-Policy": "camera=(), microphone=(self \"https://app.example.team\"), geolocation=()"
    },
    "cache_rules": [
      { "path": "/config.json", "cache_control": "no-store" }
    ]
  }
  ```

## 3. Live Release Pointer & Controlled Release Pruning

### Frontend Release Pointer (`/.well-known/supacloud-frontend-release`)

Once an immutable static release is active, its hosted domain serves a read-only same-origin release pointer containing no secrets or environment variables:

```text
GET /.well-known/supacloud-frontend-release
Cache-Control: no-store
Content-Type: application/json; charset=utf-8

{"schema":"supacloud.frontend-release-pointer.v1","release_id":"<64-char-sha256>"}
```

Wire `watchFrontendRelease()` from `@supacloud/app/browser` once at SPA startup to reload background tabs immediately or foreground tabs after 30 seconds of idle time when no modal or unsaved work is active (`dialog[open]`, `[aria-modal="true"]`, `[data-supacloud-unsaved="true"]`, `[data-supacloud-busy="true"]`):

```ts
import { watchFrontendRelease } from "@supacloud/app/browser";

const watcher = watchFrontendRelease(); // default autoReload: "safe"; pass { autoReload: "never" } for custom UI-only banners

window.addEventListener("supacloud:frontend-update-available", (event) => {
  console.info("new frontend release", event.detail.releaseId);
});
```

### Controlled Immutable Release Pruning & Blob GC

Immutable releases are retained by default until explicitly pruned via the Management API or CLI (never delete release directories manually on disk):

```bash
# Preview candidate releases and reclaimable bytes (dry-run by default)
supacloud frontend prune_releases --ref <project-ref> --id web --keep 20

# Execute pruning + unreferenced blob garbage collection
supacloud frontend prune_releases --ref <project-ref> --id web --keep 20 --apply
```

`POST /v1/projects/:ref/frontend/deployments/:id/releases/prune` (`{"keep": 20, "dry_run": true}`, where `keep` is `1..1000` and `dry_run` is mandatory) always preserves the active release, the last rollback target recorded in the activation journal, and the `keep` newest releases. Concurrent activations or active blob uploads holding a valid staging lease return `409 Conflict` (expired crash leases do not block GC).

## 4. Runtime Public Config, Vite Governance Preset & Built-Artifact Smoke

### Build-Once Runtime Public Configuration (`/_supacloud/runtime-config.json`)

Enabling `frontend.runtimeConfig: true` in `supacloud.json` decouples environment-specific public values (such as OAuth/SupAuth `client_id` or service URLs) from offline CI bundles:

```json
{
  "context": {
    "default_environment": "production",
    "environments": {
      "production": {
        "public": {
          "VITE_FA_SUPAUTH_CLIENT_ID": "a8098c1a-f86e-11da-bd1a-00112444be1e",
          "VITE_FA_IM_WEB_URL": "https://im.example.com"
        }
      }
    }
  },
  "frontend": {
    "outputDirectory": "dist",
    "runtimeConfig": true
  }
}
```

- At deploy time (including `--skip-build` promotions reusing a single CI artifact), the CLI emits `dist/_supacloud/runtime-config.json` (`Cache-Control: no-store`), rejecting any `service_role` secret or `ci-placeholder-*` value.
- `@supacloud/compiler` generates `generated/client-env.ts` (`loadSupacloudRuntimeConfig()` and `readClientEnv()` with runtime-config overlay priority) plus `generated/vite-env.d.ts` from `supacloud.config.ts#envSchema`, and enforces three compile-time client diagnostics:
  - `SC4246` (`env-scattered-client-access`): forbids scattered `import.meta.env.<KEY>` reads outside generated/designated config modules.
  - `SC4247` (`cjs-default-import-in-client`): blocks bare default imports of known CJS packages inside `.svelte` and client modules.
  - `SC4248` (`vite-env-dts-drift`): verifies `vite-env.d.ts` `ImportMetaEnv` keys stay synchronized with `envSchema`.
- Deployment preflight (`hosted-compat-preflight`) blocks `placeholder_oauth_client_id`, `unregistered_oauth_client_id` (verified against the target project's registered OAuth clients), and `ci_runtime_version_drift` between `.cnb.yml` / `.github/workflows` and `package.json#packageManager`.

### Official Vite Governance Plugin (`@supacloud/compiler/vite`)

```ts
import { defineConfig } from "vite";
import { svelte } from "@sveltejs/vite-plugin-svelte";
import { supacloudVitePlugin } from "@supacloud/compiler/vite";

export default defineConfig({
  plugins: [
    svelte(),
    supacloudVitePlugin({
      generatedDir: "../generated",
      envSchema: {
        VITE_FA_API_URL: { required: true, pattern: "^https?://" },
        VITE_FA_IM_WEB_URL: { required: false },
        VITE_FA_SUPAUTH_CLIENT_ID: { required: true },
      },
      maxJsChunkBytes: 600 * 1024,
      strictWarnings: true,
      allowedWarnings: [],
    }),
  ],
});
```

`supacloudVitePlugin` unifies `define` bindings across dev and build, guarantees byte-parity between Vite dev middleware and production `emitFile` outputs for `/llms.txt` and `/.well-known/model-context.json`, promotes unlisted bundler warnings (such as `INEFFECTIVE_DYNAMIC_IMPORT`) to build failures, and enforces the per-chunk JS byte budget.

### Built-Artifact & Loopback OIDC Smoke (`supacloud app smoke`)

```bash
supacloud app smoke \
  --lite-url http://localhost:54321 \
  --dist-dir ./dist \
  --max-js-chunk-bytes 614400 \
  --reject-dist-placeholders \
  --verify-agent-discovery \
  --oidc-client-id a8098c1a-f86e-11da-bd1a-00112444be1e \
  --browser-smoke
```

## 5. Framework Presets, Management API Endpoints & TLS Recovery

### SvelteKit & SPA Deployment Modes

- **SvelteKit Managed Node SSR (`framework: "sveltekit"`)**: Uses `@sveltejs/adapter-node`, validates `build/index.js` alongside production `package.json` dependencies, probes `health_check_path` (default `/`), and honors Pingap's `x-forwarded-proto`, `x-forwarded-host`, and `x-forwarded-port` headers for form actions and redirects.
- **SvelteKit Static / SPA (`framework: "sveltekit-static"`)**: Uses `@sveltejs/adapter-static` and serves directly from Pingap `file_server` with zero Node SSR process overhead.
- **API-Only SvelteKit Edge Function (`framework: "sveltekit-function"`)**: Wraps `+server.ts` endpoints via `@supacloud/function-adapter/sveltekit-adapter` when full page hosting is not needed.

### Management API Reference (`/v1/projects/:ref/frontend/*`)

| Method & Path | Purpose |
| --- | --- |
| `GET /v1/projects/:ref/frontend/frameworks` | List built-in framework build/output defaults (`react`, `vue`, `sveltekit`, `sveltekit-static`, `nextjs`, etc.) |
| `POST /v1/projects/:ref/frontend/deployments` | Create a frontend deployment target (`domain`, `custom_domains`, `https_redirect`, `response_headers`, `cache_rules`, `env_vars`) |
| `GET / PATCH / DELETE /v1/projects/:ref/frontend/deployments/:id` | Inspect, update routing/header/cache rules, or remove a deployment |
| `POST /v1/projects/:ref/frontend/deployments/:id/deploy/git` | Trigger an isolated Git branch build (`git_url`, `branch`) |
| `POST /v1/projects/:ref/frontend/deployments/:id/deploy/upload` | Upload a prebuilt archive (`application/zip` or `multipart/form-data`) |
| `POST /v1/projects/:ref/frontend/deployments/:id/redeploy` | Rebuild and redeploy using the current configuration |
| `GET /v1/projects/:ref/frontend/deployments/:id/logs` | Stream or fetch build logs |
| `PUT /v1/projects/:ref/frontend/deployments/:id/env` | Replace build/runtime `env_vars` |
| `POST / DELETE /v1/projects/:ref/frontend/deployments/:id/domains[/:domain]` | Bind or unbind custom domains (CNAME to `<deployment_id>.<project_ref>.<BASE_DOMAIN>`) |
| `POST /v1/projects/:ref/frontend/deployments/:id/releases/prune` | Dry-run or execute immutable release pruning and `blob_gc` |

### Custom Domains, GitHub Webhooks & Fail-Closed Startup Recovery

- **Custom Domains & On-Demand TLS**: Bind project domains via `supacloud-admin gateway upsert_route`, `POST .../domains`, or Web Console. Pingap issues ACME/Lego certificates on demand and renews them automatically 30 days before expiry.
- **GitHub Webhook Auto-Deploy**: Configure a repository webhook with a shared secret (`X-Hub-Signature-256` HMAC verification) and branch/path exclude globs (for example `dependabot/*, docs/*`) in Web Console **Settings → Branches** so pushes build in an isolated workspace and activate through the same CAS ledger.
- **Fail-Closed Startup Recovery**: If a crash interrupts a gateway route switch leaving a `project_mutations` row in `outcome_unknown`, `platformd` refuses to guess route authority until Pingap Admin API `/config/` state and `active-release.json` are reconciled through the audited mutation ledger.
