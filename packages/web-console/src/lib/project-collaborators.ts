import { requestValidatedJson } from "./validated-json";

export type CollaboratorRole = "owner" | "admin" | "member" | "viewer";
export type CollaboratorStatus = "active" | "suspended";
export type InvitationStatus = "pending" | "accepted" | "revoked" | "expired";

export type CollaboratorCapability =
  | "applications.read"
  | "applications.manage"
  | "users.read"
  | "users.manage"
  | "roles.read"
  | "roles.manage"
  | "connectors.read"
  | "connectors.manage"
  | "tenant.members.read"
  | "tenant.members.manage"
  | "tenant.owner.transfer"
  | "tenant.config.read"
  | "tenant.config.manage"
  | "tenant.capabilities.read"
  | "tenant.capabilities.manage"
  | "tenant.domains.read"
  | "tenant.domains.manage"
  | "organizations.read"
  | "organizations.manage"
  | "webhooks.read"
  | "webhooks.manage"
  | "webhooks.replay"
  | "audit.read"
  | "audit.write"
  | "audit.export"
  | "audit.read_sensitive"
  | "security.read"
  | "security.manage"
  | "operations.read"
  | "operations.manage"
  | "database.migrations.read"
  | "database.migrations.manage"
  | "project.read"
  | "project.manage";

export const COLLABORATOR_ROLES: readonly CollaboratorRole[] = ["owner", "admin", "member", "viewer"];

export const INVITATION_ROLES: readonly CollaboratorRole[] = ["admin", "member", "viewer"];

/** Mirrors the retired management-api collaborator capability matrix (now supacloud-meta-db RBAC) */
export const ROLE_CAPABILITIES: Record<CollaboratorRole, readonly CollaboratorCapability[]> = {
  owner: [
    "applications.read", "applications.manage",
    "users.read", "users.manage",
    "roles.read", "roles.manage",
    "connectors.read", "connectors.manage",
    "tenant.members.read", "tenant.members.manage", "tenant.owner.transfer",
    "tenant.config.read", "tenant.config.manage",
    "tenant.capabilities.read", "tenant.capabilities.manage",
    "tenant.domains.read", "tenant.domains.manage",
    "organizations.read", "organizations.manage",
    "webhooks.read", "webhooks.manage", "webhooks.replay",
    "audit.read", "audit.write", "audit.export", "audit.read_sensitive",
    "security.read", "security.manage",
    "operations.read", "operations.manage",
    "database.migrations.read", "database.migrations.manage",
    "project.read", "project.manage",
  ],
  admin: [
    "applications.read", "applications.manage",
    "users.read", "users.manage",
    "roles.read", "roles.manage",
    "connectors.read", "connectors.manage",
    "tenant.members.read", "tenant.members.manage",
    "tenant.config.read", "tenant.config.manage",
    "tenant.capabilities.read", "tenant.capabilities.manage",
    "tenant.domains.read", "tenant.domains.manage",
    "organizations.read", "organizations.manage",
    "webhooks.read", "webhooks.manage", "webhooks.replay",
    "audit.read", "audit.write", "audit.export",
    "security.read", "security.manage",
    "operations.read", "operations.manage",
    "database.migrations.read", "database.migrations.manage",
    "project.read", "project.manage",
  ],
  member: ["tenant.members.read", "organizations.read", "webhooks.read", "audit.read"],
  viewer: ["tenant.members.read", "organizations.read", "webhooks.read", "audit.read"],
};

export interface CapabilityGroup {
  id: string;
  labelKey: string;
  capabilities: readonly CollaboratorCapability[];
}

