import { describe, expect, test } from "bun:test";
import {
  createDevPersonaStore,
  createOfficeTabularAdapter,
  createVibecodingI18nStore,
  createVibecodingRealtimeStore,
  resolveUiFormFields,
  resolveUiTableColumns,
  type VibecodingDevPersonaSpec,
  type VibecodingOfficeSheetSpec,
  type VibecodingRealtimeTableBinding,
  type VibecodingUiResourceSpec,
} from "./index";

const SAMPLE_BINDINGS: Readonly<Record<string, VibecodingRealtimeTableBinding>> = {
  "public.expense_claims": {
    model: "ExpenseClaim",
    schema: "public",
    table: "expense_claims",
    primaryKeyColumns: ["id"],
    channelPattern: "tenant:{auth.tenantId}:expenses",
    invalidateTags: ["expense_claims", "dashboard:summary"],
  },
};

const SAMPLE_PERSONAS: readonly VibecodingDevPersonaSpec[] = [
  {
    key: "tenant_1_owner",
    label: "Tenant 1 Owner",
    role: "authenticated",
    email: "owner.t1@supacloud.local",
    tenantId: "tenant_1",
    userId: "user_1",
    claims: { role: "authenticated", sub: "user_1", tenantId: "tenant_1" },
  },
  {
    key: "tenant_2_outsider",
    label: "Tenant 2 Outsider",
    role: "authenticated",
    email: "owner.t2@supacloud.local",
    tenantId: "tenant_2",
    userId: "user_2",
    claims: { role: "authenticated", sub: "user_2", tenantId: "tenant_2" },
  },
  {
    key: "anon_guest",
    label: "Anonymous Guest",
    role: "anon",
    email: null,
    tenantId: null,
    userId: null,
    claims: { role: "anon" },
  },
];

const SAMPLE_OFFICE_CONTRACTS: Readonly<Record<string, VibecodingOfficeSheetSpec>> = {
  expense_claims: {
    modelName: "ExpenseClaim",
    table: "expense_claims",
    sheetName: "Expense Claim",
    columns: [
      {
        fieldName: "id",
        columnName: "id",
        header: "Id",
        dataType: "string",
        required: false,
        exportable: true,
        piiRedacted: false,
      },
      {
        fieldName: "title",
        columnName: "title",
        header: "Title",
        dataType: "string",
        required: true,
        exportable: true,
        piiRedacted: false,
      },
      {
        fieldName: "amount",
        columnName: "amount",
        header: "Amount",
        dataType: "number",
        required: true,
        exportable: true,
        piiRedacted: false,
      },
      {
        fieldName: "status",
        columnName: "status",
        header: "Status",
        dataType: "enum",
        required: true,
        exportable: true,
        piiRedacted: false,
        enumValues: ["draft", "submitted", "approved", "rejected"],
      },
      {
        fieldName: "payeeEmail",
        columnName: "payee_email",
        header: "Payee Email",
        dataType: "string",
        required: true,
        exportable: false,
        piiRedacted: true,
      },
    ],
    docxTemplateTokens: ["{{id}}", "{{title}}", "{{amount}}", "{{status}}"],
  },
};

