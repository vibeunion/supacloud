/**
 * Scans frontend deployment directories for registered domains and custom_domains.
 */
import { readdir } from "node:fs/promises";
import { join } from "node:path";
const normalizeGatewayHost = (h: string): string => h.trim().toLowerCase().replace(/^https?:\/\//, "").replace(/\.$/, "").replace(/:\d+$/, "");

const FRONTEND_BASE_DIR = "/var/supacloud/frontends";

interface DeploymentJson {
  domain?: string;
  custom_domains?: string[];
  status?: string;
}

/**
 * Returns true if the given domain appears as a `domain` or `custom_domains`
 * entry in any active frontend deployment on disk.
 */
export async function isFrontendDomain(
  domain: string,
  baseDir = FRONTEND_BASE_DIR,
): Promise<boolean> {
  const normalizedDomain = normalizeGatewayHost(domain);
  if (!normalizedDomain) return false;
  try {
    const projectDirs = await readdir(baseDir, { withFileTypes: true });
    for (const entry of projectDirs) {
      if (!entry.isDirectory()) continue;
      try {
        const deployDirs = await readdir(join(baseDir, entry.name), { withFileTypes: true });
        for (const deploy of deployDirs) {
          if (!deploy.isDirectory()) continue;
          try {
            const cfg: DeploymentJson = await Bun.file(
              join(baseDir, entry.name, deploy.name, "deployment.json"),
            ).json();
            if (cfg.status === "deleted") continue;
            if (normalizeGatewayHost(cfg.domain || "") === normalizedDomain) return true;
            if (
              Array.isArray(cfg.custom_domains)
              && cfg.custom_domains.some(
                (candidate) => normalizeGatewayHost(candidate) === normalizedDomain,
              )
            ) {
              return true;
            }
          } catch {
            continue;
          }
        }
      } catch {
        continue;
      }
    }
  } catch {
    // base dir missing — no frontend deployments
  }
  return false;
}
