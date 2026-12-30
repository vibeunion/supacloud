/**
 * Outbound HTTP/HTTPS proxy resolution and NO_PROXY matching for SupaCloud CLI transports.
 *
 * Allows environment profiles (`--env`, `--env-file`, and `~/.config/supacloud/profiles/...`)
 * to declare `SUPACLOUD_PROXY` or standard `HTTPS_PROXY` / `HTTP_PROXY` / `NO_PROXY`
 * without requiring callers to prepend `env HTTPS_PROXY=...` to every command.
 */

export interface ProxyTransportConfig {
    proxyUrl?: string;
    httpsProxyUrl?: string;
    httpProxyUrl?: string;
    noProxy?: string;
}

const PROXY_KEY_NAMES = new Set([
    "SUPACLOUD_PROXY",
    "SUPACLOUD_NO_PROXY",
    "HTTPS_PROXY",
    "HTTP_PROXY",
    "ALL_PROXY",
    "NO_PROXY",
]);

export function isProxyConfigKey(name: string): boolean {
    return PROXY_KEY_NAMES.has(name.trim().toUpperCase());
}

function firstNonEmpty(
    values: Readonly<Record<string, string | undefined>>,
    keys: readonly string[],
): string {
    for (const key of keys) {
        const candidate = values[key]?.trim();
        if (candidate) return candidate;
    }
    return "";
}

export function parseProxyUrl(raw: string | undefined, strict = true): string {
    const candidate = (raw ?? "").trim();
    if (!candidate) return "";
    if (/[\x00-\x20\x7f]/.test(candidate)) {
        if (!strict) return "";
        throw new Error("Proxy URL must be a valid http:// or https:// origin");
    }
    let parsed: URL;
    try {
        parsed = new URL(candidate);
    } catch {
        if (!strict) return "";
        throw new Error("Proxy URL must be a valid http:// or https:// origin");
    }
    if ((parsed.protocol !== "http:" && parsed.protocol !== "https:")
        || !parsed.hostname
        || parsed.pathname !== "/"
        || parsed.search
        || parsed.hash) {
        if (!strict) return "";
        throw new Error("Proxy URL must be a valid http:// or https:// origin");
    }
    return candidate.endsWith("/") && !candidate.endsWith("://")
        ? candidate.replace(/\/+$/, "")
        : parsed.toString().replace(/\/$/, "");
}

export function redactProxyUrl(raw: string | undefined): string {
    const normalized = parseProxyUrl(raw, false);
    if (!normalized) return "";
    const parsed = new URL(normalized);
    return `${parsed.protocol}//${parsed.host}`;
}

export function resolveContextProxyConfig(
    sourceValues: Readonly<Record<string, string>>,
    processEnv: NodeJS.ProcessEnv = process.env,
): Required<ProxyTransportConfig> {
    const sourceExplicit = firstNonEmpty(sourceValues, ["SUPACLOUD_PROXY"]);
    const sourceHttps = firstNonEmpty(sourceValues, ["HTTPS_PROXY", "https_proxy"]);
    const sourceHttp = firstNonEmpty(sourceValues, ["HTTP_PROXY", "http_proxy"]);
    const sourceAll = firstNonEmpty(sourceValues, ["ALL_PROXY", "all_proxy"]);
    const hasSourceProxy = Boolean(sourceExplicit || sourceHttps || sourceHttp || sourceAll);

    let httpsProxyUrl = "";
    let httpProxyUrl = "";

    if (hasSourceProxy) {
        const explicit = parseProxyUrl(sourceExplicit, true);
        const fallbackAll = parseProxyUrl(sourceAll, false);
        httpsProxyUrl = explicit || parseProxyUrl(sourceHttps, true) || fallbackAll;
        httpProxyUrl = explicit || parseProxyUrl(sourceHttp, true) || fallbackAll;
    } else {
        const envExplicit = parseProxyUrl(firstNonEmpty(processEnv, ["SUPACLOUD_PROXY"]), true);
        const envHttps = parseProxyUrl(firstNonEmpty(processEnv, ["HTTPS_PROXY", "https_proxy"]), false);
        const envHttp = parseProxyUrl(firstNonEmpty(processEnv, ["HTTP_PROXY", "http_proxy"]), false);
        const envAll = parseProxyUrl(firstNonEmpty(processEnv, ["ALL_PROXY", "all_proxy"]), false);
        httpsProxyUrl = envExplicit || envHttps || envAll;
        httpProxyUrl = envExplicit || envHttp || envAll;
    }

    const noProxy = firstNonEmpty(sourceValues, ["SUPACLOUD_NO_PROXY", "NO_PROXY", "no_proxy"])
        || firstNonEmpty(processEnv, ["SUPACLOUD_NO_PROXY", "NO_PROXY", "no_proxy"]);

    return {
        proxyUrl: httpsProxyUrl || httpProxyUrl,
        httpsProxyUrl,
        httpProxyUrl,
        noProxy,
    };
}

function stripBrackets(host: string): string {
    return host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
}

function defaultPortForProtocol(protocol: string): string {
    return protocol === "https:" ? "443" : "80";
}

function splitNoProxyRule(rawRule: string): { host: string; port: string } | null {
    const trimmed = rawRule.trim().toLowerCase();
    if (!trimmed) return null;
    if (trimmed === "*") return { host: "*", port: "" };
    if (trimmed.startsWith("[")) {
        const closeIdx = trimmed.indexOf("]");
        if (closeIdx === -1) return null;
        const host = trimmed.slice(1, closeIdx);
        const rest = trimmed.slice(closeIdx + 1);
        if (!rest) return { host, port: "" };
        if (rest.startsWith(":") && /^\d+$/.test(rest.slice(1))) {
            return { host, port: rest.slice(1) };
        }
        return null;
    }
    const colonCount = (trimmed.match(/:/g) ?? []).length;
    if (colonCount === 1) {
        const [hostPart, portPart] = trimmed.split(":");
        if (hostPart && portPart && /^\d+$/.test(portPart)) {
            return { host: hostPart, port: portPart };
        }
    }
    return { host: trimmed, port: "" };
}

export function shouldBypassProxy(targetUrl: string, noProxy?: string): boolean {
    const rawRules = (noProxy ?? "").trim();
    if (!rawRules) return false;
    let parsed: URL;
    try {
        parsed = new URL(targetUrl);
    } catch {
        return false;
    }
    const targetHost = stripBrackets(parsed.hostname.toLowerCase());
    const targetPort = parsed.port || defaultPortForProtocol(parsed.protocol);

    for (const entry of rawRules.split(",")) {
        const rule = splitNoProxyRule(entry);
        if (!rule) continue;
        if (rule.host === "*") return true;
        if (rule.port && rule.port !== targetPort) continue;
        const normalizedRuleHost = rule.host.startsWith(".") ? rule.host.slice(1) : rule.host;
        if (!normalizedRuleHost) continue;
        if (targetHost === normalizedRuleHost || targetHost.endsWith(`.${normalizedRuleHost}`)) {
            return true;
        }
    }
    return false;
}

export function resolveProxyForUrl(
    targetUrl: string,
    config?: ProxyTransportConfig,
): string | undefined {
    if (!config) return undefined;
    let protocol: string;
    try {
        protocol = new URL(targetUrl).protocol;
    } catch {
        return undefined;
    }
    const candidate = protocol === "https:"
        ? (config.httpsProxyUrl || config.proxyUrl || "")
        : (config.httpProxyUrl || config.proxyUrl || "");
    if (!candidate) return undefined;
    if (shouldBypassProxy(targetUrl, config.noProxy)) return undefined;
    return candidate;
}
