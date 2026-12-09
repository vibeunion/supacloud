import { join, resolve } from "node:path";
import {
    detectProjectFrontendFramework,
    resolveFrontendFramework,
    type FrontendFramework,
} from "./app-frontend-templates";

export interface MembersScaffoldInput {
    readonly root: string;
    readonly dir?: string;
    readonly permission?: string;
    readonly frontend?: FrontendFramework;
}

export interface MembersScaffoldFile {
    readonly path: string;
    readonly content: string;
}

export interface MembersScaffoldResult {
    readonly slug: "members";
    readonly className: "Members";
    readonly modelSchema: "public";
    readonly modelTable: "tenant_memberships";
    readonly modulePath: string;
    readonly moduleSymbol: "MembersModule";
    readonly migrationCandidatePath: string;
    readonly frontendPanelPath?: string;
    readonly files: readonly MembersScaffoldFile[];
}

function buildMembersPanelReact(): string {
    return `import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { createProcedureMutationController, createProcedureQuerySubscription, type ProcedureQuerySnapshot } from "@supacloud/query";
import { bindSliceRealtime, createUserApi, formatApiError, queryClient } from "../../lib/api";

type MemberRole = "member" | "admin" | "owner";

interface MemberRow {
  readonly id: string;
  readonly email: string;
  readonly role: MemberRole;
  readonly status: string;
  readonly permissions: readonly string[];
}

export function MembersPanel({ userKey }: { userKey: string }) {
  const api = useMemo(() => createUserApi(userKey), [userKey]);
  const [email, setEmail] = useState("");
  const [role, setRole] = useState<MemberRole>("member");
  const [permsText, setPermsText] = useState("orders:read");
  const [actionError, setActionError] = useState<string | null>(null);

  const [listState, setListState] = useState<ProcedureQuerySnapshot<unknown>>({
    data: undefined,
    error: null,
    status: "pending",
    isPending: true,
    isFetching: true,
    isError: false,
    isSuccess: false,
  });

  useEffect(() => {
    const listSub = createProcedureQuerySubscription(queryClient, api.members.list.queryOptions({}));
    const unsub = listSub.subscribe(setListState);
    const rt = bindSliceRealtime({
      userKey,
      schema: "public",
      table: "tenant_memberships",
      tags: ["members.list"],
    });
    return () => {
      unsub();
      listSub.destroy();
      void rt.unsubscribe();
    };
  }, [api, userKey]);

  const makeInviteCtrl = () => createProcedureMutationController(queryClient, api.members.invite.mutationOptions({ queryClient }));
  const makeRoleCtrl = () => createProcedureMutationController(queryClient, api.members.updateRole.mutationOptions({ queryClient }));
  const makeRevokeCtrl = () => createProcedureMutationController(queryClient, api.members.revoke.mutationOptions({ queryClient }));
  const inviteCtrlRef = useRef<ReturnType<typeof makeInviteCtrl> | null>(null);
  const roleCtrlRef = useRef<ReturnType<typeof makeRoleCtrl> | null>(null);
  const revokeCtrlRef = useRef<ReturnType<typeof makeRevokeCtrl> | null>(null);

  useEffect(() => {
    const inviteCtrl = makeInviteCtrl();
    const roleCtrl = makeRoleCtrl();
    const revokeCtrl = makeRevokeCtrl();
    inviteCtrlRef.current = inviteCtrl;
    roleCtrlRef.current = roleCtrl;
    revokeCtrlRef.current = revokeCtrl;
    return () => {
      inviteCtrl.destroy();
      roleCtrl.destroy();
      revokeCtrl.destroy();
      if (inviteCtrlRef.current === inviteCtrl) inviteCtrlRef.current = null;
      if (roleCtrlRef.current === roleCtrl) roleCtrlRef.current = null;
      if (revokeCtrlRef.current === revokeCtrl) revokeCtrlRef.current = null;
    };
  }, [api]);

  async function handleInvite(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const ctrl = inviteCtrlRef.current;
    if (!ctrl) return;
    setActionError(null);
    const permissions = permsText.split(",").map((p) => p.trim()).filter(Boolean);
    try {
      await ctrl.mutateAsync({
        input: { body: { email: email.trim(), role, permissions } },
        execution: { idempotencyKey: crypto.randomUUID() },
      });
      setEmail("");
    } catch (err) {
      setActionError(formatApiError(err));
    }
  }

  async function handleRoleChange(member: MemberRow, nextRole: MemberRole) {
    const ctrl = roleCtrlRef.current;
    if (!ctrl) return;
    setActionError(null);
    try {
      await ctrl.mutateAsync({
        input: { params: { id: member.id }, body: { role: nextRole, permissions: [...member.permissions] } },
        execution: { idempotencyKey: crypto.randomUUID() },
      });
    } catch (err) {
      setActionError(formatApiError(err));
    }
  }

  async function handleRevoke(member: MemberRow) {
    const ctrl = revokeCtrlRef.current;
    if (!ctrl) return;
    setActionError(null);
    try {
      await ctrl.mutateAsync({
        input: { params: { id: member.id } },
        execution: { idempotencyKey: crypto.randomUUID() },
      });
    } catch (err) {
      setActionError(formatApiError(err));
    }
  }

  const rows = Array.isArray(listState.data) ? (listState.data as MemberRow[]) : [];

  return (
    <div data-testid="members-panel" className="rounded-xl border border-slate-800 bg-slate-900 p-4 space-y-4">
      <h3 className="text-sm font-semibold text-white">Tenant Members & RBAC</h3>
      <form data-testid="members-invite-form" onSubmit={(e) => void handleInvite(e)} className="flex flex-wrap items-center gap-2">
        <input
          data-testid="members-invite-email"
          type="email"
          required
          value={email}
          onChange={(e) => setEmail(e.target.value)}
          placeholder="teammate@example.com"
          className="min-w-44 flex-1 rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 text-sm text-white"
        />
        <select
          data-testid="members-invite-role"
          aria-label="role"
          value={role}
          onChange={(e) => {
            const v = e.target.value;
            setRole(v === "admin" || v === "owner" ? v : "member");
          }}
          className="rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 text-sm text-white"
        >
          <option value="member">member</option>
          <option value="admin">admin</option>
          <option value="owner">owner</option>
        </select>
        <input
          data-testid="members-invite-perms"
          value={permsText}
          onChange={(e) => setPermsText(e.target.value)}
          placeholder="permissions (comma separated)"
          className="min-w-44 flex-1 rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 text-sm text-white"
        />
        <button data-testid="members-invite-submit" type="submit" className="rounded-lg bg-emerald-500 px-3 py-1.5 text-sm font-medium text-slate-950">Invite</button>
      </form>
      {actionError && <div data-testid="members-error" className="rounded border border-rose-500/40 bg-rose-950/50 px-3 py-2 text-xs text-rose-200">{actionError}</div>}
      <ul className="space-y-2">
        {rows.map((member) => (
          <li key={member.id} data-testid="members-row" className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-slate-800 bg-slate-950 px-3 py-2 text-sm">
            <div>
              <span className="font-medium text-white">{member.email}</span>
              <span className="ml-2 text-xs text-slate-400">({member.role} · {member.status})</span>
            </div>
            <div className="flex items-center gap-1.5">
              <button data-testid="members-toggle-admin" type="button" onClick={() => void handleRoleChange(member, member.role === "admin" ? "member" : "admin")} className="rounded border border-slate-700 px-2 py-1 text-xs text-slate-200">
                Toggle Admin
              </button>
              <button data-testid="members-revoke-btn" type="button" onClick={() => void handleRevoke(member)} className="rounded border border-rose-500/40 px-2 py-1 text-xs text-rose-300">
                Revoke
              </button>
            </div>
          </li>
        ))}
      </ul>
    </div>
  );
}
`;
}

