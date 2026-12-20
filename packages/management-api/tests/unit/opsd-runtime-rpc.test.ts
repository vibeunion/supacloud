import { describe, expect, test } from "bun:test";
import {
  DataPlaneUnavailableError,
  RustOpsdService,
  parseManagedTenantRuntimeUnitRefs,
  parsePostrustActivity,
  postrustAdminPort,
} from "../../src/services/rust-opsd.service";

describe("RustOpsdService Wave 3 host runtime RPC delegation", () => {
  test("forwards systemd unit brokering and template rendering to supacloud-opsd", async () => {
    const calls: Array<{ url: string; method: string; body: unknown }> = [];
    const svc = new RustOpsdService({
      opsdBaseUrl: "http://127.0.0.1:19110",
      opsdControlToken: "tok-wave3",
      fetchImpl: async (input, init) => {
        const url = String(input);
        const body = init?.body ? JSON.parse(String(init.body)) : null;
        calls.push({ url, method: init?.method ?? "GET", body });
        if (url.endsWith("/render-postrust-template")) {
          return Response.json({ ok: true, sha256: "a".repeat(64), content: "[Unit]\n" });
        }
        return Response.json({ ok: true });
      },
    });

    await svc.systemd.installUnit("supacloud-postrust@.service", "[Unit]\n");
    await svc.systemd.removeUnit("supacloud-postrust@.service");
    const tmpl = await svc.systemd.renderPostrustTemplate({
      postrustRts: "",
      postrustBinary: "/usr/local/bin/postrust",
      tenantConfigDir: "/etc/supabase/tenants",
      memoryMax: "64M",
      cpuWeight: 20,
    });
    expect(tmpl.sha256).toBe("a".repeat(64));
    expect(calls.map((c) => c.url)).toEqual([
      "http://127.0.0.1:19110/v1/ops/systemd/install-unit",
      "http://127.0.0.1:19110/v1/ops/systemd/remove-unit",
      "http://127.0.0.1:19110/v1/ops/systemd/render-postrust-template",
    ]);
  });

  test("maps 409 dataplane responses into DataPlaneUnavailableError", async () => {
    const svc = new RustOpsdService({
      opsdBaseUrl: "http://127.0.0.1:19110",
      fetchImpl: async () =>
        Response.json(
          { ok: false, code: "DATA_PLANE_NOT_PROVISIONED", message: "not provisioned" },
          { status: 409 },
        ),
    });

    await expect(svc.dataPlaneRuntime.start("proj_demo")).rejects.toBeInstanceOf(
      DataPlaneUnavailableError,
    );
    expect(postrustAdminPort(3105)).toBe(13105);
    expect(parsePostrustActivity("active\n", 0)).toBe(true);
    expect(
      parseManagedTenantRuntimeUnitRefs(
        "supacloud-postrust@alpha.service loaded active running\nsupacloud-gotrue@beta.service loaded active running\n",
      ),
    ).toEqual(["alpha", "beta"]);
  });
});
