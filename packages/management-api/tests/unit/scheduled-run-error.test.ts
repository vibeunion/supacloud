import { describe, expect, test } from "bun:test";
import {
  classifyScheduledRunError,
  isUserCausedScheduledRunError,
  scheduledRunAlertLevel,
  SCHEDULED_RUN_ERROR_CLASSES,
} from "../../src/utils/scheduled-run-error";

describe("scheduled run error classification", () => {
  test("maps HTTP status to the owner of the failure", () => {
    expect(classifyScheduledRunError({ httpStatus: 401 })).toBe("auth_rejected");
    expect(classifyScheduledRunError({ httpStatus: 403 })).toBe("auth_rejected");
    expect(classifyScheduledRunError({ httpStatus: 404 })).toBe("function_not_found");
    expect(classifyScheduledRunError({ httpStatus: 408 })).toBe("target_timeout");
    expect(classifyScheduledRunError({ httpStatus: 504 })).toBe("target_timeout");
    expect(classifyScheduledRunError({ httpStatus: 429 })).toBe("rate_limited");
    expect(classifyScheduledRunError({ httpStatus: 400 })).toBe("payload_rejected");
    expect(classifyScheduledRunError({ httpStatus: 413 })).toBe("payload_rejected");
    expect(classifyScheduledRunError({ httpStatus: 500 })).toBe("function_error");
    expect(classifyScheduledRunError({ httpStatus: 503 })).toBe("function_error");
  });

  test("classifies transport, lease and platform messages without a status", () => {
    expect(classifyScheduledRunError({ error: "ETIMEDOUT connecting to edge runtime" })).toBe("target_timeout");
    expect(classifyScheduledRunError({ error: "The operation timed out" })).toBe("target_timeout");
    expect(classifyScheduledRunError({ error: "fetch failed: ECONNREFUSED 127.0.0.1:9000" })).toBe("target_unreachable");
    expect(classifyScheduledRunError({ error: "ENOTFOUND api.example.com" })).toBe("target_unreachable");
    expect(classifyScheduledRunError({ error: "egress_port_blocked: port 8080" })).toBe("target_unreachable");
    expect(classifyScheduledRunError({ error: "worker_lease_expired" })).toBe("lease_expired");
    expect(classifyScheduledRunError({ error: "scheduled_function_lease_lost" })).toBe("lease_expired");
    expect(classifyScheduledRunError({ error: "scheduled_function_project_not_found" })).toBe("platform_internal");
    expect(classifyScheduledRunError({ error: "ledger unavailable" })).toBe("platform_internal");
    expect(classifyScheduledRunError({ error: "something else entirely" })).toBe("unknown");
    expect(classifyScheduledRunError({})).toBe("unknown");
  });

  test("a status wins over the message, because the function reported it", () => {
    expect(classifyScheduledRunError({ httpStatus: 500, error: "timed out" })).toBe("function_error");
    expect(classifyScheduledRunError({ httpStatus: null, error: "timed out" })).toBe("target_timeout");
  });

  test("user-caused classes are recorded at warning so they do not page", () => {
    for (const errorClass of SCHEDULED_RUN_ERROR_CLASSES) {
      const userCaused = ["auth_rejected", "function_not_found", "payload_rejected", "rate_limited"].includes(errorClass);
      expect(isUserCausedScheduledRunError(errorClass)).toBe(userCaused);
      expect(scheduledRunAlertLevel(errorClass)).toBe(userCaused ? "warning" : "error");
    }
  });
});