function buildMembersPanelVue(): string {
    return `<script setup lang="ts">
import { computed, onUnmounted, ref } from "vue";
import { createProcedureMutationController, createProcedureQuerySubscription } from "@supacloud/query";
import { bindSliceRealtime, createUserApi, formatApiError, queryClient } from "../../lib/api";

type MemberRole = "member" | "admin" | "owner";

interface MemberRow {
  readonly id: string;
  readonly email: string;
  readonly role: MemberRole;
  readonly status: string;
  readonly permissions: readonly string[];
}

const props = defineProps<{ userKey: string }>();
const api = createUserApi(props.userKey);
const email = ref("");
const role = ref<MemberRole>("member");
const permsText = ref("orders:read");
const actionError = ref<string | null>(null);

const listSub = createProcedureQuerySubscription(queryClient, api.members.list.queryOptions({}));
const listState = ref(listSub.getSnapshot());
const unsubList = listSub.subscribe((snap) => { listState.value = snap; });
const rt = bindSliceRealtime({
  userKey: props.userKey,
  schema: "public",
  table: "tenant_memberships",
  tags: ["members.list"],
});

const inviteCtrl = createProcedureMutationController(queryClient, api.members.invite.mutationOptions({ queryClient }));
const roleCtrl = createProcedureMutationController(queryClient, api.members.updateRole.mutationOptions({ queryClient }));
const revokeCtrl = createProcedureMutationController(queryClient, api.members.revoke.mutationOptions({ queryClient }));

onUnmounted(() => {
  unsubList();
  listSub.destroy();
  void rt.unsubscribe();
  inviteCtrl.destroy();
  roleCtrl.destroy();
  revokeCtrl.destroy();
});

const rows = computed<MemberRow[]>(() =>
  Array.isArray(listState.value.data) ? (listState.value.data as MemberRow[]) : [],
);

async function handleInvite() {
  actionError.value = null;
  const permissions = permsText.value.split(",").map((p) => p.trim()).filter(Boolean);
  try {
    await inviteCtrl.mutateAsync({
      input: { body: { email: email.value.trim(), role: role.value, permissions } },
      execution: { idempotencyKey: crypto.randomUUID() },
    });
    email.value = "";
  } catch (err) {
    actionError.value = formatApiError(err);
  }
}

async function handleRoleChange(member: MemberRow, nextRole: MemberRole) {
  actionError.value = null;
  try {
    await roleCtrl.mutateAsync({
      input: { params: { id: member.id }, body: { role: nextRole, permissions: [...member.permissions] } },
      execution: { idempotencyKey: crypto.randomUUID() },
    });
  } catch (err) {
    actionError.value = formatApiError(err);
  }
}

async function handleRevoke(member: MemberRow) {
  actionError.value = null;
  try {
    await revokeCtrl.mutateAsync({
      input: { params: { id: member.id } },
      execution: { idempotencyKey: crypto.randomUUID() },
    });
  } catch (err) {
    actionError.value = formatApiError(err);
  }
}
</script>

<template>
  <div data-testid="members-panel" class="rounded-xl border border-slate-800 bg-slate-900 p-4 space-y-4">
    <h3 class="text-sm font-semibold text-white">Tenant Members &amp; RBAC</h3>
    <form data-testid="members-invite-form" @submit.prevent="handleInvite" class="flex flex-wrap items-center gap-2">
      <input data-testid="members-invite-email" v-model="email" type="email" required placeholder="teammate@example.com" class="min-w-44 flex-1 rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 text-sm text-white" />
      <select data-testid="members-invite-role" v-model="role" aria-label="role" class="rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 text-sm text-white">
        <option value="member">member</option>
        <option value="admin">admin</option>
        <option value="owner">owner</option>
      </select>
      <input data-testid="members-invite-perms" v-model="permsText" placeholder="permissions (comma separated)" class="min-w-44 flex-1 rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 text-sm text-white" />
      <button data-testid="members-invite-submit" type="submit" class="rounded-lg bg-emerald-500 px-3 py-1.5 text-sm font-medium text-slate-950">Invite</button>
    </form>
    <div v-if="actionError" data-testid="members-error" class="rounded border border-rose-500/40 bg-rose-950/50 px-3 py-2 text-xs text-rose-200">{{ actionError }}</div>
    <ul class="space-y-2">
      <li v-for="member in rows" :key="member.id" data-testid="members-row" class="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-slate-800 bg-slate-950 px-3 py-2 text-sm">
        <div>
          <span class="font-medium text-white">{{ member.email }}</span>
          <span class="ml-2 text-xs text-slate-400">({{ member.role }} · {{ member.status }})</span>
        </div>
        <div class="flex items-center gap-1.5">
          <button data-testid="members-toggle-admin" type="button" @click="handleRoleChange(member, member.role === 'admin' ? 'member' : 'admin')" class="rounded border border-slate-700 px-2 py-1 text-xs text-slate-200">
            Toggle Admin
          </button>
          <button data-testid="members-revoke-btn" type="button" @click="handleRevoke(member)" class="rounded border border-rose-500/40 px-2 py-1 text-xs text-rose-300">
            Revoke
          </button>
        </div>
      </li>
    </ul>
  </div>
</template>
`;
}

