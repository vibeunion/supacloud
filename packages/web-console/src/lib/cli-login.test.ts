import { describe, expect, test } from "bun:test";
import {
  buildCliDenyRedirect,
  normalizeCliUserCode,
  parseCliDeviceParams,
  parseCliLoginParams,
  safePostLoginRedirect,
} from "./cli-login";

describe("cli-login helpers", () => {
  const validChallenge = "a".repeat(43);
  const validState = "state_0123456789abcdef";

  test("parses valid loopback CLI authorization query parameters", () => {
    const parsed = parseCliLoginParams(
      `?redirect_uri=${encodeURIComponent("http://127.0.0.1:45678/callback")}&state=${validState}&code_challenge=${validChallenge}&project_ref=proj_1&label=macbook&scope=admin`,
    );
    expect(parsed).toEqual({
      ok: true,
      value: {
        redirectUri: "http://127.0.0.1:45678/callback",
        state: validState,
        codeChallenge: validChallenge,
        projectRef: "proj_1",
        preferredScope: "admin",
        label: "macbook",
        callbackOrigin: "http://127.0.0.1:45678",
      },
    });
  });

  test.each([
    `?redirect_uri=${encodeURIComponent("https://evil.example/callback")}&state=${validState}&code_challenge=${validChallenge}`,
    `?redirect_uri=${encodeURIComponent("http://127.0.0.1:80/callback")}&state=${validState}&code_challenge=${validChallenge}`,
    `?redirect_uri=${encodeURIComponent("http://127.0.0.1:45678/other")}&state=${validState}&code_challenge=${validChallenge}`,
    `?redirect_uri=javascript:alert(1)&state=${validState}&code_challenge=${validChallenge}`,
    `?redirect_uri=${encodeURIComponent("http://127.0.0.1:45678/callback")}&state=short&code_challenge=${validChallenge}`,
    `?redirect_uri=${encodeURIComponent("http://127.0.0.1:45678/callback")}&state=${validState}&code_challenge=short`,
  ])("rejects unsafe CLI login parameters %s", (search) => {
    expect(parseCliLoginParams(search).ok).toBe(false);
  });

  test("allows only safe relative /cli-login next redirects after Studio login", () => {
    const target = `/cli-login?redirect_uri=${encodeURIComponent("http://127.0.0.1:45678/callback")}&state=${validState}`;
    expect(safePostLoginRedirect(`?next=${encodeURIComponent(target)}`)).toBe(target);
    expect(safePostLoginRedirect("?next=//evil.example/cli-login")).toBeNull();
    expect(safePostLoginRedirect("?next=https://evil.example/cli-login")).toBeNull();
    expect(safePostLoginRedirect("?next=/projects")).toBeNull();
    expect(safePostLoginRedirect("?next=/cli-login%5Cevil")).toBeNull();
  });

  test("builds access_denied callback redirect preserving state", () => {
    expect(buildCliDenyRedirect("http://127.0.0.1:45678/callback", validState)).toBe(
      `http://127.0.0.1:45678/callback?error=access_denied&state=${validState}`,
    );
  });

  test("normalizes CLI user codes and parses device query parameters", () => {
    expect(normalizeCliUserCode("abcd efgh")).toBe("ABCD-EFGH");
    expect(normalizeCliUserCode("WXYZ-2345")).toBe("WXYZ-2345");
    expect(normalizeCliUserCode("BAD0")).toBeNull();
    expect(parseCliDeviceParams("")).toEqual({ userCode: "", projectRef: "", preferredScope: "" });
    expect(parseCliDeviceParams("?user_code=wxyz2345&project_ref=proj_1&scope=admin")).toEqual({
      userCode: "WXYZ-2345",
      projectRef: "proj_1",
      preferredScope: "admin",
    });
    expect(parseCliDeviceParams("?redirect_uri=http://127.0.0.1:45678/callback")).toBeNull();
  });
});
