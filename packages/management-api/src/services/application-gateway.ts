import { stableSha256, stableStringify } from "../utils/stable-json";
import { applicationRuntimePlan, type ApplicationRuntimeInput } from "./application-runtime";

export const APPLICATION_ROUTE_PREFIX = "route-application-";

export interface ApplicationGatewayInput {
  runtime: ApplicationRuntimeInput;
  hosts: Readonly<Record<string, readonly string[]>>;
}

export interface ApplicationTargetRouteDescriptor {
  target: string;
  hosts: string[];
  port: number;
  remarkId: string;
}

export interface PingapLocationReadback {
  host?: string;
  path?: string;
  upstream?: string;
  fallback_upstream?: string;
  weight?: number;
  remark?: string;
}

export interface PingapUpstreamReadback {
  addrs: string[];
}

export interface PingapServerReadback {
  locations?: string[];
}

export interface PingapConfigReadback {
  locations: Record<string, PingapLocationReadback>;
  upstreams: Record<string, PingapUpstreamReadback>;
  servers: Record<string, PingapServerReadback>;
}

export function applicationGatewayProjectRef(id: string): string | null {
  return /^route-application-([a-z0-9-]{1,20})-[a-f0-9]{64}$/.exec(id)?.[1] ?? null;
}

function isValidApplicationHost(raw: string): boolean {
  if (!raw || raw !== raw.trim() || raw.length > 253 || raw !== raw.toLowerCase()) return false;
  if (raw.startsWith(".") || raw.endsWith(".")) return false;
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(raw) || raw.includes(":")) return false;
  const labels = raw.split(".");
  if (labels.length < 2) return false;
  if (/^\d+$/.test(labels[labels.length - 1] ?? "")) return false;
  return labels.every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label));
}

export function applicationGatewayRoute(
  input: ApplicationGatewayInput,
): { id: string; targets: ApplicationTargetRouteDescriptor[] } {
  const plan = applicationRuntimePlan(input.runtime);
  const targets = plan.targets
    .filter((target) => target.kind === "http")
    .sort((a, b) => a.name.localeCompare(b.name));
  if (
    Object.keys(input.hosts).sort().join("\0")
    !== targets.map((target) => target.name).sort().join("\0")
  ) {
    throw new Error("APPLICATION_GATEWAY_TARGETS_INVALID");
  }
  const id = `${APPLICATION_ROUTE_PREFIX}${plan.projectRef}-${stableSha256({
    applicationId: plan.applicationId,
    environmentId: plan.environmentId,
  })}`;
  const allHosts = new Set<string>();
  const descriptors: ApplicationTargetRouteDescriptor[] = targets.map((target) => {
    const values = input.hosts[target.name];
    if (!Array.isArray(values) || values.length === 0 || values.length > 32) {
      throw new Error("APPLICATION_GATEWAY_HOSTS_INVALID");
    }
    const hosts = values
      .map((value) => {
        if (typeof value !== "string" || !isValidApplicationHost(value)) {
          throw new Error("APPLICATION_GATEWAY_HOSTS_INVALID");
        }
        if (allHosts.has(value)) throw new Error("APPLICATION_GATEWAY_HOST_CONFLICT");
        allHosts.add(value);
        return value;
      })
      .sort();
    if (target.port === null) {
      throw new Error("APPLICATION_GATEWAY_TARGETS_INVALID");
    }
    return {
      target: target.name,
      hosts,
      port: target.port,
      remarkId: `route-application--${plan.projectRef}--${plan.applicationId}--${plan.environmentId}--${plan.activationId}--${target.name}`,
    };
  });
  return { id, targets: descriptors };
}

