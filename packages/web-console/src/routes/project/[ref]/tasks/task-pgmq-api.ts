import { apiClient } from "$lib/api";

export interface PgmqQueueRow {
  queue_name: string;
  is_partitioned: boolean;
  is_unlogged: boolean;
}

export interface PgmqQueueMsgRow {
  msg_id: string;
  read_ct: number;
  enqueued_at: string;
  vt: string;
  message: Record<string, unknown>;
  status: string;
}

export async function fetchPgmqMessages(
  ref: string,
  queueName: string,
  archived: boolean,
  fallbackError: string,
): Promise<PgmqQueueMsgRow[]> {
  if (!queueName) return [];
  const res = await apiClient(
    `/v1/projects/${ref}/tasks/queues/${encodeURIComponent(queueName)}/messages?archived=${archived ? "true" : "false"}&limit=50`,
  );
  const data = (await res.json().catch(() => [])) as
    | PgmqQueueMsgRow[]
    | { message?: string; error?: string };
  if (!res.ok || !Array.isArray(data)) {
    const msg = !Array.isArray(data)
      ? data.message || data.error || fallbackError
      : fallbackError;
    throw new Error(msg);
  }
  return data;
}

export async function fetchPgmqQueues(
  ref: string,
  fallbackError: string,
): Promise<PgmqQueueRow[]> {
  const res = await apiClient(`/v1/projects/${ref}/tasks/queues`);
  const data = (await res.json().catch(() => [])) as
    | PgmqQueueRow[]
    | { message?: string; error?: string };
  if (!res.ok || !Array.isArray(data)) {
    throw new Error(
      !Array.isArray(data)
        ? data.message || data.error || fallbackError
        : fallbackError,
    );
  }
  return data;
}

export async function replayPgmqDlqMessages(
  ref: string,
  queueName: string,
  messages: Array<{
    msg_id: string;
    payload?: Record<string, unknown>;
    delete_from_archive: boolean;
  }>,
  fallbackError: string,
): Promise<number> {
  const res = await apiClient(
    `/v1/projects/${ref}/tasks/queues/${encodeURIComponent(queueName)}/dlq/replay`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ messages }),
    },
  );
  const receipt = (await res.json().catch(() => ({}))) as {
    replayed?: unknown[];
    message?: string;
    error?: string;
  };
  if (!res.ok) {
    throw new Error(receipt.message || receipt.error || fallbackError);
  }
  return receipt.replayed?.length ?? messages.length;
}
