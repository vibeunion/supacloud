<script lang="ts">
  import { t } from "svelte-i18n";
  import { Loader2, RotateCcw } from "lucide-svelte";
  import Button from "@svadmin/ui/components/ui/button/button.svelte";
  import Textarea from "@svadmin/ui/components/ui/textarea/textarea.svelte";
  import * as Table from "@svadmin/ui/components/ui/table/index.js";
  import NativeCustomizableSelect from "@svadmin/ui/components/NativeCustomizableSelect.svelte";
  import DataPanel from "@svadmin/ui/components/content/DataPanel.svelte";

  interface QueueSummary {
    queue_name: string;
  }

  interface QueueMessage {
    msg_id: string;
    read_ct: number;
    enqueued_at: string;
    vt: string;
    message: Record<string, unknown>;
    status: string;
  }

  let {
    pgmqQueues,
    selectedQueue = $bindable(""),
    queueArchived = $bindable(true),
    queueMessages,
    queueLoading = false,
    queueReplaying = false,
    queueError = null,
    selectedQueueMsgId = null,
    editedPayloadText = $bindable(""),
    deleteAfterReplay = $bindable(true),
    onSelectQueue,
    onChangeArchived,
    onPickMessage,
    onReplaySelected,
    onBatchReplayAllArchived,
  }: {
    pgmqQueues: QueueSummary[];
    selectedQueue: string;
    queueArchived: boolean;
    queueMessages: QueueMessage[];
    queueLoading?: boolean;
    queueReplaying?: boolean;
    queueError?: string | null;
    selectedQueueMsgId?: string | null;
    editedPayloadText: string;
    deleteAfterReplay: boolean;
    onSelectQueue: (queueName: string) => void;
    onChangeArchived: (archived: boolean) => void;
    onPickMessage: (msg: QueueMessage) => void;
    onReplaySelected: () => void;
    onBatchReplayAllArchived: () => void;
  } = $props();
</script>

<DataPanel>
  <div class="space-y-4">
    <div class="flex flex-wrap items-center justify-between gap-3">
      <div class="flex flex-wrap items-center gap-2 text-xs">
        <span class="font-medium text-muted-foreground">{$t("TaskCenter.pgmq_select_queue")}:</span>
        <NativeCustomizableSelect
          bind:value={selectedQueue}
          onchange={(next) => onSelectQueue(next)}
          options={pgmqQueues.map((q) => ({ value: q.queue_name, label: q.queue_name }))}
          class="min-w-40 font-mono text-xs"
        />
        <Button
          variant={queueArchived ? "default" : "outline"}
          size="sm"
          type="button"
          onclick={() => onChangeArchived(true)}
        >
          {$t("TaskCenter.pgmq_mode_archived")}
        </Button>
        <Button
          variant={!queueArchived ? "default" : "outline"}
          size="sm"
          type="button"
          onclick={() => onChangeArchived(false)}
        >
          {$t("TaskCenter.pgmq_mode_active")}
        </Button>
      </div>

      {#if queueArchived && queueMessages.length > 0}
        <Button variant="outline" size="sm" type="button" disabled={queueReplaying} onclick={onBatchReplayAllArchived}>
          {#if queueReplaying}<Loader2 size={14} class="animate-spin" />{:else}<RotateCcw size={14} />{/if}
          {$t("TaskCenter.pgmq_replay_all_archived")}
        </Button>
      {/if}
    </div>

    {#if queueError}
      <div role="alert" class="rounded-md border border-destructive/30 bg-destructive/5 px-3 py-2 text-xs text-destructive">{queueError}</div>
    {/if}

    {#if pgmqQueues.length === 0 && !queueLoading}
      <div class="rounded-lg border border-dashed py-8 text-center text-xs text-muted-foreground">
        {$t("TaskCenter.pgmq_no_queues")}
      </div>
    {:else if queueMessages.length === 0 && !queueLoading}
      <div class="rounded-lg border border-dashed py-8 text-center text-xs text-muted-foreground">
        {$t("TaskCenter.pgmq_no_messages")}
      </div>
    {:else}
      <div class="grid gap-4 lg:grid-cols-2">
        <div class="overflow-hidden rounded-lg border">
          <Table.Root class="text-xs">
            <Table.Header>
              <Table.Row>
                <Table.Head>msg_id</Table.Head>
                <Table.Head>read_ct</Table.Head>
                <Table.Head>status</Table.Head>
              </Table.Row>
            </Table.Header>
            <Table.Body>
              {#each queueMessages as qmsg (qmsg.msg_id)}
                <Table.Row
                  class="cursor-pointer {selectedQueueMsgId === qmsg.msg_id ? 'bg-muted/40' : ''}"
                  onclick={() => onPickMessage(qmsg)}
                >
                  <Table.Cell class="font-mono">{qmsg.msg_id}</Table.Cell>
                  <Table.Cell>{qmsg.read_ct}</Table.Cell>
                  <Table.Cell>{qmsg.status}</Table.Cell>
                </Table.Row>
              {/each}
            </Table.Body>
          </Table.Root>
        </div>

        <div class="space-y-3 rounded-lg border p-3">
          <div class="flex items-center justify-between text-xs font-medium">
            <span>{$t("TaskCenter.pgmq_payload_editor")} {selectedQueueMsgId ? `#${selectedQueueMsgId}` : ""}</span>
          </div>
          <Textarea bind:value={editedPayloadText} rows={8} class="font-mono text-xs" />
          <label class="inline-flex items-center gap-2 text-xs text-muted-foreground">
            <input type="checkbox" bind:checked={deleteAfterReplay} />
            {$t("TaskCenter.pgmq_delete_after_replay")}
          </label>
          <div class="flex justify-end">
            <Button size="sm" type="button" disabled={queueReplaying || !selectedQueueMsgId} onclick={onReplaySelected}>
              {#if queueReplaying}<Loader2 size={14} class="animate-spin" />{:else}<RotateCcw size={14} />{/if}
              {$t("TaskCenter.pgmq_replay_selected")}
            </Button>
          </div>
        </div>
      </div>
    {/if}
  </div>
</DataPanel>