function buildMembersPanelSvelte(): string {
    return `<script lang="ts">
import { onDestroy } from "svelte";
import { createProcedureMutationController, createProcedureQuerySubscription } from "@supacloud/query";
import { bindSliceRealtime, createUserApi, formatApiError, queryClient } from "../../lib/api";

type MemberRole = "member" | "admin" | "owner";

interface MemberRow {
  readonly id: string;
  readonly email: string;
  readonly role: MemberRole;
  readonly status: string;
  readonly permissions: readonly string[];
}

let { userKey }: { userKey: string } = $props();
const api = createUserApi(userKey);
let email = $state("");
let role = $state<MemberRole>("member");
let permsText = $state("orders:read");
let actionError = $state<string | null>(null);

const listSub = createProcedureQuerySubscription(queryClient, api.members.list.queryOptions({}));
const rt = bindSliceRealtime({
  userKey,
  schema: "public",
  table: "tenant_memberships",
  tags: ["members.list"],
});

const inviteCtrl = createProcedureMutationController(queryClient, api.members.invite.mutationOptions({ queryClient }));
const roleCtrl = createProcedureMutationController(queryClient, api.members.updateRole.mutationOptions({ queryClient }));
const revokeCtrl = createProcedureMutationController(queryClient, api.members.revoke.mutationOptions({ queryClient }));

onDestroy(() => {
  listSub.destroy();
  void rt.unsubscribe();
  inviteCtrl.destroy();
  roleCtrl.destroy();
  revokeCtrl.destroy();
});

async function handleInvite(event: SubmitEvent) {
  event.preventDefault();
  actionError = null;
  const permissions = permsText.split(",").map((p) => p.trim()).filter(Boolean);
  try {
    await inviteCtrl.mutateAsync({
      input: { body: { email: email.trim(), role, permissions } },
      execution: { idempotencyKey: crypto.randomUUID() },
    });
    email = "";
  } catch (err) {
    actionError = formatApiError(err);
  }
}

async function handleRoleChange(member: MemberRow, nextRole: MemberRole) {
  actionError = null;
  try {
    await roleCtrl.mutateAsync({
      input: { params: { id: member.id }, body: { role: nextRole, permissions: [...member.permissions] } },
      execution: { idempotencyKey: crypto.randomUUID() },
    });
  } catch (err) {
    actionError = formatApiError(err);
  }
}

async function handleRevoke(member: MemberRow) {
  actionError = null;
  try {
    await revokeCtrl.mutateAsync({
      input: { params: { id: member.id } },
      execution: { idempotencyKey: crypto.randomUUID() },
    });
  } catch (err) {
    actionError = formatApiError(err);
  }
}

let rows = $derived(Array.isArray($listSub.data) ? ($listSub.data as MemberRow[]) : []);
</script>

<div data-testid="members-panel" class="rounded-xl border border-slate-800 bg-slate-900 p-4 space-y-4">
  <h3 class="text-sm font-semibold text-white">Tenant Members & RBAC</h3>
  <form data-testid="members-invite-form" onsubmit={handleInvite} class="flex flex-wrap items-center gap-2">
    <input data-testid="members-invite-email" bind:value={email} type="email" required placeholder="teammate@example.com" class="min-w-44 flex-1 rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 text-sm text-white" />
    <select data-testid="members-invite-role" bind:value={role} aria-label="role" class="rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 text-sm text-white">
      <option value="member">member</option>
      <option value="admin">admin</option>
      <option value="owner">owner</option>
    </select>
    <input data-testid="members-invite-perms" bind:value={permsText} placeholder="permissions (comma separated)" class="min-w-44 flex-1 rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 text-sm text-white" />
    <button data-testid="members-invite-submit" type="submit" class="rounded-lg bg-emerald-500 px-3 py-1.5 text-sm font-medium text-slate-950">Invite</button>
  </form>
  {#if actionError}
    <div data-testid="members-error" class="rounded border border-rose-500/40 bg-rose-950/50 px-3 py-2 text-xs text-rose-200">{actionError}</div>
  {/if}
  <ul class="space-y-2">
    {#each rows as member (member.id)}
      <li data-testid="members-row" class="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-slate-800 bg-slate-950 px-3 py-2 text-sm">
        <div>
          <span class="font-medium text-white">{member.email}</span>
          <span class="ml-2 text-xs text-slate-400">({member.role} · {member.status})</span>
        </div>
        <div class="flex items-center gap-1.5">
          <button data-testid="members-toggle-admin" type="button" onclick={() => void handleRoleChange(member, member.role === "admin" ? "member" : "admin")} class="rounded border border-slate-700 px-2 py-1 text-xs text-slate-200">
            Toggle Admin
          </button>
          <button data-testid="members-revoke-btn" type="button" onclick={() => void handleRevoke(member)} class="rounded border border-rose-500/40 px-2 py-1 text-xs text-rose-300">
            Revoke
          </button>
        </div>
      </li>
    {/each}
  </ul>
</div>
`;
}

