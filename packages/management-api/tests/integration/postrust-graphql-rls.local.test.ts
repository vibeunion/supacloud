// @supacloud-test-isolate
// Opt-in real PostgreSQL + Postrust conformance check. CI supplies the pinned
// Postrust binary; ordinary unit runs skip this file.
import { createHmac, randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, expect, test } from "bun:test";

const enabled = process.env.SUPACLOUD_TEST_POSTRUST_GRAPHQL === "1";
const postrustBin = process.env.POSTRUST_BIN ?? "";
const postgresBin = process.env.POSTGRES_BIN ?? "/usr/lib/postgresql/16/bin";
const live = enabled && postrustBin.length > 0 ? test : test.skip;

const secret = randomBytes(32).toString("hex");
const password = randomBytes(18).toString("hex");
const ALICE = "11111111-1111-4111-8111-111111111111";
const BOB = "22222222-2222-4222-8222-222222222222";

async function run(bin: string, args: string[], env: Record<string, string> = {}): Promise<string> {
  const child = Bun.spawn([bin, ...args], {
    env: { ...process.env, ...env },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [code, out, err] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  if (code !== 0) throw new Error(err || out);
  return out;
}

function token(role: string, sub: string): string {
  const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
  const payload = Buffer.from(JSON.stringify({
    role,
    sub,
    exp: Math.floor(Date.now() / 1000) + 600,
  })).toString("base64url");
  const signature = createHmac("sha256", secret).update(`${header}.${payload}`).digest("base64url");
  return `${header}.${payload}.${signature}`;
}

let dataDir = "";
let postrust: ReturnType<typeof Bun.spawn> | undefined;

afterAll(async () => {
  postrust?.kill();
  if (postrust) await postrust.exited;
  if (dataDir) {
    await run(join(postgresBin, "pg_ctl"), ["-D", dataDir, "-m", "immediate", "stop"]).catch(() => undefined);
    await rm(dataDir, { recursive: true, force: true });
  }
});

live("Postrust Hasura GraphQL applies role claims, RLS, and read-only boundaries", async () => {
  dataDir = await mkdtemp(join(tmpdir(), "postrust-graphql-rls-"));
  await run(join(postgresBin, "initdb"), ["-D", dataDir, "--username=postgres", "--auth=trust", "--no-sync"]);
  const port = 46000 + Math.floor(Math.random() * 1000);
  const restPort = port + 1;
  await run(join(postgresBin, "pg_ctl"), [
    "-D", dataDir, "-l", join(dataDir, "server.log"), "-w", "start",
    "-o", `-k ${dataDir} -p ${port} -c listen_addresses=127.0.0.1`,
  ]);
  const psql = join(postgresBin, "psql");
  const sql = async (statement: string) => run(psql, [
    "-h", "127.0.0.1", "-p", String(port), "-U", "postgres", "-d", "postgres",
    "-v", "ON_ERROR_STOP=1", "-c", statement,
  ]);
  await sql(`
    CREATE ROLE anon NOLOGIN;
    CREATE ROLE authenticated NOLOGIN;
    CREATE ROLE authenticator LOGIN NOINHERIT PASSWORD '${password}';
    GRANT anon, authenticated TO authenticator;
    CREATE TABLE public.authors (id uuid PRIMARY KEY, name text NOT NULL);
    CREATE TABLE public.notes (
      id int PRIMARY KEY,
      owner uuid NOT NULL,
      author_id uuid NOT NULL REFERENCES public.authors(id),
      body text NOT NULL
    );
    INSERT INTO public.authors VALUES
      ('${ALICE}', 'alice'),
      ('${BOB}', 'bob');
    INSERT INTO public.notes VALUES
      (1, '${ALICE}', '${ALICE}', 'alice note'),
      (2, '${BOB}', '${BOB}', 'bob note');
    ALTER TABLE public.notes ENABLE ROW LEVEL SECURITY;
    GRANT SELECT ON public.authors, public.notes TO anon, authenticated;
    CREATE POLICY notes_read ON public.notes FOR SELECT TO authenticated
      USING (owner = (nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'sub')::uuid);
  `);
  postrust = Bun.spawn([postrustBin], {
    env: {
      ...process.env,
      PGRST_DB_URI: `postgres://authenticator:${password}@127.0.0.1:${port}/postgres`,
      PGRST_JWT_SECRET: secret,
      PGRST_DB_ANON_ROLE: "anon",
      PGRST_DB_SCHEMAS: "public",
      PGRST_COMPAT_MODE: "true",
      PGRST_SERVER_HOST: "127.0.0.1",
      PGRST_SERVER_PORT: String(restPort),
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const url = `http://127.0.0.1:${restPort}`;
  for (let attempt = 0; attempt < 60; attempt += 1) {
    try {
      if ((await fetch(`${url}/`)).ok) break;
    } catch { /* process is still binding */ }
    await Bun.sleep(100);
    if (attempt === 59) throw new Error("Postrust did not become ready");
  }

  async function graphql(document: string, role: string, sub: string) {
    const response = await fetch(`${url}/v1/graphql`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token(role, sub)}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ query: document }),
    });
    return { status: response.status, payload: await response.json() as Record<string, unknown> };
  }

  const alice = await graphql("{ notes(order_by: [{ id: asc }]) { id body } }", "authenticated", ALICE);
  expect(alice.status).toBe(200);
  expect(alice.payload).toEqual({ data: { notes: [{ id: 1, body: "alice note" }] } });

  const bob = await graphql("{ notes { id body } }", "authenticated", BOB);
  expect(bob.payload).toEqual({ data: { notes: [{ id: 2, body: "bob note" }] } });

  const anon = await graphql("{ notes { id body } }", "anon", ALICE);
  expect(anon.status).toBe(200);
  expect(anon.payload).toEqual({ data: { notes: [] } });

  const nested = await graphql(
    "{ authors(order_by: [{ id: asc }]) { id notes(order_by: [{ id: asc }]) { id body } } }",
    "authenticated",
    ALICE,
  );
  expect(nested.status).toBe(200);
  expect(nested.payload).toEqual({
    data: {
      authors: [
        { id: ALICE, notes: [{ id: 1, body: "alice note" }] },
        { id: BOB, notes: [] },
      ],
    },
  });

  const relay = await graphql("{ notesCollection { edges { node { id } } } }", "authenticated", ALICE);
  expect(relay.status).toBe(200);
  expect(relay.payload).toHaveProperty("errors");
  expect(relay.payload).not.toHaveProperty("data");

  const mutation = await graphql(
    'mutation { insert_notes(objects: [{ id: 9, owner: "11111111-1111-4111-8111-111111111111", author_id: "11111111-1111-4111-8111-111111111111", body: "write" }]) { affected_rows } }',
    "authenticated",
    ALICE,
  );
  expect(mutation.status).toBe(200);
  expect(mutation.payload).toHaveProperty("errors");
  const afterMutation = await graphql("{ notes(order_by: [{ id: asc }]) { id } }", "authenticated", ALICE);
  expect(afterMutation.payload).toEqual({ data: { notes: [{ id: 1 }] } });
});
