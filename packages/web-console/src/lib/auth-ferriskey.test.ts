import { describe, expect, test } from "bun:test";
import {
  generateAuthUserActionLink,
  loadFerrisKeyStatus,
  migrateProjectToFerrisKey,
  parseFerrisKeyStatusSnapshot,
  parseMigrateFerrisKeyResult,
  parseProvisionFerrisKeyResult,
  provisionFerrisKeyRealm,
  setAuthUserSuspended,
} from "./auth-ferriskey";

function sampleBlueprint(realm = "seagoo") {
  return {
    realm_name: realm,
    default_signing_algorithm: "ES256",
    web_client: {
      client_id: `${realm}-web`,
      name: "Web Client",
      client_type: "public",
      public_client: true,
      direct_access_grants_enabled: false,
      service_accounts_enabled: false,
      redirect_uris: ["/callback"],
    },
    broker_client: {
      client_id: `${realm}-supacloud-broker`,
      name: "Auth Broker",
      client_type: "confidential",
      public_client: false,
      direct_access_grants_enabled: false,
      service_accounts_enabled: true,
      redirect_uris: [],
    },
    aegis_rls_scope: {
      name: "supacloud-rls",
      default_scope_type: "default",
    },
    webhook: {
      name: `${realm}-auth-users-projection`,
      endpoint: `/v1/projects/${realm}/auth/webhooks/ferriskey`,
      events: ["user.created", "user.updated", "user.deleted"],
    },
  };
}

function sampleStatusPayload(projectRef = "seagoo") {
  return {
    ok: true,
    engine: "ferriskey",
    project_ref: projectRef,
    realm: projectRef,
    ferriskey_configured: true,
    issuer: `/realms/${projectRef}`,
    oidc_discovery_url: `/realms/${projectRef}/.well-known/openid-configuration`,
    jwks_url: `/realms/${projectRef}/protocol/openid-connect/certs`,
    webhook_endpoint: `/v1/projects/${projectRef}/auth/webhooks/ferriskey`,
    webhook_events: ["user.created", "user.updated", "user.deleted"],
    projected_users_count: 18,
    blueprint: sampleBlueprint(projectRef),
    domestic_channels: [
      {
        alias: "wechat_open",
        studio_key: "wechat",
        protocol: "abyss_oidc_federation",
        configured: true,
        enabled: true,
        client_id: "wx_open_123",
        endpoint: "/auth/v1/bridge/oidc/wechat_open",
        abyss_callback_path: `/realms/${projectRef}/broker/wechat_open/endpoint`,
        settings_route: "providers",
      },
      {
        alias: "wechat_miniprogram",
        studio_key: "wechat_miniprogram",
        protocol: "rfc8693_token_exchange",
        configured: true,
        enabled: true,
        client_id: "wx_mp_456",
        endpoint: "/auth/v1/wechat/miniprogram",
        abyss_callback_path: null,
        settings_route: "providers",
      },
      {
        alias: "tencent_sms",
        studio_key: "sms",
        protocol: "rfc8693_token_exchange",
        configured: false,
        enabled: false,
        client_id: "",
        endpoint: "/auth/v1/otp",
        abyss_callback_path: null,
        settings_route: "sms",
      },
    ],
  };
}

