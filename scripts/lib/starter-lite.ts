import { SQL } from "bun";
import { strict as assert } from "node:assert";
import { createHmac } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { CommandDatabase } from "../../packages/db/src/command-adapter";
import { PgliteTestDatabase } from "../../packages/testing/src/pglite-harness";
import { BOOTSTRAP_SQL, PGMQ_SQL, WORKFLOWS_SQL } from "./starter-sql";

export interface VerifiedSupAuthIdentity {
  readonly subject: string;
  readonly [key: string]: unknown;
}

export interface VerifiedSupAuthContext {
  readonly identity: VerifiedSupAuthIdentity;
  readonly [key: string]: unknown;
}

export interface StarterLite extends CommandDatabase {
  exec(sql: string): Promise<void>;
  restart(): Promise<void>;
  close(): Promise<void>;
  configureIdentity(options: {
    context(request: Request): Promise<VerifiedSupAuthContext>;
    resolveLocalSubject(identity: VerifiedSupAuthContext["identity"]): Promise<string | null>;
  }): void;
  readonly storage: { url: string; anonKey: string; serviceRoleKey: string };
  workerConnection?(): Promise<{ socketPath: string; database: string; username: string }>;
}

interface SqlTxRunner {
  query(sql: string, params?: readonly unknown[]): Promise<{ rows: Record<string, unknown>[] }>;
  exec(sql: string): Promise<void>;
}

interface SqlEngine {
  exec(sql: string): Promise<void>;
  query<T = Record<string, unknown>>(sql: string, params?: readonly unknown[]): Promise<{ rows: T[] }>;
  transaction<T>(fn: (tx: SqlTxRunner) => Promise<T>): Promise<T>;
  close(): Promise<void>;
  socketInfo?(): { socketPath: string; database: string; username: string };
}

function base64url(input: Buffer | string): string {
  const buf = typeof input === "string" ? Buffer.from(input, "utf8") : input;
  return buf.toString("base64").replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_");
}

function signHs256(claims: Record<string, unknown>, secret: string): string {
  const h = base64url(JSON.stringify({ alg: "HS256", typ: "JWT" }));
  const p = base64url(JSON.stringify(claims));
  const s = base64url(createHmac("sha256", secret).update(`${h}.${p}`).digest());
  return `${h}.${p}.${s}`;
}

