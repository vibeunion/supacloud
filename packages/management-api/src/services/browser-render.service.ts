import { createHash } from "node:crypto";
import type { Project } from "../db";
import { projectRepository } from "../repositories/project.repository";
import { extractHtmlContent } from "./content-extract.service";
import {
  resolveDefaultDistributedStateStore,
  type DistributedGovernanceStateStore,
} from "./distributed-state.service";
import { sanitizeStorageTarget } from "./document-render.service";
import { egressProxyService, EgressPolicyError } from "./egress-proxy.service";
import { StorageService } from "./storage.service";
import { AppError, NotFoundError, ValidationError } from "../utils/errors";

export type BrowserRenderWaitUntil = "load" | "domcontentloaded" | "networkidle";

export interface BrowserRenderBaseInput {
  url: string;
  wait_until?: BrowserRenderWaitUntil;
  wait_for_selector?: string;
  timeout_ms?: number;
  viewport_width?: number;
  viewport_height?: number;
  user_agent?: string;
}

export interface BrowserScreenshotInput extends BrowserRenderBaseInput {
  format?: "png" | "jpeg";
  quality?: number;
  full_page?: boolean;
  save_to_storage?: { bucket: string; path: string };
  response_mode?: "binary" | "json";
}

export interface BrowserPdfInput extends BrowserRenderBaseInput {
  page_size?: "A4" | "Letter";
  landscape?: boolean;
  print_background?: boolean;
  save_to_storage?: { bucket: string; path: string };
  response_mode?: "binary" | "json";
}

export interface BrowserScrapeInput extends BrowserRenderBaseInput {
  selectors?: Record<string, string>;
  max_chars?: number;
  include_links?: boolean;
}

export interface BrowserDriverScreenshotOutput {
  bytes: Uint8Array;
  contentType: string;
  finalUrl: string;
  title: string | null;
}

export interface BrowserDriverPdfOutput {
  bytes: Uint8Array;
  finalUrl: string;
  title: string | null;
}

export interface BrowserDriverScrapeOutput {
  html: string;
  finalUrl: string;
  title: string | null;
  selectors: Record<string, string[]>;
}

export interface BrowserDriver {
  isAvailable(): Promise<boolean>;
  screenshot(input: BrowserScreenshotInput & { resolvedUrl: string }): Promise<BrowserDriverScreenshotOutput>;
  pdf(input: BrowserPdfInput & { resolvedUrl: string }): Promise<BrowserDriverPdfOutput>;
  scrape(input: BrowserScrapeInput & { resolvedUrl: string }): Promise<BrowserDriverScrapeOutput>;
}

export class BrowserPoolSemaphore {
  private globalActive = 0;
  private readonly perProjectActive = new Map<string, number>();

  constructor(
    public readonly maxGlobalConcurrent = 8,
    public readonly maxPerProjectConcurrent = 2,
    private readonly distributedStore?: DistributedGovernanceStateStore,
  ) {}

  async acquireDistributed(projectRef: string, ttlMs = 60_000): Promise<() => Promise<void>> {
    if (!this.distributedStore) {
      const releaseSync = this.acquire(projectRef);
      return async () => {
        releaseSync();
      };
    }
    const lease = await this.distributedStore.acquireConcurrencyLease({
      poolKey: "browser_render",
      projectRef,
      maxGlobal: this.maxGlobalConcurrent,
      maxPerProject: this.maxPerProjectConcurrent,
      ttlMs,
    });
    return lease.release;
  }

  async getDistributedStatus(projectRef?: string): Promise<{
    global_active: number;
    max_global_concurrent: number;
    max_per_project_concurrent: number;
    project_active: number;
  }> {
    if (!this.distributedStore) {
      return this.getStatus(projectRef);
    }
    return await this.distributedStore.getConcurrencyStatus({
      poolKey: "browser_render",
      projectRef,
      maxGlobal: this.maxGlobalConcurrent,
      maxPerProject: this.maxPerProjectConcurrent,
    });
  }

  acquire(projectRef: string): () => void {
    const projectCurrent = this.perProjectActive.get(projectRef) ?? 0;
    if (this.globalActive >= this.maxGlobalConcurrent) {
      throw new AppError(
        `Browser rendering pool saturated (${this.globalActive}/${this.maxGlobalConcurrent} active)`,
        429,
        "BROWSER_POOL_EXHAUSTED",
      );
    }
    if (projectCurrent >= this.maxPerProjectConcurrent) {
      throw new AppError(
        `Project browser concurrency limit exceeded (${projectCurrent}/${this.maxPerProjectConcurrent})`,
        429,
        "BROWSER_PROJECT_CONCURRENCY_EXCEEDED",
      );
    }

    this.globalActive += 1;
    this.perProjectActive.set(projectRef, projectCurrent + 1);
    let released = false;

    return () => {
      if (released) return;
      released = true;
      this.globalActive = Math.max(0, this.globalActive - 1);
      const next = Math.max(0, (this.perProjectActive.get(projectRef) ?? 1) - 1);
      if (next === 0) {
        this.perProjectActive.delete(projectRef);
      } else {
        this.perProjectActive.set(projectRef, next);
      }
    };
  }

