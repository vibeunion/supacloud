import { describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  DEFAULT_CONFIG_PATH,
  REQUEST_SCHEMA,
  RESULT_SCHEMA,
  executeTrueNasPreCutoverHook,
  loadTrueNasSnapshotConfig,
  normalizeTrueNasWsUrl,
} from "./truenas-zfs-pre-cutover.mjs";

function sampleEnvelope(overrides = {}) {
  return {
    schema: REQUEST_SCHEMA,
    nonce: "11111111-1111-4111-8111-111111111111",
    input_sha256: "a".repeat(64),
    input: {
      phase: "pre_activation",
      project_ref: "demo",
      application_id: "qualification",
      environment_id: "production",
      release_id: "c".repeat(64),
      ...overrides,
    },
  };
}

/**
 * Spawns an in-process mock TrueNAS 25.10 / 27 WebSocket JSON-RPC 2.0 server.
 */
function startMockTrueNasServer({
  expectedUsername = "supacloud_snap",
  expectedApiKey = "tnkey_test_secret_123",
  supportLoginEx = true,
  initialSnapshots = [],
  failDataset = null,
} = {}) {
  /** @type {string[]} */
  const snapshots = [...initialSnapshots];
  /** @type {Array<{ method: string, params: unknown }>} */
  const calls = [];

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req, srv) {
      const url = new URL(req.url);
      if (url.pathname === "/api/current" && srv.upgrade(req, { data: { authed: false } })) {
        return undefined;
      }
      return new Response("Not Found", { status: 404 });
    },
    websocket: {
      message(ws, message) {
        const text = typeof message === "string" ? message : Buffer.from(message).toString("utf8");
        const req = JSON.parse(text);
        calls.push({ method: req.method, params: req.params });

        const reply = (result) =>
          ws.send(JSON.stringify({ jsonrpc: "2.0", id: req.id, result }));
        const replyErr = (code, errMsg) =>
          ws.send(
            JSON.stringify({
              jsonrpc: "2.0",
              id: req.id,
              error: { code, message: errMsg },
            }),
          );

        if (req.method === "auth.login_ex") {
          if (!supportLoginEx) {
            replyErr(-32601, "Method auth.login_ex not found");
            return;
          }
          const cred = req.params?.[0];
          if (
            cred?.mechanism === "API_KEY_PLAIN" &&
            cred?.username === expectedUsername &&
            cred?.api_key === expectedApiKey
          ) {
            ws.data.authed = true;
            reply({ response_type: "SUCCESS", username: expectedUsername });
          } else {
            reply({ response_type: "AUTH_ERR" });
          }
          return;
        }

        if (req.method === "auth.login_with_api_key") {
          if (req.params?.[0] === expectedApiKey) {
            ws.data.authed = true;
            reply(true);
          } else {
            reply(false);
          }
          return;
        }

        if (!ws.data.authed) {
          replyErr(-32001, "Not authenticated");
          return;
        }

        if (req.method === "pool.snapshot.create") {
          const spec = req.params?.[0];
          if (failDataset && spec?.dataset === failDataset) {
            replyErr(-32002, `Simulated ZFS space error on ${failDataset}`);
            return;
          }
          const id = `${spec.dataset}@${spec.name}`;
          snapshots.push(id);
          reply({
            id,
            name: id,
            dataset: spec.dataset,
            snapshot_name: spec.name,
          });
          return;
        }

        if (req.method === "pool.snapshot.query") {
          const dsFilter = req.params?.[0]?.[0]?.[2];
          const matched = snapshots
            .filter((s) => s.startsWith(`${dsFilter}@`))
            .map((id) => ({
              id,
              name: id,
              dataset: dsFilter,
              snapshot_name: id.slice(dsFilter.length + 1),
            }));
          reply(matched);
          return;
        }

        if (req.method === "pool.snapshot.delete") {
          const targetId = req.params?.[0];
          const idx = snapshots.indexOf(targetId);
          if (idx >= 0) {
            snapshots.splice(idx, 1);
          }
          reply(true);
          return;
        }

        replyErr(-32601, `Unknown method ${req.method}`);
      },
    },
  });

  return {
    wsUrl: `ws://127.0.0.1:${server.port}/api/current`,
    snapshots,
    calls,
    stop: () => server.stop(true),
  };
}