describe("@supacloud/app-svelte Vibecoding zero-glue bindings", () => {
  test("createVibecodingRealtimeStore dispatches cache-tag invalidations and patches PK rows deterministically", () => {
    const invalidatedBatches: Array<readonly string[]> = [];
    const store = createVibecodingRealtimeStore({
      bindings: SAMPLE_BINDINGS,
      commandInvalidations: {
        "expense.approve": ["expense_claims", "approvals:inbox"],
      },
      onInvalidateTags: (tags) => {
        invalidatedBatches.push(tags);
      },
    });

    const snapshots: number[] = [];
    const unsub = store.subscribe((state) => snapshots.push(state.eventCount));

    const tags = store.dispatchRealtimeEvent({
      schema: "public",
      table: "expense_claims",
      eventType: "UPDATE",
      newRow: { id: "exp_1", title: "Updated Flight", amount: 1200 },
    });
    expect(tags).toEqual(["expense_claims", "dashboard:summary", "expense_claims:exp_1"]);

    const cmdTags = store.dispatchCommandConfirmed("expense.approve", ["audit:recent"]);
    expect(cmdTags).toEqual(["expense_claims", "approvals:inbox", "audit:recent"]);
    expect(store.getSnapshot().tagVersions["expense_claims"]).toBe(2);
    expect(invalidatedBatches.length).toBe(2);

    const rows = [
      { id: "exp_1", title: "Flight", amount: 900 },
      { id: "exp_2", title: "Hotel", amount: 450 },
    ];
    const afterInsert = store.patchRows("public.expense_claims", rows, {
      schema: "public",
      table: "expense_claims",
      eventType: "INSERT",
      newRow: { id: "exp_3", title: "Taxi", amount: 65 },
    });
    expect(afterInsert.map((r) => r.id)).toEqual(["exp_3", "exp_1", "exp_2"]);

    const afterUpdate = store.patchRows("public.expense_claims", afterInsert, {
      schema: "public",
      table: "expense_claims",
      eventType: "UPDATE",
      newRow: { id: "exp_1", title: "Flight Upgraded", amount: 1100 },
    });
    expect(afterUpdate.find((r) => r.id === "exp_1")?.amount).toBe(1100);

    const afterDelete = store.patchRows("public.expense_claims", afterUpdate, {
      schema: "public",
      table: "expense_claims",
      eventType: "DELETE",
      oldRow: { id: "exp_2" },
    });
    expect(afterDelete.map((r) => r.id)).toEqual(["exp_3", "exp_1"]);

    unsub();
    expect(snapshots).toEqual([0, 1, 2]);
  });

  test("createDevPersonaStore persists persona selection, emits scopeTarget updates, and fails closed in production", () => {
    const mem = new Map<string, string>();
    const storage = {
      getItem: (k: string) => mem.get(k) ?? null,
      setItem: (k: string, v: string) => {
        mem.set(k, v);
      },
      removeItem: (k: string) => {
        mem.delete(k);
      },
    };

    const devStore = createDevPersonaStore({
      personas: SAMPLE_PERSONAS,
      initialPersonaKey: "tenant_1_owner",
      storage,
    });

    const scopeTargets: string[] = [];
    const unsubTarget = devStore.scopeTarget.subscribe((val) => scopeTargets.push(val));

    expect(devStore.getAuthHeaders()["x-supacloud-dev-tenant-id"]).toBe("tenant_1");
    devStore.selectPersona("tenant_2_outsider");
    expect(devStore.getAuthHeaders()["x-supacloud-dev-tenant-id"]).toBe("tenant_2");
    expect(mem.get("supacloud.dev_persona")).toBe("tenant_2_outsider");

    devStore.selectPersona("anon_guest");
    expect(devStore.getAuthHeaders()["x-supacloud-dev-role"]).toBe("anon");
    expect(devStore.getAuthHeaders()["x-supacloud-dev-tenant-id"]).toBeUndefined();
    unsubTarget();
    expect(scopeTargets.length).toBe(3);

    // Production fail-closed verification
    const prodStore = createDevPersonaStore({
      personas: SAMPLE_PERSONAS,
      initialPersonaKey: "tenant_1_owner",
      isProduction: true,
    });
    expect(prodStore.getSnapshot().enabled).toBe(false);
    expect(prodStore.getAuthHeaders()).toEqual({});
    expect(() => prodStore.selectPersona("tenant_1_owner")).toThrow(/disabled in production/);
  });

  test("createVibecodingI18nStore + createOfficeTabularAdapter + UI resolvers enforce PII stripping, CSV formula safety, and FSM options", () => {
    const i18n = createVibecodingI18nStore(
      {
        "zh-CN": {
          "model.ExpenseClaim.label": "费用报销单",
          "model.ExpenseClaim.field.title": "报销标题",
          "model.ExpenseClaim.field.amount": "报销金额",
          "model.ExpenseClaim.field.status": "审批状态",
          "greeting.user": "你好，{name}",
        },
        "en-US": {
          "model.ExpenseClaim.label": "Expense Claim",
          "model.ExpenseClaim.field.title": "Title",
          "model.ExpenseClaim.field.amount": "Amount",
          "model.ExpenseClaim.field.status": "Status",
          "greeting.user": "Hello, {name}",
        },
      },
      "zh-CN",
      "en-US",
    );

    expect(i18n.t("greeting.user", { name: "Alice" })).toBe("你好，Alice");
    expect(i18n.modelLabel("ExpenseClaim")).toBe("费用报销单");

    const office = createOfficeTabularAdapter(SAMPLE_OFFICE_CONTRACTS);
    const csv = office.exportCsv(
      "expense_claims",
      [
        {
          id: "exp_1",
          title: "=CMD|' /C calc'!A0",
          amount: 2580.5,
          status: "submitted",
          payeeEmail: "secret.ceo@corp.io",
        },
      ],
      {
        localizeHeader: (model, field, fallback) => i18n.fieldLabel(model, field, fallback),
      },
    );

    // Must include UTF-8 BOM, localized Chinese headers, formula-injection neutralization, and ZERO PII leak!
    expect(csv.startsWith("\uFEFF")).toBe(true);
    expect(csv).toContain("Id,报销标题,报销金额,审批状态");
    expect(csv).toContain("'=CMD|' /C calc'!A0");
    expect(csv).not.toContain("secret.ceo@corp.io");
    expect(csv).not.toContain("Payee Email");

    const docxMap = office.buildDocxPlaceholderMap("expense_claims", {
      id: "exp_1",
      title: "Q4 Travel",
      amount: 1800,
      status: "approved",
      payeeEmail: "secret.ceo@corp.io",
    });
    expect(docxMap).toEqual({
      "{{id}}": "exp_1",
      "{{title}}": "Q4 Travel",
      "{{amount}}": "1800",
      "{{status}}": "approved",
    });

    // Import localized CSV with PII column required on full creation, plus invalid enum test
    const importRes = office.parseAndValidateCsv(
      "expense_claims",
      "\uFEFF报销标题,报销金额,审批状态,Payee Email\n差旅住宿,880,submitted,alice@corp.io\n餐饮,not_a_num,invalid_state,\n",
      {
        localizeHeader: (model, field, fallback) => i18n.fieldLabel(model, field, fallback),
      },
    );
    expect(importRes.validRows).toEqual([
      {
        title: "差旅住宿",
        amount: 880,
        status: "submitted",
        payeeEmail: "alice@corp.io",
      },
    ]);
    expect(importRes.issues.length).toBe(3);

    // UI Catalog form field FSM transition narrowing
    const uiSpec: VibecodingUiResourceSpec = {
      model: "ExpenseClaim",
      schema: "public",
      table: "expense_claims",
      label: "Expense Claim",
      primaryKeyColumns: ["id"],
      capabilities: {
        canRead: true,
        canCreate: true,
        canUpdate: true,
        canDelete: false,
        allowAnonRead: false,
      },
      fields: [
        {
          name: "id",
          column: "id",
          label: "ID",
          widget: "text",
          required: true,
          primaryKey: true,
          hiddenInTable: true,
          readOnlyInForm: true,
        },
        {
          name: "status",
          column: "status",
          label: "Status",
          widget: "select",
          required: true,
          primaryKey: false,
          hiddenInTable: false,
          readOnlyInForm: false,
          enumOptions: [
            { value: "draft", label: "Draft", badgeTone: "neutral" },
            { value: "submitted", label: "Submitted", badgeTone: "info" },
            { value: "approved", label: "Approved", badgeTone: "success" },
            { value: "rejected", label: "Rejected", badgeTone: "danger" },
          ],
          transitions: {
            draft: ["submitted"],
            submitted: ["approved", "rejected"],
          },
        },
      ],
    };

    const cols = resolveUiTableColumns(uiSpec, i18n);
    expect(cols.map((c) => c.label)).toEqual(["审批状态"]);

    const editFields = resolveUiFormFields(uiSpec, { id: "exp_1", status: "draft" }, i18n);
    const statusField = editFields.find((f) => f.name === "status");
    expect(statusField?.enumOptions?.map((o) => o.value)).toEqual(["draft", "submitted"]);
  });

  test("createVibecodingSvadminDataProvider executes governed CRUD and invalidates realtime tags without raw fetch", async () => {
    const { createVibecodingSvadminDataProvider } = await import("./vibecoding");
    const realtimeStore = createVibecodingRealtimeStore({
      bindings: {
        "public.expense_claims": {
          model: "ExpenseClaim",
          schema: "public",
          table: "expense_claims",
          primaryKeyColumns: ["id"],
          channelPattern: "table:expense_claims",
          invalidateTags: ["expense_claims"],
        },
      },
    });
    const uiSpec: VibecodingUiResourceSpec = {
      model: "ExpenseClaim",
      schema: "public",
      table: "expense_claims",
      label: "Expense Claim",
      primaryKeyColumns: ["id"],
      capabilities: {
        canRead: true,
        canCreate: true,
        canUpdate: true,
        canDelete: false,
        allowAnonRead: false,
      },
      fields: [],
    };
    const calls: string[] = [];
    const makeBuilder = (table: string, result: { data: unknown; count?: number | null; error: null }) => {
      const builder = {
        select(cols?: string) {
          calls.push(`select:${table}:${cols ?? "*"}`);
          return builder;
        },
        eq(col: string, val: unknown) {
          calls.push(`eq:${col}=${String(val)}`);
          return builder;
        },
        order(col: string, opts?: { ascending?: boolean }) {
          calls.push(`order:${col}:${opts?.ascending === false ? "desc" : "asc"}`);
          return builder;
        },
        range(from: number, to: number) {
          calls.push(`range:${from}-${to}`);
          return builder;
        },
        insert(values: Record<string, unknown>) {
          calls.push(`insert:${String(values["id"] ?? "")}`);
          return builder;
        },
        update(values: Record<string, unknown>) {
          calls.push(`update:${String(values["status"] ?? "")}`);
          return builder;
        },
        delete() {
          calls.push(`delete:${table}`);
          return builder;
        },
        single() {
          return Promise.resolve({
            data: Array.isArray(result.data) ? result.data[0] : result.data,
            error: null,
          });
        },
        then<TResult1 = typeof result, TResult2 = never>(
          onfulfilled?: ((value: typeof result) => TResult1 | PromiseLike<TResult1>) | null,
          onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
        ) {
          return Promise.resolve(result).then(onfulfilled, onrejected);
        },
      };
      return builder;
    };
    const provider = createVibecodingSvadminDataProvider({
      client: {
        from: (table) => makeBuilder(table, { data: [{ id: "c1", status: "draft" }], count: 1, error: null }),
      },
      resources: { ExpenseClaim: uiSpec },
      realtimeStore,
    });
    const listRes = await provider.getList({
      resource: "ExpenseClaim",
      pagination: { current: 2, pageSize: 10 },
      sorters: [{ field: "id", order: "desc" }],
      filters: [{ field: "status", operator: "eq", value: "draft" }],
    });
    expect(listRes.total).toBe(1);
    expect(listRes.data).toEqual([{ id: "c1", status: "draft" }]);
    expect(calls).toContain("select:expense_claims:*");
    expect(calls).toContain("eq:status=draft");
    expect(calls).toContain("order:id:desc");
    expect(calls).toContain("range:10-19");

    const updated = await provider.update({
      resource: "ExpenseClaim",
      id: "c1",
      variables: { status: "submitted" },
    });
    expect(updated.data).toEqual({ id: "c1", status: "draft" });
    expect(realtimeStore.getSnapshot().lastInvalidatedTags).toContain("expense_claims:c1");
  });
});
