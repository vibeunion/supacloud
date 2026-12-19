import { logger } from "../utils/logger";
import { rustOpsdService } from "./rust-opsd.service";
import {
  resolveProjectBaseHost,
  resolveProjectApiHost,
  resolveProjectApiUrl,
  resolveProjectStudioHost,
  resolveProjectStudioUrl,
} from "../utils/project-routing";
import { normalizeFrontendCustomDomain } from "../utils/frontend-security";

export interface ProjectDomains {
  apiDomain: string;
  studioDomain: string;
}

export class RouterService {
  getProjectApiUrl(projectRef: string, customDomain?: string): string {
    return resolveProjectApiUrl(projectRef, { custom_domain: customDomain });
  }

  getProjectStudioUrl(projectRef: string, customDomain?: string): string {
    return resolveProjectStudioUrl(projectRef, { custom_domain: customDomain });
  }

  getProjectDomain(projectRef: string): string {
    return resolveProjectBaseHost(projectRef);
  }

  async addRoute(projectRef: string, domains?: ProjectDomains): Promise<{ success: boolean; error?: string }> {
    try {
      const apiDomain = domains?.apiDomain || resolveProjectApiHost(projectRef, null);
      const res = await rustOpsdService.reconcileGateway({ projectRef });
      if (!res.ok) {
        return { success: false, error: res.error || "Edge gateway reconcile failed" };
      }
      logger.info(`Gateway routes reconciled for ${projectRef} (api: ${apiDomain})`);
      return { success: true };
    } catch (error: unknown) {
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
  }

  async removeRoute(projectRef: string): Promise<{ success: boolean; error?: string }> {
    try {
      const res = await rustOpsdService.reconcileGateway({ projectRef });
      if (!res.ok) {
        return { success: false, error: res.error || "Edge gateway reconcile failed" };
      }
      logger.info(`Gateway routes reconciled after removal for ${projectRef}`);
      return { success: true };
    } catch (error: unknown) {
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
  }

  async bindCustomDomain(projectRef: string, customDomain: string): Promise<{ success: boolean; error?: string }> {
    try {
      normalizeFrontendCustomDomain(customDomain);
      const res = await rustOpsdService.reconcileGateway({ projectRef });
      if (!res.ok) {
        return { success: false, error: res.error || "Edge gateway reconcile failed" };
      }
      return { success: true };
    } catch (error: unknown) {
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
  }

  async removeCustomDomain(projectRef: string, customDomain: string): Promise<{ success: boolean; error?: string }> {
    try {
      normalizeFrontendCustomDomain(customDomain);
      const res = await rustOpsdService.reconcileGateway({ projectRef });
      if (!res.ok) {
        return { success: false, error: res.error || "Edge gateway reconcile failed" };
      }
      return { success: true };
    } catch (error: unknown) {
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
  }

  async updateNetworkRestrictions(projectRef: string, _allowedIps: string[]): Promise<{ success: boolean; error?: string }> {
    try {
      const res = await rustOpsdService.reconcileGateway({ projectRef });
      if (!res.ok) {
        return { success: false, error: res.error || "Edge gateway reconcile failed" };
      }
      logger.info(`Gateway network IP restrictions reconciled for ${projectRef}`);
      return { success: true };
    } catch (error: unknown) {
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
  }
}

export const routerService = new RouterService();