describe("TrueNAS WebSocket JSON-RPC 2.0 ZFS pre-cutover hook", () => {
  test("enforces wss: for remote hosts and 0600 non-symlink config file permissions", () => {
    expect(DEFAULT_CONFIG_PATH).toBe("/etc/supacloud/truenas-snapshot.env");
    expect(normalizeTrueNasWsUrl("wss://truenas.storage.internal")).toBe(
      "wss://truenas.storage.internal/api/current",
    );
    expect(normalizeTrueNasWsUrl("ws://127.0.0.1:19443")).toBe(
      "ws://127.0.0.1:19443/api/current",
    );
    expect(() => normalizeTrueNasWsUrl("ws://10.20.30.40/api/current")).toThrow(
      /Refusing unencrypted ws:/,
    );

    const tmp = mkdtempSync(join(tmpdir(), "supacloud-tn-cfg-"));
    try {
      const cfgPath = join(tmp, "truenas-snapshot.env");
      writeFileSync(
        cfgPath,
        [
          "TRUENAS_WS_URL=wss://10.20.30.40/api/current",
          "TRUENAS_API_USERNAME=supacloud_snap",
          "TRUENAS_API_KEY=tnkey_secret",
          "TRUENAS_ZFS_DATASETS=nvme-pool/supacloud-pg16k,nvme-pool/supacloud-root",
          "TRUENAS_SNAPSHOT_KEEP_COUNT=16",
        ].join("\n"),
        { mode: 0o644 },
      );
      chmodSync(cfgPath, 0o644);
      expect(() => loadTrueNasSnapshotConfig(cfgPath)).toThrow(/insecure permissions/);

      chmodSync(cfgPath, 0o600);
      const loaded = loadTrueNasSnapshotConfig(cfgPath);
      expect(loaded.datasets).toEqual([
        "nvme-pool/supacloud-pg16k",
        "nvme-pool/supacloud-root",
      ]);
      expect(loaded.keepCount).toBe(16);

      const symPath = join(tmp, "symlink.env");
      symlinkSync(cfgPath, symPath);
      expect(() => loadTrueNasSnapshotConfig(symPath)).toThrow(/non-symlink/);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("authenticates via TrueNAS 27 auth.login_ex, snapshots multiple zvols, and prunes retention", async () => {
    const mock = startMockTrueNasServer({
      initialSnapshots: [
        "nvme-pool/supacloud-pg16k@auto-hourly-keep-untouched",
        "nvme-pool/supacloud-pg16k@supacloud-pre-act-demo-old1-20261201T010000Z-aaaa",
        "nvme-pool/supacloud-pg16k@supacloud-pre-act-demo-old2-20261202T010000Z-bbbb",
      ],
    });

    try {
      const config = {
        wsUrl: mock.wsUrl,
        apiUsername: "supacloud_snap",
        apiKey: "tnkey_test_secret_123",
        datasets: ["nvme-pool/supacloud-pg16k", "nvme-pool/supacloud-root"],
        snapshotPrefix: "supacloud-pre",
        recursive: false,
        keepCount: 2,
        strictRetention: true,
        rejectUnauthorized: true,
        tlsCaFile: undefined,
        rpcTimeoutMs: 5_000,
      };
      const fixedNow = new Date("2026-12-29T03:00:00Z");
      const result = await executeTrueNasPreCutoverHook(sampleEnvelope(), config, fixedNow);

      expect(result.schema).toBe(RESULT_SCHEMA);
      expect(result.ok).toBe(true);
      expect(result.nonce).toBe("11111111-1111-4111-8111-111111111111");
      expect(result.input_sha256).toBe("a".repeat(64));
      expect(result.snapshot_id).toBe(
        "nvme-pool/supacloud-pg16k@supacloud-pre-act-demo-cccccccccccccc-20261229T030000Z-1111",
      );
      expect(result.snapshots).toEqual([
        "nvme-pool/supacloud-pg16k@supacloud-pre-act-demo-cccccccccccccc-20261229T030000Z-1111",
        "nvme-pool/supacloud-root@supacloud-pre-act-demo-cccccccccccccc-20261229T030000Z-1111",
      ]);

      // Oldest managed snapshot pruned, second-oldest + newly created retained, and unrelated `auto-hourly-*` untouched!
      expect(mock.snapshots).toEqual([
        "nvme-pool/supacloud-pg16k@auto-hourly-keep-untouched",
        "nvme-pool/supacloud-pg16k@supacloud-pre-act-demo-old2-20261202T010000Z-bbbb",
        "nvme-pool/supacloud-pg16k@supacloud-pre-act-demo-cccccccccccccc-20261229T030000Z-1111",
        "nvme-pool/supacloud-root@supacloud-pre-act-demo-cccccccccccccc-20261229T030000Z-1111",
      ]);
      expect(mock.calls[0]?.method).toBe("auth.login_ex");
    } finally {
      mock.stop();
    }
  });

  test("falls back to TrueNAS 25.10 auth.login_with_api_key and rolls back partial multi-zvol failure", async () => {
    const mock = startMockTrueNasServer({
      supportLoginEx: false,
      failDataset: "nvme-pool/supacloud-root",
    });

    try {
      const config = {
        wsUrl: mock.wsUrl,
        apiUsername: "supacloud_snap",
        apiKey: "tnkey_test_secret_123",
        datasets: ["nvme-pool/supacloud-pg16k", "nvme-pool/supacloud-root"],
        snapshotPrefix: "supacloud-pre",
        recursive: false,
        keepCount: 0,
        strictRetention: false,
        rejectUnauthorized: true,
        tlsCaFile: undefined,
        rpcTimeoutMs: 5_000,
      };
      await expect(
        executeTrueNasPreCutoverHook(
          sampleEnvelope({ phase: "pre_migration", migration_version: "20261229010101" }),
          config,
          new Date("2026-12-29T03:05:00Z"),
        ),
      ).rejects.toThrow(/Simulated ZFS space error/);

      // Verified fallback auth was attempted AND partial snapshot on `supacloud-pg16k` was rolled back cleanly!
      expect(mock.calls.map((c) => c.method)).toEqual([
        "auth.login_ex",
        "auth.login_with_api_key",
        "pool.snapshot.create",
        "pool.snapshot.create",
        "pool.snapshot.delete",
      ]);
      expect(mock.snapshots).toEqual([]);
    } finally {
      mock.stop();
    }
  });

  test("executes end-to-end as a standalone CLI subprocess reading stdin and writing stdout", async () => {
    const mock = startMockTrueNasServer();
    const tmp = mkdtempSync(join(tmpdir(), "supacloud-tn-cli-"));
    try {
      const cfgPath = join(tmp, "truenas-snapshot.env");
      writeFileSync(
        cfgPath,
        [
          `TRUENAS_WS_URL=${mock.wsUrl}`,
          "TRUENAS_API_USERNAME=supacloud_snap",
          "TRUENAS_API_KEY=tnkey_test_secret_123",
          "TRUENAS_ZFS_DATASETS=nvme-pool/supacloud-pg16k",
          "TRUENAS_SNAPSHOT_KEEP_COUNT=5",
        ].join("\n"),
        { mode: 0o600 },
      );
      chmodSync(cfgPath, 0o600);

      const scriptPath = resolve(import.meta.dir, "truenas-zfs-pre-cutover.mjs");
      const reqEnvelope = sampleEnvelope({
        phase: "pre_migration",
        migration_version: "20261229090000",
      });

      const proc = Bun.spawn([process.execPath, scriptPath, `--config=${cfgPath}`], {
        stdin: new Blob([JSON.stringify(reqEnvelope)]),
        stdout: "pipe",
        stderr: "pipe",
        env: { PATH: "/usr/local/bin:/usr/bin:/bin" },
      });
      const exitCode = await proc.exited;
      const stdout = await new Response(proc.stdout).text();
      const stderr = await new Response(proc.stderr).text();

      expect(stderr).toBe("");
      expect(exitCode).toBe(0);
      const parsed = JSON.parse(stdout);
      expect(parsed.schema).toBe(RESULT_SCHEMA);
      expect(parsed.ok).toBe(true);
      expect(parsed.nonce).toBe(reqEnvelope.nonce);
      expect(parsed.input_sha256).toBe(reqEnvelope.input_sha256);
      expect(parsed.snapshot_id).toContain("nvme-pool/supacloud-pg16k@supacloud-pre-mig-demo-20261229090000-");
    } finally {
      mock.stop();
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
