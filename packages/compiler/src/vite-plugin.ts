import { existsSync, readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { IncomingMessage, ServerResponse } from "node:http";
import {
  buildCompilerModelContextManifest,
  renderCompilerLlmsTxt,
  type AgentSurfaceOptions,
} from "./agent-surface";
import type { EnvSchemaConfig } from "./architecture-governance";
import {
  buildClientEnvDefineMap,
  type BuildClientEnvDefineOptions,
} from "./client-web-governance";
import {
  compileSupaCloudMappedArtifact,
  type SupaCloudContentMapperOptions,
} from "./content-mapper";
import type { ApplicationGraph } from "./types";

export const DEFAULT_MAX_JS_CHUNK_BYTES = 600 * 1024;

export interface AgentDiscoveryAsset {
  readonly fileName: string;
  readonly routePath: string;
  readonly contentType: string;
  readonly content: string;
}

export interface CollectAgentDiscoveryAssetsOptions {
  /** Directory containing compiler-emitted `llms.txt` and `.well-known/model-context.json`. */
  readonly generatedDir?: string;
  /** Optional live ApplicationGraph when rendering directly in memory without reading disk. */
  readonly graph?: ApplicationGraph;
  readonly agentSurface?: AgentSurfaceOptions;
  /** Optional extra static discovery files (e.g. `/.well-known/agent.json`). */
  readonly extraAssets?: ReadonlyArray<{
    readonly fileName: string;
    readonly contentType?: string;
    readonly content: string;
  }>;
}

/**
 * Single source of truth for Agent discovery assets (`/llms.txt`, `/.well-known/model-context.json`,
 * and optional custom assets) shared byte-for-byte between Vite dev middleware and Rollup `emitFile`.
 */
export function collectAgentDiscoveryAssets(
  options: CollectAgentDiscoveryAssetsOptions = {},
): ReadonlyMap<string, AgentDiscoveryAsset> {
  const assets = new Map<string, AgentDiscoveryAsset>();

  let llmsTxt: string | undefined;
  let modelContextJson: string | undefined;

  if (options.graph) {
    llmsTxt = renderCompilerLlmsTxt(options.graph, options.agentSurface);
    modelContextJson = `${JSON.stringify(
      buildCompilerModelContextManifest(options.graph, options.agentSurface),
      null,
      2,
    )}\n`;
  } else if (options.generatedDir) {
    const dir = resolve(options.generatedDir);
    const llmsPath = join(dir, "llms.txt");
    const mcPath = join(dir, ".well-known", "model-context.json");
    if (existsSync(llmsPath)) {
      llmsTxt = readFileSync(llmsPath, "utf8");
    }
    if (existsSync(mcPath)) {
      modelContextJson = readFileSync(mcPath, "utf8");
    }
  }

  if (llmsTxt !== undefined) {
    assets.set("/llms.txt", {
      fileName: "llms.txt",
      routePath: "/llms.txt",
      contentType: "text/plain; charset=utf-8",
      content: llmsTxt,
    });
  }

  if (modelContextJson !== undefined) {
    assets.set("/.well-known/model-context.json", {
      fileName: ".well-known/model-context.json",
      routePath: "/.well-known/model-context.json",
      contentType: "application/json; charset=utf-8",
      content: modelContextJson,
    });
  }

  for (const extra of options.extraAssets ?? []) {
    const cleanFile = extra.fileName.replace(/^\/+/, "");
    const routePath = `/${cleanFile}`;
    const contentType = extra.contentType
      ?? (cleanFile.endsWith(".json") ? "application/json; charset=utf-8" : "text/plain; charset=utf-8");
    assets.set(routePath, {
      fileName: cleanFile,
      routePath,
      contentType,
      content: extra.content,
    });
  }

  return assets;
}

export interface RollupWarningLike {
  readonly code?: string | undefined;
  readonly message: string;
  readonly id?: string | undefined;
  readonly plugin?: string | undefined;
}

export type RollupWarnHandler = (warning: RollupWarningLike | string) => void;

export interface AllowedRollupWarningRule {
  readonly code: string;
  readonly reason: string;
  readonly match?: string | RegExp;
}

export interface StrictRollupOnWarnOptions {
  readonly allowedWarnings?: readonly AllowedRollupWarningRule[];
  readonly logger?: (line: string) => void;
}

/**
 * Creates a strict Rollup/Vite `onwarn` gate: any warning not explicitly registered in
 * `allowedWarnings` fails the build immediately (including `INEFFECTIVE_DYNAMIC_IMPORT`),
 * while permitted warnings are printed explicitly with their documented reason.
 */
export function createStrictRollupOnWarn(
  options: StrictRollupOnWarnOptions = {},
): (warning: RollupWarningLike, defaultHandler: RollupWarnHandler) => void {
  const rules = options.allowedWarnings ?? [];
  const log = options.logger ?? ((line: string) => console.warn(line));

  return (warning: RollupWarningLike, _defaultHandler: RollupWarnHandler): void => {
    const code = warning.code ?? "UNKNOWN_WARNING";
    const matched = rules.find((rule) => {
      if (rule.code !== "*" && rule.code !== code) return false;
      if (rule.match === undefined) return true;
      if (typeof rule.match === "string") return warning.message.includes(rule.match);
      return rule.match.test(warning.message);
    });

    if (matched) {
      log(`[supacloud:allowed-warning] ${code}: ${warning.message} (reason: ${matched.reason})`);
      return;
    }

    throw new Error(
      `[supacloud:strict-build-warning] Unallowed build warning (${code}): ${warning.message}. ` +
      `Fix the root cause or register an explicit allowlist entry with a reason.`,
    );
  };
}

export interface OutputChunkLike {
  readonly type: "chunk";
  readonly fileName: string;
  readonly code: string;
}

export interface OutputAssetLike {
  readonly type: "asset";
  readonly fileName: string;
  readonly source: string | Uint8Array;
}

export type OutputBundleEntryLike = OutputChunkLike | OutputAssetLike;

export interface ChunkBudgetViolation {
  readonly fileName: string;
  readonly sizeBytes: number;
  readonly maxBytes: number;
}

/**
 * Verifies every emitted JS chunk against `maxJsChunkBytes` (default 600 KiB),
 * returning all chunks exceeding the budget.
 */
export function verifyJsChunkSizeBudget(
  bundle: Readonly<Record<string, OutputBundleEntryLike>>,
  maxJsChunkBytes: number = DEFAULT_MAX_JS_CHUNK_BYTES,
): ChunkBudgetViolation[] {
  const violations: ChunkBudgetViolation[] = [];
  for (const entry of Object.values(bundle)) {
    if (entry.type !== "chunk") continue;
    if (!/\.(?:m?js)$/i.test(entry.fileName)) continue;
    const sizeBytes = Buffer.byteLength(entry.code, "utf8");
    if (sizeBytes > maxJsChunkBytes) {
      violations.push({
        fileName: entry.fileName,
        sizeBytes,
        maxBytes: maxJsChunkBytes,
      });
    }
  }
  violations.sort((a, b) => b.sizeBytes - a.sizeBytes || a.fileName.localeCompare(b.fileName));
  return violations;
}

export interface ViteDevServerLike {
  readonly middlewares: {
    use(
      handler: (
        req: IncomingMessage,
        res: ServerResponse,
        next: (err?: unknown) => void,
      ) => void,
    ): void;
  };
}

export interface RollupPluginContextLike {
  emitFile(emittedFile: {
    readonly type: "asset";
    readonly fileName: string;
    readonly source: string | Uint8Array;
  }): string;
  error(message: string | Error): never;
}

export interface ViteUserConfigInputLike {
  readonly build?: {
    readonly rollupOptions?: {
      readonly onwarn?: (warning: RollupWarningLike, defaultHandler: RollupWarnHandler) => void;
    };
  };
}

export interface ViteConfigPatch {
  define?: Record<string, string>;
  build?: {
    chunkSizeWarningLimit?: number;
    rollupOptions?: {
      onwarn?: (warning: RollupWarningLike, defaultHandler: RollupWarnHandler) => void;
    };
  };
}

export interface SupaCloudVitePlugin {
  readonly name: "supacloud-web-governance";
  config(userConfig: ViteUserConfigInputLike): ViteConfigPatch;
  load?(id: string): Promise<string | null>;
  configureServer(server: ViteDevServerLike): void;
  generateBundle(
    this: RollupPluginContextLike,
    outputOptions: unknown,
    bundle: Record<string, OutputBundleEntryLike>,
  ): void;
}

export interface SupaCloudVitePluginOptions extends CollectAgentDiscoveryAssetsOptions, BuildClientEnvDefineOptions {
  /** Declarative `envSchema` from `supacloud.config.ts` for single-point `define` & validation. */
  readonly envSchema?: EnvSchemaConfig;
  /** Environment variable map (defaults to `process.env`). */
  readonly envSource?: Readonly<Record<string, string | undefined>>;
  /** Upgrade unregistered Rollup/Vite build warnings to hard errors (default: `true`). */
  readonly strictWarnings?: boolean;
  /** Explicit allowlist for tolerated Rollup warnings (each must document a `reason`). */
  readonly allowedWarnings?: readonly AllowedRollupWarningRule[];
  /** Custom logger for allowlisted warnings. */
  readonly warningLogger?: (line: string) => void;
  /** Maximum UTF-8 byte size for a single emitted JS chunk (`false` disables; default: 600 KiB). */
  readonly maxJsChunkBytes?: number | false;
  /** Serve `/_supacloud/runtime-config.json` in Vite dev server when `envSchema` is provided (default: `true`). */
  readonly serveRuntimeConfigInDev?: boolean;
  /** Enable zero-drift Content Mapper loader for `.zmodel`, `.graphql`, `.read.sql`, `.linq`, and `.logdef` (default: `true`). */
  readonly enableContentMapperLoader?: boolean;
  /** Optional project root & offline options passed to the Content Mapper loader. */
  readonly projectRoot?: string;
  readonly contentMapperOptions?: SupaCloudContentMapperOptions;
}

/**
 * Official SupaCloud Vite governance plugin:
 * 1. Centralizes public `envSchema` validation & `import.meta.env.<KEY>` `define` injection.
 * 2. Serves & emits `/llms.txt` and `/.well-known/model-context.json` from one shared asset map.
 * 3. Upgrades unallowlisted Rollup warnings (such as `INEFFECTIVE_DYNAMIC_IMPORT`) to build errors.
 * 4. Enforces a deterministic per-chunk JS byte budget (default 600 KiB) during `generateBundle`.
 */
export function supacloudVitePlugin(options: SupaCloudVitePluginOptions = {}): SupaCloudVitePlugin {
  let cachedRuntimeConfigJson = "{}\n";
  const mappedExtRe = /\.(?:zmodel|graphql|gql|read\.sql|linq|logdef)$/i;

  return {
    name: "supacloud-web-governance",

    async load(id: string): Promise<string | null> {
      if (options.enableContentMapperLoader === false) return null;
      const cleanPath = id.split("?", 1)[0] ?? id;
      if (!mappedExtRe.test(cleanPath) || !existsSync(cleanPath)) return null;
      const content = await readFile(cleanPath, "utf8");
      const compiled = await compileSupaCloudMappedArtifact({
        fileName: cleanPath,
        content,
        ...(options.projectRoot !== undefined ? { projectRoot: options.projectRoot } : {}),
        ...(options.contentMapperOptions ? { options: options.contentMapperOptions } : {}),
      });
      if (compiled.diagnostics.length > 0) {
        const formatted = compiled.diagnostics.map((d) => `[supacloud${String(d.code)}] ${d.messageText}`).join("\n");
        throw new Error(`[supacloud-web-governance] Content Mapper validation failed for ${cleanPath}:\n${formatted}`);
      }
      return compiled.runtimeJavaScript;
    },

    config(userConfig: ViteUserConfigInputLike): ViteConfigPatch {
      const patch: ViteConfigPatch = {};

      if (options.envSchema) {
        const envBuild = buildClientEnvDefineMap(
          options.envSchema,
          options.envSource ?? process.env,
          {
            ...(options.rejectPlaceholders === undefined ? {} : { rejectPlaceholders: options.rejectPlaceholders }),
            ...(options.allowMissingRequired === undefined ? {} : { allowMissingRequired: options.allowMissingRequired }),
          },
        );
        const errors = envBuild.diagnostics.filter((d) => d.severity === "error");
        if (errors.length > 0) {
          throw new Error(
            `[supacloud-web-governance] Client environment validation failed:\n` +
            errors.map((e) => `  - [${e.errorCode ?? e.code}] ${e.message}`).join("\n"),
          );
        }
        patch.define = envBuild.define;
        cachedRuntimeConfigJson = envBuild.runtimeConfigJson;
      }

      const maxChunkBytes = options.maxJsChunkBytes === undefined
        ? DEFAULT_MAX_JS_CHUNK_BYTES
        : options.maxJsChunkBytes;
      const strictWarnings = options.strictWarnings ?? true;
      const existingOnWarn = userConfig.build?.rollupOptions?.onwarn;

      if (strictWarnings || maxChunkBytes !== false) {
        patch.build = {
          ...(maxChunkBytes !== false
            ? { chunkSizeWarningLimit: Math.ceil(maxChunkBytes / 1024) }
            : {}),
          ...(strictWarnings
            ? {
                rollupOptions: {
                  onwarn: existingOnWarn ?? createStrictRollupOnWarn({
                    ...(options.allowedWarnings ? { allowedWarnings: options.allowedWarnings } : {}),
                    ...(options.warningLogger ? { logger: options.warningLogger } : {}),
                  }),
                },
              }
            : {}),
        };
      }

      return patch;
    },

    configureServer(server: ViteDevServerLike): void {
      server.middlewares.use((req, res, next) => {
        const rawUrl = req.url ?? "/";
        const pathname = rawUrl.split("?")[0] ?? "/";

        if ((options.serveRuntimeConfigInDev ?? true) && options.envSchema && pathname === "/_supacloud/runtime-config.json") {
          res.statusCode = 200;
          res.setHeader("Content-Type", "application/json; charset=utf-8");
          res.setHeader("Cache-Control", "no-store");
          res.end(cachedRuntimeConfigJson);
          return;
        }

        const discoveryAssets = collectAgentDiscoveryAssets(options);
        const asset = discoveryAssets.get(pathname);
        if (!asset) {
          next();
          return;
        }

        res.statusCode = 200;
        res.setHeader("Content-Type", asset.contentType);
        res.setHeader("Cache-Control", "no-cache");
        res.end(asset.content);
      });
    },

    generateBundle(
      this: RollupPluginContextLike,
      _outputOptions: unknown,
      bundle: Record<string, OutputBundleEntryLike>,
    ): void {
      const discoveryAssets = collectAgentDiscoveryAssets(options);
      for (const asset of discoveryAssets.values()) {
        this.emitFile({
          type: "asset",
          fileName: asset.fileName,
          source: asset.content,
        });
      }

      const maxChunkBytes = options.maxJsChunkBytes === undefined
        ? DEFAULT_MAX_JS_CHUNK_BYTES
        : options.maxJsChunkBytes;
      if (maxChunkBytes !== false) {
        const violations = verifyJsChunkSizeBudget(bundle, maxChunkBytes);
        if (violations.length > 0) {
          const summary = violations
            .map((v) => `${v.fileName} (${(v.sizeBytes / 1024).toFixed(1)} KiB > ${(v.maxBytes / 1024).toFixed(1)} KiB)`)
            .join(", ");
          this.error(
            `[supacloud-web-governance] JS chunk size budget exceeded: ${summary}. ` +
            `Split oversized modules/routes or eliminate static imports that defeat dynamic chunking.`,
          );
        }
      }
    },
  };
}
