import { Elysia, status, t } from "elysia";
import { config } from "../config";
import { requireProjectOrAdminAuth } from "../middleware/auth";
import {
  notificationDeliveryService,
  type NotificationDeliveryService,
  type NotificationMode,
  type ProjectNotificationConfigPatch,
} from "../services/notification-delivery.service";
import {
  platformGovernanceService,
  type PlatformGovernanceService,
} from "../services/platform-governance.service";
import { isAppError } from "../utils/errors";
import { verifyPlatformCapability } from "../utils/platform-capability";

export interface ProjectNotificationRoutesDependencies {
  service?: Pick<
    NotificationDeliveryService,
    | "getConfig"
    | "updateConfig"
    | "sendEmail"
    | "sendSms"
    | "sendPush"
    | "registerDevice"
    | "listDevices"
    | "unregisterDevice"
    | "listInbox"
    | "clearInbox"
    | "listDeliveries"
    | "listEvents"
  > & Partial<Pick<
    NotificationDeliveryService,
    | "triggerNotification"
    | "listInApp"
    | "getUnreadCount"
    | "markInAppRead"
    | "archiveInApp"
    | "getPreference"
    | "updatePreference"
    | "processDueEscalations"
  >>;
  governance?: Pick<PlatformGovernanceService, "guardExecution">;
  requireProject?: typeof requireProjectOrAdminAuth;
  capabilitySecret?: string;
}

const channelSchema = t.Union([t.Literal("email"), t.Literal("sms"), t.Literal("push")]);

const CAPABILITY_HEADER = "x-supacloud-capability";