  getStatus(projectRef?: string): {
    global_active: number;
    max_global_concurrent: number;
    max_per_project_concurrent: number;
    project_active: number;
  } {
    return {
      global_active: this.globalActive,
      max_global_concurrent: this.maxGlobalConcurrent,
      max_per_project_concurrent: this.maxPerProjectConcurrent,
      project_active: projectRef ? (this.perProjectActive.get(projectRef) ?? 0) : 0,
    };
  }
}

interface MinimalPlaywrightPage {
  setViewportSize(size: { width: number; height: number }): Promise<void>;
  goto(url: string, opts: { waitUntil?: BrowserRenderWaitUntil; timeout?: number }): Promise<unknown>;
  waitForSelector(selector: string, opts: { timeout?: number }): Promise<unknown>;
  title(): Promise<string>;
  url(): string;
  screenshot(opts: { type: "png" | "jpeg"; quality?: number; fullPage?: boolean }): Promise<Uint8Array>;
  pdf(opts: { format: "A4" | "Letter"; landscape?: boolean; printBackground?: boolean }): Promise<Uint8Array>;
  content(): Promise<string>;
  evaluate<R>(fn: (arg: string[]) => R, arg: string[]): Promise<R>;
}

interface MinimalPlaywrightContext {
  newPage(): Promise<MinimalPlaywrightPage>;
  close(): Promise<void>;
}

interface MinimalPlaywrightBrowser {
  newContext(opts: { viewport: { width: number; height: number }; userAgent?: string }): Promise<MinimalPlaywrightContext>;
  close(): Promise<void>;
}

interface MinimalPlaywrightChromium {
  launch(opts: { headless: boolean; args: string[] }): Promise<MinimalPlaywrightBrowser>;
  connectOverCDP(endpoint: string): Promise<MinimalPlaywrightBrowser>;
}

export class DefaultPlaywrightBrowserDriver implements BrowserDriver {
  private async loadChromium(): Promise<MinimalPlaywrightChromium | null> {
    const dynamicImport = new Function("m", "return import(m)") as (m: string) => Promise<Record<string, unknown>>;
    for (const pkgName of ["playwright", "playwright-core"]) {
      try {
        const mod = await dynamicImport(pkgName);
        if (mod && typeof mod["chromium"] === "object" && mod["chromium"] !== null) {
          return mod["chromium"] as MinimalPlaywrightChromium;
        }
      } catch {
        // Optional runtime dependency
      }
    }
    return null;
  }

  async isAvailable(): Promise<boolean> {
    const chromium = await this.loadChromium();
    return chromium !== null;
  }

  private async withPage<T>(
    input: BrowserRenderBaseInput & { resolvedUrl: string },
    operation: (page: MinimalPlaywrightPage) => Promise<T>,
  ): Promise<T> {
    const chromium = await this.loadChromium();
    if (!chromium) {
      throw new AppError(
        "Headless browser runtime (playwright / playwright-core) is not installed on this host",
        503,
        "BROWSER_RUNTIME_UNAVAILABLE",
      );
    }

    const wsEndpoint = process.env.SUPACLOUD_BROWSER_WS_ENDPOINT?.trim();
    const browser = wsEndpoint
      ? await chromium.connectOverCDP(wsEndpoint)
      : await chromium.launch({
          headless: true,
          args: ["--no-sandbox", "--disable-dev-shm-usage"],
        });

    const width = Math.max(320, Math.min(2560, Math.trunc(input.viewport_width ?? 1280)));
    const height = Math.max(240, Math.min(2560, Math.trunc(input.viewport_height ?? 800)));
    const timeoutMs = Math.max(1_000, Math.min(45_000, Math.trunc(input.timeout_ms ?? 15_000)));
    const context = await browser.newContext({
      viewport: { width, height },
      ...(input.user_agent ? { userAgent: input.user_agent } : {}),
    });

    try {
      const page = await context.newPage();
      await page.setViewportSize({ width, height });
      await page.goto(input.resolvedUrl, {
        waitUntil: input.wait_until ?? "networkidle",
        timeout: timeoutMs,
      });
      if (input.wait_for_selector?.trim()) {
        await page.waitForSelector(input.wait_for_selector.trim(), { timeout: timeoutMs });
      }
      return await operation(page);
    } finally {
      await context.close().catch(() => undefined);
      await browser.close().catch(() => undefined);
    }
  }

