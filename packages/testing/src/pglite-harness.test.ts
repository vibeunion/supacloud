import { describe, expect, test } from "bun:test";
import { PgliteTestDatabase } from "./pglite-harness";

describe("PgliteTestDatabase single-version PG18 micro-harness", () => {
  test("bootstraps Supabase roles, auth.jwt/uid helpers, pgmq_public, and enforces transactional RLS", async () => {
    const db = await PgliteTestDatabase.create("memory://");
    try {
      await db.exec(`
        CREATE TABLE public.items (
          id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
          owner_id uuid NOT NULL,
          title text NOT NULL
        );
        ALTER TABLE public.items ENABLE ROW LEVEL SECURITY;
        ALTER TABLE public.items FORCE ROW LEVEL SECURITY;
        CREATE POLICY items_owner_all ON public.items
          FOR ALL TO authenticated
          USING (owner_id = auth.uid())
          WITH CHECK (owner_id = auth.uid());
      `);

      const aliceId = "11111111-1111-4111-8111-111111111111";
      const bobId = "22222222-2222-4222-8222-222222222222";

      await db.withContext(
        { role: "authenticated", claims: { role: "authenticated", sub: aliceId } },
        async (q) => {
          await q(`INSERT INTO public.items (owner_id, title) VALUES ($1::uuid, $2)`, [
            aliceId,
            "Alice Item",
          ]);
        },
      );

      const anonRows = await db.withContext({ role: "anon" }, (q) =>
        q<{ title: string }>(`SELECT title FROM public.items`),
      );
      expect(anonRows.rows).toEqual([]);

      const bobRows = await db.withContext(
        { role: "authenticated", claims: { role: "authenticated", sub: bobId } },
        (q) => q<{ title: string }>(`SELECT title FROM public.items`),
      );
      expect(bobRows.rows).toEqual([]);

      const aliceRows = await db.withContext(
        { role: "authenticated", claims: { role: "authenticated", sub: aliceId } },
        (q) => q<{ title: string }>(`SELECT title FROM public.items`),
      );
      expect(aliceRows.rows.map((r) => r.title)).toEqual(["Alice Item"]);

      await db.exec(`SELECT pgmq.create('unit_queue')`);
      const sent = await db.query<{ send: string }>(
        `SELECT pgmq_public.send('unit_queue', '{"task":"ping"}'::jsonb, 0) AS send`,
      );
      expect(sent.rows[0]?.send).toBe("1");
    } finally {
      await db.close();
    }
  }, 25_000);
});
