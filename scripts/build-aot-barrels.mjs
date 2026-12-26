import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";

/**
 * Builds canonical single-source `.aot.ts` bundles and thin subpath re-export barrels
 * for multi-entrypoint packages under Bun 1.5+.
 *
 * Bun 1.5 `Bun.build({ dts: true })` duplicates top-level `type` / `interface` declarations
 * when multiple subpaths are bundled separately (or even with `--splitting`), which causes
 * `TS2300: Duplicate identifier` when a downstream app imports multiple subpaths under
 * `conditions: ["aot"]`. Emitting one canonical `.aot.ts` per dependency boundary and thin
 * subpath re-export barrels eliminates duplicate declarations while preserving 100% of TS types.
 */

function parseArgs(argv) {
  let outdir = "dist";
  let tsconfig = "tsconfig.json";
  const externals = [];
  const groups = [];
  const standalones = [];
  const excludes = new Map();
  const excludeModules = new Map();
  const overlays = new Map();

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => {
      const value = argv[++i];
      if (!value) throw new Error(`Missing value for ${arg}`);
      return value;
    };
    if (arg === "--outdir") {
      outdir = next();
    } else if (arg === "--tsconfig") {
      tsconfig = next();
    } else if (arg === "--external") {
      externals.push(next());
    } else if (arg === "--group") {
      // Format: <canonicalName>:<outName>=<srcPath>[,<outName>=<srcPath>...]
      const raw = next();
      const colonIdx = raw.indexOf(":");
      if (colonIdx <= 0) throw new Error(`Invalid --group value: ${raw}`);
      const canonicalName = raw.slice(0, colonIdx);
      const entries = raw.slice(colonIdx + 1).split(",").map((pair) => {
        const eqIdx = pair.indexOf("=");
        if (eqIdx <= 0) throw new Error(`Invalid --group entry: ${pair}`);
        return { outName: pair.slice(0, eqIdx).trim(), src: pair.slice(eqIdx + 1).trim() };
      });
      groups.push({ canonicalName, entries });
    } else if (arg === "--standalone") {
      // Format: <outName>=<srcPath>
      const raw = next();
      const eqIdx = raw.indexOf("=");
      if (eqIdx <= 0) throw new Error(`Invalid --standalone value: ${raw}`);
      standalones.push({ outName: raw.slice(0, eqIdx).trim(), src: raw.slice(eqIdx + 1).trim() });
    } else if (arg === "--exclude") {
      // Format: <canonicalName>:<sym1>,<sym2>,...
      const raw = next();
      const colonIdx = raw.indexOf(":");
      if (colonIdx <= 0) throw new Error(`Invalid --exclude value: ${raw}`);
      const canonicalName = raw.slice(0, colonIdx);
      const set = excludes.get(canonicalName) ?? new Set();
      for (const name of raw.slice(colonIdx + 1).split(",").map((s) => s.trim()).filter(Boolean)) {
        set.add(name);
      }
      excludes.set(canonicalName, set);
    } else if (arg === "--exclude-module") {
      // Format: <canonicalName>:<specifier>
      const raw = next();
      const colonIdx = raw.indexOf(":");
      if (colonIdx <= 0) throw new Error(`Invalid --exclude-module value: ${raw}`);
      const canonicalName = raw.slice(0, colonIdx);
      const set = excludeModules.get(canonicalName) ?? new Set();
      set.add(raw.slice(colonIdx + 1).trim());
      excludeModules.set(canonicalName, set);
    } else if (arg === "--overlay") {
      // Format: <outName>:<fromCanonical>
      const raw = next();
      const colonIdx = raw.indexOf(":");
      if (colonIdx <= 0) throw new Error(`Invalid --overlay value: ${raw}`);
      const outName = raw.slice(0, colonIdx).trim();
      const fromCanonical = raw.slice(colonIdx + 1).trim();
      const list = overlays.get(outName) ?? [];
      list.push(fromCanonical);
      overlays.set(outName, list);
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }

  return { outdir, tsconfig, externals, groups, standalones, excludes, excludeModules, overlays };
}