  async screenshot(input: BrowserScreenshotInput & { resolvedUrl: string }): Promise<BrowserDriverScreenshotOutput> {
    const format = input.format ?? "png";
    return await this.withPage(input, async (page) => {
      const bytes = await page.screenshot({
        type: format,
        ...(format === "jpeg" && input.quality !== undefined ? { quality: input.quality } : {}),
        fullPage: Boolean(input.full_page),
      });
      const title = (await page.title().catch(() => "")) || null;
      return {
        bytes: new Uint8Array(bytes),
        contentType: format === "jpeg" ? "image/jpeg" : "image/png",
        finalUrl: page.url() || input.resolvedUrl,
        title,
      };
    });
  }

  async pdf(input: BrowserPdfInput & { resolvedUrl: string }): Promise<BrowserDriverPdfOutput> {
    return await this.withPage(input, async (page) => {
      const bytes = await page.pdf({
        format: input.page_size ?? "A4",
        landscape: Boolean(input.landscape),
        printBackground: input.print_background !== false,
      });
      const title = (await page.title().catch(() => "")) || null;
      return {
        bytes: new Uint8Array(bytes),
        finalUrl: page.url() || input.resolvedUrl,
        title,
      };
    });
  }

  async scrape(input: BrowserScrapeInput & { resolvedUrl: string }): Promise<BrowserDriverScrapeOutput> {
    return await this.withPage(input, async (page) => {
      const html = await page.content();
      const title = (await page.title().catch(() => "")) || null;
      const selectorsMap: Record<string, string[]> = {};
      const entries = Object.entries(input.selectors ?? {});
      if (entries.length > 0) {
        const extracted = await page.evaluate((sels: string[]) => {
          return sels.map((sel) => {
            try {
              const nodes = Array.from((globalThis as unknown as { document: { querySelectorAll(s: string): Array<{ textContent: string | null }> } }).document.querySelectorAll(sel));
              return nodes.map((n) => (n.textContent ?? "").trim()).filter(Boolean);
            } catch {
              return [];
            }
          });
        }, entries.map(([, css]) => css));
        entries.forEach(([key], idx) => {
          selectorsMap[key] = extracted[idx] ?? [];
        });
      }
      return {
        html,
        finalUrl: page.url() || input.resolvedUrl,
        title,
        selectors: selectorsMap,
      };
    });
  }
}

export interface BrowserRenderDependencies {
  findProject?: (ref: string) => Promise<Project | null>;
  evaluateEgress?: (projectRef: string, url: string) => Promise<{ url: string; bypassAllowed: boolean }>;
  driver?: BrowserDriver;
  semaphore?: BrowserPoolSemaphore;
  distributedState?: DistributedGovernanceStateStore;
  uploadToStorage?: (projectRef: string, bucket: string, path: string, data: Uint8Array, contentType: string) => Promise<boolean>;
}

export class BrowserRenderService {
  private readonly deps: BrowserRenderDependencies;
  private readonly semaphore: BrowserPoolSemaphore;
  private readonly driver: BrowserDriver;

  constructor(deps: BrowserRenderDependencies = {}) {
    this.deps = deps;
    const distributedStore = deps.distributedState ?? resolveDefaultDistributedStateStore();
    this.semaphore = deps.semaphore ?? new BrowserPoolSemaphore(
      Number(process.env.SUPACLOUD_BROWSER_MAX_GLOBAL || 8) || 8,
      Number(process.env.SUPACLOUD_BROWSER_MAX_PER_PROJECT || 2) || 2,
      distributedStore,
    );
    this.driver = deps.driver ?? new DefaultPlaywrightBrowserDriver();
  }

  private async getProjectOrThrow(projectRef: string): Promise<Project> {
    const project = this.deps.findProject
      ? await this.deps.findProject(projectRef)
      : await projectRepository.findByRef(projectRef);
    if (!project) throw new NotFoundError("Project", projectRef);
    return project;
  }

