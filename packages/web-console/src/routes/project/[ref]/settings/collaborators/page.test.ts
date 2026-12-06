import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import {
  CAPABILITY_GROUPS,
  ROLE_CAPABILITIES,
  parseCollaboratorList,
  parseInvitationList,
} from "$lib/project-collaborators";

const pageSource = readFileSync(new URL("./+page.svelte", import.meta.url), "utf8");
const layoutSource = readFileSync(new URL("../+layout.svelte", import.meta.url), "utf8");

describe("project collaborators & RBAC contract", () => {
  test("mirrors owner/admin/member/viewer capability boundaries without gaps", () => {
    expect(ROLE_CAPABILITIES.owner).toContain("tenant.owner.transfer");
    expect(ROLE_CAPABILITIES.owner).toContain("audit.read_sensitive");
    expect(ROLE_CAPABILITIES.admin).not.toContain("tenant.owner.transfer");
    expect(ROLE_CAPABILITIES.admin).not.toContain("audit.read_sensitive");
    expect(ROLE_CAPABILITIES.member).toEqual(["tenant.members.read", "organizations.read", "webhooks.read", "audit.read"]);
    expect(ROLE_CAPABILITIES.viewer).toEqual(ROLE_CAPABILITIES.member);

    const grouped = new Set(CAPABILITY_GROUPS.flatMap((group) => group.capabilities));
    for (const cap of ROLE_CAPABILITIES.owner) {
      expect(grouped.has(cap)).toBe(true);
    }
  });

  test("decodes collaborator and invitation API lists safely", () => {
    const members = parseCollaboratorList({
      items: [
        {
          id: "c1",
          project_ref: "demo-app",
          principal_id: "u1",
          email: "owner@example.com",
          role: "owner",
          status: "active",
          created_by: "system",
          created_at: "2026-12-01T00:00:00Z",
          updated_at: "2026-12-01T00:00:00Z",
          capability_allowlist: null,
          capabilities: [...ROLE_CAPABILITIES.owner],
        },
      ],
    });
    expect(members).toHaveLength(1);
    expect(members[0]?.role).toBe("owner");

    const invitations = parseInvitationList({
      items: [
        {
          id: "inv1",
          project_ref: "demo-app",
          email: "dev@example.com",
          role: "member",
          status: "pending",
          effective_status: "expired",
          invited_by: "u1",
          expires_at: "2026-12-02T00:00:00Z",
          accepted_at: null,
          created_at: "2026-12-01T00:00:00Z",
        },
      ],
    });
    expect(invitations[0]?.status).toBe("expired");
    expect(() => parseCollaboratorList({ items: [{ role: "invalid" }] })).toThrow();
  });

  test("wires settings tab and handles 403 read-only fallback cleanly", () => {
    expect(layoutSource).toContain('id: "collaborators"');
    expect(pageSource).toContain("CollaboratorAccessError");
    expect(pageSource).toContain("CAPABILITY_GROUPS");
  });
});