describe("auth-ferriskey client contracts", () => {
  test("parses status snapshot and rejects cross-project or malformed domestic channels", () => {
    const parsed = parseFerrisKeyStatusSnapshot(sampleStatusPayload("seagoo"), "seagoo");
    expect(parsed.realm).toBe("seagoo");
    expect(parsed.projected_users_count).toBe(18);
    expect(parsed.domestic_channels).toHaveLength(3);
    expect(parsed.domestic_channels[0]?.protocol).toBe("abyss_oidc_federation");

    expect(() => parseFerrisKeyStatusSnapshot(sampleStatusPayload("other"), "seagoo")).toThrow();
    expect(() =>
      parseFerrisKeyStatusSnapshot(
        {
          ...sampleStatusPayload("seagoo"),
          domestic_channels: [
            {
              ...sampleStatusPayload("seagoo").domestic_channels[0],
              alias: "unknown_idp",
            },
          ],
        },
        "seagoo",
      ),
    ).toThrow();
  });

  test("provisions realm blueprint and validates live receipt semantics", async () => {
    const calls: Array<{ url: string; method?: string; body: unknown }> = [];
    const mockFetch = async (url: string, init?: RequestInit) => {
      calls.push({
        url,
        method: init?.method,
        body: typeof init?.body === "string" ? JSON.parse(init.body) : null,
      });
      return Response.json({
        ok: true,
        engine: "ferriskey",
        project_ref: "seagoo",
        blueprint: sampleBlueprint("seagoo"),
        abyss_domestic_oidc_providers: [{}, {}, {}, {}, {}, {}],
        live_receipt: { provisioned: true },
      });
    };

    const result = await provisionFerrisKeyRealm(
      "seagoo",
      { allowed_redirect_uris: [" /app/callback ", ""], apply_live: true },
      mockFetch,
    );
    expect(result.abyss_provider_count).toBe(6);
    expect(result.applied_live).toBe(true);
    expect(calls[0]).toEqual({
      url: "/v1/projects/seagoo/auth/ferriskey/provision",
      method: "POST",
      body: { allowed_redirect_uris: ["/app/callback"], apply_live: true },
    });

    expect(() =>
      parseProvisionFerrisKeyResult(
        {
          engine: "ferriskey",
          project_ref: "other",
          blueprint: sampleBlueprint("seagoo"),
          abyss_domestic_oidc_providers: [],
        },
        "seagoo",
        false,
      ),
    ).toThrow();
  });

  test("plans and parses zero-reset GoTrue bcrypt migration and user actions", async () => {
    const uid = "550e8400-e29b-41d4-a716-446655440000";
    const mockFetch = async (url: string, init?: RequestInit) => {
      if (url.endsWith("/auth/ferriskey/status")) {
        return Response.json(sampleStatusPayload("seagoo"));
      }
      if (url.endsWith("/auth/migrate-ferriskey")) {
        return Response.json({
          ok: true,
          engine: "ferriskey",
          project_ref: "seagoo",
          target_realm: "seagoo",
          dry_run: true,
          summary: {
            total_source_users: 2,
            migrated_users: 2,
            skipped_deleted: 0,
            skipped_anonymous: 0,
            bcrypt_preserved_count: 1,
            no_password_count: 1,
            password_reset_required_count: 0,
            sanitized_colon_roles: 1,
          },
          bcrypt_csv_rows: 1,
          online_imported: 0,
          ferris_ctl_command: ["ferris-ctl", "realm", "import", "--from", "supabase"],
          users: [
            {
              id: uid,
              username: "chef_zhang",
              email: "zhang@seagoo.cn",
              email_verified: true,
              phone: "+8613800138000",
              phone_verified: true,
              enabled: true,
              password_strategy: "bcrypt_preserved_auto_argon2id",
              roles: ["canteen_manager"],
            },
          ],
        });
      }
      if (url.endsWith(`/auth/users/${uid}/suspend`)) {
        expect(init?.method).toBe("POST");
        return Response.json({ id: uid, banned_until: "2126-01-01T00:00:00Z" });
      }
      if (url.endsWith(`/auth/users/${uid}/action-link`)) {
        return Response.json({
          user_id: uid,
          email: "zhang@seagoo.cn",
          properties: { action_link: "/auth/v1/verify?token=abc&type=recovery" },
        });
      }
      return Response.json({ message: "not found" }, { status: 404 });
    };

    const status = await loadFerrisKeyStatus("seagoo", mockFetch);
    expect(status.ferriskey_configured).toBe(true);

    const mig = await migrateProjectToFerrisKey(
      "seagoo",
      {
        dry_run: true,
        execute_online: false,
        include_unconfirmed: true,
        include_deleted: false,
        include_anonymous: false,
      },
      mockFetch,
    );
    expect(mig.summary.bcrypt_preserved_count).toBe(1);
    expect(mig.summary.sanitized_colon_roles).toBe(1);
    expect(mig.users[0]?.id).toBe(uid);

    const suspended = await setAuthUserSuspended("seagoo", uid, true, mockFetch);
    expect(suspended.banned_until).toBe("2126-01-01T00:00:00Z");

    const link = await generateAuthUserActionLink("seagoo", uid, "recovery", mockFetch);
    expect(link.action_link).toContain("type=recovery");

    await expect(setAuthUserSuspended("../bad", uid, true, mockFetch)).rejects.toThrow();
    await expect(setAuthUserSuspended("seagoo", "not-a-uuid", true, mockFetch)).rejects.toThrow();
    expect(() =>
      parseMigrateFerrisKeyResult({ engine: "gotrue", project_ref: "seagoo" }, "seagoo"),
    ).toThrow();
  });

  test("decodes exact Rust serde_json wire shapes from control-bff and auth-broker", () => {
    const uid = "550e8400-e29b-41d4-a716-446655440000";
    const rustBlueprint = {
      realm: "seagoo",
      settings: {
        default_signing_algorithm: "ES256",
        user_registration_enabled: true,
      },
      public_web_client: {
        client_id: "seagoo-web",
        name: "SupaCloud seagoo Public PKCE Client",
        public_client: true,
        direct_access_grants_enabled: false,
        service_accounts_enabled: false,
        token_exchange_enabled: false,
        redirect_uris: ["/*"],
      },
      confidential_broker_client: {
        client_id: "seagoo-supacloud-broker",
        name: "SupaCloud seagoo Auth Broker",
        public_client: false,
        direct_access_grants_enabled: false,
        service_accounts_enabled: true,
        token_exchange_enabled: true,
        redirect_uris: [],
      },
      aegis_protocol_mappers: [
        { name: "supacloud-role", mapper_type: "oidc-hardcoded-claim-mapper", config: {} },
        { name: "supacloud-aal", mapper_type: "oidc-hardcoded-claim-mapper", config: {} },
      ],
      webhook_endpoint: "/v1/projects/seagoo/auth/webhooks/ferriskey",
      webhook_events: ["user.created", "user.updated", "user.deleted"],
    };

    const status = parseFerrisKeyStatusSnapshot(
      {
        ...sampleStatusPayload("seagoo"),
        blueprint: rustBlueprint,
      },
      "seagoo",
    );
    expect(status.blueprint.realm_name).toBe("seagoo");
    expect(status.blueprint.web_client.client_id).toBe("seagoo-web");
    expect(status.blueprint.broker_client.client_id).toBe("seagoo-supacloud-broker");
    expect(status.blueprint.aegis_rls_scope.default_scope_type).toBe("DEFAULT (2 mappers)");

    const mig = parseMigrateFerrisKeyResult(
      {
        ok: true,
        engine: "ferriskey",
        project_ref: "seagoo",
        target_realm: "seagoo",
        dry_run: true,
        summary: {
          total_source_users: 3,
          eligible_users: 3,
          skipped_deleted: 0,
          skipped_anonymous: 0,
          bcrypt_preserved_count: 1,
          passwordless_count: 1,
          unsupported_hash_count: 1,
          sanitized_colon_roles: 1,
        },
        bcrypt_csv_rows: 1,
        online_imported: 0,
        ferris_ctl_command: ["ferris-ctl", "import-supabase-users"],
        users: [
          {
            id: uid,
            username: "u1",
            email: null,
            email_verified: true,
            phone: null,
            phone_verified: false,
            enabled: true,
            password_disposition: { ValidBcrypt: { variant: "2b", cost: 10 } },
            roles: ["canteen_manager"],
          },
          {
            id: uid,
            username: "u2",
            email: null,
            email_verified: false,
            phone: "+8613800138000",
            phone_verified: true,
            enabled: true,
            password_disposition: "EmptyPasswordless",
            roles: ["authenticated"],
          },
          {
            id: uid,
            username: "u3",
            email: null,
            email_verified: false,
            phone: null,
            phone_verified: false,
            enabled: true,
            password_disposition: { UnsupportedFormat: { reason: "cost 15 > 14" } },
            roles: ["authenticated"],
          },
        ],
      },
      "seagoo",
    );
    expect(mig.summary.migrated_users).toBe(3);
    expect(mig.summary.no_password_count).toBe(1);
    expect(mig.summary.password_reset_required_count).toBe(1);
    expect(mig.users.map((u) => u.password_strategy)).toEqual([
      "bcrypt_preserved_auto_argon2id",
      "no_password_social_or_otp",
      "unsupported_hash_reset_required",
    ]);
  });
});