  private async validateTargetUrl(projectRef: string, rawUrl: string): Promise<string> {
    const trimmed = rawUrl?.trim();
    if (!trimmed) {
      throw new ValidationError("Browser operation requires non-empty url");
    }
    try {
      if (this.deps.evaluateEgress) {
        const res = await this.deps.evaluateEgress(projectRef, trimmed);
        return res.url;
      }
      const checked = await egressProxyService.evaluateUrl(projectRef, "browser_render", trimmed);
      if (!checked.allowed) {
        throw new AppError(checked.reason, 403, checked.code);
      }
      return checked.url;
    } catch (error: unknown) {
      if (error instanceof EgressPolicyError) {
        throw new AppError(error.message, error.statusCode, error.code);
      }
      throw error;
    }
  }

  private async persistToStorage(
    projectRef: string,
    saveToStorage: { bucket: string; path: string },
    bytes: Uint8Array,
    contentType: string,
  ): Promise<{ bucket: string; path: string; uploaded: boolean }> {
    const target = sanitizeStorageTarget(saveToStorage.bucket, saveToStorage.path);
    const ok = this.deps.uploadToStorage
      ? await this.deps.uploadToStorage(projectRef, target.bucket, target.path, bytes, contentType)
      : await StorageService.uploadFile(projectRef, target.bucket, target.path, Buffer.from(bytes), contentType);
    if (!ok) {
      throw new AppError("Failed to upload rendered browser artifact to storage", 502, "STORAGE_UPLOAD_FAILED");
    }
    return { bucket: target.bucket, path: target.path, uploaded: true };
  }

  async getPoolStatus(projectRef: string): Promise<{
    project_ref: string;
    available: boolean;
    global_active: number;
    max_global_concurrent: number;
    max_per_project_concurrent: number;
    project_active: number;
  }> {
    await this.getProjectOrThrow(projectRef);
    const available = await this.driver.isAvailable().catch(() => false);
    const poolStatus = await this.semaphore.getDistributedStatus(projectRef);
    return {
      project_ref: projectRef,
      available,
      ...poolStatus,
    };
  }

  async screenshot(projectRef: string, input: BrowserScreenshotInput) {
    await this.getProjectOrThrow(projectRef);
    const resolvedUrl = await this.validateTargetUrl(projectRef, input.url);
    const release = await this.semaphore.acquireDistributed(projectRef);
    try {
      const rendered = await this.driver.screenshot({ ...input, resolvedUrl });
      const sha256 = createHash("sha256").update(rendered.bytes).digest("hex");
      const storage = input.save_to_storage
        ? await this.persistToStorage(projectRef, input.save_to_storage, rendered.bytes, rendered.contentType)
        : undefined;
      return {
        project_ref: projectRef,
        url: rendered.finalUrl,
        title: rendered.title,
        content_type: rendered.contentType,
        size_bytes: rendered.bytes.byteLength,
        sha256,
        ...(storage ? { storage } : {}),
        body: rendered.bytes,
      };
    } finally {
      await release();
    }
  }

  async pdf(projectRef: string, input: BrowserPdfInput) {
    await this.getProjectOrThrow(projectRef);
    const resolvedUrl = await this.validateTargetUrl(projectRef, input.url);
    const release = await this.semaphore.acquireDistributed(projectRef);
    try {
      const rendered = await this.driver.pdf({ ...input, resolvedUrl });
      const sha256 = createHash("sha256").update(rendered.bytes).digest("hex");
      const storage = input.save_to_storage
        ? await this.persistToStorage(projectRef, input.save_to_storage, rendered.bytes, "application/pdf")
        : undefined;
      return {
        project_ref: projectRef,
        url: rendered.finalUrl,
        title: rendered.title,
        content_type: "application/pdf",
        size_bytes: rendered.bytes.byteLength,
        sha256,
        ...(storage ? { storage } : {}),
        body: rendered.bytes,
      };
    } finally {
      await release();
    }
  }

  async scrape(projectRef: string, input: BrowserScrapeInput) {
    await this.getProjectOrThrow(projectRef);
    const resolvedUrl = await this.validateTargetUrl(projectRef, input.url);
    const release = await this.semaphore.acquireDistributed(projectRef);
    try {
      const scraped = await this.driver.scrape({ ...input, resolvedUrl });
      const extracted = extractHtmlContent(scraped.html, scraped.finalUrl, {
        maxChars: input.max_chars,
        includeLinks: input.include_links,
      });
      return {
        project_ref: projectRef,
        url: scraped.finalUrl,
        title: scraped.title ?? extracted.title,
        description: extracted.description,
        markdown: extracted.markdown,
        word_count: extracted.word_count,
        char_count: extracted.char_count,
        selectors: scraped.selectors,
      };
    } finally {
      await release();
    }
  }
}

export const browserRenderService = new BrowserRenderService();
