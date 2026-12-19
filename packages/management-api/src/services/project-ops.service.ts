/**
 * Project Operations Service
 *
 * Extracted from project.service.ts — handles backups, network restrictions,
 * and custom domain management.
 */
import { projectRepository } from "../repositories/project.repository";
import { shellService } from "./shell.service";
import { routerService } from "./router.service";
import { logger } from "../utils/logger";
import type { BackupResponse } from "./project.service";
import { mergeProjectConfig, normalizeProjectConfig } from "../utils/project-config";
import { normalizeFrontendCustomDomain } from "../utils/frontend-security";

export class ProjectOpsService {
  // --- Backup Management ---

  async listBackups(ref: string): Promise<BackupResponse[]> {
    const project = await projectRepository.findByRef(ref);
    if (!project) return [];

    const result = await shellService.execute("backup_manager.sh", ["list", ref]);
    if (!result.success) return [];
    try {
      return JSON.parse(result.output);
    } catch (err: unknown) {
      logger.warn("[ProjectOpsService] Failed to parse backup list", { error: err });
      return [];
    }
  }

  async restoreBackup(ref: string, backupId: string): Promise<boolean> {
    const project = await projectRepository.findByRef(ref);
    if (!project) return false;

    const result = await shellService.execute("backup_manager.sh", ["restore", ref, backupId]);
    return result.success;
  }

  // --- Network Restrictions ---

  async updateNetworkRestrictions(ref: string, allowedIps: string[]): Promise<boolean> {
    const project = await projectRepository.findByRef(ref);
    if (!project) return false;

    const previousConfig = normalizeProjectConfig(project.config);
    await projectRepository.updateConfig(
      ref,
      mergeProjectConfig(project.config, {
        network_restrictions: { allowed_address_ranges: allowedIps },
      }),
    );
    const result = await routerService.updateNetworkRestrictions(ref, allowedIps);
    if (!result.success) {
      await projectRepository.updateConfig(ref, previousConfig).catch(() => null);
      return false;
    }
    return true;
  }

  // --- Custom Domain ---

  async getCustomDomain(ref: string): Promise<{ custom_hostname: string; status: string } | null> {
    const project = await projectRepository.findByRef(ref);
    if (!project) return null;

    const projectConfig = normalizeProjectConfig(project.config);
    const domain = projectConfig["custom_domain"] as string | undefined;
    if (domain) {
      return { custom_hostname: domain, status: "active" };
    }
    return { custom_hostname: "", status: "not_configured" };
  }

  async bindCustomDomain(ref: string, domain: string): Promise<boolean> {
    const project = await projectRepository.findByRef(ref);
    if (!project) return false;

    const normalizedDomain = normalizeFrontendCustomDomain(domain);
    const previousConfig = normalizeProjectConfig(project.config);
    await projectRepository.updateConfig(
      ref,
      mergeProjectConfig(project.config, { custom_domain: normalizedDomain }),
    );
    const result = await routerService.bindCustomDomain(ref, normalizedDomain);
    if (!result.success) {
      await projectRepository.updateConfig(ref, previousConfig).catch(() => null);
      return false;
    }
    try {
      const { tenantRuntimeService } = await import("./tenant-runtime.service");
      await tenantRuntimeService.restartRuntime(ref);
    } catch (err: unknown) {
      logger.warn(`Failed to restart runtime after binding custom domain for ${ref}`, { error: err });
    }
    return true;
  }

  async deleteCustomDomain(ref: string): Promise<boolean> {
    const project = await projectRepository.findByRef(ref);
    if (!project) return false;

    const previousConfig = normalizeProjectConfig(project.config);
    const domain = previousConfig["custom_domain"] as string | undefined;
    if (!domain) return true;

    const newConfig = { ...previousConfig };
    delete newConfig["custom_domain"];
    await projectRepository.updateConfig(ref, newConfig);

    const result = await routerService.removeCustomDomain(ref, domain);
    if (!result.success) {
      await projectRepository.updateConfig(ref, previousConfig).catch(() => null);
      return false;
    }
    try {
      const { tenantRuntimeService } = await import("./tenant-runtime.service");
      await tenantRuntimeService.restartRuntime(ref);
    } catch (err: unknown) {
      logger.warn(`Failed to restart runtime after deleting custom domain for ${ref}`, { error: err });
    }
    return true;
  }
}

export const projectOpsService = new ProjectOpsService();
