# Migrating Legacy PHP Users to SupaCloud Auth (FerrisKey OIDC)

[English](./legacy-php-auth-migration.md) | [简体中文](./legacy-php-auth-migration.zh-CN.md)

This guide covers **identity migration** from a legacy PHP application (Laravel, ThinkPHP, WordPress, custom PHP sessions, etc.) to SupaCloud's own authentication runtime. It does **not** provide a PHP runtime, a PHP-to-TypeScript compiler, or a parallel auth service.

> Auth ownership: SupaCloud owns identity through its **FerrisKey OIDC 2.1** runtime (multi-realm OIDC, PKCE, JWKS). The earlier GoTrue-compatible `/auth/v1/*` surfaces remain transitional compatibility lanes; do not build new PHP applications against a self-issued JWT or a separate `users/passwords` table.

## 1. Architecture boundary

- **Do not build a second auth provider in PHP or BFF.**
  - No custom JWT signing, no separate password table, no self-managed refresh tokens.
  - The BFF/edge gateway only validates SupaCloud/FerrisKey JWTs against the project JWKS and forwards requests.
- **Keep SupaCloud user UUIDs as the identity key.**
  - `auth.uid()` and RLS policies depend on the SupaCloud/FerrisKey `sub` UUID.
  - Business tables should reference that UUID, not the legacy PHP integer ID.
- **Passwords are imported as hashes only.**
  - Never export plaintext passwords, never send them to the BFF, and never store them in logs/metadata.
  - Legacy sessions are transition bridges only; the target is OIDC login at the edge/BFF.

```text
Browser / mini-program
        │  OIDC Authorization Code + PKCE
        ▼
BFF (session cookie, server-side tokens) ──► SupaCloud FerrisKey OIDC
        │  Authorization: Bearer <FerrisKey JWT>   │ JWKS
        ▼                                           ▼
SupaCloud Data API / Edge Functions ─────────► PostgreSQL RLS (auth.uid())
```

## 2. Export legacy PHP users

Export only identity fields and password hashes (for example, a CSV/JSONL dump from a generic `users` table):

| Field | Required | Notes |
| --- | --- | --- |
| `legacy_id` / `id` | Recommended | Integer or string; a valid UUID is preserved as-is |
| `email` | One of email/phone/ID | Normalized to lowercase |
| `phone` | Optional | Canonical E.164 format is recommended |
| `password_hash` / `encrypted_password` / `user_pass` | Optional | Bcrypt only; empty means passwordless/SSO user |
| `email_verified`, `phone_verified` | Optional | Boolean, `0/1`, or timestamp |
| `roles` | Optional | Comma-separated; `:` is sanitized to `_` for FerrisKey roles |
| `created_at` | Optional | ISO-8601 or Unix seconds/milliseconds |
| `user_metadata`, `app_metadata` | Optional | JSON object or JSON string |
| `deleted`, `is_anonymous`, `banned` | Optional | Boolean flags |

> A plaintext `password` column is rejected by the helper. Export `password_hash` (PHP `password_hash(..., PASSWORD_BCRYPT)` or framework equivalent) and remove the plaintext column first.

