import { config } from "../config";

export function normalizeGatewayHost(host: string): string {
  return host
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, "")
    .replace(/\.$/, "")
    .replace(/:\d+$/, "");
}

export function isValidGatewayDomain(domain: string): boolean {
  const raw = domain.trim();
  if (!raw || raw.includes("://") || raw.includes("/") || raw.includes("?") || raw.includes("#")) {
    return false;
  }
  const normalized = normalizeGatewayHost(raw);
  if (!normalized || normalized.length > 253 || normalized.includes("*")) return false;
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(normalized) || normalized.includes(":")) return false;
  const labels = normalized.split(".");
  if (labels.length < 2) return false;
  if (/^\d+$/.test(labels[labels.length - 1] ?? "")) return false;
  return labels.every(
    (label) =>
      label.length > 0
      && label.length <= 63
      && /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(label),
  );
}

const BUILTIN_ACME_BLOCKED_SUFFIXES = [
  "localhost",
  "local",
  "internal",
  "test",
  "invalid",
  "nip.io",
  "sslip.io",
] as const;

export function isGatewayTlsBlockedDomain(
  domain: string,
  blockedDomains: readonly string[] = config.gatewayTlsBlockedDomains,
): boolean {
  const normalizedDomain = normalizeGatewayHost(domain);
  if (!normalizedDomain) return false;
  if (!isValidGatewayDomain(normalizedDomain)) return true;

  for (const suffix of BUILTIN_ACME_BLOCKED_SUFFIXES) {
    if (normalizedDomain === suffix || normalizedDomain.endsWith(`.${suffix}`)) {
      return true;
    }
  }

  return blockedDomains.some((blockedDomain) => {
    const blocked = normalizeGatewayHost(blockedDomain).replace(/^\*\./, "");
    return (
      Boolean(blocked)
      && (normalizedDomain === blocked || normalizedDomain.endsWith(`.${blocked}`))
    );
  });
}
