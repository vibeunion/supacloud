import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  parseMigrateFerrisKeyCliArgs,
  redactSensitiveText,
  runProjectFerrisKeyMigration,
  scanProjectForLegacyGoTrueAuth,
} from "./migrate_project_to_ferriskey.ts";

const tempDirs: string[] = [];

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

describe("migrate_project_to_ferriskey CLI & orchestrator", () => {
  test("parses CLI flags with safe dry-run default and deduplicated redirect URIs", () => {
    const parsed = parseMigrateFerrisKeyCliArgs(
      [
        "--ref",
        "seagoo",
        "--provision",
        "--redirect-uri",
        "https://app.seagoo.cn/auth/callback,http://127.0.0.1:5173/auth/callback",
        "--redirect-uri",
        "https://app.seagoo.cn/auth/callback",
        "--json",
      ],
      { MASTER_TOKEN: "mt_secret_unit_test_token" },
    );

    expect(parsed.help).toBe(false);
    expect(parsed.json).toBe(true);
    expect(parsed.options.ref).toBe("seagoo");
    expect(parsed.options.provision).toBe(true);
    expect(parsed.options.executeOnline).toBeUndefined();
    expect(parsed.options.allowedRedirectUris).toEqual([
      "https://app.seagoo.cn/auth/callback",
      "http://127.0.0.1:5173/auth/callback",
    ]);
  });

  test("scans project source tree for legacy GoTrue password calls and frontend service_role leaks", async () => {
    const appDir = await mkdtemp(join(tmpdir(), "fk-mig-scan-"));
    tempDirs.push(appDir);
    await mkdir(join(appDir, "src"), { recursive: true });
    await writeFile(
      join(appDir, "src", "auth.ts"),
      [
        'import { createClient } from "@supabase/supabase-js";',
        "export async function legacyLogin(sb: ReturnType<typeof createClient>, email: string, password: string) {",
        "  return sb.auth.signInWithPassword({ email, password });",
        "}",
      ].join("\n"),
    );

    const summary = await scanProjectForLegacyGoTrueAuth(appDir);
    expect(summary.scanned_files).toBe(1);
    expect(summary.legacy_auth_warnings).toBe(1);
    expect(summary.service_role_blockers).toBe(0);
    expect(summary.findings[0]?.file).toBe("src/auth.ts");
    expect(summary.findings[0]?.line).toBe(3);

    const strictReceipt = await runProjectFerrisKeyMigration({
      projectDir: appDir,
      preflightOnly: true,
      strictPreflight: true,
    });
    expect(strictReceipt.ok).toBe(false);
    expect(strictReceipt.blocked_reason).toBe(
      "LEGACY_GOTRUE_AUTH_CALLS_PRESENT",
    );
  });

  test("fails closed before online import when dry-run detects unsupported password hashes", async () => {
    const calls: Array<{ url: string; body: Record<string, unknown> | null }> =
      [];
    const mockFetch = async (
      input: RequestInfo | URL,
      init?: RequestInit,
    ): Promise<Response> => {
      const url = typeof input === "string" ? input : input.toString();
      const body = init?.body
        ? (JSON.parse(String(init.body)) as Record<string, unknown>)
        : null;
      calls.push({ url, body });

      if (url.endsWith("/v1/projects/seagoo/auth/ferriskey")) {
        return Response.json({
          engine: "ferriskey",
          project_ref: "seagoo",
          realm: "seagoo",
          issuer: "http://127.0.0.1:3333/realms/seagoo",
          ferriskey_configured: true,
          projected_users_count: 12,
          domestic_channels: [{ alias: "wechat_open", enabled: true }],
        });
      }
      if (url.endsWith("/v1/projects/seagoo/auth/migrate-ferriskey")) {
        return Response.json({
          engine: "ferriskey",
          project_ref: "seagoo",
          target_realm: "seagoo",
          dry_run: true,
          summary: {
            total_source_users: 12,
            eligible_users: 12,
            bcrypt_preserved_count: 10,
            passwordless_count: 0,
            unsupported_hash_count: 2,
            sanitized_colon_roles: 1,
          },
        });
      }
      return new Response("not found", { status: 404 });
    };

    const receipt = await runProjectFerrisKeyMigration({
      ref: "seagoo",
      apiUrl: "http://127.0.0.1:9090",
      token: "super_secret_master_token_01",
      executeOnline: true,
      fetchFn: mockFetch,
    });

    expect(receipt.ok).toBe(false);
    expect(receipt.blocked_reason).toBe("UNSUPPORTED_PASSWORD_HASHES:2");
    expect(
      calls.filter((c) => c.url.endsWith("/auth/migrate-ferriskey")).length,
    ).toBe(1);
    expect(calls[1]?.body?.["dry_run"]).toBe(true);
  });

  test("executes full 6-stage provision, zero-reset online import, cutover verification, and redacts secrets", async () => {
    const cleanDir = await mkdtemp(join(tmpdir(), "fk-mig-clean-"));
    tempDirs.push(cleanDir);
    await mkdir(join(cleanDir, "src"), { recursive: true });
    await writeFile(
      join(cleanDir, "src", "oidc.ts"),
      "export const startPkce = (client: { buildAuthorizeUrl: () => string }) => client.buildAuthorizeUrl();\n",
    );

    const masterToken = "mt_ultra_sensitive_token_998877";
    const sampleBcrypt =
      "$2b$10$N9qo8uLOickgx2ZMRZoMyeIjZAgcfl7p92ldGxad68LJZdL17lhWy";

    const mockFetch = async (
      input: RequestInfo | URL,
      init?: RequestInit,
    ): Promise<Response> => {
      const url = typeof input === "string" ? input : input.toString();
      const body = init?.body
        ? (JSON.parse(String(init.body)) as Record<string, unknown>)
        : null;

      if (url === "http://127.0.0.1:9090/v1/projects/seagoo/auth/ferriskey") {
        return Response.json({
          engine: "ferriskey",
          project_ref: "seagoo",
          realm: "seagoo",
          issuer: "https://api.seagoo.cn/realms/seagoo",
          ferriskey_configured: true,
          projected_users_count: 42,
          domestic_channels: [
            { alias: "wechat_open", enabled: true },
            { alias: "dingtalk", enabled: true },
            { alias: "alipay", enabled: false },
          ],
        });
      }

      if (
        url ===
        "http://127.0.0.1:9090/v1/projects/seagoo/auth/ferriskey/provision"
      ) {
        expect(body?.["apply_live"]).toBe(true);
        return Response.json({
          engine: "ferriskey",
          project_ref: "seagoo",
          blueprint: {
            realm: "seagoo",
            public_web_client: { client_id: "seagoo-web" },
          },
          live_receipt: { realm_created_or_updated: true },
        });
      }

      if (
        url ===
        "http://127.0.0.1:9090/v1/projects/seagoo/auth/migrate-ferriskey"
      ) {
        const isDry = body?.["dry_run"] === true;
        return Response.json({
          engine: "ferriskey",
          project_ref: "seagoo",
          target_realm: "seagoo",
          dry_run: isDry,
          bcrypt_csv_rows: 40,
          online_imported: isDry ? 0 : 42,
          ferris_ctl_command: [
            "ferris-ctl",
            "import-supabase-users",
            "--realm",
            "seagoo",
            sampleBcrypt,
          ],
          summary: {
            total_source_users: 42,
            eligible_users: 42,
            bcrypt_preserved_count: 40,
            passwordless_count: 2,
            unsupported_hash_count: 0,
            sanitized_colon_roles: 3,
          },
        });
      }

      if (
        url ===
        "https://api.seagoo.cn/realms/seagoo/.well-known/openid-configuration"
      ) {
        return Response.json({
          issuer: "https://api.seagoo.cn/realms/seagoo",
          jwks_uri:
            "https://api.seagoo.cn/realms/seagoo/protocol/openid-connect/certs",
        });
      }

      if (
        url ===
        "https://api.seagoo.cn/realms/seagoo/protocol/openid-connect/certs"
      ) {
        return Response.json({
          keys: [
            { kty: "EC", crv: "P-256", alg: "ES256", kid: "fk-seagoo-es256" },
          ],
        });
      }

      if (url === "https://api.seagoo.cn/auth/v1/signup") {
        return Response.json(
          {
            code: "UPGRADE_TO_OIDC_PKCE",
            message: "Direct GoTrue signup is retired on FerrisKey realms.",
          },
          { status: 410 },
        );
      }

      return new Response("unexpected url", { status: 500 });
    };

    const receipt = await runProjectFerrisKeyMigration({
      ref: "seagoo",
      projectDir: cleanDir,
      apiUrl: "http://127.0.0.1:9090",
      token: masterToken,
      provision: true,
      allowedRedirectUris: ["https://app.seagoo.cn/auth/callback"],
      executeOnline: true,
      projectUrl: "https://api.seagoo.cn",
      verifyCutover: true,
      fetchFn: mockFetch,
    });

    expect(receipt.ok).toBe(true);
    expect(receipt.stages_completed).toEqual([
      "source_preflight",
      "status_check",
      "realm_provision",
      "migration_dry_run",
      "online_import",
      "cutover_verification",
    ]);
    expect(receipt.online_import?.online_imported).toBe(42);
    expect(receipt.cutover_verification?.signing_algorithms).toEqual(["ES256"]);
    expect(receipt.cutover_verification?.retired_signup_status).toBe(410);
    expect(receipt.cutover_verification?.retired_signup_code).toBe(
      "UPGRADE_TO_OIDC_PKCE",
    );

    const serialized = JSON.stringify(receipt);
    expect(serialized).not.toContain(masterToken);
    expect(serialized).not.toContain(sampleBcrypt);
    expect(
      redactSensitiveText(`token=${masterToken} hash=${sampleBcrypt}`, [
        masterToken,
      ]),
    ).toBe("token=[REDACTED_TOKEN] hash=[REDACTED_BCRYPT_HASH]");
  });
});