Supported password hash envelope (identical to FerrisKey's bcrypt importer):

- Prefix: `$2a$`, `$2b$`, or `$2y$` (PHP's `PASSWORD_BCRYPT` output is `$2y$` and is accepted as-is)
- Cost: `04` through `14`
- Length: 60 characters
- Unsupported: Argon2, phpass/WordPress `$P$`/`$H$`, MD5/SHA, plaintext → reported as **reset required** and never written to output artifacts

## 3. Plan and validate artifacts

```bash
bun --no-env-file scripts/import_legacy_php_users.ts \
  --input ./legacy-users.csv \
  --output-dir ./legacy-import-out \
  --source-name my-legacy-app
```

Useful flags:

- `--allow-unsupported-hashes` — allow users that require password reset (otherwise import planning is blocked)
- `--strict` — treat warnings (invalid metadata/created_at) as blockers
- `--namespace <uuid>` — override the deterministic UUIDv5 namespace
- `--help` — show all input aliases and options

The command writes private (`0600`) artifacts:

| File | Purpose |
| --- | --- |
| `legacy-users.csv` | Import file for `ferris-ctl import-supabase-users --realm <project-ref> --input <csv>` (`id,email,encrypted_password,email_verified,created_at`) |
| `migrate-ferriskey-request.json` | Request body (`source_users`) for `POST /v1/projects/{ref}/auth/migrate-ferriskey` |
| `id-map.csv` | `legacy_id,supacloud_user_id,email,phone` mapping for foreign keys and backfills |
| `report.json` | Redacted audit summary: row counts, blockers, reset-required users, duplicate/invalid reasons (no password hashes) |

The planner does not contact the network, does not create users, and does not mutate the database. If any blocker exists, it writes only `report.json` and exits non-zero.

### Legacy ID mapping

- Valid UUID legacy IDs are preserved as the SupaCloud user UUID.
- Numeric/string legacy IDs are mapped deterministically with UUIDv5 (`<source-name>:legacy:<id>`), making re-runs idempotent.
- Rows without a legacy ID fall back to `<source-name>:email:<email>` or `<source-name>:phone:<phone>`.
- Keep `--source-name` stable; changing it changes derived UUIDs.
- Use `id-map.csv` to migrate business foreign keys and RLS helper columns to `supacloud_user_id`.

## 4. Import into SupaCloud FerrisKey

Use one of the existing SupaCloud migration surfaces — do not invent a new password endpoint:

1. **Online migration API**
   - Send `migrate-ferriskey-request.json` to `POST /v1/projects/{ref}/auth/migrate-ferriskey`.
   - Start in plan/dry-run mode and inspect the response before enabling online execution.
2. **Offline credential import**
   - Import `legacy-users.csv` with `ferris-ctl import-supabase-users --realm <project-ref> --input <csv>...` per the FerrisKey migration runbook.
   - Imported bcrypt users are verified by the FerrisKey auth runtime; verify login behavior and Argon2id upgrade with a test account in your deployed version.

After import:

- Confirm `auth.users` (or the FerrisKey user projection) contains every mapped UUID and email/phone.
- Validate RLS with a real user token: `auth.uid()` must equal the mapped `supacloud_user_id`.
- Test login for bcrypt, passwordless/OIDC, banned, and reset-required accounts in a staging project first.

## 5. Migrate the PHP application login path

Recommended pattern for legacy PHP apps:

1. **BFF / gateway handles OIDC**
   - Use Authorization Code + PKCE against the project realm.
   - Keep access/refresh tokens server-side in the BFF session; expose only `HttpOnly`, `SameSite` cookies to the browser.
   - Map the verified `sub` to the local business record via `id-map.csv` or an application `profiles` table keyed by the SupaCloud UUID.
2. **PHP never signs tokens**
   - The PHP app reads the verified identity from the BFF/session or validates the SupaCloud JWT against JWKS; it must not call GoTrue password endpoints or maintain local password hashes for new users.
3. **Legacy session bridge (short-lived only)**
   - If existing sessions must survive cutover, map the legacy cookie to the SupaCloud UUID in the BFF, with a clear expiry and audit log.
   - Never recreate a permanent shadow session store outside SupaCloud.
4. **Retire old auth**
   - Remove legacy password login endpoints, reset flows, and session tables after cutover.
   - Force a password reset for unsupported hash users and revoke old sessions.

## 6. Security checklist

- Generated CSV/JSON files contain bcrypt hashes: restrict access (`0600`), encrypt at rest, and shred them after import.
- Never put password hashes, service-role keys, or JWT signing secrets in frontend code, logs, or `user_metadata`/`app_metadata`.
- Keep `service_role` server-side only; browser/mini-program clients use publishable keys and user JWTs.
- Test RLS with two tenants/users before production cutover; do not bypass RLS with a shared service role in application handlers.
- Run `bun test scripts/import_legacy_php_users.test.ts` after modifying the helper.

## 7. Related documentation

- [Supabase zero-downtime migration and native WeChat auth runbook](./supabase-migration.md)
- [Authentication, OAuth 2.1/OIDC and authorization boundary](./authorization-boundary.md)
- [Database governance, ZModel RLS and environment promotion](./database-governance.md)