function extractExportedNames(aotSource) {
  const values = new Set();
  const types = new Set();

  const blockRegex = /^export\s+(type\s+)?\{([^}]*)\}(?:\s*from\s*["'][^"']+["'])?\s*;?/gm;
  for (const match of aotSource.matchAll(blockRegex)) {
    const isTypeBlock = Boolean(match[1]);
    for (const rawItem of match[2].split(",")) {
      const item = rawItem.trim();
      if (!item) continue;
      const isItemType = isTypeBlock || item.startsWith("type ");
      const cleaned = item.replace(/^type\s+/, "").trim();
      const asParts = cleaned.split(/\s+as\s+/);
      const exportedName = (asParts[1] ?? asParts[0]).trim();
      if (!exportedName || exportedName === "default") continue;
      if (isItemType) types.add(exportedName);
      else values.add(exportedName);
    }
  }
  for (const match of aotSource.matchAll(/^export\s+(?:async\s+)?(?:function|class|const|let|var|enum)\s+([A-Za-z_$][\w$]*)/gm)) {
    values.add(match[1]);
  }
  for (const match of aotSource.matchAll(/^export\s+(?:type|interface)\s+([A-Za-z_$][\w$]*)/gm)) {
    types.add(match[1]);
  }
  for (const valueName of values) {
    types.delete(valueName);
  }
  return { values: [...values].sort(), types: [...types].sort() };
}

function formatBuildLogs(logs) {
  return logs.map((l) => l.message || String(l)).filter(Boolean).join("\n");
}

function stripTsExt(absPath) {
  return absPath.replace(/\.(?:[cm]?ts)$/u, "");
}

