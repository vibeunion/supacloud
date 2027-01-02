<script lang="ts">
  import Button from "@svadmin/ui/components/ui/button/button.svelte";
  import Input from "@svadmin/ui/components/ui/input/input.svelte";
  import * as Table from "@svadmin/ui/components/ui/table/index.js";
  import NativeCustomizableSelect from "@svadmin/ui/components/NativeCustomizableSelect.svelte";
  import { onDestroy } from "svelte";
  import { page } from "$app/state";
  import { t } from "svelte-i18n";
  import { Radio, Send, Trash2, Wifi, WifiOff, Database, Users, Megaphone, RefreshCw } from "lucide-svelte";
  import { createQuery } from "@tanstack/svelte-query";
  import { apiClient } from "$lib/api";

  interface RealtimeMessage {
    id: number;
    timestamp: string;
    channel: string;
    event: string;
    payload: string;
    type: "broadcast" | "presence" | "invalidation" | "system";
  }

  type DatabaseTable = { table_name: string };

  let messages = $state<RealtimeMessage[]>([]);
  let isConnected = $state(false);
  let channelName = $state("supacloud-query-invalidation");
  let filterEvent = $state("");
  let ws: WebSocket | null = null;
  let msgId = 0;

  let subMode = $state<"all" | "broadcast" | "invalidation" | "presence" | "shapes" | "crdt">("all");
  let pgTable = $state("*");
  let pgEvent = $state<"*" | "INSERT" | "UPDATE" | "DELETE">("*");
  let broadcastEvent = $state("test");
  let broadcastPayload = $state('{"message": "hello"}');
  let presenceKey = $state("studio-inspector");
  let presencePayload = $state('{"role": "admin"}');
  let activeTopic = $state("realtime:supacloud-query-invalidation");
  let shapesOutput = $state<string>("");

  const projectRef = $derived(page.params.ref ?? "");

  const projectQuery = createQuery(() => ({
    queryKey: ["v1/projects", "getOne", projectRef],
    enabled: Boolean(projectRef),
    queryFn: async () => {
      const res = await apiClient(`/v1/projects/${encodeURIComponent(projectRef)}`);
      if (!res.ok) throw new Error($t("Realtime.project_load_failed"));
      return (await res.json()) as {
        publishable_key?: string;
        anon_key?: string;
        api_url?: string;
        endpoint?: string;
      };
    },
  }));
  const project = $derived(projectQuery.data);

  const tablesQuery = createQuery(() => ({
    queryKey: ["v1/projects", "database-tables", projectRef],
    enabled: Boolean(projectRef),
    queryFn: async (): Promise<DatabaseTable[]> => {
      const response = await apiClient(`/v1/projects/${encodeURIComponent(projectRef)}/database/tables?_page=1&_limit=200`);
      const payload: unknown = await response.json();
      if (!response.ok) throw new Error($t("Realtime.tables_load_failed"));
      return tableNamesFromPayload(payload);
    },
  }));
  const tableNames = $derived(tablesQuery.data ?? []);

  const crdtRoomsQuery = createQuery(() => ({
    queryKey: ["realtime-crdt-rooms", projectRef],
    enabled: Boolean(projectRef) && subMode === "crdt",
    queryFn: async (): Promise<Array<Record<string, unknown>>> => {
      const res = await apiClient(`/v1/projects/${encodeURIComponent(projectRef)}/crdt/rooms?limit=50`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const payload = (await res.json().catch(() => ({}))) as { rooms?: unknown };
      return Array.isArray(payload.rooms) ? (payload.rooms as Array<Record<string, unknown>>) : [];
    },
    retry: false,
  }));

  const filteredMessages = $derived(
    filterEvent
      ? messages.filter((m) => m.event.toLowerCase().includes(filterEvent.toLowerCase()))
      : messages,
  );

  function tableNamesFromPayload(payload: unknown): DatabaseTable[] {
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) return [];
    const rows = (payload as { data?: unknown }).data;
    if (!Array.isArray(rows)) return [];
    return rows.flatMap((row) => {
      if (!row || typeof row !== "object") return [];
      const tableName = (row as { table_name?: unknown }).table_name;
      return typeof tableName === "string" && tableName ? [{ table_name: tableName }] : [];
    });
  }

  function buildRealtimeWsUrl(apiKey: string): string {
    const rawBase = project?.api_url || project?.endpoint || window.location.origin;
    const wsBase = rawBase.replace(/\/+$/, "").replace(/^https:\/\//i, "wss://").replace(/^http:\/\//i, "ws://");
    return `${wsBase}/realtime/v1/websocket?apikey=${encodeURIComponent(apiKey)}&vsn=1.0.0`;
  }

  function connectWebSocket() {
    if (ws) ws.close();
    const apiKey = project?.publishable_key || project?.anon_key;
    if (!apiKey) {
      addSystemMessage($t("Realtime.missing_anon_key"));
      return;
    }

    const wsUrl = buildRealtimeWsUrl(apiKey);
    try {
      ws = new WebSocket(wsUrl);
      ws.onopen = () => {
        isConnected = true;
        addSystemMessage($t("Realtime.connected"));
        const targetTopic = subMode === "invalidation"
          ? (pgTable && pgTable !== "*" ? `realtime:invalidation:public:${pgTable}` : "realtime:supacloud-query-invalidation")
          : `realtime:${channelName}`;
        activeTopic = targetTopic;
        ws?.send(JSON.stringify({
          topic: targetTopic,
          event: "phx_join",
          payload: { config: { broadcast: { self: true }, presence: { key: presenceKey } } },
          ref: String(++msgId),
        }));
      };
      ws.onmessage = (event) => {
        try {
          const data = JSON.parse(event.data) as { topic?: string; event?: string; payload?: Record<string, unknown> };
          const typeName = inferType(data);
          if (typeName === "invalidation" && pgEvent !== "*") {
            const inner = (data.payload?.payload ?? data.payload) as Record<string, unknown> | undefined;
            const op = typeof inner?.op === "string" ? inner.op.toUpperCase() : "";
            if (op && op !== pgEvent) return;
          }
          messages = [{
            id: ++msgId,
            timestamp: new Date().toLocaleTimeString(),
            channel: data.topic || channelName,
            event: data.event || "unknown",
            payload: JSON.stringify(data.payload || {}, null, 2),
            type: typeName,
          }, ...messages].slice(0, 200);
        } catch {
          messages = [{
            id: ++msgId,
            timestamp: new Date().toLocaleTimeString(),
            channel: channelName,
            event: "RAW",
            payload: String(event.data),
            type: "system" as const,
          }, ...messages].slice(0, 200);
        }
      };
      ws.onclose = () => {
        isConnected = false;
        addSystemMessage($t("Realtime.disconnected"));
      };
      ws.onerror = () => {
        isConnected = false;
        addSystemMessage($t("Realtime.connection_failed"));
      };
    } catch (err: unknown) {
      addSystemMessage($t("Realtime.connection_error", { values: { message: err instanceof Error ? err.message : String(err) } }));
    }
  }

  function disconnectWebSocket() {
    if (ws) { ws.close(); ws = null; }
  }

  function addSystemMessage(text: string) {
    messages = [{
      id: ++msgId,
      timestamp: new Date().toLocaleTimeString(),
      channel: "-",
      event: "SYSTEM",
      payload: text,
      type: "system",
    }, ...messages];
  }

  function inferType(data: unknown): RealtimeMessage["type"] {
    const d = data as Record<string, unknown>;
    if (d.event === "phx_reply" || d.event === "phx_close" || d.event === "heartbeat") return "system";
    if (d.event === "broadcast") {
      return (d.payload as Record<string, unknown>)?.event === "table_invalidated" ? "invalidation" : "broadcast";
    }
    if (d.event === "presence_diff" || d.event === "presence_state") return "presence";
    return "system";
  }

  function sendBroadcast() {
    if (!ws || !isConnected) return;
    try {
      const payload = JSON.parse(broadcastPayload) as unknown;
      ws.send(JSON.stringify({
        topic: activeTopic,
        event: "broadcast",
        payload: { type: "broadcast", event: broadcastEvent, payload },
        ref: String(++msgId),
      }));
      addSystemMessage($t("Realtime.broadcast_sent", { values: { event: broadcastEvent } }));
    } catch (err: unknown) {
      addSystemMessage($t("Realtime.broadcast_failed", { values: { message: err instanceof Error ? err.message : String(err) } }));
    }
  }

  function sendPresenceTrack(eventName: "track" | "untrack") {
    if (!ws || !isConnected) return;
    try {
      const parsed = eventName === "track" ? (JSON.parse(presencePayload) as Record<string, unknown>) : {};
      ws.send(JSON.stringify({
        topic: activeTopic,
        event: "presence",
        payload: { type: "presence", event: eventName, payload: parsed },
        ref: String(++msgId),
      }));
      addSystemMessage(`${eventName}: ${presenceKey}`);
    } catch (err: unknown) {
      addSystemMessage(err instanceof Error ? err.message : String(err));
    }
  }

  async function probeShapesStream() {
    const table = pgTable && pgTable !== "*" ? pgTable : (tableNames[0]?.table_name ?? "");
    if (!table) {
      shapesOutput = $t("Realtime.shapes_select_table");
      return;
    }
    try {
      const res = await apiClient(`/v1/projects/${encodeURIComponent(projectRef)}/sync/shapes?table=${encodeURIComponent(table)}`);
      shapesOutput = `HTTP ${res.status}\n${await res.text()}`;
    } catch (err: unknown) {
      shapesOutput = err instanceof Error ? err.message : String(err);
    }
  }

  function clearMessages() { messages = []; }

  function getTypeColor(type: string): string {
    if (type === "broadcast") return "text-blue-600 bg-blue-500/10";
    if (type === "presence") return "text-violet-600 bg-violet-500/10";
    if (type === "invalidation") return "text-green-600 bg-green-500/10";
    return "text-muted-foreground bg-muted/30";
  }

  function getTypeIcon(type: string) {
    if (type === "broadcast") return Megaphone;
    if (type === "presence") return Users;
    if (type === "invalidation") return Database;
    return Radio;
  }

  function messageTypeLabel(type: RealtimeMessage["type"]): string {
    const labels: Record<RealtimeMessage["type"], string> = {
      broadcast: "Realtime.type_broadcast",
      presence: "Realtime.type_presence",
      invalidation: "Realtime.type_invalidation",
      system: "Realtime.type_system",
    };
    return $t(labels[type]);
  }

  onDestroy(() => { if (ws) ws.close(); });
</script>

<div class="h-full flex flex-col space-y-4">
  <div class="flex items-center justify-between">
    <div>
      <h1 class="text-2xl font-bold">{$t("Realtime.inspector_title")}</h1>
      <p class="text-sm text-muted-foreground mt-1">{$t("Realtime.inspector_subtitle")}</p>
    </div>
    <div class="flex items-center gap-2">
      <span class="flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[10px] font-bold {isConnected ? 'bg-green-500/10 text-green-600 border border-green-500/30' : 'bg-muted text-muted-foreground border'}">
        {#if isConnected}<Wifi size={10} />{:else}<WifiOff size={10} />{/if}
        {isConnected ? $t("Realtime.connected_status") : $t("Realtime.disconnected_status")}
      </span>
    </div>
  </div>

  <div class="rounded-xl border bg-card p-4 space-y-3">
    <div class="grid grid-cols-1 md:grid-cols-4 gap-3">
      <div>
        <span class="text-[10px] font-semibold text-muted-foreground uppercase">{$t("Realtime.channel_name")}</span>
        <Input type="text" bind:value={channelName} class="w-full mt-1 text-xs font-mono" />
      </div>
      <div>
        <span class="text-[10px] font-semibold text-muted-foreground uppercase">{$t("Realtime.subscription_mode")}</span>
        <NativeCustomizableSelect
          value={subMode}
          onchange={(next) => { subMode = next as typeof subMode; }}
          options={[
            { value: "all", label: $t("Realtime.mode_all") },
            { value: "invalidation", label: $t("Realtime.mode_invalidation") },
            { value: "broadcast", label: $t("Realtime.mode_broadcast") },
            { value: "presence", label: $t("Realtime.mode_presence") },
            { value: "shapes", label: $t("Realtime.mode_shapes") },
            { value: "crdt", label: $t("Realtime.mode_crdt") },
          ]}
          class="mt-1 w-full text-xs"
        />
      </div>
      {#if subMode === "invalidation" || subMode === "all" || subMode === "shapes"}
        <div>
          <span class="text-[10px] font-semibold text-muted-foreground uppercase">{$t("Realtime.listen_table")}</span>
          <input type="text" bind:value={pgTable} list="realtime-table-options" placeholder={$t("Realtime.all_tables_placeholder")}
            class="w-full mt-1 px-3 py-1.5 text-xs font-mono rounded-lg border bg-background focus:outline-none focus:ring-1 focus:ring-ring" />
          <datalist id="realtime-table-options">
            <option value="*" label={$t("Realtime.all_tables")}></option>
            {#each tableNames as table (table.table_name)}
              <option value={table.table_name}></option>
            {/each}
          </datalist>
        </div>
        <div>
          <span class="text-[10px] font-semibold text-muted-foreground uppercase">{$t("Realtime.event_type")}</span>
          <NativeCustomizableSelect
            value={pgEvent}
            onchange={(next) => { pgEvent = next as typeof pgEvent; }}
            options={[
              { value: "*", label: $t("Realtime.all_events") },
              { value: "INSERT", label: $t("Realtime.event_insert") },
              { value: "UPDATE", label: $t("Realtime.event_update") },
              { value: "DELETE", label: $t("Realtime.event_delete") },
            ]}
            class="mt-1 w-full text-xs"
          />
        </div>
      {/if}
    </div>

    <div class="flex flex-wrap items-center gap-2">
      {#if isConnected}
        <Button variant="outline" type="button" size="sm" class="border-destructive text-destructive" onclick={disconnectWebSocket}>
          <WifiOff size={12} /> {$t("Realtime.disconnect")}
        </Button>
      {:else}
        <Button type="button" size="sm" onclick={connectWebSocket}>
          <Wifi size={12} /> {$t("Realtime.connect")}
        </Button>
      {/if}
      <Button variant="outline" type="button" size="sm" onclick={clearMessages}>
        <Trash2 size={12} /> {$t("Realtime.clear")}
      </Button>
    </div>
  </div>

  {#if subMode === "shapes"}
    <div class="rounded-xl border bg-card p-4 space-y-3 text-xs">
      <div class="flex items-center justify-between">
        <span class="font-semibold">{$t("Realtime.shapes_panel_title")}</span>
        <Button type="button" size="sm" onclick={() => void probeShapesStream()}>
          <RefreshCw size={12} /> {$t("Realtime.shapes_probe")}
        </Button>
      </div>
      {#if shapesOutput}
        <pre class="max-h-48 overflow-auto rounded border bg-muted/20 p-3 font-mono text-[11px]">{shapesOutput}</pre>
      {/if}
    </div>
  {:else if subMode === "crdt"}
    <div class="rounded-xl border bg-card p-4 space-y-3 text-xs">
      <div class="flex items-center justify-between">
        <span class="font-semibold">{$t("Realtime.crdt_panel_title")}</span>
        <Button type="button" variant="outline" size="sm" onclick={() => void crdtRoomsQuery.refetch()}>
          <RefreshCw size={12} class={crdtRoomsQuery.isFetching ? "animate-spin" : ""} /> {$t("Common.refresh")}
        </Button>
      </div>
      {#if crdtRoomsQuery.isPending}
        <p class="text-muted-foreground">{$t("Common.loading")}</p>
      {:else if crdtRoomsQuery.isError}
        <p class="text-destructive">{$t("Realtime.crdt_load_failed")}</p>
      {:else if (crdtRoomsQuery.data ?? []).length === 0}
        <p class="text-muted-foreground">{$t("Realtime.crdt_empty")}</p>
      {:else}
        <div class="divide-y divide-border/20 font-mono">
          {#each crdtRoomsQuery.data ?? [] as room, idx (String(room.room_id ?? room.id ?? idx))}
            <div class="py-2 flex items-center justify-between">
              <span>{String(room.room_id ?? room.id ?? idx)}</span>
              <span class="text-muted-foreground">seq={String(room.seq ?? room.latest_seq ?? 0)}</span>
            </div>
          {/each}
        </div>
      {/if}
    </div>
  {/if}

  {#if isConnected && (subMode === "presence" || subMode === "all")}
    <div class="rounded-xl border bg-violet-500/5 border-violet-500/20 p-3 flex flex-wrap items-end gap-3 text-xs">
      <label class="space-y-1 flex-1 min-w-40">
        <span class="text-[9px] font-semibold text-violet-600 uppercase">{$t("Realtime.presence_key")}</span>
        <Input type="text" bind:value={presenceKey} class="text-xs font-mono" />
      </label>
      <label class="space-y-1 flex-1 min-w-52">
        <span class="text-[9px] font-semibold text-violet-600 uppercase">{$t("Realtime.presence_payload")}</span>
        <Input type="text" bind:value={presencePayload} class="text-xs font-mono" />
      </label>
      <Button type="button" size="sm" onclick={() => sendPresenceTrack("track")}>{$t("Realtime.presence_track")}</Button>
      <Button type="button" variant="outline" size="sm" onclick={() => sendPresenceTrack("untrack")}>{$t("Realtime.presence_untrack")}</Button>
    </div>
  {/if}

  {#if isConnected && (subMode === "broadcast" || subMode === "all")}
    <div class="rounded-xl border bg-blue-500/5 border-blue-500/20 p-3 flex items-end gap-3">
      <div class="flex-1 grid grid-cols-2 gap-2">
        <div>
          <span class="text-[9px] font-semibold text-blue-600 uppercase">{$t("Realtime.broadcast_event")}</span>
          <Input type="text" bind:value={broadcastEvent} class="w-full mt-0.5 text-xs font-mono" />
        </div>
        <div>
          <span class="text-[9px] font-semibold text-blue-600 uppercase">{$t("Realtime.broadcast_payload")}</span>
          <Input type="text" bind:value={broadcastPayload} class="w-full mt-0.5 text-xs font-mono" />
        </div>
      </div>
      <Button type="button" size="sm" onclick={sendBroadcast}>
        <Send size={12} /> {$t("Realtime.send")}
      </Button>
    </div>
  {/if}

  <div class="flex-1 rounded-xl border bg-card overflow-hidden flex flex-col min-h-0">
    <div class="border-b px-4 py-2 bg-muted/20 flex items-center justify-between flex-shrink-0">
      <h2 class="text-xs font-semibold flex items-center gap-2"><Radio size={12} /> {$t("Realtime.message_log")} <span class="text-muted-foreground">({messages.length})</span></h2>
      <Input type="text" bind:value={filterEvent} placeholder={$t("Realtime.filter_events")} class="text-[10px] w-40" />
    </div>
    <div class="flex-1 overflow-auto">
      {#if filteredMessages.length === 0}
        <div class="flex flex-col items-center justify-center py-16 text-muted-foreground gap-2 opacity-30">
          <Radio size={32} />
          <p class="text-xs">{isConnected ? $t("Realtime.waiting_messages") : $t("Realtime.connect_to_listen")}</p>
        </div>
      {:else}
        <Table.Root class="w-full text-xs">
          <Table.Header class="bg-muted/20 sticky top-0">
            <Table.Row>
              <Table.Head class="px-3 py-1.5 text-left font-semibold text-muted-foreground w-20">{$t("Realtime.time")}</Table.Head>
              <Table.Head class="px-3 py-1.5 text-left font-semibold text-muted-foreground w-24">{$t("Realtime.type")}</Table.Head>
              <Table.Head class="px-3 py-1.5 text-left font-semibold text-muted-foreground w-32">{$t("Realtime.event")}</Table.Head>
              <Table.Head class="px-3 py-1.5 text-left font-semibold text-muted-foreground">{$t("Realtime.content")}</Table.Head>
            </Table.Row>
          </Table.Header>
          <Table.Body class="divide-y divide-border/10 font-mono">
            {#each filteredMessages as msg (msg.id)}
              {@const TypeIcon = getTypeIcon(msg.type)}
              <Table.Row class="hover:bg-muted/10 transition-colors">
                <Table.Cell class="px-3 py-1.5 text-[10px] text-muted-foreground">{msg.timestamp}</Table.Cell>
                <Table.Cell class="px-3 py-1.5">
                  <span title={msg.type} class="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[9px] font-bold {getTypeColor(msg.type)}">
                    <TypeIcon size={9} /> {messageTypeLabel(msg.type)}
                  </span>
                </Table.Cell>
                <Table.Cell class="px-3 py-1.5 font-semibold text-[11px]">{msg.event}</Table.Cell>
                <Table.Cell class="px-3 py-1.5 text-[10px] text-muted-foreground truncate max-w-[400px]" title={msg.payload}>{msg.payload}</Table.Cell>
              </Table.Row>
            {/each}
          </Table.Body>
        </Table.Root>
      {/if}
    </div>
  </div>
</div>
