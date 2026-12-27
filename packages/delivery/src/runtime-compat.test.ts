import { describe, expect, test } from "bun:test";
import { parseDeliveryOptions } from "./delivery-schema";
import {
  CURRENT_EDGE_RUNTIME_COMPAT_EPOCH,
  DEFAULT_HOST_MAX_SUPPORTED_COMPAT_EPOCH,
  DEFAULT_HOST_MIN_SUPPORTED_COMPAT_EPOCH,
  EDGE_RUNTIME_COMPAT_FLAGS,
  EDGE_RUNTIME_COMPAT_SCHEMA,
  EDGE_RUNTIME_COMPAT_SLIDING_WINDOW_EPOCHS,
  EdgeRuntimeCompatError,
  buildEdgeRuntimeHostCompatDescriptor,
  deriveEdgeRuntimeCompatSlidingWindow,
  edgeRuntimeCompatWindowFromEnv,
  evaluateEdgeRuntimeCompatAdmission,
  fromEdgeRuntimeCompatConfig,
  parseDeliveryFunctionRuntimeCompat,
  parseEdgeRuntimeCompatConfig,
  parseEdgeRuntimeHostCompatDescriptor,
  resolveEdgeRuntimeCompat,
  resolveEdgeRuntimeCompatWindow,
  toEdgeRuntimeCompatConfig,
} from "./runtime-compat";