function emitBarrelSource(sources) {
  const lines = [];
  for (const src of sources) {
    const specifier = `./${src.fromFile.replace(/\.ts$/u, "")}`;
    if (src.values.length > 0) {
      lines.push(`export { ${src.values.join(", ")} } from "${specifier}";`);
    }
    if (src.types.length > 0) {
      lines.push(`export type { ${src.types.join(", ")} } from "${specifier}";`);
    }
  }
  return `${lines.join("\n")}\n`;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const pkgDir = process.cwd();
  const outDir = resolve(pkgDir, opts.outdir);
  const tsconfigPath = resolve(pkgDir, opts.tsconfig);
  await mkdir(outDir, { recursive: true });

  const tmpRoot = await mkdtemp(join(outDir, ".aot-barrels-"));
  const standaloneExports = new Map();

  try {
    // 1. Build standalone entries first so overlays can reference their exact exported symbols.
    for (const entry of opts.standalones) {
      const absSrc = resolve(pkgDir, entry.src);
      const stageDir = join(tmpRoot, `standalone-${entry.outName}`);
      await mkdir(stageDir, { recursive: true });
      const build = await Bun.build({
        entrypoints: [absSrc],
        outdir: stageDir,
        target: "bun",
        dts: true,
        tsconfig: tsconfigPath,
        external: opts.externals,
        naming: `${entry.outName}.[ext]`,
        throw: false,
      });
      if (!build.success) {
        throw new Error(`AOT build failed for standalone '${entry.src}':\n${formatBuildLogs(build.logs)}`);
      }
      const aotOut = build.outputs.find((o) => o.path.endsWith(".aot.ts"));
      if (!aotOut) {
        throw new Error(
          `Expected .aot.ts output for standalone '${entry.src}', got: ${build.outputs.map((o) => o.path).join(", ")}\n${formatBuildLogs(build.logs)}`,
        );
      }
      const text = await aotOut.text();
      await writeFile(join(outDir, `${entry.outName}.aot.ts`), text, "utf8");
      standaloneExports.set(entry.outName, extractExportedNames(text));
    }

    // 2. Build each canonical group into a single deduplicated `.aot.ts` + thin subpath barrels.
    for (const group of opts.groups) {
      const groupDir = join(tmpRoot, `group-${group.canonicalName}`);
      const probeDir = join(groupDir, "probe");
      const canonStageDir = join(groupDir, "canon");
      await mkdir(probeDir, { recursive: true });
      await mkdir(canonStageDir, { recursive: true });

      const excluded = opts.excludes.get(group.canonicalName) ?? new Set();
      const excludedMods = opts.excludeModules.get(group.canonicalName) ?? new Set();
      const perEntry = new Map();
      const seenVal = new Set();
      const seenType = new Set();
      const canonLines = [];

      for (const entry of group.entries) {
        const absSrc = resolve(pkgDir, entry.src);
        const entryProbeDir = join(probeDir, entry.outName);
        await mkdir(entryProbeDir, { recursive: true });
        const probe = await Bun.build({
          entrypoints: [absSrc],
          outdir: entryProbeDir,
          target: "bun",
          dts: true,
          tsconfig: tsconfigPath,
          external: opts.externals,
          naming: `${entry.outName}.[ext]`,
          throw: false,
        });
        if (!probe.success) {
          throw new Error(`AOT export probe failed for '${entry.src}':\n${formatBuildLogs(probe.logs)}`);
        }
        const probeAot = probe.outputs.find((o) => o.path.endsWith(".aot.ts"));
        if (!probeAot) {
          throw new Error(
            `Expected .aot.ts output while probing '${entry.src}', got: ${probe.outputs.map((o) => o.path).join(", ")}\n${formatBuildLogs(probe.logs)}`,
          );
        }
        const extracted = extractExportedNames(await probeAot.text());
        perEntry.set(entry.outName, extracted);

        let importTargetNoExt = stripTsExt(absSrc);
        if (excludedMods.size > 0) {
          const rawSrc = await readFile(absSrc, "utf8");
          let filtered = rawSrc;
          let changed = false;
          for (const modSpec of excludedMods) {
            const escaped = modSpec.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
            const re = new RegExp(`^export\\s+(?:type\\s+)?(?:\\{[^}]*\\}|\\*(?:\\s+as\\s+[A-Za-z_$][\\w$]*)?)\\s+from\\s+["']${escaped}["']\\s*;?\\r?\\n?`, "gm");
            const next = filtered.replace(re, () => {
              changed = true;
              return "";
            });
            filtered = next;
          }
          if (changed) {
            const srcDir = dirname(absSrc);
            filtered = filtered.replace(
              /\bfrom\s+(["'])(\.{1,2}\/[^"']+)\1/g,
              (_m, q, rel) => `from ${q}${stripTsExt(resolve(srcDir, rel))}${q}`,
            );
            const filteredPath = join(groupDir, `${entry.outName}.filtered.ts`);
            await writeFile(filteredPath, filtered, "utf8");
            importTargetNoExt = stripTsExt(filteredPath);
          }
        }

        const newVals = extracted.values.filter((v) => !excluded.has(v) && !seenVal.has(v));
        for (const v of newVals) seenVal.add(v);
        const newTypes = extracted.types.filter((t) => !excluded.has(t) && !seenType.has(t) && !seenVal.has(t));
        for (const t of newTypes) seenType.add(t);
        if (newVals.length > 0) {
          canonLines.push(`export { ${newVals.join(", ")} } from ${JSON.stringify(importTargetNoExt)};`);
        }
        if (newTypes.length > 0) {
          canonLines.push(`export type { ${newTypes.join(", ")} } from ${JSON.stringify(importTargetNoExt)};`);
        }
      }

      const canonEntryPath = join(groupDir, `${group.canonicalName}.entry.ts`);
      await writeFile(canonEntryPath, `${canonLines.join("\n")}\n`, "utf8");

      const canonBuild = await Bun.build({
        entrypoints: [canonEntryPath],
        outdir: canonStageDir,
        target: "bun",
        dts: true,
        tsconfig: tsconfigPath,
        external: opts.externals,
        naming: `${group.canonicalName}.[ext]`,
        throw: false,
      });
      if (!canonBuild.success) {
        throw new Error(`Canonical AOT build failed for '${group.canonicalName}':\n${formatBuildLogs(canonBuild.logs)}`);
      }
      const canonAot = canonBuild.outputs.find((o) => o.path.endsWith(".aot.ts"));
      if (!canonAot) {
        throw new Error(
          `Expected canonical '${group.canonicalName}.aot.ts', got: ${canonBuild.outputs.map((o) => o.path).join(", ")}\n${formatBuildLogs(canonBuild.logs)}`,
        );
      }
      const canonFileName = `${group.canonicalName}.aot.ts`;
      await writeFile(join(outDir, canonFileName), await canonAot.text(), "utf8");

      for (const entry of group.entries) {
        const extracted = perEntry.get(entry.outName);
        const overlayTargets = opts.overlays.get(entry.outName) ?? [];
        const overlayValueSet = new Set();
        const overlayTypeSet = new Set();
        const sources = [];

        for (const overlayName of overlayTargets) {
          const overlayInfo = standaloneExports.get(overlayName);
          if (!overlayInfo) {
            throw new Error(`Overlay target '${overlayName}' for '${entry.outName}' must be declared via --standalone`);
          }
          const vals = extracted.values.filter((v) => overlayInfo.values.includes(v));
          const types = extracted.types.filter((t) => overlayInfo.types.includes(t));
          for (const v of vals) overlayValueSet.add(v);
          for (const t of types) overlayTypeSet.add(t);
          if (vals.length > 0 || types.length > 0) {
            sources.push({ fromFile: `${overlayName}.aot.ts`, values: vals, types });
          }
        }

        const primaryVals = extracted.values.filter((v) => !excluded.has(v) && !overlayValueSet.has(v));
        const primaryTypes = extracted.types.filter((t) => !excluded.has(t) && !overlayTypeSet.has(t));
        sources.unshift({ fromFile: canonFileName, values: primaryVals, types: primaryTypes });

        await writeFile(join(outDir, `${entry.outName}.aot.ts`), emitBarrelSource(sources), "utf8");
      }
    }
  } finally {
    await rm(tmpRoot, { recursive: true, force: true });
  }
}

await main();
