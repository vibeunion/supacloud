import { afterEach, expect, test } from "bun:test";
import { QueryClient } from "@tanstack/query-core";
import {
  createProcedureMutationController,
  createProcedureQuerySubscription,
  createQueryAdapter,
} from "../src/index.js";

const clients: QueryClient[] = [];
afterEach(() => {
  for (const c of clients.splice(0)) c.clear();
});

test("createProcedureQuerySubscription & createProcedureMutationController work across React/Vue/Svelte store contracts and invalidate tags", async () => {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  clients.push(queryClient);

  const items: Array<{ id: string; title: string }> = [{ id: "1", title: "Alpha" }];
  const listQuery = Object.assign(
    async () => [...items],
    {
      __supacloudInput: undefined as Record<string, never> | undefined,
      __supacloudProcedure: {
        key: "Items.list",
        kind: "query" as const,
        method: "GET",
        path: "/items",
        idempotency: "none" as const,
        tags: ["items.list"] as const,
      },
    },
  );
  const createMutate = Object.assign(
    async (input: { body: { id: string; title: string } }) => {
      const next = { id: input.body.id, title: input.body.title };
      items.push(next);
      return next;
    },
    {
      __supacloudInput: undefined as { body: { id: string; title: string } } | undefined,
      __supacloudProcedure: {
        key: "Items.create",
        kind: "mutation" as const,
        method: "POST",
        path: "/items",
        idempotency: "required" as const,
        invalidateTags: ["items.list"] as const,
      },
    },
  );

  const api = createQueryAdapter(
    { procedureClient: { items: { list: { query: listQuery }, create: { mutate: createMutate } } } },
    { keyPrefix: ["tenant-1", "user-1"], queryClient },
  );

  const sub = createProcedureQuerySubscription(queryClient, api.items.list.queryOptions({}));
  const seenSnapshots: Array<Array<{ id: string; title: string }> | undefined> = [];
  // Svelte contract: subscribe invokes callback synchronously on registration.
  const unsubscribe = sub.subscribe((snap) => {
    seenSnapshots.push(snap.data);
  });
  expect(seenSnapshots.length).toBeGreaterThanOrEqual(1);

  await new Promise((r) => setTimeout(r, 30));
  expect(sub.getSnapshot().isSuccess).toBe(true);
  expect(sub.getSnapshot().data).toEqual([{ id: "1", title: "Alpha" }]);

  const mut = createProcedureMutationController(queryClient, api.items.create.mutationOptions({ queryClient }));
  const mutStates: string[] = [];
  const unsubMut = mut.subscribe((snap) => { mutStates.push(snap.status); });
  expect(mutStates[0]).toBe("idle");

  const created = await mut.mutateAsync({
    input: { body: { id: "2", title: "Beta" } },
    execution: { idempotencyKey: "k-1" },
  });
  expect(created).toEqual({ id: "2", title: "Beta" });
  expect(mut.getSnapshot().isSuccess).toBe(true);

  await new Promise((r) => setTimeout(r, 30));
  expect(sub.getSnapshot().data).toEqual([
    { id: "1", title: "Alpha" },
    { id: "2", title: "Beta" },
  ]);

  unsubMut();
  unsubscribe();
  mut.destroy();
  sub.destroy();
});
