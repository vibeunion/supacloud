import { Elysia, status, t } from "elysia";
import { requireAdminAuth } from "../middleware/auth";
import { platformSettingsService } from "../services/platform-settings.service";
import {
  ROOT_TRUST_ANCHOR_SETTING_KEYS,
  RootTrustAnchorImmutableError,
} from "../utils/platform-setting-secrets";

async function requirePlatformAdmin(request: Request) {
  const authError = await requireAdminAuth(request);
  return authError ? status(authError.status, authError.body) : null;
}

export const platformSettingsRoutes = new Elysia({ name: "platform-settings" })
  .get("/v1/platform/settings", {
    detail: { tags: ["projects"], summary: "List all platform settings" },
  }, async ({ request }) => {
    const authError = await requirePlatformAdmin(request);
    if (authError) return authError;
    const data = await platformSettingsService.list();
    return { data };
  })
  .get("/v1/platform/settings/runtime/effective", {
    detail: { tags: ["projects"], summary: "Inspect effective hot-reloaded runtime platform settings" },
  }, async ({ request }) => {
    const authError = await requirePlatformAdmin(request);
    if (authError) return authError;
    const runtime = await platformSettingsService.getEffectiveRuntime();
    return {
      data: runtime.effective,
      overridden_keys: runtime.overridden_keys,
      immutable_root_trust_anchors: [...ROOT_TRUST_ANCHOR_SETTING_KEYS],
    };
  })
  .get("/v1/platform/settings/:key", {
    detail: { tags: ["projects"], summary: "Get a platform setting by key" },
  }, async ({ params, request }) => {
    const authError = await requirePlatformAdmin(request);
    if (authError) return authError;
    return { data: await platformSettingsService.getSafe(params.key) };
  })
  .put("/v1/platform/settings", {
    body: t.Object({
      items: t.Array(t.Object({
        key: t.String({ minLength: 1, maxLength: 255 }),
        value: t.String({ maxLength: 24576 }),
        description: t.Optional(t.String({ maxLength: 1024 })),
        is_secret: t.Optional(t.Boolean()),
      })),
    }),
    detail: { tags: ["projects"], summary: "Bulk update platform settings" },
  }, async ({ body, request }) => {
    const authError = await requirePlatformAdmin(request);
    if (authError) return authError;
    if (body.items.length === 0) {
      return status(400, { code: "INVALID_SETTINGS", message: "items array cannot be empty" });
    }
    try {
      const updated = await platformSettingsService.update(body.items);
      return { success: true, updated };
    } catch (error: unknown) {
      if (error instanceof RootTrustAnchorImmutableError) {
        return status(400, {
          code: error.code,
          setting_key: error.settingKey,
          message: error.message,
        });
      }
      throw error;
    }
  });