function overlaps(host: string, candidate: string): boolean {
  const normalized = candidate.toLowerCase();
  if (normalized === host || normalized === "*") return true;
  if (normalized.startsWith("*.")) {
    const suffix = normalized.slice(2);
    return host.length > suffix.length + 1 && host.endsWith(`.${suffix}`);
  }
  const labels = normalized.split(".");
  const actual = host.split(".");
  return (
    labels.length === actual.length
    && labels.every((label, index) => label === "*" || label === actual[index])
  );
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function validatePingapReadbackStructure(doc: unknown): PingapConfigReadback {
  if (!isPlainObject(doc)) throw new Error("APPLICATION_GATEWAY_READBACK_INVALID");
  const locations = doc["locations"];
  const upstreams = doc["upstreams"];
  const servers = doc["servers"];
  if (!isPlainObject(locations) || !isPlainObject(upstreams) || !isPlainObject(servers)) {
    throw new Error("APPLICATION_GATEWAY_READBACK_INVALID");
  }
  for (const loc of Object.values(locations)) {
    if (!isPlainObject(loc)) throw new Error("APPLICATION_GATEWAY_READBACK_INVALID");
  }
  for (const up of Object.values(upstreams)) {
    if (!isPlainObject(up) || !Array.isArray(up["addrs"]) || up["addrs"].length === 0) {
      throw new Error("APPLICATION_GATEWAY_READBACK_INVALID");
    }
    for (const addr of up["addrs"]) {
      if (typeof addr !== "string" || !addr.trim() || /[{}]/.test(addr)) {
        throw new Error("APPLICATION_GATEWAY_READBACK_INVALID");
      }
    }
  }
  for (const srv of Object.values(servers)) {
    if (!isPlainObject(srv) || !Array.isArray(srv["locations"])) {
      throw new Error("APPLICATION_GATEWAY_READBACK_INVALID");
    }
    for (const locName of srv["locations"]) {
      if (typeof locName !== "string" || !isPlainObject(locations[locName])) {
        throw new Error("APPLICATION_GATEWAY_READBACK_INVALID");
      }
    }
  }
  return doc as unknown as PingapConfigReadback;
}

export function verifyPingapApplicationGateway(
  rawDoc: unknown,
  input: ApplicationGatewayInput,
): void {
  const doc = validatePingapReadbackStructure(rawDoc);
  const plan = applicationRuntimePlan(input.runtime);
  const expected = applicationGatewayRoute(input);
  const scopePrefix = `@id:route-application--${plan.projectRef}--${plan.applicationId}--${plan.environmentId}--`;

  const activeServerLocations = new Set<string>();
  for (const srv of Object.values(doc.servers)) {
    for (const name of srv.locations ?? []) activeServerLocations.add(name);
  }

  const matchingLocations = Object.entries(doc.locations).filter(
    ([name, loc]) =>
      activeServerLocations.has(name)
      && typeof loc.remark === "string"
      && loc.remark.startsWith(scopePrefix),
  );

  if (matchingLocations.length !== expected.targets.length) {
    throw new Error("APPLICATION_GATEWAY_READBACK_MISMATCH");
  }

  for (const target of expected.targets) {
    const matched = matchingLocations.filter(([, loc]) => loc.remark === `@id:${target.remarkId}`);
    if (matched.length !== 1) {
      throw new Error("APPLICATION_GATEWAY_READBACK_MISMATCH");
    }
    const [appLocName, appLoc] = matched[0]!;
    const actualHosts = (appLoc.host ?? "")
      .split(",")
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean)
      .sort();
    if (appLoc.path !== "/" || actualHosts.join(",") !== target.hosts.join(",")) {
      throw new Error("APPLICATION_GATEWAY_READBACK_MISMATCH");
    }
    const upstream = appLoc.upstream ? doc.upstreams[appLoc.upstream] : undefined;
    if (!upstream || stableStringify(upstream.addrs) !== stableStringify([`127.0.0.1:${target.port}`])) {
      throw new Error("APPLICATION_GATEWAY_READBACK_MISMATCH");
    }

    const appWeight = typeof appLoc.weight === "number" ? appLoc.weight : 0;
    for (const [otherName, otherLoc] of Object.entries(doc.locations)) {
      if (otherName === appLocName || !activeServerLocations.has(otherName)) continue;
      const otherHosts = (otherLoc.host ?? "")
        .split(",")
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean);
      const otherWeight = typeof otherLoc.weight === "number" ? otherLoc.weight : 0;
      if (otherHosts.length === 0) {
        if (otherWeight >= appWeight) {
          throw new Error("APPLICATION_GATEWAY_HOST_CONFLICT");
        }
      } else if (actualHosts.some((h) => otherHosts.some((cand) => overlaps(h, cand)))) {
        throw new Error("APPLICATION_GATEWAY_HOST_CONFLICT");
      }
    }
  }
}

export function verifyPingapApplicationGatewayAbsent(
  rawDoc: unknown,
  input: ApplicationGatewayInput,
): void {
  const plan = applicationRuntimePlan(input.runtime);
  applicationGatewayRoute(input);
  const doc = validatePingapReadbackStructure(rawDoc);
  const activationPrefix = `@id:route-application--${plan.projectRef}--${plan.applicationId}--${plan.environmentId}--${plan.activationId}--`;
  const ports = new Set(Object.values(input.runtime.ports));

  const activeServerLocations = new Set<string>();
  for (const srv of Object.values(doc.servers)) {
    for (const name of srv.locations ?? []) activeServerLocations.add(name);
  }

  for (const [locName, loc] of Object.entries(doc.locations)) {
    if (!activeServerLocations.has(locName)) continue;
    if (typeof loc.remark === "string" && loc.remark.startsWith(activationPrefix)) {
      throw new Error("APPLICATION_GATEWAY_ACTIVATION_STILL_ROUTED");
    }
    for (const upRef of [loc.upstream, loc.fallback_upstream]) {
      if (!upRef) continue;
      const upstream = doc.upstreams[upRef];
      if (!upstream) throw new Error("APPLICATION_GATEWAY_READBACK_INVALID");
      for (const addr of upstream.addrs) {
        const portText = /:([0-9]+)$/.exec(addr)?.[1];
        if (portText && ports.has(Number(portText))) {
          throw new Error("APPLICATION_GATEWAY_ACTIVATION_STILL_ROUTED");
        }
      }
    }
  }
}
