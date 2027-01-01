import {
  emitOutboxProjection,
  emitStorageBucketRls,
  type DeclarativeStorageBucketSpec,
  type OutboxModelSpec,
} from "@supacloud/db";
import { validateReadCacheKeyContracts } from "./cache-and-invariant-aot";
import type { DataCatalogDocument } from "./data-catalog";
import { featureTransitionForRoute } from "./feature";
import { routeSchemaGraphKey } from "./route-schema-aot";
import type { ApplicationGraph, AspectRefNode, Diagnostic, JobNode, StaticAspectJsonValue } from "./types";
import { findClosestMatch, joinRoutePaths } from "./util";

const READ_CACHE_ASPECT_NAMES = new Set([
  "readCacheAspect",
  "createReadCacheAspect",
  "injectableReadCacheAspect",
  "profileReadCacheAspect",
  "requestMemoizeAspect",
  "createRequestMemoizeAspect",
]);
const CACHE_INVALIDATION_ASPECT_NAMES = new Set(["cacheInvalidationAspect", "createCacheInvalidationAspect", "injectableCacheInvalidationAspect"]);
const IMAGE_PRESET_NAME_RE = /^[a-z][a-z0-9_-]{0,63}$/;
const CACHE_PROFILE_NAME_RE = /^[A-Za-z_][A-Za-z0-9_.-]{0,63}$/;
const VALID_CACHE_LOCK_TIMEOUT_MODES = new Set(["throw", "bypass", "serve-stale"]);
const VALID_CACHE_VARY_BY = new Set(["tenant", "principal", "public"]);
const BUCKET_ID_RE = /^(?!\.+$)[A-Za-z0-9._-]{1,100}$/;
const CACHE_TAG_CONTROL_RE = /[\u0000-\u001f\u007f]/;
const MIME_TYPE_RE = /^[a-z0-9!#$&^_.+-]+\/(?:[a-z0-9!#$&^_.+-]+|\*)$/i;

export type ImagePresetFormat = "origin" | "webp" | "avif" | "jpeg" | "jpg" | "png" | "gif";
export type ImagePresetResizeMode = "cover" | "contain" | "fill" | "embed";

export interface ImagePresetWatermarkSpec {
  readonly text: string;
  readonly position?: string;
  readonly opacity?: number;
  /** When true, callers cannot disable or override the watermark text (`SC4230` ratcheted). */
  readonly required?: boolean;
}

export interface ImagePresetSpec {
  readonly name: string;
  readonly width?: number;
  readonly height?: number;
  readonly maxWidth?: number;
  readonly maxHeight?: number;
  readonly resize?: ImagePresetResizeMode;
  readonly quality?: number;
  readonly format?: ImagePresetFormat;
  readonly noUpscale?: boolean;
  readonly access?: "authenticated" | "public";
  readonly watermark?: ImagePresetWatermarkSpec;
}

export type StorageBucketContractSpec = DeclarativeStorageBucketSpec;

export type CacheLockTimeoutMode = "throw" | "bypass" | "serve-stale";

/**
 * Compile-time `CachingProfile` contract (`Metalama.Patterns.Caching.CachingProfile` alignment)
 * verified by `SC4056` (`invalid-cache-profile`) and `SC4230` governance ratchet.
 */
export interface CacheProfileContractSpec {
  readonly isEnabled?: boolean;
  readonly ttlSeconds?: number;
  readonly slidingExpirationSeconds?: number;
  readonly staleWhileRevalidateSeconds?: number;
  readonly staleIfError?: boolean;
  readonly singleflight?: boolean;
  readonly varyBy?: "tenant" | "principal" | "public";
  readonly allowSharedPublicCache?: boolean;
  readonly tags?: readonly string[];
  readonly maxKeyLength?: number;
  readonly schemaVersion?: string | number;
  readonly freezeSnapshots?: boolean;
  readonly onStoreError?: "bypass" | "throw";
  readonly acquireLockTimeoutMs?: number;
  readonly onLockTimeout?: CacheLockTimeoutMode;
}

export interface CacheGovernanceOptions {
  /** Require invalidated cache tags to resolve to a read tag, allowed tag, or catalog model/table tag (`SC4045`). */
  readonly requireTagClosure?: boolean;
  /** Additional known cache tag names/prefixes recognized by `requireTagClosure`. */
  readonly allowedTags?: readonly string[];
  /** Named `CachingProfile` contracts verified by `SC4056` and statically merged into matching `profile` aspect options. */
  readonly profiles?: Readonly<Record<string, CacheProfileContractSpec>>;
  /**
   * Directed acyclic cache tag dependency graph (`parentTag -> dependentTags`) (`Metalama.Patterns.Caching`
   * `CacheItem.Dependencies` equivalent). Validated for DAG acyclicity (`SC4057`) and statically expanded
   * across `invalidateTags` / `cacheInvalidationAspect` before AOT codegen.
   */
  readonly tagDependencies?: Readonly<Record<string, readonly string[]>>;
}

export interface QueueGovernanceOptions {
  /** Queue names intentionally owned or consumed outside this compiled application graph. */
  readonly externalQueues?: readonly string[];
  /** Require every ZModel `@@outbox` / published queue to have at least one `@Job` consumer (`SC4048`). */
  readonly requireOutboxConsumers?: boolean;
  /** Require every consumed queue to have a matching outbox/publisher and vice versa (`SC4048`). */
  readonly requireTopologyClosure?: boolean;
}

export interface InfraOperationValidationOptions {
  readonly storageBuckets?: readonly StorageBucketContractSpec[];
  readonly cacheGovernance?: CacheGovernanceOptions;
  readonly queueGovernance?: QueueGovernanceOptions;
  readonly imagePresets?: readonly ImagePresetSpec[];
}

const VALID_IMAGE_FORMATS = new Set<ImagePresetFormat>([
  "origin",
  "webp",
  "avif",
  "jpeg",
  "jpg",
  "png",
  "gif",
]);
const VALID_IMAGE_RESIZE = new Set<ImagePresetResizeMode>([
  "cover",
  "contain",
  "fill",
  "embed",
]);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function readAspectConfigRecord(aspect: AspectRefNode): Record<string, unknown> | undefined {
  const first = aspect.factoryArgs?.[0];
  return isPlainRecord(first) ? first : undefined;
}

function readStaticTags(cfg: Record<string, unknown> | undefined): string[] {
  if (!cfg) return [];
  const raw = cfg["tags"];
  if (!Array.isArray(raw)) return [];
  return raw.filter((item): item is string => typeof item === "string");
}

function pushDiag(
  diagnostics: Diagnostic[],
  code: string,
  errorCode: string,
  message: string,
  suggestion: string,
  file?: string,
  line?: number,
): void {
  diagnostics.push({
    severity: "error",
    code,
    errorCode,
    docsUrl: `https://supacloud.dev/errors/${errorCode}`,
    ...(file !== undefined ? { file } : {}),
    ...(line !== undefined ? { line } : {}),
    message,
    suggestion,
  });
}

function validateCacheTagToken(
  tag: string,
  ownerLabel: string,
  file: string,
  line: number | undefined,
  diagnostics: Diagnostic[],
): void {
  if (tag.trim().length === 0 || CACHE_TAG_CONTROL_RE.test(tag) || tag.includes("*")) {
    pushDiag(
      diagnostics,
      "cache-tag-mismatch",
      "SC4045",
      `${ownerLabel} declares invalid cache tag ${JSON.stringify(tag)}.`,
      `Use non-empty literal cache tags without wildcards ("*") or control characters (e.g. "cases:list" or "cases").`,
      file,
      line,
    );
  }
}

export function expandCompileTimeCacheTags(
  rootTags: readonly string[],
  tagDependencies: Readonly<Record<string, readonly string[]>> | undefined,
): string[] {
  const visited = new Set<string>();
  const queue: string[] = [];
  for (const raw of rootTags) {
    const tag = raw.trim();
    if (tag.length > 0 && !visited.has(tag)) {
      visited.add(tag);
      queue.push(tag);
    }
  }
  if (!tagDependencies) return queue;
  let head = 0;
  while (head < queue.length) {
    const current = queue[head++]!;
    const children = Object.hasOwn(tagDependencies, current) ? tagDependencies[current] : undefined;
    if (!children) continue;
    for (const rawChild of children) {
      const child = rawChild.trim();
      if (child.length > 0 && !visited.has(child)) {
        visited.add(child);
        queue.push(child);
      }
    }
  }
  return queue;
}

function detectCacheTagDependencyCycles(
  tagDependencies: Readonly<Record<string, readonly string[]>>,
): string[][] {
  const state = new Map<string, 0 | 1 | 2>();
  const stack: string[] = [];
  const cycles: string[][] = [];
  const seenCycleKeys = new Set<string>();

  const visit = (node: string): void => {
    state.set(node, 1);
    stack.push(node);
    const children = Object.hasOwn(tagDependencies, node) ? (tagDependencies[node] ?? []) : [];
    for (const rawChild of children) {
      const child = rawChild.trim();
      if (!child) continue;
      const childState = state.get(child) ?? 0;
      if (childState === 1) {
        const idx = stack.indexOf(child);
        const cyclePath = [...stack.slice(idx >= 0 ? idx : 0), child];
        const canonical = cyclePath.join("->");
        if (!seenCycleKeys.has(canonical)) {
          seenCycleKeys.add(canonical);
          cycles.push(cyclePath);
        }
      } else if (childState === 0 && Object.hasOwn(tagDependencies, child)) {
        visit(child);
      }
    }
    stack.pop();
    state.set(node, 2);
  };

  for (const key of Object.keys(tagDependencies).sort()) {
    const trimmed = key.trim();
    if (!trimmed) continue;
    if ((state.get(trimmed) ?? 0) === 0) {
      visit(trimmed);
    }
  }
  return cycles;
}

/**
 * Compile-time infrastructure contract validation executed inside `validateGraph`
 * (`SC4044`, `SC4045` syntax pass, `SC4046`, `SC4047`, `SC4050`, `SC4057`).
 */
export function validateInfraOperationContracts(
  graph: ApplicationGraph,
  options?: InfraOperationValidationOptions,
): Diagnostic[] {
  const diagnostics: Diagnostic[] = [];
  const resourceKindByName = new Map(
    (graph.resources ?? []).map((r) => [r.name, r.kind] as const),
  );
  const declaredTagDependencies = options?.cacheGovernance?.tagDependencies;
  if (declaredTagDependencies !== undefined) {
    for (const [parentTag, dependents] of Object.entries(declaredTagDependencies)) {
      if (parentTag.trim().length === 0 || CACHE_TAG_CONTROL_RE.test(parentTag) || parentTag.includes("*")) {
        pushDiag(
          diagnostics,
          "cache-tag-dependency-cycle",
          "SC4057",
          `cacheGovernance.tagDependencies declares invalid parent cache tag ${JSON.stringify(parentTag)}.`,
          "Use non-empty literal cache tags without wildcards (\"*\") or control characters.",
          "supacloud.config.ts",
        );
      }
      for (const childTag of dependents) {
        if (childTag.trim().length === 0 || CACHE_TAG_CONTROL_RE.test(childTag) || childTag.includes("*")) {
          pushDiag(
            diagnostics,
            "cache-tag-dependency-cycle",
            "SC4057",
            `cacheGovernance.tagDependencies[${JSON.stringify(parentTag)}] declares invalid dependent cache tag ${JSON.stringify(childTag)}.`,
            "Use non-empty literal cache tags without wildcards (\"*\") or control characters.",
            "supacloud.config.ts",
          );
        }
      }
    }
    for (const cycle of detectCacheTagDependencyCycles(declaredTagDependencies)) {
      pushDiag(
        diagnostics,
        "cache-tag-dependency-cycle",
        "SC4057",
        `cacheGovernance.tagDependencies contains a dependency cycle: ${cycle.join(" -> ")}.`,
        "Break the cycle so cacheGovernance.tagDependencies forms a strict directed acyclic graph (DAG).",
        "supacloud.config.ts",
      );
    }
  }
  const declaredCacheProfiles = options?.cacheGovernance?.profiles;
  const declaredProfileNames = declaredCacheProfiles ? Object.keys(declaredCacheProfiles) : [];
  if (declaredCacheProfiles !== undefined) {
    for (const [profileName, spec] of Object.entries(declaredCacheProfiles)) {
      if (!CACHE_PROFILE_NAME_RE.test(profileName)) {
        pushDiag(
          diagnostics,
          "invalid-cache-profile",
          "SC4056",
          `cacheGovernance.profiles declares invalid profile name ${JSON.stringify(profileName)}.`,
          "Use 1-64 characters matching [A-Za-z_][A-Za-z0-9_.-]* (e.g. \"catalog\" or \"shortLived\").",
          "supacloud.config.ts",
        );
      }
      validateCacheProfileSpecFields(
        `cacheGovernance.profiles[${JSON.stringify(profileName)}]`,
        spec as unknown as Record<string, unknown>,
        "supacloud.config.ts",
        diagnostics,
      );
    }
  }

  for (const mod of graph.modules) {
    const modAspects = mod.aspects ?? [];
    const hasFeatureSpec = mod.featureSpec !== undefined;

    for (const ctrl of mod.controllers) {
      for (const route of ctrl.routes) {
        const fullPath = joinRoutePaths(ctrl.path, route.path);
        const opLabel = `route ${route.method} ${fullPath}`;
        const featureTransition = featureTransitionForRoute(mod, ctrl, route);
        const boundCmdRef = route.command ?? featureTransition?.command;
        const boundCmd = boundCmdRef === undefined
          ? undefined
          : mod.commands.find((c) => c.className === boundCmdRef || c.name === boundCmdRef);
        const effectivePerm = route.permission ?? boundCmd?.permission ?? featureTransition?.permission;
        const effectiveAuth = route.auth ?? (effectivePerm === undefined ? "public" : "permission");
        const effectiveAspects = [...modAspects, ...(route.aspects ?? [])];

        // SC4045 syntax pass on route.tags & route.invalidateTags
        for (const tag of route.tags ?? []) {
          if (hasFeatureSpec && tag.trim().length === 0) continue;
          validateCacheTagToken(tag, opLabel, ctrl.file, undefined, diagnostics);
        }
        for (const tag of route.invalidateTags ?? []) {
          if (hasFeatureSpec && tag.trim().length === 0) continue;
          validateCacheTagToken(tag, opLabel, ctrl.file, undefined, diagnostics);
        }

        for (const asp of effectiveAspects) {
          const cfg = readAspectConfigRecord(asp);
          if (READ_CACHE_ASPECT_NAMES.has(asp.name)) {
            const ttl = cfg?.["ttlSeconds"];
            if (ttl !== undefined && (typeof ttl !== "number" || !Number.isFinite(ttl) || ttl <= 0)) {
              pushDiag(
                diagnostics,
                "cache-missing-tenant-vary",
                "SC4044",
                `${opLabel} configures invalid read-cache ttlSeconds (${String(ttl)}).`,
                `Set ttlSeconds to a finite positive number (e.g. 60).`,
                asp.file ?? ctrl.file,
              );
            }
            const swr = cfg?.["staleWhileRevalidateSeconds"];
            if (swr !== undefined && (typeof swr !== "number" || !Number.isFinite(swr) || swr < 0)) {
              pushDiag(
                diagnostics,
                "cache-missing-tenant-vary",
                "SC4044",
                `${opLabel} configures invalid read-cache staleWhileRevalidateSeconds (${String(swr)}).`,
                `Set staleWhileRevalidateSeconds to a non-negative finite number.`,
                asp.file ?? ctrl.file,
              );
            }
            if (cfg) {
              validateCacheProfileSpecFields(
                `${opLabel} (${asp.name})`,
                cfg,
                asp.file ?? ctrl.file,
                diagnostics,
                true,
              );
            }
            const rawProfile = cfg?.["profile"];
            let matchedProfile: CacheProfileContractSpec | undefined;
            if (rawProfile !== undefined) {
              if (typeof rawProfile !== "string" || !CACHE_PROFILE_NAME_RE.test(rawProfile.trim())) {
                pushDiag(
                  diagnostics,
                  "invalid-cache-profile",
                  "SC4056",
                  `${opLabel} (${asp.name}) configures invalid cache profile identifier ${JSON.stringify(rawProfile)}.`,
                  "Specify a non-empty profile identifier matching [A-Za-z_][A-Za-z0-9_.-]* declared in cacheGovernance.profiles.",
                  asp.file ?? ctrl.file,
                );
              } else {
                const trimmedProfile = rawProfile.trim();
                if (declaredCacheProfiles !== undefined) {
                  if (!Object.hasOwn(declaredCacheProfiles, trimmedProfile)) {
                    const closest = findClosestMatch(trimmedProfile, declaredProfileNames);
                    const hint = closest ? ` Did you mean "${closest}"?` : "";
                    pushDiag(
                      diagnostics,
                      "invalid-cache-profile",
                      "SC4056",
                      `${opLabel} (${asp.name}) references undeclared cache profile "${trimmedProfile}".${hint}`,
                      `Register "${trimmedProfile}" in cacheGovernance.profiles in supacloud.config.ts or fix the profile name.`,
                      asp.file ?? ctrl.file,
                    );
                  } else {
                    matchedProfile = declaredCacheProfiles[trimmedProfile];
                  }
                }
              }
            }
            const varyBy = cfg?.["varyBy"];
            const allowShared =
              cfg?.["allowSharedPublicCache"] === true || matchedProfile?.allowSharedPublicCache === true;
            if (effectiveAuth !== "public" && varyBy === "public" && !allowShared) {
              pushDiag(
                diagnostics,
                "cache-missing-tenant-vary",
                "SC4044",
                `${opLabel} (auth="${effectiveAuth}") sets read-cache varyBy: "public" without allowSharedPublicCache: true, risking cross-tenant cache poisoning.`,
                `Use varyBy: "tenant" or "principal", or explicitly opt in with allowSharedPublicCache: true only for strictly non-sensitive shared payloads.`,
                asp.file ?? ctrl.file,
              );
            } else if (
              effectiveAuth !== "public"
              && varyBy === undefined
              && matchedProfile?.varyBy === "public"
              && !allowShared
            ) {
              pushDiag(
                diagnostics,
                "invalid-cache-profile",
                "SC4056",
                `${opLabel} (auth="${effectiveAuth}") inherits varyBy: "public" from cache profile "${String(rawProfile)}" without allowSharedPublicCache: true.`,
                `Override varyBy: "tenant" / "principal" on ${asp.name}, use a tenant-scoped profile, or explicitly set allowSharedPublicCache: true.`,
                asp.file ?? ctrl.file,
              );
            }
            for (const tag of readStaticTags(cfg)) {
              validateCacheTagToken(tag, `${opLabel} (${asp.name})`, asp.file ?? ctrl.file, undefined, diagnostics);
            }
          } else if (CACHE_INVALIDATION_ASPECT_NAMES.has(asp.name)) {
            for (const tag of readStaticTags(cfg)) {
              validateCacheTagToken(tag, `${opLabel} (${asp.name})`, asp.file ?? ctrl.file, undefined, diagnostics);
            }
          }
        }
      }
    }

    for (const cmd of mod.commands) {
      const cmdFile = cmd.file ?? mod.file;
      if (cmd.transaction === "required") {
        for (const use of cmd.uses ?? []) {
          const kind = resourceKindByName.get(use.resource);
          if (kind === "bucket" && use.operations.includes("write")) {
            pushDiag(
              diagnostics,
              "transactional-command-external-storage-write",
              "SC4046",
              `Transactional @Command "${cmd.name}" (transaction: "required") writes directly to bucket resource "${use.resource}".`,
              `Keep slow object uploads outside PostgreSQL transactions: use presigned uploads + metadata registration, or set transaction: "none" with intent/reconcile.`,
              cmdFile,
              mod.line,
            );
          }
          if (kind === "queue" && use.operations.includes("consume")) {
            pushDiag(
              diagnostics,
              "transactional-command-external-storage-write",
              "SC4046",
              `Transactional @Command "${cmd.name}" (transaction: "required") consumes queue resource "${use.resource}".`,
              `Consume queues inside a @Job handler instead of holding open a durable command transaction.`,
              cmdFile,
              mod.line,
            );
          }
        }
      }
      for (const asp of [...modAspects, ...(cmd.aspects ?? [])]) {
        if (CACHE_INVALIDATION_ASPECT_NAMES.has(asp.name)) {
          for (const tag of readStaticTags(readAspectConfigRecord(asp))) {
            validateCacheTagToken(tag, `command "${cmd.name}" (${asp.name})`, asp.file ?? cmdFile, mod.line, diagnostics);
          }
        }
      }
    }

    for (const job of mod.jobs ?? []) {
      const jobFile = job.file ?? mod.file;
      for (const asp of [...modAspects, ...(job.aspects ?? [])]) {
        if (CACHE_INVALIDATION_ASPECT_NAMES.has(asp.name)) {
          for (const tag of readStaticTags(readAspectConfigRecord(asp))) {
            validateCacheTagToken(tag, `job "${job.name}" (${asp.name})`, asp.file ?? jobFile, job.line ?? mod.line, diagnostics);
          }
        }
      }
    }
  }

  // SC4047: storageBuckets closure & RLS validation
  if (options?.storageBuckets !== undefined) {
    const bucketById = new Map<string, StorageBucketContractSpec>();
    for (const spec of options.storageBuckets) {
      if (!BUCKET_ID_RE.test(spec.id)) {
        pushDiag(
          diagnostics,
          "unprotected-storage-bucket",
          "SC4047",
          `Invalid storage bucket id "${spec.id}".`,
          `Use 1-100 characters matching [A-Za-z0-9._-] without dot-only segments.`,
          "supacloud.config.ts",
        );
        continue;
      }
      if (bucketById.has(spec.id)) {
        pushDiag(
          diagnostics,
          "unprotected-storage-bucket",
          "SC4047",
          `Duplicate storageBuckets declaration for "${spec.id}".`,
          `Keep one authoritative StorageBucketContractSpec per bucket id.`,
          "supacloud.config.ts",
        );
        continue;
      }
      bucketById.set(spec.id, spec);

      if (spec.fileSizeLimit !== undefined && (!Number.isSafeInteger(spec.fileSizeLimit) || spec.fileSizeLimit <= 0)) {
        pushDiag(
          diagnostics,
          "unprotected-storage-bucket",
          "SC4047",
          `Storage bucket "${spec.id}" declares invalid fileSizeLimit (${String(spec.fileSizeLimit)}).`,
          `Set fileSizeLimit to a positive integer byte count.`,
          "supacloud.config.ts",
        );
      }
      if (spec.allowedMimeTypes !== undefined) {
        if (spec.allowedMimeTypes.length === 0 || spec.allowedMimeTypes.some((m) => !MIME_TYPE_RE.test(m.trim()))) {
          pushDiag(
            diagnostics,
            "unprotected-storage-bucket",
            "SC4047",
            `Storage bucket "${spec.id}" declares invalid or empty allowedMimeTypes.`,
            `Specify valid MIME patterns such as "image/png" or "application/pdf".`,
            "supacloud.config.ts",
          );
        }
      }
      const hasRlsRule =
        Boolean(spec.pathPattern?.trim())
        || Boolean(spec.rls?.pathPattern?.trim())
        || (spec.rls?.rules?.length ?? 0) > 0;
      if (spec.public !== true && !hasRlsRule) {
        pushDiag(
          diagnostics,
          "unprotected-storage-bucket",
          "SC4047",
          `Private storage bucket "${spec.id}" is missing pathPattern / rls rules.`,
          `Declare pathPattern (e.g. "{auth.tenantId}/*") or explicit rls.rules, or intentionally mark public: true.`,
          "supacloud.config.ts",
        );
      } else {
        try {
          emitStorageBucketRls([spec]);
        } catch (err) {
          pushDiag(
            diagnostics,
            "unprotected-storage-bucket",
            "SC4047",
            `Storage bucket "${spec.id}" RLS failed to compile: ${err instanceof Error ? err.message : String(err)}`,
            `Fix pathPattern or rls.rules so emitStorageBucketRls succeeds deterministically.`,
            "supacloud.config.ts",
          );
        }
      }
    }

    for (const res of graph.resources ?? []) {
      if (res.kind !== "bucket") continue;
      if (!bucketById.has(res.name)) {
        pushDiag(
          diagnostics,
          "unprotected-storage-bucket",
          "SC4047",
          `@InfraResource bucket "${res.name}" (${res.className}) has no matching declaration in storageBuckets.`,
          `Add { id: "${res.name}", pathPattern: "{auth.tenantId}/*", ... } to storageBuckets in supacloud.config.ts.`,
          res.file,
          res.line,
        );
      }
    }
  }

  // SC4050: imagePresets validation
  if (options?.imagePresets !== undefined) {
    const seenPresets = new Set<string>();
    for (const preset of options.imagePresets) {
      if (!IMAGE_PRESET_NAME_RE.test(preset.name)) {
        pushDiag(
          diagnostics,
          "invalid-image-preset",
          "SC4050",
          `Invalid image preset name "${preset.name}".`,
          `Use lowercase kebab/snake identifiers matching /^[a-z][a-z0-9_-]{0,63}$/.`,
          "supacloud.config.ts",
        );
        continue;
      }
      if (seenPresets.has(preset.name)) {
        pushDiag(
          diagnostics,
          "invalid-image-preset",
          "SC4050",
          `Duplicate image preset "${preset.name}".`,
          `Keep one authoritative ImagePresetSpec per preset name.`,
          "supacloud.config.ts",
        );
        continue;
      }
      seenPresets.add(preset.name);

      for (const dimKey of ["width", "height", "maxWidth", "maxHeight"] as const) {
        const val = preset[dimKey];
        if (val !== undefined && (!Number.isInteger(val) || val < 1 || val > 16384)) {
          pushDiag(
            diagnostics,
            "invalid-image-preset",
            "SC4050",
            `Image preset "${preset.name}" ${dimKey} (${String(val)}) must be an integer between 1 and 16384.`,
            `Clamp ${dimKey} within [1, 16384].`,
            "supacloud.config.ts",
          );
        }
      }
      if (preset.width !== undefined && preset.maxWidth !== undefined && preset.width > preset.maxWidth) {
        pushDiag(
          diagnostics,
          "invalid-image-preset",
          "SC4050",
          `Image preset "${preset.name}" width (${preset.width}) exceeds maxWidth (${preset.maxWidth}).`,
          `Lower width or raise maxWidth so width <= maxWidth.`,
          "supacloud.config.ts",
        );
      }
      if (preset.height !== undefined && preset.maxHeight !== undefined && preset.height > preset.maxHeight) {
        pushDiag(
          diagnostics,
          "invalid-image-preset",
          "SC4050",
          `Image preset "${preset.name}" height (${preset.height}) exceeds maxHeight (${preset.maxHeight}).`,
          `Lower height or raise maxHeight so height <= maxHeight.`,
          "supacloud.config.ts",
        );
      }
      if (preset.quality !== undefined && (!Number.isInteger(preset.quality) || preset.quality < 1 || preset.quality > 100)) {
        pushDiag(
          diagnostics,
          "invalid-image-preset",
          "SC4050",
          `Image preset "${preset.name}" quality (${String(preset.quality)}) must be an integer between 1 and 100.`,
          `Set quality within [1, 100].`,
          "supacloud.config.ts",
        );
      }
      if (preset.format !== undefined && !VALID_IMAGE_FORMATS.has(preset.format)) {
        pushDiag(
          diagnostics,
          "invalid-image-preset",
          "SC4050",
          `Image preset "${preset.name}" declares unsupported format "${String(preset.format)}".`,
          `Use one of: ${[...VALID_IMAGE_FORMATS].join(", ")}.`,
          "supacloud.config.ts",
        );
      }
      if (preset.resize !== undefined && !VALID_IMAGE_RESIZE.has(preset.resize)) {
        pushDiag(
          diagnostics,
          "invalid-image-preset",
          "SC4050",
          `Image preset "${preset.name}" declares unsupported resize mode "${String(preset.resize)}".`,
          `Use one of: ${[...VALID_IMAGE_RESIZE].join(", ")}.`,
          "supacloud.config.ts",
        );
      }
      if (preset.access !== undefined && preset.access !== "authenticated" && preset.access !== "public") {
        pushDiag(
          diagnostics,
          "invalid-image-preset",
          "SC4050",
          `Image preset "${preset.name}" declares invalid access "${String(preset.access)}".`,
          `Use "authenticated" or "public".`,
          "supacloud.config.ts",
        );
      }
      if (preset.watermark !== undefined) {
        if (typeof preset.watermark.text !== "string" || preset.watermark.text.trim().length === 0) {
          pushDiag(
            diagnostics,
            "invalid-image-preset",
            "SC4050",
            `Image preset "${preset.name}" watermark.text must be a non-empty string.`,
            `Provide a non-empty watermark text label.`,
            "supacloud.config.ts",
          );
        }
        const op = preset.watermark.opacity;
        if (op !== undefined && (typeof op !== "number" || !Number.isFinite(op) || op <= 0 || op > 1)) {
          pushDiag(
            diagnostics,
            "invalid-image-preset",
            "SC4050",
            `Image preset "${preset.name}" watermark.opacity (${String(op)}) must be in (0, 1].`,
            `Set opacity between 0.01 and 1.`,
            "supacloud.config.ts",
          );
        }
      }
    }
  }

  diagnostics.push(...validateReadCacheKeyContracts(graph));
  return diagnostics;
}

function tryEmitOutboxModels(zmodelText: string | undefined): readonly OutboxModelSpec[] {
  if (!zmodelText || (!zmodelText.includes("supacloud:outbox") && !zmodelText.includes("@@outbox"))) {
    return [];
  }
  try {
    return emitOutboxProjection(zmodelText).models;
  } catch {
    return [];
  }
}

function resolveJobSchemaRecord(
  graph: ApplicationGraph,
  job: JobNode,
): Record<string, unknown> | undefined {
  if (!job.input || !graph.routeSchemas) return undefined;
  const mappedImport = job.schemaImports?.[job.input];
  const direct = graph.routeSchemas[routeSchemaGraphKey(mappedImport, job.input)];
  if (direct) return direct;
  const suffix = `:${job.input}`;
  for (const [key, schema] of Object.entries(graph.routeSchemas)) {
    if (key.endsWith(suffix)) return schema;
  }
  return undefined;
}

function jsonSchemaAcceptsType(propSchema: unknown, expected: "string" | "number" | "boolean" | "object"): boolean {
  if (!isPlainRecord(propSchema)) return true;
  const t = propSchema["type"];
  if (t !== undefined) {
    if (typeof t === "string") {
      if (expected === "number") return t === "number" || t === "integer";
      return t === expected;
    }
    if (Array.isArray(t)) {
      if (expected === "number") return t.includes("number") || t.includes("integer");
      return t.includes(expected);
    }
  }
  for (const comb of ["anyOf", "oneOf"] as const) {
    const branches = propSchema[comb];
    if (Array.isArray(branches) && branches.length > 0) {
      return branches.some((b) => jsonSchemaAcceptsType(b, expected));
    }
  }
  return true;
}

function jsonSchemaTypeLabel(propSchema: unknown): string {
  if (!isPlainRecord(propSchema)) return "unknown";
  const t = propSchema["type"];
  if (typeof t === "string") return t;
  if (Array.isArray(t)) return t.map(String).join(" | ");
  return "non-scalar";
}

function tagMatchesKnownReadTags(
  tag: string,
  readTags: ReadonlySet<string>,
  catalogTableNames: ReadonlySet<string>,
): boolean {
  if (readTags.has(tag) || catalogTableNames.has(tag)) return true;
  const sepIdx = Math.min(
    tag.includes(":") ? tag.indexOf(":") : Number.MAX_SAFE_INTEGER,
    tag.includes(".") ? tag.indexOf(".") : Number.MAX_SAFE_INTEGER,
  );
  if (sepIdx !== Number.MAX_SAFE_INTEGER) {
    const prefix = tag.slice(0, sepIdx);
    if (catalogTableNames.has(prefix) || readTags.has(prefix)) return true;
  }
  return false;
}

/**
 * Deep cross-file infrastructure governance checks shared by `runDeepGovernanceChecks`
 * and `SupaCloudLanguageServer.runDeepDiagnostics`:
 * - `SC4045` (`cache-tag-mismatch` closure check)
 * - `SC4048` (`queue-topology-mismatch`)
 * - `SC4049` (`outbox-job-schema-mismatch`)
 */
export function validateInfraDeepGovernance(input: {
  readonly graph: ApplicationGraph;
  readonly options?: InfraOperationValidationOptions;
  readonly catalog?: DataCatalogDocument;
  readonly zmodelText?: string;
  readonly zmodelFile?: string;
}): Diagnostic[] {
  const { graph, options, catalog, zmodelText } = input;
  const zmodelFile = input.zmodelFile ?? "schema.zmodel";
  const diagnostics: Diagnostic[] = [];
  if (catalog || zmodelText) {
    diagnostics.push(
      ...validateReadCacheKeyContracts(graph, catalog, {
        catalogPiiOnly: true,
        ...(zmodelText !== undefined ? { zmodelSource: zmodelText } : {}),
      }),
    );
  }

  // 1. SC4045 closure check
  const moduleEnablesTagClosure = graph.modules.some((mod) => {
    const rcg = mod.fabric?.verify?.requireCacheGovernance;
    return rcg === true || (typeof rcg === "object" && rcg.requireTagClosure !== false);
  });
  if (options?.cacheGovernance?.requireTagClosure === true || moduleEnablesTagClosure) {
    const readTags = new Set<string>(options?.cacheGovernance?.allowedTags ?? []);
    for (const profileSpec of Object.values(options?.cacheGovernance?.profiles ?? {})) {
      for (const t of profileSpec.tags ?? []) {
        if (t.trim().length > 0) readTags.add(t);
      }
    }
    const catalogTableNames = new Set<string>();
    for (const model of catalog?.models ?? []) {
      if (model.ignored) continue;
      catalogTableNames.add(model.table);
      catalogTableNames.add(`${model.schema}.${model.table}`);
      catalogTableNames.add(model.name);
      catalogTableNames.add(model.name.toLowerCase());
    }
    for (const mod of graph.modules) {
      const modAspects = mod.aspects ?? [];
      for (const ctrl of mod.controllers) {
        for (const route of ctrl.routes) {
          for (const t of route.tags ?? []) {
            if (t.trim().length > 0) readTags.add(t);
          }
          for (const asp of [...modAspects, ...(route.aspects ?? [])]) {
            if (READ_CACHE_ASPECT_NAMES.has(asp.name)) {
              for (const t of readStaticTags(readAspectConfigRecord(asp))) {
                if (t.trim().length > 0) readTags.add(t);
              }
            }
          }
        }
      }
    }

    const tagDeps = options?.cacheGovernance?.tagDependencies;
    if (tagDeps !== undefined) {
      for (const [parentTag, dependents] of Object.entries(tagDeps)) {
        const trimmedParent = parentTag.trim();
        const nonEmptyChildren = dependents.map((d) => d.trim()).filter((d) => d.length > 0);
        if (
          trimmedParent.length > 0
          && nonEmptyChildren.length === 0
          && !tagMatchesKnownReadTags(trimmedParent, readTags, catalogTableNames)
        ) {
          pushDiag(
            diagnostics,
            "cache-tag-dependency-cycle",
            "SC4057",
            `cacheGovernance.tagDependencies declares orphan parent tag "${trimmedParent}" with no dependent tags and no matching read tag, allowedTags entry, or catalog table/model.`,
            `Bind "${trimmedParent}" to valid read cache tags, add it to cacheGovernance.allowedTags, or remove the empty entry.`,
            "supacloud.config.ts",
          );
        }
        for (const child of nonEmptyChildren) {
          const isIntermediateParent = Object.hasOwn(tagDeps, child) && (tagDeps[child]?.length ?? 0) > 0;
          if (!isIntermediateParent && !tagMatchesKnownReadTags(child, readTags, catalogTableNames)) {
            pushDiag(
              diagnostics,
              "cache-tag-dependency-cycle",
              "SC4057",
              `cacheGovernance.tagDependencies[${JSON.stringify(parentTag)}] references orphan dependent tag "${child}", which matches no declared read tag, allowedTags entry, or catalog table/model.`,
              `Attach "${child}" to a read route / readCacheAspect, register it in cacheGovernance.allowedTags, or fix the typo.`,
              "supacloud.config.ts",
            );
          }
        }
        if (trimmedParent.length > 0 && nonEmptyChildren.length > 0) {
          readTags.add(trimmedParent);
        }
      }
    }

    const checkInvTag = (tag: string, ownerLabel: string, file: string, line?: number): void => {
      if (tag.trim().length === 0 || tag.includes("*") || CACHE_TAG_CONTROL_RE.test(tag)) return;
      if (!tagMatchesKnownReadTags(tag, readTags, catalogTableNames)) {
        pushDiag(
          diagnostics,
          "cache-tag-mismatch",
          "SC4045",
          `${ownerLabel} invalidates cache tag "${tag}", which matches no declared read tag, allowedTags entry, or catalog table/model.`,
          `Fix the tag typo, add "${tag}" to the corresponding read route tags / readCacheAspect, or register it in cacheGovernance.allowedTags.`,
          file,
          line,
        );
      }
    };

    for (const mod of graph.modules) {
      const modAspects = mod.aspects ?? [];
      for (const ctrl of mod.controllers) {
        for (const route of ctrl.routes) {
          const fullPath = joinRoutePaths(ctrl.path, route.path);
          for (const t of route.invalidateTags ?? []) {
            checkInvTag(t, `route ${route.method} ${fullPath}`, ctrl.file);
          }
          for (const asp of [...modAspects, ...(route.aspects ?? [])]) {
            if (CACHE_INVALIDATION_ASPECT_NAMES.has(asp.name)) {
              for (const t of readStaticTags(readAspectConfigRecord(asp))) {
                checkInvTag(t, `route ${route.method} ${fullPath} (${asp.name})`, asp.file ?? ctrl.file);
              }
            }
          }
        }
      }
      for (const cmd of mod.commands) {
        const cmdFile = cmd.file ?? mod.file;
        for (const asp of [...modAspects, ...(cmd.aspects ?? [])]) {
          if (CACHE_INVALIDATION_ASPECT_NAMES.has(asp.name)) {
            for (const t of readStaticTags(readAspectConfigRecord(asp))) {
              checkInvTag(t, `command "${cmd.name}" (${asp.name})`, asp.file ?? cmdFile, mod.line);
            }
          }
        }
      }
      for (const job of mod.jobs ?? []) {
        const jobFile = job.file ?? mod.file;
        for (const asp of [...modAspects, ...(job.aspects ?? [])]) {
          if (CACHE_INVALIDATION_ASPECT_NAMES.has(asp.name)) {
            for (const t of readStaticTags(readAspectConfigRecord(asp))) {
              checkInvTag(t, `job "${job.name}" (${asp.name})`, asp.file ?? jobFile, job.line ?? mod.line);
            }
          }
        }
      }
    }
  }

  // 2. SC4048 queue topology & SC4049 outbox payload schema compatibility
  const outboxModels = tryEmitOutboxModels(zmodelText);
  const outboxByQueue = new Map<string, OutboxModelSpec>();
  for (const spec of outboxModels) outboxByQueue.set(spec.queueName, spec);

  const queueResourceNames = new Set(
    (graph.resources ?? []).filter((r) => r.kind === "queue").map((r) => r.name),
  );
  const externalQueues = new Set(options?.queueGovernance?.externalQueues ?? []);
  const publishedQueues = new Set<string>(outboxByQueue.keys());
  const consumedQueues = new Set<string>();

  for (const mod of graph.modules) {
    for (const cmd of mod.commands) {
      for (const use of cmd.uses ?? []) {
        if (queueResourceNames.has(use.resource) && use.operations.includes("publish")) {
          publishedQueues.add(use.resource);
        }
      }
    }
    for (const job of mod.jobs ?? []) {
      if (job.queue) {
        consumedQueues.add(job.queue);
      }
      for (const use of job.uses ?? []) {
        if (!queueResourceNames.has(use.resource)) continue;
        if (use.operations.includes("publish")) publishedQueues.add(use.resource);
        if (use.operations.includes("consume")) consumedQueues.add(use.resource);
      }
    }
  }

  const hasKnownQueueTopology = outboxByQueue.size > 0 || queueResourceNames.size > 0 || externalQueues.size > 0;
  if (hasKnownQueueTopology) {
    for (const mod of graph.modules) {
      for (const job of mod.jobs ?? []) {
        if (
          job.queue
          && !outboxByQueue.has(job.queue)
          && !queueResourceNames.has(job.queue)
          && !externalQueues.has(job.queue)
        ) {
          pushDiag(
            diagnostics,
            "queue-topology-mismatch",
            "SC4048",
            `job "${job.name}" subscribes to unknown queue "${job.queue}" (not found in ZModel @@outbox, @InfraResource(kind: "queue"), or queueGovernance.externalQueues).`,
            `Fix the queue name typo, add @@outbox(queue: "${job.queue}") in ${zmodelFile}, or declare @InfraResource({ name: "${job.queue}", kind: "queue" }).`,
            job.file ?? mod.file,
            job.line ?? mod.line,
          );
        }
      }
    }
  }

  const moduleEnablesQueueClosure = graph.modules.some((mod) => {
    const rqg = mod.fabric?.verify?.requireQueueGovernance;
    return rqg === true || (typeof rqg === "object" && rqg.requireProducerConsumerClosure !== false);
  });
  const requireOutboxConsumers =
    options?.queueGovernance?.requireOutboxConsumers === true
    || options?.queueGovernance?.requireTopologyClosure === true
    || moduleEnablesQueueClosure;
  const requireTopologyClosure =
    options?.queueGovernance?.requireTopologyClosure === true
    || moduleEnablesQueueClosure;

  if (requireOutboxConsumers) {
    for (const queueName of publishedQueues) {
      if (externalQueues.has(queueName) || consumedQueues.has(queueName)) continue;
      pushDiag(
        diagnostics,
        "queue-topology-mismatch",
        "SC4048",
        `Queue "${queueName}" has a producer (@@outbox or publish) but no consuming @Job.`,
        `Bind a @Job({ queue: "${queueName}", idempotency: "required", timeoutSec: ... }) consumer or list "${queueName}" in queueGovernance.externalQueues.`,
        outboxByQueue.has(queueName) ? zmodelFile : undefined,
      );
    }
  }

  if (requireTopologyClosure) {
    for (const queueName of consumedQueues) {
      if (externalQueues.has(queueName) || publishedQueues.has(queueName)) continue;
      pushDiag(
        diagnostics,
        "queue-topology-mismatch",
        "SC4048",
        `Queue "${queueName}" is consumed by a @Job but has no ZModel @@outbox or publish producer.`,
        `Declare a producer for "${queueName}" or list it in queueGovernance.externalQueues.`,
      );
    }
  }

  // 3. SC4049 outbox payload schema check
  if (outboxByQueue.size > 0 && catalog) {
    const modelByName = new Map(catalog.models.map((m) => [m.name, m]));
    for (const mod of graph.modules) {
      for (const job of mod.jobs ?? []) {
        const jobQueues = new Set<string>();
        if (job.queue) jobQueues.add(job.queue);
        for (const use of job.uses ?? []) {
          if (queueResourceNames.has(use.resource) && use.operations.includes("consume")) {
            jobQueues.add(use.resource);
          }
        }
        if (jobQueues.size === 0 || job.schemaKinds?.input === "opaque") continue;
        const inputSchema = resolveJobSchemaRecord(graph, job);
        if (!inputSchema) continue;
        const topProps = inputSchema["properties"];
        if (!isPlainRecord(topProps) || !("data" in topProps)) continue;
        const dataSchema = topProps["data"];

        for (const qName of jobQueues) {
          const outboxSpec = outboxByQueue.get(qName);
          if (!outboxSpec) continue;
          const catModel = modelByName.get(outboxSpec.modelName);
          if (!catModel) continue;
          const columnFieldMap = new Map(
            catModel.fields
              .filter((f) => !f.ignored && f.kind !== "relation")
              .map((f) => [f.column, f] as const),
          );
          const piiCols = new Set(outboxSpec.piiColumns);
          const jobFile = job.file ?? mod.file;
          const jobLine = job.line ?? mod.line;

          if (!isPlainRecord(dataSchema) || !jsonSchemaAcceptsType(dataSchema, "object")) {
            pushDiag(
              diagnostics,
              "outbox-job-schema-mismatch",
              "SC4049",
              `job "${job.name}" consuming outbox queue "${qName}" must type CloudEvents "data" as an object schema.`,
              `Use an object schema for "data" matching table "${outboxSpec.schema}.${outboxSpec.table}".`,
              jobFile,
              jobLine,
            );
            continue;
          }
          const dataProps = dataSchema["properties"];
          if (!isPlainRecord(dataProps)) continue;
          for (const [colName, colSchema] of Object.entries(dataProps)) {
            const field = columnFieldMap.get(colName);
            if (!field) {
              pushDiag(
                diagnostics,
                "outbox-job-schema-mismatch",
                "SC4049",
                `job "${job.name}" input.data.${colName} does not exist on outbox model "${outboxSpec.modelName}" (queue "${qName}").`,
                `Use one of the columns emitted by ${outboxSpec.schema}.${outboxSpec.table}: [${[...columnFieldMap.keys()].sort().join(", ")}].`,
                jobFile,
                jobLine,
              );
              continue;
            }
            if (piiCols.has(colName)) {
              if (!jsonSchemaAcceptsType(colSchema, "string")) {
                pushDiag(
                  diagnostics,
                  "outbox-job-schema-mismatch",
                  "SC4049",
                  `job "${job.name}" expects input.data.${colName} to be "${jsonSchemaTypeLabel(colSchema)}", but @pii redacts "${colName}" to "[REDACTED]" (string) in outbox queue "${qName}".`,
                  `Change input.data.${colName} to accept literal "[REDACTED]" / string (or nullable string).`,
                  jobFile,
                  jobLine,
                );
              }
              continue;
            }
            const expectedType: "string" | "number" | "boolean" | "object" =
              field.typeName === "Int" || field.typeName === "Float" || field.typeName === "Decimal"
                ? "number"
                : field.typeName === "Boolean"
                  ? "boolean"
                  : field.typeName === "Json"
                    ? "object"
                    : "string";
            if (!field.array && !jsonSchemaAcceptsType(colSchema, expectedType)) {
              pushDiag(
                diagnostics,
                "outbox-job-schema-mismatch",
                "SC4049",
                `job "${job.name}" input.data.${colName} has schema type "${jsonSchemaTypeLabel(colSchema)}", incompatible with outbox column "${colName}" (${field.typeName}).`,
                `Align input.data.${colName} with generated/events.schema.ts (${expectedType}).`,
                jobFile,
                jobLine,
              );
            }
          }
        }
      }
    }
  }

  return diagnostics;
}

/**
 * Generates zero-eval, type-safe `generated/storage-buckets.ts` containing frozen bucket specs,
 * compiled `storage.objects` RLS SQL, path traversal guards, and upload limit validators.
 */
export function renderStorageBucketsModule(specs: readonly StorageBucketContractSpec[]): string {
  const emitted = emitStorageBucketRls(specs, { emitBucketSeeds: true });
  const seedSql = emitted.ddlArtifacts
    .filter((a) => a.kind === "storage_bucket_seed")
    .map((a) => a.sql.trim())
    .filter(Boolean);
  const combinedSql = [...seedSql, emitted.policies.sql.trim()].filter(Boolean).join("\n\n");

  const bucketIds = specs.map((s) => JSON.stringify(s.id));
  const entries = specs.map((spec) => {
    const effectivePattern = spec.pathPattern ?? spec.rls?.pathPattern ?? "*";
    const meta = {
      id: spec.id,
      public: spec.public === true,
      pathPattern: effectivePattern,
      ...(spec.fileSizeLimit !== undefined ? { fileSizeLimit: spec.fileSizeLimit } : {}),
      ...(spec.allowedMimeTypes !== undefined ? { allowedMimeTypes: [...spec.allowedMimeTypes] } : {}),
    };
    return `  ${JSON.stringify(spec.id)}: Object.freeze(${JSON.stringify(meta)}),`;
  });

  return [
    "// GENERATED BY @supacloud/compiler — DO NOT EDIT MANUALLY",
    "",
    `export type StorageBucketId = ${bucketIds.length > 0 ? bucketIds.join(" | ") : "never"};`,
    "",
    "export interface StorageBucketPolicyMeta {",
    "  readonly id: StorageBucketId;",
    "  readonly public: boolean;",
    "  readonly pathPattern: string;",
    "  readonly fileSizeLimit?: number;",
    "  readonly allowedMimeTypes?: readonly string[];",
    "}",
    "",
    "export interface StoragePathContext {",
    "  readonly tenantId?: string;",
    "  readonly userId?: string;",
    "}",
    "",
    "export const GENERATED_STORAGE_BUCKETS: Readonly<Record<StorageBucketId, StorageBucketPolicyMeta>> = Object.freeze({",
    ...entries,
    "});",
    "",
    `export const STORAGE_BUCKET_RLS_SQL = ${JSON.stringify(combinedSql ? `${combinedSql}\n` : "")};`,
    "",
    "function sanitizeRelativeObjectPath(raw: string): string {",
    '  const normalized = raw.trim().replace(/\\\\/g, "/");',
    '  if (!normalized || normalized.startsWith("/") || normalized.includes("\\0")) {',
    '    throw new Error("Invalid relative storage object path.");',
    "  }",
    '  const segments = normalized.split("/");',
    '  if (segments.some((s) => !s || s === "." || s === "..")) {',
    '    throw new Error("Storage object path must not contain empty or traversal segments.");',
    "  }",
    '  return segments.join("/");',
    "}",
    "",
    "/** Builds a tenant/user-scoped Storage object key honoring the bucket's declared pathPattern. */",
    "export function buildBucketObjectPath(",
    "  bucketId: StorageBucketId,",
    "  context: StoragePathContext,",
    "  relativePath: string,",
    "): string {",
    "  const spec = GENERATED_STORAGE_BUCKETS[bucketId];",
    '  if (!spec) throw new Error(`Unknown storage bucket "${String(bucketId)}".`);',
    "  const cleanTail = sanitizeRelativeObjectPath(relativePath);",
    '  const pattern = spec.pathPattern.trim().replace(/^\\/+/, "");',
    '  if (!pattern || pattern === "*" || pattern === "**") return cleanTail;',
    '  const prefixParts: string[] = [];',
    '  for (const seg of pattern.split("/")) {',
    '    if (!seg || seg === "*" || seg === "**") break;',
    '    if (seg === "{auth.tenantId}") {',
    '      const tenantId = context.tenantId?.trim();',
    '      if (!tenantId || tenantId.includes("/") || tenantId.includes("..")) {',
    '        throw new Error(`Bucket "${bucketId}" requires a valid tenantId.`);',
    "      }",
    "      prefixParts.push(tenantId);",
    '    } else if (seg === "{auth.id}" || seg === "{auth.uid}" || seg === "{auth.sub}") {',
    '      const userId = context.userId?.trim();',
    '      if (!userId || userId.includes("/") || userId.includes("..")) {',
    '        throw new Error(`Bucket "${bucketId}" requires a valid userId.`);',
    "      }",
    "      prefixParts.push(userId);",
    "    } else {",
    "      prefixParts.push(seg);",
    "    }",
    "  }",
    '  return prefixParts.length > 0 ? `${prefixParts.join("/")}/${cleanTail}` : cleanTail;',
    "}",
    "",
    "/** Validates upload size and MIME type against the bucket's compile-time policy contract. */",
    "export function assertBucketUploadAllowed(",
    "  bucketId: StorageBucketId,",
    "  input: { readonly mimeType: string; readonly sizeBytes: number },",
    "): void {",
    "  const spec = GENERATED_STORAGE_BUCKETS[bucketId];",
    '  if (!spec) throw new Error(`Unknown storage bucket "${String(bucketId)}".`);',
    "  if (spec.fileSizeLimit !== undefined && input.sizeBytes > spec.fileSizeLimit) {",
    '    throw new RangeError(`Upload exceeds bucket "${bucketId}" fileSizeLimit (${spec.fileSizeLimit} bytes).`);',
    "  }",
    "  if (spec.allowedMimeTypes && spec.allowedMimeTypes.length > 0) {",
    "    const mime = input.mimeType.trim().toLowerCase();",
    "    const matched = spec.allowedMimeTypes.some((allowed) => {",
    '      const norm = allowed.trim().toLowerCase();',
    '      return norm.endsWith("/*") ? mime.startsWith(norm.slice(0, -1)) : mime === norm;',
    "    });",
    "    if (!matched) {",
    '      throw new TypeError(`MIME type "${input.mimeType}" is not allowed in bucket "${bucketId}".`);',
    "    }",
    "  }",
    "}",
    "",
  ].join("\n");
}

/**
 * Generates zero-eval `generated/image-presets.ts` enforcing `maxWidth`/`maxHeight` ceilings
 * and locked `watermark.required: true` policies for Rust `image-gateway` render URLs.
 */
export function renderImagePresetsModule(presets: readonly ImagePresetSpec[]): string {
  const names = presets.map((p) => JSON.stringify(p.name));
  const entries = presets.map(
    (p) => `  ${JSON.stringify(p.name)}: Object.freeze(${JSON.stringify(p)}),`,
  );

  return [
    "// GENERATED BY @supacloud/compiler — DO NOT EDIT MANUALLY",
    "",
    `export type ImagePresetName = ${names.length > 0 ? names.join(" | ") : "never"};`,
    "",
    "export interface ImagePresetWatermarkContract {",
    "  readonly text: string;",
    "  readonly position?: string;",
    "  readonly opacity?: number;",
    "  readonly required?: boolean;",
    "}",
    "",
    "export interface ImagePresetContract {",
    "  readonly name: ImagePresetName;",
    "  readonly width?: number;",
    "  readonly height?: number;",
    "  readonly maxWidth?: number;",
    "  readonly maxHeight?: number;",
    '  readonly resize?: "cover" | "contain" | "fill" | "embed";',
    '  readonly format?: "origin" | "webp" | "avif" | "jpeg" | "jpg" | "png" | "gif";',
    "  readonly quality?: number;",
    "  readonly noUpscale?: boolean;",
    '  readonly access?: "authenticated" | "public";',
    "  readonly watermark?: ImagePresetWatermarkContract;",
    "}",
    "",
    "export interface ImagePresetOverrides {",
    "  readonly width?: number;",
    "  readonly height?: number;",
    "  readonly quality?: number;",
    '  readonly format?: "origin" | "webp" | "avif" | "jpeg" | "jpg" | "png" | "gif";',
    "  readonly watermarkText?: string;",
    "}",
    "",
    "export const GENERATED_IMAGE_PRESETS: Readonly<Record<ImagePresetName, ImagePresetContract>> = Object.freeze({",
    ...entries,
    "});",
    "",
    "/** Builds bounded query params for `image-gateway` while enforcing preset ceilings and required watermarks. */",
    "export function buildPresetImageQuery(",
    "  presetName: ImagePresetName,",
    "  overrides: ImagePresetOverrides = {},",
    "): URLSearchParams {",
    "  const preset = GENERATED_IMAGE_PRESETS[presetName];",
    '  if (!preset) throw new Error(`Unknown image preset "${String(presetName)}".`);',
    "  const width = overrides.width ?? preset.width;",
    "  const height = overrides.height ?? preset.height;",
    "  if (width !== undefined && preset.maxWidth !== undefined && width > preset.maxWidth) {",
    '    throw new RangeError(`Image width ${width} exceeds preset "${presetName}" maxWidth ${preset.maxWidth}.`);',
    "  }",
    "  if (height !== undefined && preset.maxHeight !== undefined && height > preset.maxHeight) {",
    '    throw new RangeError(`Image height ${height} exceeds preset "${presetName}" maxHeight ${preset.maxHeight}.`);',
    "  }",
    "  const params = new URLSearchParams();",
    '  if (width !== undefined) params.set("width", String(width));',
    '  if (height !== undefined) params.set("height", String(height));',
    '  if (preset.maxWidth !== undefined) params.set("maxWidth", String(preset.maxWidth));',
    '  if (preset.resize !== undefined) params.set("resize", preset.resize);',
    '  const quality = overrides.quality ?? preset.quality;',
    '  if (quality !== undefined) params.set("quality", String(quality));',
    '  const format = overrides.format ?? preset.format;',
    '  if (format !== undefined) params.set("format", format);',
    '  if (preset.noUpscale !== undefined) params.set("noUpscale", preset.noUpscale ? "true" : "false");',
    "  if (preset.watermark) {",
    "    const wmText = preset.watermark.required ? preset.watermark.text : (overrides.watermarkText ?? preset.watermark.text);",
    '    params.set("watermarkText", wmText);',
    '    if (preset.watermark.position !== undefined) params.set("watermarkPosition", preset.watermark.position);',
    '    if (preset.watermark.opacity !== undefined) params.set("watermarkOpacity", String(preset.watermark.opacity));',
    "  } else if (overrides.watermarkText) {",
    '    params.set("watermarkText", overrides.watermarkText);',
    "  }",
    "  return params;",
    "}",
    "",
    "/** Builds a canonical Rust `image-gateway` render URL without proxying bytes through Bun. */",
    "export function buildPresetImageRenderUrl(input: {",
    "  readonly baseUrl: string;",
    "  readonly projectRef: string;",
    "  readonly bucket: string;",
    "  readonly objectPath: string;",
    "  readonly preset: ImagePresetName;",
    "  readonly overrides?: ImagePresetOverrides;",
    "}): string {",
    "  const spec = GENERATED_IMAGE_PRESETS[input.preset];",
    '  if (!spec) throw new Error(`Unknown image preset "${String(input.preset)}".`);',
    '  const access = spec.access ?? "authenticated";',
    '  const cleanPath = input.objectPath.replace(/^\\/+/, "").split("/").filter(Boolean).map(encodeURIComponent).join("/");',
    '  if (!cleanPath || cleanPath.includes("..")) throw new Error("Invalid storage object path.");',
    "  const qs = buildPresetImageQuery(input.preset, input.overrides).toString();",
    '  const base = input.baseUrl.replace(/\\/+$/, "");',
    '  const path = `${base}/api/v1/projects/${encodeURIComponent(input.projectRef)}/storage/${access}/render/image/${encodeURIComponent(input.bucket)}/${cleanPath}`;',
    "  return qs ? `${path}?${qs}` : path;",
    "}",
    "",
  ].join("\n");
}

function validateCacheProfileSpecFields(
  ownerLabel: string,
  spec: Record<string, unknown>,
  file: string,
  diagnostics: Diagnostic[],
  skipLegacyTtlAndSwr = false,
): void {
  if (!skipLegacyTtlAndSwr) {
    const ttl = spec["ttlSeconds"];
    if (ttl !== undefined && (typeof ttl !== "number" || !Number.isFinite(ttl) || ttl <= 0)) {
      pushDiag(
        diagnostics,
        "invalid-cache-profile",
        "SC4056",
        `${ownerLabel} declares invalid ttlSeconds (${String(ttl)}).`,
        "Set ttlSeconds to a finite positive number (e.g. 60).",
        file,
      );
    }
    const swr = spec["staleWhileRevalidateSeconds"];
    if (swr !== undefined && (typeof swr !== "number" || !Number.isFinite(swr) || swr < 0)) {
      pushDiag(
        diagnostics,
        "invalid-cache-profile",
        "SC4056",
        `${ownerLabel} declares invalid staleWhileRevalidateSeconds (${String(swr)}).`,
        "Set staleWhileRevalidateSeconds to a non-negative finite number.",
        file,
      );
    }
    const varyBy = spec["varyBy"];
    if (varyBy !== undefined && (typeof varyBy !== "string" || !VALID_CACHE_VARY_BY.has(varyBy))) {
      pushDiag(
        diagnostics,
        "invalid-cache-profile",
        "SC4056",
        `${ownerLabel} declares invalid varyBy (${JSON.stringify(varyBy)}).`,
        'Use varyBy: "tenant" | "principal" | "public".',
        file,
      );
    }
    for (const tag of readStaticTags(spec)) {
      validateCacheTagToken(tag, ownerLabel, file, undefined, diagnostics);
    }
  }
  const sliding = spec["slidingExpirationSeconds"];
  if (sliding !== undefined && (typeof sliding !== "number" || !Number.isFinite(sliding) || sliding <= 0)) {
    pushDiag(
      diagnostics,
      "invalid-cache-profile",
      "SC4056",
      `${ownerLabel} declares invalid slidingExpirationSeconds (${String(sliding)}).`,
      "Set slidingExpirationSeconds to a finite positive number (e.g. 30).",
      file,
    );
  }
  const lockTimeout = spec["acquireLockTimeoutMs"];
  if (lockTimeout !== undefined && (typeof lockTimeout !== "number" || !Number.isFinite(lockTimeout) || lockTimeout < 0)) {
    pushDiag(
      diagnostics,
      "invalid-cache-profile",
      "SC4056",
      `${ownerLabel} declares invalid acquireLockTimeoutMs (${String(lockTimeout)}).`,
      "Set acquireLockTimeoutMs to a non-negative finite millisecond budget.",
      file,
    );
  }
  const onLockTimeout = spec["onLockTimeout"];
  if (
    onLockTimeout !== undefined
    && (typeof onLockTimeout !== "string" || !VALID_CACHE_LOCK_TIMEOUT_MODES.has(onLockTimeout))
  ) {
    pushDiag(
      diagnostics,
      "invalid-cache-profile",
      "SC4056",
      `${ownerLabel} declares invalid onLockTimeout (${JSON.stringify(onLockTimeout)}).`,
      'Use onLockTimeout: "throw" | "bypass" | "serve-stale".',
      file,
    );
  }
}

export function validateCacheGovernanceConfig(raw: unknown): void {
  if (!isPlainRecord(raw)) {
    throw new Error("cacheGovernance must be a plain object.");
  }
  const profiles = raw["profiles"];
  if (profiles !== undefined) {
    if (!isPlainRecord(profiles)) {
      throw new Error("cacheGovernance.profiles must be a record mapping profile names to CacheProfileContractSpec.");
    }
    for (const [name, spec] of Object.entries(profiles)) {
      if (!CACHE_PROFILE_NAME_RE.test(name)) {
        throw new Error(`Invalid cacheGovernance.profiles key ${JSON.stringify(name)}.`);
      }
      if (!isPlainRecord(spec)) {
        throw new Error(`cacheGovernance.profiles[${JSON.stringify(name)}] must be an object.`);
      }
    }
  }
  const tagDependencies = raw["tagDependencies"];
  if (tagDependencies !== undefined) {
    if (!isPlainRecord(tagDependencies)) {
      throw new Error("cacheGovernance.tagDependencies must be a plain object mapping parent tags to string[] dependent tags.");
    }
    for (const [parentTag, children] of Object.entries(tagDependencies)) {
      if (parentTag.trim().length === 0 || CACHE_TAG_CONTROL_RE.test(parentTag) || parentTag.includes("*")) {
        throw new Error(`Invalid parent cache tag ${JSON.stringify(parentTag)} in cacheGovernance.tagDependencies.`);
      }
      if (!Array.isArray(children) || !children.every((c) => typeof c === "string" && c.trim().length > 0 && !CACHE_TAG_CONTROL_RE.test(c) && !c.includes("*"))) {
        throw new Error(`cacheGovernance.tagDependencies[${JSON.stringify(parentTag)}] must be an array of valid non-wildcard tag strings.`);
      }
    }
  }
}

function mergeProfileIntoAspectRef(
  asp: AspectRefNode,
  profiles: Readonly<Record<string, CacheProfileContractSpec>> | undefined,
  tagDependencies: Readonly<Record<string, readonly string[]>> | undefined,
): AspectRefNode {
  let next = asp;
  if (profiles && READ_CACHE_ASPECT_NAMES.has(next.name)) {
    const cfg = readAspectConfigRecord(next);
    const rawProfile = cfg?.["profile"];
    if (typeof rawProfile === "string") {
      const profileName = rawProfile.trim();
      if (Object.hasOwn(profiles, profileName)) {
        const profileSpec = profiles[profileName];
        if (profileSpec) {
          const mergedRecord: Record<string, StaticAspectJsonValue> = {};
          for (const [k, v] of Object.entries(profileSpec)) {
            if (v !== undefined) {
              mergedRecord[k] = Array.isArray(v) ? [...v] : (v as StaticAspectJsonValue);
            }
          }
          for (const [k, v] of Object.entries(cfg ?? {})) {
            if (v !== undefined) {
              mergedRecord[k] = v as StaticAspectJsonValue;
            }
          }
          const nextArgs: StaticAspectJsonValue[] = [mergedRecord, ...(next.factoryArgs?.slice(1) ?? [])];
          next = {
            ...next,
            factoryArgs: nextArgs,
            expression: `${next.name}(${JSON.stringify(mergedRecord)})`,
          };
        }
      }
    }
  }
  if (tagDependencies && Object.keys(tagDependencies).length > 0 && CACHE_INVALIDATION_ASPECT_NAMES.has(next.name)) {
    const cfg = readAspectConfigRecord(next);
    const staticTags = readStaticTags(cfg);
    if (cfg && staticTags.length > 0) {
      const expanded = expandCompileTimeCacheTags(staticTags, tagDependencies);
      if (expanded.length !== staticTags.length || expanded.some((t, idx) => t !== staticTags[idx])) {
        const mergedRecord: Record<string, StaticAspectJsonValue> = {};
        for (const [k, v] of Object.entries(cfg)) {
          if (v !== undefined) {
            mergedRecord[k] = v as StaticAspectJsonValue;
          }
        }
        mergedRecord["tags"] = expanded;
        const nextArgs: StaticAspectJsonValue[] = [mergedRecord, ...(next.factoryArgs?.slice(1) ?? [])];
        next = {
          ...next,
          factoryArgs: nextArgs,
          expression: `${next.name}(${JSON.stringify(mergedRecord)})`,
        };
      }
    }
  }
  return next;
}

/**
 * Statically folds `cacheGovernance.profiles[profile]` defaults and transitively
 * expands `cacheGovernance.tagDependencies` across `route.invalidateTags` and
 * `cacheInvalidationAspect({ tags })` before AOT codegen.
 */
export function applyCompileTimeCacheProfiles(
  graph: ApplicationGraph,
  profiles: Readonly<Record<string, CacheProfileContractSpec>> | undefined,
  tagDependencies?: Readonly<Record<string, readonly string[]>>,
): ApplicationGraph {
  const hasProfiles = Boolean(profiles && Object.keys(profiles).length > 0);
  const hasTagDeps = Boolean(tagDependencies && Object.keys(tagDependencies).length > 0);
  if (!hasProfiles && !hasTagDeps) return graph;
  const transformAspects = (aspects: readonly AspectRefNode[] | undefined) =>
    aspects ? aspects.map((a) => mergeProfileIntoAspectRef(a, profiles, tagDependencies)) : undefined;
  return {
    ...graph,
    modules: graph.modules.map((mod) => ({
      ...mod,
      ...(mod.aspects ? { aspects: transformAspects(mod.aspects)! } : {}),
      controllers: mod.controllers.map((ctrl) => ({
        ...ctrl,
        ...(ctrl.aspects ? { aspects: transformAspects(ctrl.aspects)! } : {}),
        routes: ctrl.routes.map((route) => ({
          ...route,
          ...(hasTagDeps && route.invalidateTags && route.invalidateTags.length > 0
            ? { invalidateTags: expandCompileTimeCacheTags(route.invalidateTags, tagDependencies) }
            : {}),
          ...(route.aspects ? { aspects: transformAspects(route.aspects)! } : {}),
        })),
      })),
      commands: mod.commands.map((cmd) => ({
        ...cmd,
        ...(cmd.aspects ? { aspects: transformAspects(cmd.aspects)! } : {}),
      })),
      ...(mod.jobs
        ? {
            jobs: mod.jobs.map((job) => ({
              ...job,
              ...(job.aspects ? { aspects: transformAspects(job.aspects)! } : {}),
            })),
          }
        : {}),
    })),
  };
}