export const CAPABILITY_GROUPS: readonly CapabilityGroup[] = [
  {
    id: "project",
    labelKey: "Collaborators.group_project",
    capabilities: [
      "project.read", "project.manage",
      "tenant.config.read", "tenant.config.manage",
      "tenant.capabilities.read", "tenant.capabilities.manage",
      "tenant.domains.read", "tenant.domains.manage",
    ],
  },
  {
    id: "members",
    labelKey: "Collaborators.group_members",
    capabilities: [
      "tenant.members.read", "tenant.members.manage", "tenant.owner.transfer",
      "organizations.read", "organizations.manage",
    ],
  },
  {
    id: "database",
    labelKey: "Collaborators.group_database",
    capabilities: ["database.migrations.read", "database.migrations.manage"],
  },
  {
    id: "applications",
    labelKey: "Collaborators.group_applications",
    capabilities: [
      "applications.read", "applications.manage",
      "connectors.read", "connectors.manage",
    ],
  },
  {
    id: "users",
    labelKey: "Collaborators.group_users",
    capabilities: [
      "users.read", "users.manage",
      "roles.read", "roles.manage",
    ],
  },
  {
    id: "webhooks",
    labelKey: "Collaborators.group_webhooks",
    capabilities: [
      "webhooks.read", "webhooks.manage", "webhooks.replay",
      "operations.read", "operations.manage",
    ],
  },
  {
    id: "audit",
    labelKey: "Collaborators.group_audit",
    capabilities: [
      "audit.read", "audit.write", "audit.export", "audit.read_sensitive",
      "security.read", "security.manage",
    ],
  },
];

export interface CollaboratorRecord {
  id: string;
  project_ref: string;
  principal_id: string;
  email: string | null;
  role: CollaboratorRole;
  status: CollaboratorStatus;
  created_by: string | null;
  created_at: string;
  updated_at: string;
  capability_allowlist: string[] | null;
  capabilities: string[];
}

export interface CollaboratorInvitation {
  id: string;
  project_ref: string;
  email: string;
  role: CollaboratorRole;
  status: InvitationStatus;
  invited_by: string | null;
  expires_at: string;
  accepted_at: string | null;
  created_at: string;
  token?: string;
}

export class CollaboratorAccessError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = "CollaboratorAccessError";
    this.status = status;
  }
}

function asRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Invalid collaborator payload");
  }
  return Object.fromEntries(Object.entries(value));
}

