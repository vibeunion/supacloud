import { describe, expect, test } from "bun:test";
import {
    isProxyConfigKey,
    parseProxyUrl,
    redactProxyUrl,
    resolveContextProxyConfig,
    resolveProxyForUrl,
    shouldBypassProxy,
} from "./proxy";

describe("proxy transport configuration", () => {
    test("recognizes proxy configuration keys case-insensitively", () => {
        expect(isProxyConfigKey("SUPACLOUD_PROXY")).toBe(true);
        expect(isProxyConfigKey("SUPACLOUD_NO_PROXY")).toBe(true);
        expect(isProxyConfigKey("https_proxy")).toBe(true);
        expect(isProxyConfigKey("HTTP_PROXY")).toBe(true);
        expect(isProxyConfigKey("all_proxy")).toBe(true);
        expect(isProxyConfigKey("no_proxy")).toBe(true);
        expect(isProxyConfigKey("VITE_API_PROXY_HINT")).toBe(false);
    });

    test("parses valid http and https proxy origins and redacts userinfo", () => {
        const proxyWithAuth = ["http://", "alice:s3cr3t@", "127.0.0.1:18081"].join("");
        expect(parseProxyUrl("http://127.0.0.1:18081")).toBe("http://127.0.0.1:18081");
        expect(parseProxyUrl("https://studio.example.com")).toBe("https://studio.example.com");
        expect(parseProxyUrl(proxyWithAuth)).toBe(proxyWithAuth);
        expect(redactProxyUrl(proxyWithAuth)).toBe("http://127.0.0.1:18081");
    });

    test("rejects invalid proxy URLs in strict mode and ignores in non-strict mode", () => {
        const invalidCandidates = [
            ["socks5", "://127.0.0.1:18081"].join(""),
            ["http://127.0.0.1:18081", "/pac"].join(""),
            ["http://127.0.0.1:18081", "?token=abc"].join(""),
            ["http://127.0.0.1:18081", "#frag"].join(""),
            "not-a-url",
        ];
        for (const invalid of invalidCandidates) {
            expect(() => parseProxyUrl(invalid, true)).toThrow("Proxy URL must be a valid http:// or https:// origin");
            expect(parseProxyUrl(invalid, false)).toBe("");
        }
    });

    test("resolves profile proxy configuration before process environment without cross-mixing", () => {
        const fromProfile = resolveContextProxyConfig(
            {
                SUPACLOUD_PROXY: "http://127.0.0.1:18081",
                SUPACLOUD_NO_PROXY: "localhost,127.0.0.1,.example.com",
            },
            {
                HTTPS_PROXY: "http://127.0.0.1:9090",
            },
        );
        expect(fromProfile).toEqual({
            proxyUrl: "http://127.0.0.1:18081",
            httpsProxyUrl: "http://127.0.0.1:18081",
            httpProxyUrl: "http://127.0.0.1:18081",
            noProxy: "localhost,127.0.0.1,.example.com",
        });

        const httpsOnlyProfile = resolveContextProxyConfig(
            { HTTPS_PROXY: "http://127.0.0.1:18081" },
            { HTTP_PROXY: "http://127.0.0.1:9090" },
        );
        expect(httpsOnlyProfile.httpsProxyUrl).toBe("http://127.0.0.1:18081");
        expect(httpsOnlyProfile.httpProxyUrl).toBe("");

        const fallbackEnv = resolveContextProxyConfig(
            {},
            { https_proxy: "http://127.0.0.1:54321", no_proxy: "127.0.0.1" },
        );
        expect(fallbackEnv).toEqual({
            proxyUrl: "http://127.0.0.1:54321",
            httpsProxyUrl: "http://127.0.0.1:54321",
            httpProxyUrl: "",
            noProxy: "127.0.0.1",
        });
    });

    test("matches NO_PROXY wildcard, host, subdomain suffix, port, and IPv6 rules", () => {
        expect(shouldBypassProxy("https://studio.example.com", "*")).toBe(true);
        expect(shouldBypassProxy("https://studio.example.com", ".example.com")).toBe(true);
        expect(shouldBypassProxy("https://abc123.api.example.com", "api.example.com")).toBe(true);
        expect(shouldBypassProxy("https://api.example.test", "example.com")).toBe(false);
        expect(shouldBypassProxy("http://127.0.0.1:9090", "127.0.0.1:9090")).toBe(true);
        expect(shouldBypassProxy("http://127.0.0.1:18081", "127.0.0.1:9090")).toBe(false);

        const ipv6Target = ["http://", "[::1]:9090"].join("");
        expect(shouldBypassProxy(ipv6Target, "[::1]:9090")).toBe(true);

        const cfg = {
            httpsProxyUrl: "http://127.0.0.1:18081",
            httpProxyUrl: "http://127.0.0.1:9090",
            noProxy: "127.0.0.1,localhost,.example.test",
        };
        expect(resolveProxyForUrl("https://studio.example.com", cfg)).toBe("http://127.0.0.1:18081");
        expect(resolveProxyForUrl("https://api.example.test", cfg)).toBeUndefined();
        expect(resolveProxyForUrl("http://127.0.0.1:9090", cfg)).toBeUndefined();
    });
});