export function createProjectNotificationRoutes(dependencies: ProjectNotificationRoutesDependencies = {}) {
  const service = dependencies.service ?? notificationDeliveryService;
  const governance = dependencies.governance ?? platformGovernanceService;
  const requireProject = dependencies.requireProject ?? requireProjectOrAdminAuth;
  const capabilitySecret = () => dependencies.capabilitySecret ?? config.platformCapabilitySecret;

  const authorize = async (
    request: Request,
    projectRef: string,
    allowCapability: boolean,
  ) => {
    if (allowCapability) {
      const capToken = request.headers.get(CAPABILITY_HEADER)?.trim();
      if (capToken) {
        const verified = verifyPlatformCapability(capabilitySecret(), capToken, {
          projectRef,
          scope: "notifications",
        });
        if (verified.ok) return undefined;
        return { status: 401, body: { error: verified.error } };
      }
    }
    return await requireProject(request, projectRef);
  };

  const handleError = (error: unknown) => {
    if (isAppError(error)) {
      return status(error.statusCode, error.toJSON());
    }
    throw error;
  };

  return new Elysia({ prefix: "/v1/projects/:ref/notifications" })
    .get("/config", {
      detail: { tags: ["notifications"], summary: "Get project notification delivery config and secret status" },
    }, async ({ params, request }) => {
      const authError = await authorize(request, params.ref, false);
      if (authError) return status(authError.status, authError.body);
      try {
        return await service.getConfig(params.ref);
      } catch (error: unknown) {
        return handleError(error);
      }
    })
    .put("/config", {
      body: t.Object({
        mode: t.Optional(t.Union([t.Literal("live"), t.Literal("dev_inbox")])),
        dev_inbox_enabled: t.Optional(t.Boolean()),
        per_minute_limit: t.Optional(t.Integer({ minimum: 1, maximum: 10000 })),
        recipient_per_hour_limit: t.Optional(t.Integer({ minimum: 1, maximum: 5000 })),
        email: t.Optional(t.Record(t.String(), t.Unknown())),
        sms: t.Optional(t.Record(t.String(), t.Unknown())),
        push: t.Optional(t.Record(t.String(), t.Unknown())),
      }, { additionalProperties: false }),
      detail: { tags: ["notifications"], summary: "Update project notification delivery config and encrypted secrets" },
    }, async ({ params, request, body }) => {
      const authError = await authorize(request, params.ref, false);
      if (authError) return status(authError.status, authError.body);
      try {
        return await service.updateConfig(params.ref, body as ProjectNotificationConfigPatch);
      } catch (error: unknown) {
        return handleError(error);
      }
    })
    .post("/email", {
      body: t.Object({
        to: t.Union([t.String({ minLength: 3 }), t.Array(t.String({ minLength: 3 }), { minItems: 1, maxItems: 50 })]),
        subject: t.String({ minLength: 1, maxLength: 998 }),
        text: t.Optional(t.String()),
        html: t.Optional(t.String()),
        from: t.Optional(t.String()),
        reply_to: t.Optional(t.String()),
        headers: t.Optional(t.Record(t.String(), t.String())),
        idempotency_key: t.Optional(t.String({ minLength: 1, maxLength: 200 })),
        metadata: t.Optional(t.Record(t.String(), t.Unknown())),
      }, { additionalProperties: false }),
      detail: { tags: ["notifications"], summary: "Send or Dev-Inbox capture a project email notification" },
    }, async ({ params, request, body }) => {
      const authError = await authorize(request, params.ref, true);
      if (authError) return status(authError.status, authError.body);
      try {
        return await governance.guardExecution(
          params.ref,
          "notifications",
          () => service.sendEmail(params.ref, body),
          { allowDbFallback: true },
        );
      } catch (error: unknown) {
        return handleError(error);
      }
    })
    .post("/sms", {
      body: t.Object({
        to: t.String({ minLength: 8, maxLength: 20 }),
        template_id: t.Optional(t.String()),
        template_params: t.Optional(t.Union([t.Record(t.String(), t.String()), t.Array(t.String())])),
        message: t.Optional(t.String()),
        code: t.Optional(t.String()),
        sign_name: t.Optional(t.String()),
        idempotency_key: t.Optional(t.String({ minLength: 1, maxLength: 200 })),
        metadata: t.Optional(t.Record(t.String(), t.Unknown())),
      }, { additionalProperties: false }),
      detail: { tags: ["notifications"], summary: "Send or Dev-Inbox capture a project SMS notification" },
    }, async ({ params, request, body }) => {
      const authError = await authorize(request, params.ref, true);
      if (authError) return status(authError.status, authError.body);
      try {
        return await governance.guardExecution(
          params.ref,
          "notifications",
          () => service.sendSms(params.ref, body),
          { allowDbFallback: true },
        );
      } catch (error: unknown) {
        return handleError(error);
      }
    })
    .post("/push", {
      body: t.Object({
        to_user_id: t.Optional(t.String()),
        device_ids: t.Optional(t.Array(t.String())),
        tokens: t.Optional(t.Array(t.String())),
        platform: t.Optional(t.Union([t.Literal("web_push"), t.Literal("apns"), t.Literal("fcm")])),
        title: t.String({ minLength: 1, maxLength: 240 }),
        body: t.String({ minLength: 1, maxLength: 4000 }),
        data: t.Optional(t.Record(t.String(), t.Unknown())),
        badge: t.Optional(t.Integer({ minimum: 0 })),
        sound: t.Optional(t.String()),
        url: t.Optional(t.String()),
        ttl_seconds: t.Optional(t.Integer({ minimum: 0 })),
        urgency: t.Optional(t.Union([t.Literal("very-low"), t.Literal("low"), t.Literal("normal"), t.Literal("high")])),
        idempotency_key: t.Optional(t.String({ minLength: 1, maxLength: 200 })),
        metadata: t.Optional(t.Record(t.String(), t.Unknown())),
      }, { additionalProperties: false }),
      detail: { tags: ["notifications"], summary: "Send or Dev-Inbox capture a push notification (Web Push / APNs / FCM)" },
    }, async ({ params, request, body }) => {
      const authError = await authorize(request, params.ref, true);
      if (authError) return status(authError.status, authError.body);
      try {
        return await governance.guardExecution(
          params.ref,
          "notifications",
          () => service.sendPush(params.ref, body),
          { allowDbFallback: true },
        );
      } catch (error: unknown) {
        return handleError(error);
      }
    })
    .post("/devices", {
      body: t.Object({
        user_id: t.Optional(t.Union([t.String(), t.Null()])),
        platform: t.Union([t.Literal("web_push"), t.Literal("apns"), t.Literal("fcm")]),
        token: t.String({ minLength: 1, maxLength: 4096 }),
        endpoint: t.Optional(t.Union([t.String(), t.Null()])),
        p256dh: t.Optional(t.Union([t.String(), t.Null()])),
        auth_secret: t.Optional(t.Union([t.String(), t.Null()])),
        metadata: t.Optional(t.Record(t.String(), t.Unknown())),
      }, { additionalProperties: false }),
      detail: { tags: ["notifications"], summary: "Register a Web Push / APNs / FCM device token" },
    }, async ({ params, request, body }) => {
      const authError = await authorize(request, params.ref, true);
      if (authError) return status(authError.status, authError.body);
      try {
        return await service.registerDevice(params.ref, body);
      } catch (error: unknown) {
        return handleError(error);
      }
    })
    .get("/devices", {
      query: t.Object({
        user_id: t.Optional(t.String()),
        include_revoked: t.Optional(t.String()),
        limit: t.Optional(t.Numeric()),
      }),
      detail: { tags: ["notifications"], summary: "List registered push notification devices" },
    }, async ({ params, request, query }) => {
      const authError = await authorize(request, params.ref, false);
      if (authError) return status(authError.status, authError.body);
      try {
        const devices = await service.listDevices(params.ref, {
          user_id: query.user_id,
          include_revoked: query.include_revoked === "true",
          limit: query.limit !== undefined ? Number(query.limit) : undefined,
        });
        return { project_ref: params.ref, devices };
      } catch (error: unknown) {
        return handleError(error);
      }
    })
    .delete("/devices/:deviceId", {
      detail: { tags: ["notifications"], summary: "Delete a registered push notification device" },
    }, async ({ params, request }) => {
      const authError = await authorize(request, params.ref, false);
      if (authError) return status(authError.status, authError.body);
      try {
        return await service.unregisterDevice(params.ref, params.deviceId);
      } catch (error: unknown) {
        return handleError(error);
      }
    })
    .get("/inbox", {
      query: t.Object({
        channel: t.Optional(channelSchema),
        recipient: t.Optional(t.String()),
        limit: t.Optional(t.Numeric()),
      }),
      detail: { tags: ["notifications"], summary: "List Dev Inbox captured notifications for a project" },
    }, async ({ params, request, query }) => {
      const authError = await authorize(request, params.ref, false);
      if (authError) return status(authError.status, authError.body);
      try {
        const messages = await service.listInbox(params.ref, {
          channel: query.channel,
          recipient: query.recipient,
          limit: query.limit !== undefined ? Number(query.limit) : undefined,
        });
        return { project_ref: params.ref, messages };
      } catch (error: unknown) {
        return handleError(error);
      }
    })
    .delete("/inbox", {
      query: t.Object({
        channel: t.Optional(channelSchema),
      }),
      detail: { tags: ["notifications"], summary: "Clear Dev Inbox captured notifications for a project" },
    }, async ({ params, request, query }) => {
      const authError = await authorize(request, params.ref, false);
      if (authError) return status(authError.status, authError.body);
      try {
        return await service.clearInbox(params.ref, { channel: query.channel });
      } catch (error: unknown) {
        return handleError(error);
      }
    })
    .get("/deliveries", {
      query: t.Object({
        channel: t.Optional(channelSchema),
        limit: t.Optional(t.Numeric()),
      }),
      detail: { tags: ["notifications"], summary: "List project notification delivery audit records" },
    }, async ({ params, request, query }) => {
      const authError = await authorize(request, params.ref, false);
      if (authError) return status(authError.status, authError.body);
      try {
        const deliveries = await service.listDeliveries(params.ref, {
          channel: query.channel,
          limit: query.limit !== undefined ? Number(query.limit) : undefined,
        });
        return { project_ref: params.ref, deliveries };
      } catch (error: unknown) {
        return handleError(error);
      }
    })
    .get("/events", {
      query: t.Object({
        limit: t.Optional(t.Numeric()),
      }),
      detail: { tags: ["notifications"], summary: "List notification unified event envelopes" },
    }, async ({ params, request, query }) => {
      const authError = await authorize(request, params.ref, false);
      if (authError) return status(authError.status, authError.body);
      try {
        const events = await service.listEvents(
          params.ref,
          query.limit !== undefined ? Number(query.limit) : 50,
        );
        return { project_ref: params.ref, events };
      } catch (error: unknown) {
        return handleError(error);
      }
    })
    .post("/trigger", {
      body: t.Object({
        user_id: t.String({ minLength: 1 }),
        topic: t.Optional(t.String()),
        title: t.String({ minLength: 1, maxLength: 240 }),
        body: t.String({ minLength: 1, maxLength: 4000 }),
        action_url: t.Optional(t.String()),
        dedupe_key: t.Optional(t.String()),
        channels: t.Optional(t.Array(t.Union([
          t.Literal("in_app"),
          t.Literal("email"),
          t.Literal("sms"),
          t.Literal("push"),
        ]))),
        email: t.Optional(t.String()),
        phone: t.Optional(t.String()),
        escalate_after_sec: t.Optional(t.Integer({ minimum: 1 })),
        escalate_channels: t.Optional(t.Array(channelSchema)),
        force_bypass_quiet_hours: t.Optional(t.Boolean()),
        metadata: t.Optional(t.Record(t.String(), t.Unknown())),
      }, { additionalProperties: false }),
      detail: { tags: ["notifications"], summary: "Trigger multi-channel / in-app notification with preferences and escalation" },
    }, async ({ params, request, body }) => {
      const authError = await authorize(request, params.ref, true);
      if (authError) return status(authError.status, authError.body);
      try {
        const fn = service.triggerNotification?.bind(service)
          ?? notificationDeliveryService.triggerNotification.bind(notificationDeliveryService);
        return await governance.guardExecution(
          params.ref,
          "notifications",
          () => fn(params.ref, body),
          { allowDbFallback: true },
        );
      } catch (error: unknown) {
        return handleError(error);
      }
    })
    .get("/in-app", {
      query: t.Object({
        user_id: t.String({ minLength: 1 }),
        unread_only: t.Optional(t.String()),
        include_archived: t.Optional(t.String()),
        topic: t.Optional(t.String()),
        limit: t.Optional(t.Numeric()),
      }),
      detail: { tags: ["notifications"], summary: "List in-app notifications for a user" },
    }, async ({ params, request, query }) => {
      const authError = await authorize(request, params.ref, true);
      if (authError) return status(authError.status, authError.body);
      try {
        const fn = service.listInApp?.bind(service)
          ?? notificationDeliveryService.listInApp.bind(notificationDeliveryService);
        const notifications = await fn(params.ref, {
          user_id: query.user_id,
          unread_only: query.unread_only === "true",
          include_archived: query.include_archived === "true",
          topic: query.topic,
          limit: query.limit !== undefined ? Number(query.limit) : undefined,
        });
        return { project_ref: params.ref, notifications };
      } catch (error: unknown) {
        return handleError(error);
      }
    })
    .get("/in-app/unread-count", {
      query: t.Object({ user_id: t.String({ minLength: 1 }) }),
      detail: { tags: ["notifications"], summary: "Get unread in-app notification count for a user" },
    }, async ({ params, request, query }) => {
      const authError = await authorize(request, params.ref, true);
      if (authError) return status(authError.status, authError.body);
      try {
        const fn = service.getUnreadCount?.bind(service)
          ?? notificationDeliveryService.getUnreadCount.bind(notificationDeliveryService);
        return await fn(params.ref, query.user_id);
      } catch (error: unknown) {
        return handleError(error);
      }
    })
    .post("/in-app/read", {
      body: t.Object({
        user_id: t.String({ minLength: 1 }),
        notification_ids: t.Optional(t.Array(t.String())),
        mark_all: t.Optional(t.Boolean()),
      }, { additionalProperties: false }),
      detail: { tags: ["notifications"], summary: "Mark in-app notifications as read" },
    }, async ({ params, request, body }) => {
      const authError = await authorize(request, params.ref, true);
      if (authError) return status(authError.status, authError.body);
      try {
        const fn = service.markInAppRead?.bind(service)
          ?? notificationDeliveryService.markInAppRead.bind(notificationDeliveryService);
        return await fn(params.ref, body);
      } catch (error: unknown) {
        return handleError(error);
      }
    })
    .delete("/in-app/:id", {
      query: t.Object({ user_id: t.Optional(t.String()) }),
      detail: { tags: ["notifications"], summary: "Archive an in-app notification" },
    }, async ({ params, request, query }) => {
      const authError = await authorize(request, params.ref, true);
      if (authError) return status(authError.status, authError.body);
      try {
        const fn = service.archiveInApp?.bind(service)
          ?? notificationDeliveryService.archiveInApp.bind(notificationDeliveryService);
        return await fn(params.ref, params.id, query.user_id);
      } catch (error: unknown) {
        return handleError(error);
      }
    })
    .get("/preferences/:userId", {
      detail: { tags: ["notifications"], summary: "Get per-user notification channel & quiet hours preferences" },
    }, async ({ params, request }) => {
      const authError = await authorize(request, params.ref, true);
      if (authError) return status(authError.status, authError.body);
      try {
        const fn = service.getPreference?.bind(service)
          ?? notificationDeliveryService.getPreference.bind(notificationDeliveryService);
        return await fn(params.ref, params.userId);
      } catch (error: unknown) {
        return handleError(error);
      }
    })
    .put("/preferences/:userId", {
      body: t.Object({
        in_app_enabled: t.Optional(t.Boolean()),
        email_enabled: t.Optional(t.Boolean()),
        sms_enabled: t.Optional(t.Boolean()),
        push_enabled: t.Optional(t.Boolean()),
        quiet_hours_start: t.Optional(t.Union([t.String(), t.Null()])),
        quiet_hours_end: t.Optional(t.Union([t.String(), t.Null()])),
        quiet_timezone_offset_min: t.Optional(t.Integer({ minimum: -720, maximum: 840 })),
        muted_topics: t.Optional(t.Array(t.String())),
      }, { additionalProperties: false }),
      detail: { tags: ["notifications"], summary: "Update per-user notification channel & quiet hours preferences" },
    }, async ({ params, request, body }) => {
      const authError = await authorize(request, params.ref, true);
      if (authError) return status(authError.status, authError.body);
      try {
        const fn = service.updatePreference?.bind(service)
          ?? notificationDeliveryService.updatePreference.bind(notificationDeliveryService);
        return await fn(params.ref, params.userId, body);
      } catch (error: unknown) {
        return handleError(error);
      }
    })
    .post("/escalations/process", {
      body: t.Optional(t.Object({ limit: t.Optional(t.Integer({ minimum: 1, maximum: 100 })) }, { additionalProperties: false })),
      detail: { tags: ["notifications"], summary: "Process due unread in-app notification escalations" },
    }, async ({ params, request, body }) => {
      const authError = await authorize(request, params.ref, false);
      if (authError) return status(authError.status, authError.body);
      try {
        const fn = service.processDueEscalations?.bind(service)
          ?? notificationDeliveryService.processDueEscalations.bind(notificationDeliveryService);
        return await fn(body?.limit ?? 20);
      } catch (error: unknown) {
        return handleError(error);
      }
    });
}

export const projectNotificationRoutes = createProjectNotificationRoutes();
export type { NotificationMode };