describe("Edge Runtime compatibility epoch & flags contract", () => {
  test("defaults omitted config to current hardened epoch 2 and retires legacy epoch 1", () => {
    const resolved = resolveEdgeRuntimeCompat(undefined);
    expect(resolved.compatEpoch).toBe(2);
    expect(resolved.explicitEpoch).toBe(false);
    expect(resolved.compatFlags).toEqual([]);
    expect(resolved.resolvedFlags).toEqual({
      strictFetchRedirectError: true,
      strictFetchCacheMode: true,
      strictResponseType: true,
    });
    expect(resolved.deprecationStatus).toBe("current");
    expect(resolved.deprecationWarning).toBeNull();
    expect(resolved.fingerprint).toBe("e2-c1-r1-t1");

    const retired = evaluateEdgeRuntimeCompatAdmission({ compat_epoch: 1 });
    expect(retired.status).toBe("blocked-safely");
    if (retired.status === "blocked-safely") {
      expect(retired.code).toBe("COMPAT_EPOCH_RETIRED");
      expect(retired.requestedEpoch).toBe(1);
      expect(retired.minSupportedEpoch).toBe(2);
    }
  });

  test("resolves epoch 2 hardened defaults and marks current status", () => {
    const resolved = resolveEdgeRuntimeCompat({
      compat_epoch: CURRENT_EDGE_RUNTIME_COMPAT_EPOCH,
    });
    expect(resolved.compatEpoch).toBe(2);
    expect(resolved.explicitEpoch).toBe(true);
    expect(resolved.resolvedFlags).toEqual({
      strictFetchRedirectError: true,
      strictFetchCacheMode: true,
      strictResponseType: true,
    });
    expect(resolved.deprecationStatus).toBe("current");
    expect(resolved.deprecationWarning).toBeNull();
    expect(resolved.fingerprint).toBe("e2-c1-r1-t1");
  });

  test("supports targeted shared-cache opt-out on epoch 2 while rejecting retired epoch 1 and retired legacy flags", () => {
    expect(() =>
      resolveEdgeRuntimeCompat({
        compat_epoch: 1,
        compat_flags: ["strict_response_type", "strict_fetch_redirect_error"],
      }),
    ).toThrow(EdgeRuntimeCompatError);

    expect(() => parseEdgeRuntimeCompatConfig({ compat_epoch: 1 })).toThrow(
      /retired epoch floor/,
    );

    expect(() =>
      parseEdgeRuntimeCompatConfig({
        compat_epoch: 2,
        compat_flags: ["legacy_json_response_coercion"],
      }),
    ).toThrow(EdgeRuntimeCompatError);

    expect(() =>
      parseEdgeRuntimeCompatConfig({
        compat_epoch: 2,
        compat_flags: ["legacy_follow_redirect_error"],
      }),
    ).toThrow(EdgeRuntimeCompatError);

    const optOutEpoch2 = resolveEdgeRuntimeCompat({
      compat_epoch: 2,
      compat_flags: ["strict_response_type", "allow_shared_fetch_cache"],
    });
    expect(optOutEpoch2.compatFlags).toEqual([
      "allow_shared_fetch_cache",
      "strict_response_type",
    ]);
    expect(optOutEpoch2.resolvedFlags).toEqual({
      strictFetchRedirectError: true,
      strictFetchCacheMode: false,
      strictResponseType: true,
    });
    expect(optOutEpoch2.fingerprint).toBe("e2-c0-r1-t1");
  });

  test("rejects unknown, duplicate, and mutually exclusive compatibility flags", () => {
    expect(() =>
      parseEdgeRuntimeCompatConfig({
        compat_epoch: 2,
        compat_flags: ["unknown_flag"],
      }),
    ).toThrow(EdgeRuntimeCompatError);

    expect(() =>
      parseEdgeRuntimeCompatConfig({
        compat_epoch: 2,
        compat_flags: ["strict_response_type", "strict_response_type"],
      }),
    ).toThrow(EdgeRuntimeCompatError);

    let thrown: unknown;
    try {
      resolveEdgeRuntimeCompat({
        compat_epoch: 2,
        compat_flags: ["strict_fetch_cache_mode", "allow_shared_fetch_cache"],
      });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(EdgeRuntimeCompatError);
    expect((thrown as EdgeRuntimeCompatError).code).toBe(
      "COMPAT_FLAGS_CONFLICT",
    );
  });

  test("blocks artifacts targeting a future compat_epoch above host maxSupportedEpoch", () => {
    const window = resolveEdgeRuntimeCompatWindow({
      minSupportedEpoch: DEFAULT_HOST_MIN_SUPPORTED_COMPAT_EPOCH,
      maxSupportedEpoch: DEFAULT_HOST_MAX_SUPPORTED_COMPAT_EPOCH,
      currentEpoch: CURRENT_EDGE_RUNTIME_COMPAT_EPOCH,
    });
    const admission = evaluateEdgeRuntimeCompatAdmission(
      { compat_epoch: 3 },
      window,
    );
    expect(admission).toEqual({
      status: "blocked-safely",
      code: "COMPAT_EPOCH_TOO_NEW",
      message: expect.stringContaining(
        "exceeds this Edge Runtime host maximum (2)",
      ),
      requestedEpoch: 3,
      minSupportedEpoch: 2,
      maxSupportedEpoch: 2,
    });
  });

  test("blocks artifacts targeting a retired compat_epoch below host minSupportedEpoch", () => {
    const window = resolveEdgeRuntimeCompatWindow({
      minSupportedEpoch: 2,
      maxSupportedEpoch: 2,
      currentEpoch: 2,
      deprecatedBelowEpoch: 2,
    });
    const admission = evaluateEdgeRuntimeCompatAdmission(
      { compat_epoch: 1 },
      window,
    );
    expect(admission.status).toBe("blocked-safely");
    if (admission.status === "blocked-safely") {
      expect(admission.code).toBe("COMPAT_EPOCH_RETIRED");
      expect(admission.requestedEpoch).toBe(1);
      expect(admission.minSupportedEpoch).toBe(2);
      expect(admission.maxSupportedEpoch).toBe(2);
    }
  });

  test("derives [N-1, N] 2-epoch sliding window so advancing currentEpoch auto-retires older epochs", () => {
    expect(EDGE_RUNTIME_COMPAT_SLIDING_WINDOW_EPOCHS).toBe(2);
    expect(deriveEdgeRuntimeCompatSlidingWindow(2)).toEqual({
      minSupportedEpoch: 2,
      maxSupportedEpoch: 2,
      currentEpoch: 2,
      deprecatedBelowEpoch: 2,
    });

    const epoch3Window = deriveEdgeRuntimeCompatSlidingWindow(3);
    expect(epoch3Window).toEqual({
      minSupportedEpoch: 2,
      maxSupportedEpoch: 3,
      currentEpoch: 3,
      deprecatedBelowEpoch: 3,
    });

    const retiredEpoch1 = evaluateEdgeRuntimeCompatAdmission(
      { compat_epoch: 1 },
      epoch3Window,
    );
    expect(retiredEpoch1.status).toBe("blocked-safely");
    if (retiredEpoch1.status === "blocked-safely") {
      expect(retiredEpoch1.code).toBe("COMPAT_EPOCH_RETIRED");
    }

    const deprecatedEpoch2 = evaluateEdgeRuntimeCompatAdmission(
      { compat_epoch: 2 },
      epoch3Window,
    );
    expect(deprecatedEpoch2.status).toBe("compatible");
    if (deprecatedEpoch2.status === "compatible") {
      expect(deprecatedEpoch2.resolved.deprecationStatus).toBe("deprecated");
    }
  });

  test("rejects host windows that advertise unimplemented future epochs", () => {
    expect(() =>
      resolveEdgeRuntimeCompatWindow({
        minSupportedEpoch: 1,
        maxSupportedEpoch: CURRENT_EDGE_RUNTIME_COMPAT_EPOCH,
        currentEpoch: CURRENT_EDGE_RUNTIME_COMPAT_EPOCH,
      }),
    ).toThrow(/retired epoch floor/);
    expect(() =>
      resolveEdgeRuntimeCompatWindow({
        minSupportedEpoch: 2,
        maxSupportedEpoch: CURRENT_EDGE_RUNTIME_COMPAT_EPOCH + 1,
        currentEpoch: CURRENT_EDGE_RUNTIME_COMPAT_EPOCH + 1,
      }),
    ).toThrow(/cannot exceed this Edge Runtime implementation/);
    expect(() =>
      edgeRuntimeCompatWindowFromEnv({
        EDGE_RUNTIME_MAX_COMPAT_EPOCH: String(
          CURRENT_EDGE_RUNTIME_COMPAT_EPOCH + 1,
        ),
      }),
    ).toThrow(EdgeRuntimeCompatError);
  });

  test("parses host window from environment and round-trips host descriptor", () => {
    const window = edgeRuntimeCompatWindowFromEnv({
      EDGE_RUNTIME_MIN_COMPAT_EPOCH: "2",
      EDGE_RUNTIME_MAX_COMPAT_EPOCH: "2",
      EDGE_RUNTIME_DEPRECATED_BELOW_COMPAT_EPOCH: "none",
    });
    expect(window).toEqual({
      minSupportedEpoch: 2,
      maxSupportedEpoch: 2,
      currentEpoch: 2,
      deprecatedBelowEpoch: null,
    });
    const descriptor = buildEdgeRuntimeHostCompatDescriptor(window);
    expect(descriptor).toEqual({
      schema: EDGE_RUNTIME_COMPAT_SCHEMA,
      min_supported_epoch: 2,
      max_supported_epoch: 2,
      current_epoch: 2,
      deprecated_below_epoch: null,
      supported_flags: [...EDGE_RUNTIME_COMPAT_FLAGS],
    });
    expect(parseEdgeRuntimeHostCompatDescriptor(descriptor)).toEqual(
      descriptor,
    );
  });

  test("round-trips camelCase DeliveryFunctionRuntimeCompat and snake_case EdgeRuntimeCompatConfig", () => {
    const camel = parseDeliveryFunctionRuntimeCompat({
      compatEpoch: 2,
      compatFlags: ["strict_response_type", "allow_shared_fetch_cache"],
    });
    expect(camel).toEqual({
      compatEpoch: 2,
      compatFlags: ["allow_shared_fetch_cache", "strict_response_type"],
    });
    const snake = toEdgeRuntimeCompatConfig(camel);
    expect(snake).toEqual({
      compat_epoch: 2,
      compat_flags: ["allow_shared_fetch_cache", "strict_response_type"],
    });
    expect(fromEdgeRuntimeCompatConfig(snake)).toEqual(camel);
  });

  test("propagates and validates runtimeCompat in DeliveryOptions while keeping legacy configs untouched", () => {
    const legacy = parseDeliveryOptions({
      version: 1,
      targets: [
        {
          name: "hooks",
          kind: "function",
          function: {
            slug: "hooks",
            entrypoint: "src/hooks.ts",
            verifyJwt: false,
          },
        },
      ],
    });
    expect(legacy.targets?.[0]?.function).toEqual({
      slug: "hooks",
      entrypoint: "src/hooks.ts",
      verifyJwt: false,
    });

    const configured = parseDeliveryOptions({
      version: 1,
      runtimeCompat: {
        compatEpoch: 2,
        compatFlags: ["allow_shared_fetch_cache"],
      },
      functions: [
        {
          slug: "orders-fn",
          modules: ["orders"],
          entrypoint: "src/orders-fn.ts",
          verifyJwt: true,
        },
      ],
      targets: [
        {
          name: "custom-fn",
          kind: "function",
          function: {
            slug: "custom-fn",
            entrypoint: "src/custom-fn.ts",
            verifyJwt: false,
            runtimeCompat: {
              compatEpoch: 2,
              compatFlags: ["strict_response_type"],
            },
          },
        },
      ],
    });
    expect(
      configured.targets?.find((t) => t.name === "orders-fn")?.function
        ?.runtimeCompat,
    ).toEqual({
      compatEpoch: 2,
      compatFlags: ["allow_shared_fetch_cache"],
    });
    expect(
      configured.targets?.find((t) => t.name === "custom-fn")?.function
        ?.runtimeCompat,
    ).toEqual({
      compatEpoch: 2,
      compatFlags: ["strict_response_type"],
    });

    expect(() =>
      parseDeliveryOptions({
        version: 1,
        runtimeCompat: {
          compatEpoch: 1,
          compatFlags: ["strict_response_type"],
        },
      }),
    ).toThrow();

    expect(() =>
      parseDeliveryOptions({
        version: 1,
        runtimeCompat: {
          compatEpoch: 2,
          compatFlags: ["strict_fetch_cache_mode", "allow_shared_fetch_cache"],
        },
      }),
    ).toThrow();
  });

  test("conforms to shared Rust/TS runtime-compat.vectors.json contract", async () => {
    const { readFileSync } = await import("node:fs");
    const { resolve } = await import("node:path");
    const {
      CURRENT_EDGE_RUNTIME_COMPAT_EPOCH,
      EDGE_RUNTIME_COMPAT_FLAGS,
      MAX_EDGE_RUNTIME_COMPAT_EPOCH,
      MIN_EDGE_RUNTIME_COMPAT_EPOCH,
      evaluateEdgeRuntimeCompatAdmission,
      resolveEdgeRuntimeCompatWindow,
    } = await import("./runtime-compat");

    const vectorsPath = resolve(
      import.meta.dir,
      "../../../crates/contracts/contracts/runtime-compat.vectors.json",
    );
    const vectors = JSON.parse(readFileSync(vectorsPath, "utf8")) as {
      minSupportedEpochFloor: number;
      currentEpoch: number;
      maxEpoch: number;
      supportedFlags: string[];
      admissionCases: Array<{
        name: string;
        window: {
          minSupportedEpoch: number;
          maxSupportedEpoch: number;
          deprecatedBelowEpoch: number;
        };
        requestedEpoch: number;
        expectedOutcome:
          "retired" | "admitted_current" | "admitted_deprecated" | "too_new";
      }>;
    };

    expect(vectors.minSupportedEpochFloor).toBe(MIN_EDGE_RUNTIME_COMPAT_EPOCH);
    expect(vectors.currentEpoch).toBe(CURRENT_EDGE_RUNTIME_COMPAT_EPOCH);
    expect(vectors.maxEpoch).toBe(MAX_EDGE_RUNTIME_COMPAT_EPOCH);
    expect(vectors.supportedFlags).toEqual([...EDGE_RUNTIME_COMPAT_FLAGS]);

    for (const testCase of vectors.admissionCases) {
      const window =
        testCase.window.maxSupportedEpoch <= CURRENT_EDGE_RUNTIME_COMPAT_EPOCH
          ? resolveEdgeRuntimeCompatWindow({
              minSupportedEpoch: testCase.window.minSupportedEpoch,
              maxSupportedEpoch: testCase.window.maxSupportedEpoch,
              deprecatedBelowEpoch: testCase.window.deprecatedBelowEpoch,
            })
          : {
              minSupportedEpoch: testCase.window.minSupportedEpoch,
              maxSupportedEpoch: testCase.window.maxSupportedEpoch,
              currentEpoch: testCase.window.maxSupportedEpoch,
              deprecatedBelowEpoch: testCase.window.deprecatedBelowEpoch,
            };
      const admission = evaluateEdgeRuntimeCompatAdmission(
        { compat_epoch: testCase.requestedEpoch },
        window,
      );
      const actualOutcome =
        admission.status === "compatible"
          ? admission.resolved.deprecationStatus === "deprecated"
            ? "admitted_deprecated"
            : "admitted_current"
          : admission.code === "COMPAT_EPOCH_RETIRED"
            ? "retired"
            : "too_new";
      expect(actualOutcome).toBe(testCase.expectedOutcome);
    }
  });
});