export function buildMembersScaffold(input: MembersScaffoldInput): MembersScaffoldResult {
    const root = resolve(input.root);
    const dir = (input.dir ?? "src/features").replace(/^\/+|\/+$/g, "");
    const permission = input.permission?.trim() || "members:manage";
    const resolvedFrontend = input.frontend !== undefined
        ? resolveFrontendFramework(input.frontend)
        : detectProjectFrontendFramework(root);

    const contractsContent = `import { Type, type Static } from "typebox";

export const MemberRoleSchema = Type.Union([
  Type.Literal("member"),
  Type.Literal("admin"),
  Type.Literal("owner"),
]);
export type MemberRole = Static<typeof MemberRoleSchema>;

export const MemberStatusSchema = Type.Union([
  Type.Literal("invited"),
  Type.Literal("active"),
  Type.Literal("revoked"),
]);
export type MemberStatus = Static<typeof MemberStatusSchema>;

export const TenantMember = Type.Object({
  id: Type.String({ minLength: 1, maxLength: 128 }),
  tenantId: Type.String({ minLength: 1, maxLength: 128 }),
  email: Type.String({ minLength: 3, maxLength: 254 }),
  role: MemberRoleSchema,
  status: MemberStatusSchema,
  permissions: Type.Array(Type.String({ minLength: 1, maxLength: 128 })),
}, { additionalProperties: false });
export type TenantMember = Static<typeof TenantMember>;

export const MembersListResponse = Type.Array(TenantMember);
export type MembersListResponse = Static<typeof MembersListResponse>;

export const MembersParams = Type.Object({
  id: Type.String({ minLength: 1, maxLength: 128 }),
}, { additionalProperties: false });
export type MembersParams = Static<typeof MembersParams>;

export const InviteMemberInput = Type.Object({
  email: Type.String({ minLength: 3, maxLength: 254 }),
  role: MemberRoleSchema,
  permissions: Type.Array(Type.String({ minLength: 1, maxLength: 128 })),
}, { additionalProperties: false });
export type InviteMemberInput = Static<typeof InviteMemberInput>;

export const UpdateMemberRoleBody = Type.Object({
  role: MemberRoleSchema,
  permissions: Type.Array(Type.String({ minLength: 1, maxLength: 128 })),
}, { additionalProperties: false });
export type UpdateMemberRoleBody = Static<typeof UpdateMemberRoleBody>;

export const UpdateMemberRoleInput = Type.Object({
  id: Type.String({ minLength: 1, maxLength: 128 }),
  role: MemberRoleSchema,
  permissions: Type.Array(Type.String({ minLength: 1, maxLength: 128 })),
}, { additionalProperties: false });
export type UpdateMemberRoleInput = Static<typeof UpdateMemberRoleInput>;

export const RevokeMemberInput = Type.Object({
  id: Type.String({ minLength: 1, maxLength: 128 }),
}, { additionalProperties: false });
export type RevokeMemberInput = Static<typeof RevokeMemberInput>;

export const MemberDecision = Type.Object({
  outcome: Type.Union([Type.Literal("applied"), Type.Literal("conflict")]),
  member: Type.Union([TenantMember, Type.Null()]),
}, { additionalProperties: false });
export type MemberDecision = Static<typeof MemberDecision>;

export const MemberReceipt = Type.Object({
  tenantId: Type.String(),
  actorId: Type.String(),
  command: Type.String(),
  operationId: Type.String({ minLength: 1 }),
  dispatchKey: Type.String(),
  status: Type.Literal("confirmed"),
  audit: Type.Literal("complete"),
  result: MemberDecision,
}, { additionalProperties: false });
export type MemberReceipt = Static<typeof MemberReceipt>;

export const MembersKeyHeaders = Type.Object({
  "idempotency-key": Type.String({ minLength: 1, maxLength: 512 }),
});

export interface MembersPort {
  list(context: unknown): Promise<MembersListResponse>;
  invite(context: unknown, idempotencyKey: string, input: InviteMemberInput): Promise<MemberReceipt>;
  updateRole(context: unknown, idempotencyKey: string, input: UpdateMemberRoleInput): Promise<MemberReceipt>;
  revoke(context: unknown, idempotencyKey: string, input: RevokeMemberInput): Promise<MemberReceipt>;
}
`;

    const commandsContent = `import { Command, type ModelCommandPrincipal } from "@supacloud/app/core";
import { plaintextCommandInput } from "@supacloud/commands";
import { createTypeBoxTransactionalCommand } from "@supacloud/commands/typebox";
import {
  CommandError,
  type CommandIdentity,
  type CommandStore,
  type DurableCommandReceipt,
} from "@supacloud/contracts";
import {
  InviteMemberInput,
  MemberDecision,
  RevokeMemberInput,
  UpdateMemberRoleInput,
  type TenantMember,
} from "./members.contracts";

export interface MembershipStore {
  upsertMember(tenantId: string, actorId: string, input: InviteMemberInput): Promise<TenantMember>;
  updateRole(tenantId: string, actorId: string, input: UpdateMemberRoleInput): Promise<TenantMember | null>;
  revokeMember(tenantId: string, actorId: string, input: RevokeMemberInput): Promise<TenantMember | null>;
}

function canManageMembers(principal: ModelCommandPrincipal, permission: string): boolean {
  const perms = principal.permissions ?? [];
  return perms.includes(permission) || perms.includes("*");
}

@Command({
  name: "members.invite",
  permission: ${JSON.stringify(permission)},
  transaction: "required",
  idempotency: "required",
  audit: "members.invite.completed",
})
export class InviteMember {
  readonly name = "members.invite";
  readonly permission = ${JSON.stringify(permission)};
  readonly auditEvent = "members.invite.completed";
  private readonly runner: {
    execute(
      identity: CommandIdentity,
      idempotencyKey: string,
      input: InviteMemberInput,
    ): Promise<DurableCommandReceipt<MemberDecision>>;
  };

  constructor(
    private readonly store: CommandStore<MembershipStore>,
    private readonly principal: ModelCommandPrincipal,
  ) {
    this.runner = createTypeBoxTransactionalCommand({
      store: this.store,
      name: this.name,
      schemas: { input: InviteMemberInput, result: MemberDecision },
      inputCodec: plaintextCommandInput,
      authorize: () => (canManageMembers(this.principal, this.permission) ? "allow" : "deny"),
      audit: {
        event: this.auditEvent,
        details: (input, result) => ({ email: input.email, role: input.role, outcome: result.outcome }),
      },
      execute: async (tx, input): Promise<MemberDecision> => {
        const member = await tx.upsertMember(this.principal.tenantId, this.principal.id, input);
        return { outcome: "applied", member };
      },
    });
  }

  execute(
    identity: CommandIdentity,
    idempotencyKey: string,
    input: InviteMemberInput,
  ): Promise<DurableCommandReceipt<MemberDecision>> {
    return this.runner.execute(identity, idempotencyKey, input);
  }
}

@Command({
  name: "members.update_role",
  permission: ${JSON.stringify(permission)},
  transaction: "required",
  idempotency: "required",
  audit: "members.update_role.completed",
})
export class UpdateMemberRole {
  readonly name = "members.update_role";
  readonly permission = ${JSON.stringify(permission)};
  readonly auditEvent = "members.update_role.completed";
  private readonly runner: {
    execute(
      identity: CommandIdentity,
      idempotencyKey: string,
      input: UpdateMemberRoleInput,
    ): Promise<DurableCommandReceipt<MemberDecision>>;
  };

  constructor(
    private readonly store: CommandStore<MembershipStore>,
    private readonly principal: ModelCommandPrincipal,
  ) {
    this.runner = createTypeBoxTransactionalCommand({
      store: this.store,
      name: this.name,
      schemas: { input: UpdateMemberRoleInput, result: MemberDecision },
      inputCodec: plaintextCommandInput,
      authorize: () => (canManageMembers(this.principal, this.permission) ? "allow" : "deny"),
      audit: {
        event: this.auditEvent,
        details: (input, result) => ({ id: input.id, role: input.role, outcome: result.outcome }),
      },
      execute: async (tx, input): Promise<MemberDecision> => {
        const member = await tx.updateRole(this.principal.tenantId, this.principal.id, input);
        return member ? { outcome: "applied", member } : { outcome: "conflict", member: null };
      },
    });
  }

  execute(
    identity: CommandIdentity,
    idempotencyKey: string,
    input: UpdateMemberRoleInput,
  ): Promise<DurableCommandReceipt<MemberDecision>> {
    return this.runner.execute(identity, idempotencyKey, input);
  }
}

@Command({
  name: "members.revoke",
  permission: ${JSON.stringify(permission)},
  transaction: "required",
  idempotency: "required",
  audit: "members.revoke.completed",
})
export class RevokeMember {
  readonly name = "members.revoke";
  readonly permission = ${JSON.stringify(permission)};
  readonly auditEvent = "members.revoke.completed";
  private readonly runner: {
    execute(
      identity: CommandIdentity,
      idempotencyKey: string,
      input: RevokeMemberInput,
    ): Promise<DurableCommandReceipt<MemberDecision>>;
  };

  constructor(
    private readonly store: CommandStore<MembershipStore>,
    private readonly principal: ModelCommandPrincipal,
  ) {
    this.runner = createTypeBoxTransactionalCommand({
      store: this.store,
      name: this.name,
      schemas: { input: RevokeMemberInput, result: MemberDecision },
      inputCodec: plaintextCommandInput,
      authorize: () => (canManageMembers(this.principal, this.permission) ? "allow" : "deny"),
      audit: {
        event: this.auditEvent,
        details: (input, result) => ({ id: input.id, outcome: result.outcome }),
      },
      execute: async (tx, input): Promise<MemberDecision> => {
        const member = await tx.revokeMember(this.principal.tenantId, this.principal.id, input);
        return member ? { outcome: "applied", member } : { outcome: "conflict", member: null };
      },
    });
  }

  execute(
    identity: CommandIdentity,
    idempotencyKey: string,
    input: RevokeMemberInput,
  ): Promise<DurableCommandReceipt<MemberDecision>> {
    return this.runner.execute(identity, idempotencyKey, input);
  }
}

export function createMembersPrincipal(context: unknown): ModelCommandPrincipal {
  if (context === null || typeof context !== "object" || Array.isArray(context)) {
    throw new CommandError("COMMAND_REJECTED");
  }
  let actorId: string = "";
  let tenantId: string = "";
  let permsRaw: unknown;
  for (const [key, value] of Object.entries(context)) {
    if (key === "actorId" && typeof value === "string") actorId = value;
    else if (key === "tenantId" && typeof value === "string") tenantId = value;
    else if (key === "permissions") permsRaw = value;
  }
  if (!actorId || !tenantId) {
    throw new CommandError("COMMAND_REJECTED");
  }
  const permissions = Array.isArray(permsRaw)
    ? permsRaw.filter((entry: unknown): entry is string => typeof entry === "string")
    : [];
  return { id: actorId, tenantId, permissions };
}
`;

    const moduleContent = `import { Effect } from "effect";
import {
  Body,
  Controller,
  Delete,
  Get,
  Headers,
  Inject,
  Injectable,
  InjectionToken,
  Module,
  Optional,
  Param,
  Patch,
  Post,
  REQUEST_CONTEXT,
  STANDARD_GOVERNANCE_ERRORS,
  mapGovernanceError,
  type StandardGovernanceError,
} from "@supacloud/app/core";
import { InviteMember, RevokeMember, UpdateMemberRole } from "./members.commands";
import {
  InviteMemberInput,
  MemberReceipt,
  MembersKeyHeaders,
  MembersListResponse,
  MembersParams,
  UpdateMemberRoleBody,
  type MembersPort,
} from "./members.contracts";

export const MEMBERS_PORT = new InjectionToken<MembersPort>("members.port");

@Injectable({ scope: "request" })
@Controller("/members")
export class MembersController {
  constructor(
    @Optional() @Inject(MEMBERS_PORT) private readonly port: MembersPort | null,
    @Inject(REQUEST_CONTEXT) private readonly context: unknown,
  ) {}

  @Get("/", {
    permission: ${JSON.stringify(permission)},
    tags: ["members.list"],
    responses: { 200: MembersListResponse },
    effect: { required: true, dependencies: [], errors: STANDARD_GOVERNANCE_ERRORS, retry: "none" },
  })
  list(): Effect.Effect<MembersListResponse, StandardGovernanceError, never> {
    const port = this.port;
    if (!port) return Effect.fail({ _tag: "COMMAND_UNAVAILABLE" });
    return Effect.tryPromise({ try: () => port.list(this.context), catch: mapGovernanceError });
  }

  @Post("/invite", {
    permission: ${JSON.stringify(permission)},
    body: InviteMemberInput,
    headers: MembersKeyHeaders,
    idempotency: "required",
    invalidateTags: ["members.list"],
    responses: { 200: MemberReceipt },
    effect: { required: true, dependencies: [], errors: STANDARD_GOVERNANCE_ERRORS, retry: "none" },
  })
  invite(
    @Body() body: InviteMemberInput,
    @Headers("idempotency-key") key: string,
  ): Effect.Effect<MemberReceipt, StandardGovernanceError, never> {
    const port = this.port;
    if (!port) return Effect.fail({ _tag: "COMMAND_UNAVAILABLE" });
    return Effect.tryPromise({ try: () => port.invite(this.context, key, body), catch: mapGovernanceError });
  }

  @Patch("/:id/role", {
    permission: ${JSON.stringify(permission)},
    params: MembersParams,
    body: UpdateMemberRoleBody,
    headers: MembersKeyHeaders,
    idempotency: "required",
    invalidateTags: ["members.list"],
    responses: { 200: MemberReceipt },
    effect: { required: true, dependencies: [], errors: STANDARD_GOVERNANCE_ERRORS, retry: "none" },
  })
  updateRole(
    @Param("id") id: string,
    @Body() body: UpdateMemberRoleBody,
    @Headers("idempotency-key") key: string,
  ): Effect.Effect<MemberReceipt, StandardGovernanceError, never> {
    const port = this.port;
    if (!port) return Effect.fail({ _tag: "COMMAND_UNAVAILABLE" });
    return Effect.tryPromise({
      try: () => port.updateRole(this.context, key, { ...body, id }),
      catch: mapGovernanceError,
    });
  }

  @Delete("/:id", {
    permission: ${JSON.stringify(permission)},
    params: MembersParams,
    headers: MembersKeyHeaders,
    idempotency: "required",
    invalidateTags: ["members.list"],
    responses: { 200: MemberReceipt },
    effect: { required: true, dependencies: [], errors: STANDARD_GOVERNANCE_ERRORS, retry: "none" },
  })
  revoke(
    @Param("id") id: string,
    @Headers("idempotency-key") key: string,
  ): Effect.Effect<MemberReceipt, StandardGovernanceError, never> {
    const port = this.port;
    if (!port) return Effect.fail({ _tag: "COMMAND_UNAVAILABLE" });
    return Effect.tryPromise({ try: () => port.revoke(this.context, key, { id }), catch: mapGovernanceError });
  }
}

@Module({
  name: "members",
  tags: ["type:feature"],
  controllers: [MembersController],
  commands: [InviteMember, UpdateMemberRole, RevokeMember],
})
export class MembersModule {}
`;

    const testContent = `import { describe, expect, test } from "bun:test";
import { mapGovernanceError, type ModelCommandPrincipal } from "@supacloud/app/core";
import type { CommandStore, CommandStoreSession, OperationReference, StoredCommand } from "@supacloud/contracts";
import { InviteMember, RevokeMember, UpdateMemberRole, type MembershipStore } from "./members.commands";
import type { TenantMember } from "./members.contracts";

function createTestMembershipStore(): CommandStore<MembershipStore> {
  const members = new Map<string, TenantMember>();
  const ledger = new Map<string, StoredCommand>();
  const refKey = (ref: OperationReference) => JSON.stringify([ref.tenantId, ref.actorId, ref.command, ref.operationId]);

  const tx: MembershipStore = {
    async upsertMember(tenantId, _actorId, input) {
      const existing = [...members.values()].find((m) => m.tenantId === tenantId && m.email === input.email);
      const id = existing?.id ?? "mem-" + String(members.size + 1);
      const next: TenantMember = {
        id,
        tenantId,
        email: input.email,
        role: input.role,
        status: "invited",
        permissions: [...input.permissions],
      };
      members.set(id, next);
      return next;
    },
    async updateRole(tenantId, _actorId, input) {
      const existing = members.get(input.id);
      if (!existing || existing.tenantId !== tenantId) return null;
      const next: TenantMember = { ...existing, role: input.role, permissions: [...input.permissions], status: "active" };
      members.set(input.id, next);
      return next;
    },
    async revokeMember(tenantId, _actorId, input) {
      const existing = members.get(input.id);
      if (!existing || existing.tenantId !== tenantId) return null;
      const next: TenantMember = { ...existing, status: "revoked" };
      members.set(input.id, next);
      return next;
    },
  };

  return {
    async transaction<T>(run: (session: CommandStoreSession<MembershipStore>) => Promise<T>): Promise<T> {
      return run({
        transaction: tx,
        async lock() {},
        async read(ref) {
          const existing = ledger.get(refKey(ref));
          return existing ? structuredClone(existing) : null;
        },
        async insert(entry) {
          ledger.set(refKey(entry.receipt), structuredClone(entry));
        },
        async confirm(ref, result) {
          const existing = ledger.get(refKey(ref));
          if (existing) {
            ledger.set(refKey(ref), {
              ...existing,
              receipt: {
                ...existing.receipt,
                status: "confirmed",
                result,
              },
            });
          }
        },
        async markUnknown(ref) {
          const existing = ledger.get(refKey(ref));
          if (existing && existing.receipt.status === "pending") {
            ledger.set(refKey(ref), {
              ...existing,
              receipt: {
                tenantId: existing.receipt.tenantId,
                actorId: existing.receipt.actorId,
                command: existing.receipt.command,
                operationId: existing.receipt.operationId,
                dispatchKey: existing.receipt.dispatchKey,
                status: "unknown",
                audit: existing.receipt.audit,
              },
            });
          }
        },
        async audit() {},
        async completeAudit(ref) {
          const existing = ledger.get(refKey(ref));
          if (existing && existing.receipt.status === "confirmed") {
            ledger.set(refKey(ref), {
              ...existing,
              receipt: {
                ...existing.receipt,
                audit: "complete",
              },
            });
          }
        },
      });
    },
  };
}

describe("members slice", () => {
  const identity = { tenantId: "tenant-1", actorId: "admin-1" };
  const allowed: ModelCommandPrincipal = { id: "admin-1", tenantId: "tenant-1", permissions: [${JSON.stringify(permission)}] };
  const denied: ModelCommandPrincipal = { id: "user-2", tenantId: "tenant-1", permissions: [] };

  test("invite -> role update -> revoke + replay + authorization denial", async () => {
    const store = createTestMembershipStore();
    const inviteCmd = new InviteMember(store, allowed);
    const first = await inviteCmd.execute(identity, "inv-1", {
      email: "bob@example.com",
      role: "member",
      permissions: ["orders:read"],
    });
    expect(first.status).toBe("confirmed");
    if (first.status !== "confirmed") throw new Error("Expected confirmed invite receipt");
    expect(first.result.outcome).toBe("applied");
    const memberId = first.result.member!.id;

    const replay = await inviteCmd.execute(identity, "inv-1", {
      email: "bob@example.com",
      role: "member",
      permissions: ["orders:read"],
    });
    expect(replay.operationId).toBe(first.operationId);

    const roleCmd = new UpdateMemberRole(store, allowed);
    const updated = await roleCmd.execute(identity, "role-1", {
      id: memberId,
      role: "admin",
      permissions: ["orders:read", "orders:approve"],
    });
    expect(updated.status).toBe("confirmed");
    if (updated.status !== "confirmed") throw new Error("Expected confirmed role receipt");
    expect(updated.result.member?.role).toBe("admin");

    const revokeCmd = new RevokeMember(store, allowed);
    const revoked = await revokeCmd.execute(identity, "rev-1", { id: memberId });
    expect(revoked.status).toBe("confirmed");
    if (revoked.status !== "confirmed") throw new Error("Expected confirmed revoke receipt");
    expect(revoked.result.member?.status).toBe("revoked");

    const unauth = new InviteMember(store, denied);
    await expect(
      unauth.execute(identity, "inv-denied", { email: "x@example.com", role: "member", permissions: [] }),
    ).rejects.toMatchObject({ code: "COMMAND_REJECTED" });
  });

  test("mapGovernanceError handles unknown failures", () => {
    expect(mapGovernanceError(new Error("boom"))).toEqual({ _tag: "COMMAND_UNAVAILABLE" });
  });
});
`;

    const migrationSql = `-- Candidate tenant membership & RBAC table with RLS (review before moving to supabase/migrations/)
create table if not exists "public"."tenant_memberships" (
  "id" text not null primary key,
  "tenant_id" text not null,
  "user_id" text,
  "email" text not null,
  "role" text not null default 'member',
  "status" text not null default 'invited',
  "permissions" text[] not null default array[]::text[],
  "created_at" timestamptz not null default now()
);

create index if not exists "idx_tenant_memberships_tenant_id" on "public"."tenant_memberships" ("tenant_id");
create unique index if not exists "idx_tenant_memberships_tenant_email" on "public"."tenant_memberships" ("tenant_id", "email");

alter table "public"."tenant_memberships" enable row level security;
alter table "public"."tenant_memberships" force row level security;

drop policy if exists "tenant_memberships_select" on "public"."tenant_memberships";
create policy "tenant_memberships_select" on "public"."tenant_memberships"
  for select to authenticated
  using (
    "tenant_id" = coalesce(auth.jwt() ->> 'tenant_id', auth.jwt() -> 'app_metadata' ->> 'tenant_id')
  );

drop policy if exists "tenant_memberships_manage" on "public"."tenant_memberships";
create policy "tenant_memberships_manage" on "public"."tenant_memberships"
  for all to authenticated
  using (
    "tenant_id" = coalesce(auth.jwt() ->> 'tenant_id', auth.jwt() -> 'app_metadata' ->> 'tenant_id')
  )
  with check (
    "tenant_id" = coalesce(auth.jwt() ->> 'tenant_id', auth.jwt() -> 'app_metadata' ->> 'tenant_id')
  );

grant select, insert, update, delete on "public"."tenant_memberships" to authenticated;
`;

    const modulePath = join(dir, "members", "members.module.ts").replaceAll("\\", "/");
    const migrationCandidatePath = "db/migration-candidates/tenant_memberships.sql";
    const files: MembersScaffoldFile[] = [
        { path: join(dir, "members", "members.contracts.ts").replaceAll("\\", "/"), content: contractsContent },
        { path: join(dir, "members", "members.commands.ts").replaceAll("\\", "/"), content: commandsContent },
        { path: modulePath, content: moduleContent },
        { path: join(dir, "members", "members.test.ts").replaceAll("\\", "/"), content: testContent },
        { path: migrationCandidatePath, content: migrationSql },
    ];

    let frontendPanelPath: string | undefined;
    if (resolvedFrontend !== "none") {
        const panelExt = resolvedFrontend === "react" ? "tsx" : resolvedFrontend;
        const panelFileName = `MembersPanel.${panelExt}`;
        if (resolvedFrontend === "react") {
            frontendPanelPath = "web/src/features/members/MembersPanel.tsx";
            files.push({ path: frontendPanelPath, content: buildMembersPanelReact() });
        } else if (resolvedFrontend === "vue") {
            frontendPanelPath = "web/src/features/members/MembersPanel.vue";
            files.push({ path: frontendPanelPath, content: buildMembersPanelVue() });
        } else {
            frontendPanelPath = "web/src/features/members/MembersPanel.svelte";
            files.push({ path: frontendPanelPath, content: buildMembersPanelSvelte() });
        }
        files.push({
            path: "web/src/features/members/MembersPanel.test.ts",
            content: `import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, test } from "bun:test";

describe("MembersPanel", () => {
  const panelSource = readFileSync(resolve(import.meta.dir, ${JSON.stringify(panelFileName)}), "utf8");

  test("declares members UI testids and query/mutation bindings", () => {
    expect(panelSource).toContain('data-testid="members-panel"');
    expect(panelSource).toContain('data-testid="members-invite-form"');
    expect(panelSource).toContain('data-testid="members-invite-submit"');
    expect(panelSource).toContain('data-testid="members-row"');
    expect(panelSource).toContain('data-testid="members-invite-role"');
    expect(panelSource).toContain('data-testid="members-toggle-admin"');
    expect(panelSource).toContain('data-testid="members-revoke-btn"');
    expect(panelSource).toContain("api.members.list.queryOptions");
  });

  test("wires generated /members route URL when compiled client exists", async () => {
    const clientPath = resolve(import.meta.dir, "../../../generated/client.ts");
    if (!existsSync(clientPath)) return;
    const clientMod: unknown = await import(clientPath);
    const createClient = Reflect.get(clientMod as object, "createApiClient") as
      | ((opts: { baseUrl: string; fetch: typeof fetch }) => Record<string, unknown>)
      | undefined;
    expect(typeof createClient).toBe("function");
    const seenUrls: string[] = [];
    const client = createClient!({
      baseUrl: "http://127.0.0.1:3000/api",
      fetch: (async (url: string | URL | Request) => {
        seenUrls.push(typeof url === "string" ? url : url instanceof URL ? url.toString() : url.url);
        return new Response("[]", { status: 200, headers: { "content-type": "application/json" } });
      }) as typeof fetch,
    });
    const controller = client["members"] as
      | { list?: (args?: Record<string, unknown>) => Promise<unknown> }
      | undefined;
    expect(typeof controller?.list).toBe("function");
    await controller!.list!({});
    expect(seenUrls[0]).toContain("/api/members/");
  });
});
`,
        });
    }

    return {
        slug: "members",
        className: "Members",
        modelSchema: "public",
        modelTable: "tenant_memberships",
        modulePath,
        moduleSymbol: "MembersModule",
        migrationCandidatePath,
        ...(frontendPanelPath ? { frontendPanelPath } : {}),
        files,
    };
}