function asText(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

function asRole(value: unknown): CollaboratorRole {
  if (value === "owner" || value === "admin" || value === "member" || value === "viewer") {
    return value;
  }
  throw new Error("Invalid collaborator role");
}

function asStatus(value: unknown): CollaboratorStatus {
  if (value === "active" || value === "suspended") return value;
  throw new Error("Invalid collaborator status");
}

function asInvitationStatus(value: unknown): InvitationStatus {
  if (value === "pending" || value === "accepted" || value === "revoked" || value === "expired") {
    return value;
  }
  return "pending";
}

export function parseCollaboratorRecord(raw: unknown): CollaboratorRecord {
  const row = asRecord(raw);
  const role = asRole(row.role);
  const allowlist = Array.isArray(row.capability_allowlist)
    ? row.capability_allowlist.filter((entry): entry is string => typeof entry === "string")
    : null;
  const capabilities = Array.isArray(row.capabilities)
    ? row.capabilities.filter((entry): entry is string => typeof entry === "string")
    : [...ROLE_CAPABILITIES[role]];
  const id = asText(row.id);
  const projectRef = asText(row.project_ref);
  const principalId = asText(row.principal_id);
  if (!id || !projectRef || !principalId) throw new Error("Missing collaborator identity");
  return {
    id,
    project_ref: projectRef,
    principal_id: principalId,
    email: typeof row.email === "string" ? row.email : null,
    role,
    status: asStatus(row.status),
    created_by: typeof row.created_by === "string" ? row.created_by : null,
    created_at: asText(row.created_at),
    updated_at: asText(row.updated_at),
    capability_allowlist: allowlist,
    capabilities,
  };
}

export function parseCollaboratorList(payload: unknown): CollaboratorRecord[] {
  const obj = asRecord(payload);
  if (!Array.isArray(obj.items)) throw new Error("Missing collaborator items");
  return obj.items.map(parseCollaboratorRecord);
}

export function parseInvitationRecord(raw: unknown): CollaboratorInvitation {
  const row = asRecord(raw);
  const id = asText(row.id);
  const projectRef = asText(row.project_ref);
  const email = asText(row.email);
  if (!id || !projectRef || !email) throw new Error("Missing invitation identity");
  return {
    id,
    project_ref: projectRef,
    email,
    role: asRole(row.role),
    status: asInvitationStatus(row.effective_status ?? row.status),
    invited_by: typeof row.invited_by === "string" ? row.invited_by : null,
    expires_at: asText(row.expires_at),
    accepted_at: typeof row.accepted_at === "string" ? row.accepted_at : null,
    created_at: asText(row.created_at),
    token: typeof row.token === "string" ? row.token : undefined,
  };
}

export function parseInvitationList(payload: unknown): CollaboratorInvitation[] {
  const obj = asRecord(payload);
  if (!Array.isArray(obj.items)) throw new Error("Missing invitation items");
  return obj.items.map(parseInvitationRecord);
}

async function checkedApiFetch(
  request: (url: string, options?: RequestInit) => Promise<Response>,
  url: string,
  options?: RequestInit,
): Promise<Response> {
  const res = await request(url, options);
  if (res.status === 403 || res.status === 401) {
    throw new CollaboratorAccessError(res.status, "Insufficient collaborator permissions");
  }
  return res;
}

export function loadCollaborators(
  ref: string,
  request: (url: string, options?: RequestInit) => Promise<Response>,
  signal: AbortSignal,
): Promise<CollaboratorRecord[]> {
  return requestValidatedJson(
    `/v1/projects/${encodeURIComponent(ref)}/collaborators`,
    (url, opts) => checkedApiFetch(request, url, opts),
    parseCollaboratorList,
    { signal, cache: "no-store" },
  );
}

export function loadCollaboratorInvitations(
  ref: string,
  request: (url: string, options?: RequestInit) => Promise<Response>,
  signal: AbortSignal,
): Promise<CollaboratorInvitation[]> {
  return requestValidatedJson(
    `/v1/projects/${encodeURIComponent(ref)}/collaborator-invitations`,
    (url, opts) => checkedApiFetch(request, url, opts),
    parseInvitationList,
    { signal, cache: "no-store" },
  );
}

export async function updateCollaborator(
  ref: string,
  collaboratorId: string,
  body: { role?: CollaboratorRole; status?: CollaboratorStatus },
  request: (url: string, options?: RequestInit) => Promise<Response>,
): Promise<CollaboratorRecord> {
  return requestValidatedJson(
    `/v1/projects/${encodeURIComponent(ref)}/collaborators/${encodeURIComponent(collaboratorId)}`,
    (url, opts) => checkedApiFetch(request, url, opts),
    parseCollaboratorRecord,
    {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    },
  );
}

export async function removeCollaborator(
  ref: string,
  collaboratorId: string,
  request: (url: string, options?: RequestInit) => Promise<Response>,
): Promise<void> {
  const res = await checkedApiFetch(
    request,
    `/v1/projects/${encodeURIComponent(ref)}/collaborators/${encodeURIComponent(collaboratorId)}`,
    { method: "DELETE" },
  );
  if (!res.ok) {
    const body = await res.json().catch(() => ({})) as { message?: string; error?: string };
    throw new Error(body.message || body.error || "Failed to remove collaborator");
  }
}

export async function inviteCollaborator(
  ref: string,
  body: { email: string; role: CollaboratorRole; ttl_hours?: number },
  request: (url: string, options?: RequestInit) => Promise<Response>,
): Promise<CollaboratorInvitation> {
  return requestValidatedJson(
    `/v1/projects/${encodeURIComponent(ref)}/collaborator-invitations`,
    (url, opts) => checkedApiFetch(request, url, opts),
    parseInvitationRecord,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    },
    { statuses: [201, 200] },
  );
}

export async function resendCollaboratorInvitation(
  ref: string,
  invitationId: string,
  request: (url: string, options?: RequestInit) => Promise<Response>,
): Promise<CollaboratorInvitation> {
  return requestValidatedJson(
    `/v1/projects/${encodeURIComponent(ref)}/collaborator-invitations/${encodeURIComponent(invitationId)}/resend`,
    (url, opts) => checkedApiFetch(request, url, opts),
    parseInvitationRecord,
    { method: "POST" },
  );
}

export async function revokeCollaboratorInvitation(
  ref: string,
  invitationId: string,
  request: (url: string, options?: RequestInit) => Promise<Response>,
): Promise<void> {
  const res = await checkedApiFetch(
    request,
    `/v1/projects/${encodeURIComponent(ref)}/collaborator-invitations/${encodeURIComponent(invitationId)}`,
    { method: "DELETE" },
  );
  if (!res.ok) {
    const body = await res.json().catch(() => ({})) as { message?: string; error?: string };
    throw new Error(body.message || body.error || "Failed to revoke invitation");
  }
}