function safeObjectDiskPath(objectsRoot: string, bucket: string, objectPath: string): string {
  assert.ok(/^[a-zA-Z0-9._-]+$/.test(bucket), "Invalid bucket id");
  assert.ok(
    objectPath.length > 0 && !objectPath.startsWith("/") && !objectPath.includes("\\") && !objectPath.includes("\0"),
    "Invalid object path",
  );
  const full = resolve(objectsRoot, bucket, ...objectPath.split("/"));
  const rel = relative(objectsRoot, full);
  assert.ok(rel !== "" && !isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`), "Path traversal rejected");
  return full;
}

async function openNativeSocketEngine(dataDir: string, postgresBinFile: string, signal: AbortSignal): Promise<SqlEngine> {
  signal.throwIfAborted();
  const binDir = dirname(resolve(postgresBinFile));
  const socketRoot = await mkdtemp(join(tmpdir(), "sc-pg-"));
  const reservation = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response(null, { status: 404 }) });
  const port = reservation.port;
  reservation.stop(true);
  assert.ok(port);

  const env = {
    ...Object.fromEntries(
      ["PATH", "HOME", "TMPDIR"].flatMap((k) => (process.env[k] === undefined ? [] : [[k, process.env[k]!]])),
    ),
    LC_ALL: "C",
  };
  const runCmd = async (name: string, args: string[]) => {
    const child = Bun.spawn([join(binDir, name), ...args], { env, stdout: "pipe", stderr: "pipe" });
    const timer = setTimeout(() => child.kill(), 30_000);
    try {
      const [code, out, err] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ]);
      assert.equal(code, 0, `${name} failed: ${out}${err}`);
    } finally {
      clearTimeout(timer);
      if (child.exitCode === null) {
        child.kill();
        await child.exited;
      }
    }
  };

  let initialized = false;
  try {
    await readFile(join(dataDir, "PG_VERSION"), "utf8");
    initialized = true;
  } catch {
    initialized = false;
  }

  let started = false;
  let sql: SQL | undefined;
  const stop = async () => {
    try {
      if (started) {
        await runCmd("pg_ctl", ["-D", dataDir, "-m", "fast", "-w", "-t", "20", "stop"]).catch(() => {});
      }
    } finally {
      started = false;
      try {
        await sql?.close({ timeout: 1 });
      } finally {
        sql = undefined;
        await rm(socketRoot, { recursive: true, force: true }).catch(() => {});
      }
    }
  };

  try {
    if (!initialized) {
      await mkdir(dirname(dataDir), { recursive: true });
      await runCmd("initdb", [
        "-D",
        dataDir,
        "-U",
        "postgres",
        "--auth=trust",
        "--no-locale",
        "--encoding=UTF8",
        "--no-instructions",
      ]);
    }
    signal.throwIfAborted();
    await runCmd("pg_ctl", [
      "-D",
      dataDir,
      "-l",
      join(socketRoot, "postgres.log"),
      "-w",
      "-t",
      "20",
      "-o",
      `-h 127.0.0.1 -p ${port} -k ${socketRoot}`,
      "start",
    ]);
    started = true;
    signal.throwIfAborted();
    sql = new SQL({
      hostname: "127.0.0.1",
      port,
      username: "postgres",
      database: "postgres",
      max: 12,
      connectionTimeout: 5,
    });
    const dirRows = (await sql.unsafe("SHOW data_directory")) as Array<{ data_directory: string }>;
    assert.equal(await realpath(dirRows[0]!.data_directory), await realpath(dataDir));
    if (!initialized) {
      await sql.unsafe(BOOTSTRAP_SQL);
      await sql.unsafe(PGMQ_SQL);
      await sql.unsafe(WORKFLOWS_SQL);
    }
  } catch (error) {
    await stop();
    throw error;
  }

  const pool = () => {
    signal.throwIfAborted();
    assert.ok(sql, "Native PostgreSQL engine is closed");
    return sql;
  };

  return {
    async exec(text) {
      await pool().unsafe(text);
    },
    async query<T = Record<string, unknown>>(text: string, params: readonly unknown[] = []) {
      const rows = (await pool().unsafe(text, [...params])) as T[];
      return { rows };
    },
    async transaction<T>(fn: (tx: SqlTxRunner) => Promise<T>): Promise<T> {
      const wrapped = await pool().begin(async (tx) => ({
        value: await fn({
          query: async (text, params = []) => {
            signal.throwIfAborted();
            const rows = (await tx.unsafe(text, [...params])) as Record<string, unknown>[];
            return { rows };
          },
          exec: async (text) => {
            signal.throwIfAborted();
            await tx.unsafe(text);
          },
        }),
      }));
      return wrapped.value;
    },
    close: stop,
    socketInfo() {
      return { socketPath: join(socketRoot, `.s.PGSQL.${port}`), database: "postgres", username: "postgres" };
    },
  };
}

/** Real loopback HTTP, private filesystem objects and an explicitly owned database. */
export async function startStarterLite(
  root: string,
  signal: AbortSignal,
  postgresBin?: string,
  publishedEntry?: string,
): Promise<StarterLite> {
  signal.throwIfAborted();
  if (publishedEntry !== undefined) {
    const mod = (await import(publishedEntry)) as Record<string, unknown>;
    if (typeof mod["PgliteTestDatabase"] !== "function" && typeof mod["createLiteBackend"] !== "function") {
      throw new Error(`Invalid published runtime entry: ${publishedEntry}`);
    }
  }

  const jwtSecret = crypto.randomUUID() + crypto.randomUUID();
  const now = Math.floor(Date.now() / 1000);
  const anonKey = signHs256({ role: "anon", iss: "supabase", iat: now, exp: now + 3600 }, jwtSecret);
  const serviceRoleKey = signHs256({ role: "service_role", iss: "supabase", iat: now, exp: now + 3600 }, jwtSecret);
  const objectsRoot = join(root, "objects");

  let identityOptions:
    | {
        context(request: Request): Promise<VerifiedSupAuthContext>;
        resolveLocalSubject(identity: VerifiedSupAuthContext["identity"]): Promise<string | null>;
      }
    | undefined;
  let engine: SqlEngine | undefined;
  let restarting: Promise<void> | undefined;
  let closing: Promise<void> | undefined;

  const open = async () => {
    signal.throwIfAborted();
    if (postgresBin) {
      engine = await openNativeSocketEngine(join(root, "native"), postgresBin, signal);
    } else {
      const pglite = await PgliteTestDatabase.create(join(root, "pglite"));
      try {
        await pglite.exec(WORKFLOWS_SQL);
      } catch (err) {
        await pglite.close().catch(() => {});
        throw err;
      }
      engine = {
        exec: (s) => pglite.exec(s),
        query: (s, p) => pglite.query(s, p),
        transaction: (fn) => pglite.engine.transaction((tx) => fn(tx)),
        close: () => pglite.close(),
      };
    }
    signal.throwIfAborted();
  };

  const current = (): SqlEngine => {
    signal.throwIfAborted();
    assert.ok(!closing, "The fixture backend is closing");
    assert.ok(engine, "The fixture backend is closed");
    return engine;
  };

  const resolveRequestAuth = async (
    request: Request,
  ): Promise<
    { role: "anon" | "authenticated" | "service_role"; sub: string; externalSub?: string } | Response
  > => {
    const authHeader = request.headers.get("authorization");
    const bearer = authHeader?.toLowerCase().startsWith("bearer ") ? authHeader.slice(7).trim() : null;
    const token = bearer ?? request.headers.get("apikey");
    if (!token) {
      return Response.json({ message: "No API key found in request" }, { status: 401 });
    }
    if (token === serviceRoleKey) {
      return { role: "service_role", sub: "" };
    }
    if (token === anonKey) {
      return { role: "anon", sub: "" };
    }
    if (!identityOptions) {
      return Response.json({ message: "Identity verifier not configured" }, { status: 401 });
    }
    try {
      const verified = await identityOptions.context(request);
      const localSub = await identityOptions.resolveLocalSubject(verified.identity);
      if (!localSub) {
        return Response.json({ message: "Subject denied" }, { status: 403 });
      }
      return { role: "authenticated", sub: localSub, externalSub: verified.identity.subject };
    } catch {
      return Response.json({ message: "External access denied" }, { status: 401 });
    }
  };

  const runScoped = async <T>(
    auth: { role: "anon" | "authenticated" | "service_role"; sub: string; externalSub?: string },
    fn: (tx: SqlTxRunner) => Promise<T>,
  ): Promise<T> => {
    const claims = auth.sub
      ? JSON.stringify({
          role: auth.role,
          sub: auth.sub,
          aud: auth.role,
          ...(auth.externalSub ? { external_sub: auth.externalSub } : {}),
        })
      : JSON.stringify({ role: auth.role });
    return current().transaction(async (tx) => {
      await tx.query(
        `SELECT set_config('role', $1, true),
                set_config('request.jwt.claims', $2, true),
                set_config('request.jwt.claim.role', $1, true),
                set_config('request.jwt.claim.sub', $3, true)`,
        [auth.role, claims, auth.sub],
      );
      return fn(tx);
    });
  };

  const handleHttp = async (request: Request): Promise<Response> => {
    if (!engine || closing) return new Response(null, { status: 503 });
    const url = new URL(request.url);
    const path = url.pathname;

    if (path === "/" || path === "/health") {
      return Response.json({ status: "healthy" });
    }

    const auth = await resolveRequestAuth(request);
    if (auth instanceof Response) return auth;

    if (path.startsWith("/rest/v1/rpc/") && request.method === "POST") {
      const fnName = decodeURIComponent(path.slice("/rest/v1/rpc/".length));
      if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(fnName)) {
        return Response.json({ message: "Invalid RPC name" }, { status: 400 });
      }
      const bodyText = await request.text();
      const parsed = bodyText ? (JSON.parse(bodyText) as Record<string, unknown>) : {};
      try {
        const argPayload = Object.hasOwn(parsed, "request") ? parsed["request"] : parsed;
        const rows = await runScoped(auth, async (tx) => {
          const res = await tx.query(`SELECT public."${fnName}"($1::jsonb) AS result`, [
            JSON.stringify(argPayload ?? {}),
          ]);
          return res.rows;
        });
        return Response.json(rows[0]?.["result"] ?? null);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const status = /permission denied|42501/i.test(msg) ? 403 : 400;
        return Response.json({ message: msg }, { status });
      }
    }

    if (path.startsWith("/rest/v1/") && request.method === "GET") {
      const table = decodeURIComponent(path.slice("/rest/v1/".length)).split("/")[0] ?? "";
      if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(table)) {
        return Response.json({ message: "Invalid table" }, { status: 400 });
      }
      try {
        const rows = await runScoped(auth, async (tx) => (await tx.query(`SELECT * FROM public."${table}"`)).rows);
        return Response.json(rows);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return Response.json({ message: msg }, { status: /permission denied/i.test(msg) ? 403 : 400 });
      }
    }

    if (path.startsWith("/storage/v1/object/")) {
      let rest = path.slice("/storage/v1/object/".length);
      if (rest.startsWith("authenticated/")) rest = rest.slice("authenticated/".length);
      else if (rest.startsWith("public/")) rest = rest.slice("public/".length);

      // Batch delete: DELETE /storage/v1/object/<bucket> with { prefixes: [...] }
      if (request.method === "DELETE" && !rest.includes("/")) {
        const bucket = decodeURIComponent(rest);
        const payload = (await request.json().catch(() => ({}))) as { prefixes?: unknown };
        const prefixes = Array.isArray(payload.prefixes)
          ? payload.prefixes.filter((p): p is string => typeof p === "string")
          : [];
        try {
          const deleted = await runScoped(auth, async (tx) => {
            const removed: Array<Record<string, unknown>> = [];
            for (const name of prefixes) {
              const res = await tx.query(
                `DELETE FROM storage.objects WHERE bucket_id = $1 AND name = $2 RETURNING id, bucket_id, name`,
                [bucket, name],
              );
              for (const row of res.rows) {
                const diskPath = safeObjectDiskPath(objectsRoot, bucket, String(row["name"]));
                await rm(diskPath, { force: true });
                removed.push(row);
              }
            }
            return removed;
          });
          return Response.json(deleted);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          return Response.json({ error: "StorageError", message: msg }, { status: 400 });
        }
      }

      const slashIdx = rest.indexOf("/");
      if (slashIdx <= 0) {
        return Response.json({ error: "NotFound", message: "Invalid storage object route" }, { status: 404 });
      }
      const bucket = decodeURIComponent(rest.slice(0, slashIdx));
      const objectPath = rest
        .slice(slashIdx + 1)
        .split("/")
        .map((s) => decodeURIComponent(s))
        .join("/");

      if (request.method === "GET") {
        try {
          const found = await runScoped(auth, async (tx) => {
            const res = await tx.query(
              `SELECT id, metadata FROM storage.objects WHERE bucket_id = $1 AND name = $2 LIMIT 1`,
              [bucket, objectPath],
            );
            return res.rows[0] ?? null;
          });
          if (!found) {
            return Response.json({ error: "NotFound", message: "Object not found" }, { status: 404 });
          }
          const diskPath = safeObjectDiskPath(objectsRoot, bucket, objectPath);
          const bytes = await readFile(diskPath);
          const meta = (found["metadata"] ?? {}) as Record<string, unknown>;
          const mime = typeof meta["mimetype"] === "string" ? meta["mimetype"] : "application/octet-stream";
          return new Response(bytes, { status: 200, headers: { "content-type": mime } });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          return Response.json({ error: "AccessDenied", message: msg }, { status: 403 });
        }
      }

      if (request.method === "POST" || request.method === "PUT") {
        const rawBytes = new Uint8Array(await request.arrayBuffer());
        const rawContentType = (request.headers.get("content-type") ?? "application/octet-stream")
          .split(";")[0]!
          .trim()
          .toLowerCase();
        const upsert = request.headers.get("x-upsert") === "true";
        const isUpdate = request.method === "PUT";
        try {
          const diskPath = safeObjectDiskPath(objectsRoot, bucket, objectPath);
          await runScoped(auth, async (tx) => {
            const bucketRows = await tx.query(
              `SELECT id, file_size_limit, allowed_mime_types FROM storage.buckets WHERE id = $1 LIMIT 1`,
              [bucket],
            );
            const bucketRow = bucketRows.rows[0];
            if (!bucketRow) {
              throw new Error("Bucket not found");
            }
            const limitRaw = bucketRow["file_size_limit"];
            const sizeLimit =
              typeof limitRaw === "number"
                ? limitRaw
                : typeof limitRaw === "string" && /^\d+$/.test(limitRaw)
                  ? Number(limitRaw)
                  : null;
            if (sizeLimit !== null && rawBytes.byteLength > sizeLimit) {
              throw new Error("Payload exceeds bucket file_size_limit");
            }
            const allowedMimes = bucketRow["allowed_mime_types"];
            if (Array.isArray(allowedMimes) && allowedMimes.length > 0) {
              const ok = allowedMimes.some((m) => typeof m === "string" && m.toLowerCase() === rawContentType);
              if (!ok) throw new Error(`MIME type ${rawContentType} is not allowed`);
            }

            const version = crypto.randomUUID();
            const metadata = JSON.stringify({ size: rawBytes.byteLength, mimetype: rawContentType });
            const ownerUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(auth.sub)
              ? auth.sub
              : null;
            const ownerId = auth.sub || null;

            if (isUpdate) {
              const upd = await tx.query(
                `UPDATE storage.objects
                 SET version = $3, metadata = $4::jsonb, updated_at = now()
                 WHERE bucket_id = $1 AND name = $2
                 RETURNING id`,
                [bucket, objectPath, version, metadata],
              );
              if (upd.rows.length === 0) throw new Error("Object not found or update denied by RLS");
            } else if (upsert) {
              const ins = await tx.query(
                `INSERT INTO storage.objects (bucket_id, name, owner, owner_id, version, metadata)
                 VALUES ($1, $2, $3::uuid, $4, $5, $6::jsonb)
                 ON CONFLICT (bucket_id, name) DO UPDATE
                 SET version = EXCLUDED.version, metadata = EXCLUDED.metadata, updated_at = now()
                 RETURNING id`,
                [bucket, objectPath, ownerUuid, ownerId, version, metadata],
              );
              if (ins.rows.length === 0) throw new Error("Upsert denied by RLS");
            } else {
              await tx.query(
                `INSERT INTO storage.objects (bucket_id, name, owner, owner_id, version, metadata)
                 VALUES ($1, $2, $3::uuid, $4, $5, $6::jsonb)`,
                [bucket, objectPath, ownerUuid, ownerId, version, metadata],
              );
            }

            await mkdir(dirname(diskPath), { recursive: true });
            await writeFile(diskPath, rawBytes);
          });
          return Response.json({ Key: `${bucket}/${objectPath}` });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          const status = /exceeds/i.test(msg) ? 413 : /duplicate|unique/i.test(msg) ? 409 : 403;
          return Response.json({ error: "StorageError", message: msg }, { status });
        }
      }
    }

    return Response.json({ message: "Not found" }, { status: 404 });
  };

  let server: ReturnType<typeof Bun.serve> | undefined;
  const close = () => {
    closing ??= (async () => {
      if (restarting) await Promise.allSettled([restarting]);
      server?.stop(true);
      await engine?.close();
      engine = undefined;
      signal.removeEventListener("abort", abort);
    })();
    return closing;
  };
  const abort = () => {
    void close().catch(() => {
      process.exitCode = 1;
    });
  };

  try {
    await open();
    server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: handleHttp,
    });
    signal.addEventListener("abort", abort, { once: true });
  } catch (error) {
    await close();
    throw error;
  }

  return {
    ...(postgresBin
      ? {
          async workerConnection() {
            const info = current().socketInfo?.();
            assert.ok(info, "Native socket info unavailable");
            return info;
          },
        }
      : {}),
    get storage() {
      assert.ok(!closing, "The fixture backend is closing");
      assert.ok(server);
      current();
      return { url: server.url.toString(), anonKey, serviceRoleKey };
    },
    configureIdentity(options) {
      identityOptions = options;
    },
    exec: (sql) => current().exec(sql),
    transaction: (run) =>
      current().transaction((tx) =>
        run({
          query: async (sql, parameters = []) => (await tx.query(sql, [...parameters])).rows,
        }),
      ),
    restart() {
      signal.throwIfAborted();
      assert.ok(!closing, "The fixture backend is closing");
      if (restarting) return restarting;
      restarting = (async () => {
        await engine?.close();
        engine = undefined;
        await open();
      })().finally(() => {
        restarting = undefined;
      });
      return restarting;
    },
    close,
  };
}
