import { describe, expect, test } from "bun:test";
import {
  normalizeJaegerTraces,
  queryProjectNativeTraces,
} from "../../src/services/trace-query.service";

describe("trace-query service (VictoriaTraces / Jaeger / Tempo)", () => {
  test("returns victorialogs_fallback when no OTLP trace backend URL is configured", async () => {
    const prevVt = process.env["VICTORIA_TRACES_URL"];
    const prevOtel = process.env["OTEL_TRACES_QUERY_URL"];
    const prevTempo = process.env["TEMPO_URL"];
    const prevJaeger = process.env["JAEGER_QUERY_URL"];
    delete process.env["VICTORIA_TRACES_URL"];
    delete process.env["OTEL_TRACES_QUERY_URL"];
    delete process.env["TEMPO_URL"];
    delete process.env["JAEGER_QUERY_URL"];

    try {
      const result = await queryProjectNativeTraces("proj1");
      expect(result.configured).toBe(false);
      expect(result.backend).toBe("victorialogs_fallback");
      expect(result.traces).toEqual([]);
    } finally {
      if (prevVt !== undefined) process.env["VICTORIA_TRACES_URL"] = prevVt;
      if (prevOtel !== undefined) process.env["OTEL_TRACES_QUERY_URL"] = prevOtel;
      if (prevTempo !== undefined) process.env["TEMPO_URL"] = prevTempo;
      if (prevJaeger !== undefined) process.env["JAEGER_QUERY_URL"] = prevJaeger;
    }
  });

  test("normalizes Jaeger/VictoriaTraces payload and enforces project isolation", async () => {
    const startUs = 1_765_000_000_000_000;
    const payload = {
      data: [
        {
          traceID: "4bf92f3577b34da6a3ce929d0e0e4736",
          processes: {
            p1: { serviceName: "supacloud-gateway" },
            p2: { serviceName: "supacloud-commands" },
          },
          spans: [
            {
              spanID: "span-root",
              operationName: "POST /orders",
              startTime: startUs,
              duration: 50_000,
              processID: "p1",
              tags: [{ key: "supacloud.project_ref", value: "projA" }],
            },
            {
              spanID: "span-child",
              operationName: "command.orders.create",
              startTime: startUs + 10_000,
              duration: 25_000,
              processID: "p2",
              references: [{ refType: "CHILD_OF", spanID: "span-root" }],
              tags: [{ key: "error", value: true }],
            },
          ],
        },
        {
          traceID: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
          processes: { p1: { serviceName: "other" } },
          spans: [
            {
              spanID: "other-span",
              operationName: "GET /other",
              startTime: startUs,
              duration: 10_000,
              processID: "p1",
              tags: [{ key: "supacloud.project_ref", value: "projB" }],
            },
          ],
        },
      ],
    };

    const filtered = normalizeJaegerTraces(payload, "projA");
    expect(filtered).toHaveLength(1);
    expect(filtered[0]?.traceId).toBe("4bf92f3577b34da6a3ce929d0e0e4736");
    expect(filtered[0]?.hasErrors).toBe(true);
    expect(filtered[0]?.spans[0]?.depth).toBe(0);
    expect(filtered[0]?.spans[1]?.depth).toBe(1);
    expect(filtered[0]?.spans[1]?.lane).toBe("command");

    const queried = await queryProjectNativeTraces(
      "projA",
      { service: "all", limit: 10 },
      {
        endpoint: "http://victoriatraces.local:9428",
        backend: "victoriatraces",
        fetcher: (async (url: string | URL) => {
          expect(String(url)).toContain("/select/jaeger/api/traces");
          return new Response(JSON.stringify(payload), { status: 200 });
        }) as unknown as typeof fetch,
      },
    );
    expect(queried.configured).toBe(true);
    expect(queried.backend).toBe("victoriatraces");
    expect(queried.traces).toHaveLength(1);
  });
});
