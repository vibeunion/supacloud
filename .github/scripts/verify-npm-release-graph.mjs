import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { NPM_REGISTRY, waitForRegistryVersion } from './npm-registry-visibility.mjs';
import { isRecord } from './package-validation.mjs';

const INTERNAL_SCOPE = '@supacloud/';
const EXACT_VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const LOCAL_REFERENCE = /^file:\.\.\/([A-Za-z0-9._-]+)$/;
const MAX_NPM_OUTPUT_BYTES = 16 * 1024 * 1024;
/** Publishing propagates within minutes; retry before calling a version missing. */
const REGISTRY_READ_DELAYS_MS = [2_000, 4_000, 8_000, 16_000];

/** @param {string[]} arguments_ */
function runNpmCommand(arguments_) {
  return promisify(execFile)('npm', arguments_, { encoding: 'utf8', maxBuffer: MAX_NPM_OUTPUT_BYTES });
}

/** Packages published from `packages/<directory>`; matches prepare-command-package.mjs. */
export const PUBLISHED_PACKAGES = [
  'app',
  'app-svelte',
  'admin',
  'cli',
  'commands',
  'compiler',
  'contracts',
  'db',
  'db-zenstack',
  'delivery',
  'elysia',
  'function-adapter',
  'model-tooling',
  'query',
  'supacloud',
  'supacloud-js',
  'supacloud-lite',
  'testing',
];

/** @param {string} directory */
function packageName(directory) {
  if (directory === 'supacloud-js') return '@supacloud/js';
  if (directory === 'supacloud-lite') return '@supacloud/lite';
  return `@supacloud/${directory}`;
}

/**
 * @typedef {{ directory: string, name: string, version: string, dependencies: Record<string, string> }} Manifest
 */

/**
 * @param {Manifest[]} manifests
 * @returns {{ dependant: string, dependency: string, range: string, required: string }[]}
 */
export function requiredSiblingVersions(manifests) {
  const byDirectory = new Map(manifests.map((entry) => [entry.directory, entry]));
  const byName = new Map(manifests.map((entry) => [entry.name, entry]));
  /** @type {{ dependant: string, dependency: string, range: string, required: string }[]} */
  const required = [];
  for (const manifest of manifests) {
    for (const [dependency, range] of Object.entries(manifest.dependencies)) {
      if (!dependency.startsWith(INTERNAL_SCOPE)) continue;
      const local = LOCAL_REFERENCE.exec(range);
      if (local) {
        // A local reference is published as the sibling's current version.
        const sibling = byDirectory.get(local[1]) ?? byName.get(packageName(local[1]));
        required.push({
          dependant: `${manifest.name}@${manifest.version}`,
          dependency,
          range,
          required: sibling ? sibling.version : 'unknown local package',
        });
        continue;
      }
      if (EXACT_VERSION.test(range)) {
        required.push({
          dependant: `${manifest.name}@${manifest.version}`,
          dependency,
          range,
          required: range,
        });
      }
      // A caret/range reference resolves to whatever npm serves; it cannot
      // dangle, so it is not part of the closed-graph check.
    }
  }
  return required;
}

/**
 * A release rewrites every local sibling reference to an exact version, so the
 * published tarballs form a closed graph. One missing version — its publish step
 * failed, or it was unpublished afterwards — makes every dependant unresolvable
 * for consumers even though each tarball was valid when it was pushed.
 *
 * @param {Manifest[]} manifests
 * @param {{
 *   runNpm?: (arguments_: string[]) => Promise<{ stdout?: unknown, stderr?: unknown }>,
 *   delays?: readonly number[],
 * }} [options]
 * @returns {Promise<{ dependencies: string[], missing: string[] }>}
 */
export async function unpublishedSiblings(manifests, options = {}) {
  const required = requiredSiblingVersions(manifests);
  /** @type {Map<string, string[]>} */
  const dependantsBySpec = new Map();
  for (const entry of required) {
    if (!EXACT_VERSION.test(entry.required)) {
      dependantsBySpec.set(`${entry.dependency}@${entry.required}`, [entry.dependant]);
      continue;
    }
    const spec = `${entry.dependency}@${entry.required}`;
    const dependants = dependantsBySpec.get(spec) ?? [];
    dependants.push(entry.dependant);
    dependantsBySpec.set(spec, dependants);
  }
  /** @type {string[]} */
  const missing = [];
  for (const spec of [...dependantsBySpec.keys()].sort()) {
    const separator = spec.lastIndexOf('@');
    const version = spec.slice(separator + 1);
    if (!EXACT_VERSION.test(version)) {
      missing.push(spec);
      continue;
    }
    try {
      await waitForRegistryVersion(spec, version, options.runNpm ?? runNpmCommand, {
        delays: options.delays ?? REGISTRY_READ_DELAYS_MS,
      });
    } catch {
      missing.push(spec);
    }
  }
  return { dependencies: [...dependantsBySpec.keys()].sort(), missing };
}

/** @param {string} root @param {string} directory */
async function readManifest(root, directory) {
  const candidate = JSON.parse(await readFile(resolve(root, 'packages', directory, 'package.json'), 'utf8'));
  if (!isRecord(candidate) || typeof candidate['name'] !== 'string' || typeof candidate['version'] !== 'string') {
    throw new Error(`packages/${directory}/package.json has no name or version`);
  }
  const dependencies = isRecord(candidate['dependencies']) ? candidate['dependencies'] : {};
  /** @type {Record<string, string>} */
  const strings = {};
  for (const [dependency, range] of Object.entries(dependencies)) {
    if (typeof range === 'string') strings[dependency] = range;
  }
  return { directory, name: candidate['name'], version: candidate['version'], dependencies: strings };
}

async function main() {
  const root = process.cwd();
  /** @type {Manifest[]} */
  const manifests = [];
  for (const directory of PUBLISHED_PACKAGES) manifests.push(await readManifest(root, directory));
  const { dependencies, missing } = await unpublishedSiblings(manifests);
  if (missing.length > 0) {
    throw new Error(
      'Published packages depend on sibling versions that are not on the registry:\n'
      + `${missing.map((spec) => `  ${spec}`).join('\n')}\n`
      + 'Consumers cannot install any package that pins these versions. Rerun this workflow with '
      + 'recover_npm=true to publish the missing version, or publish a new release that bumps the '
      + `dependants. Registry: ${NPM_REGISTRY}`,
    );
  }
  console.log(`Release graph is closed: ${dependencies.length} sibling versions resolve.`);
}

const entrypoint = process.argv[1];
if (entrypoint && pathToFileURL(resolve(entrypoint)).href === import.meta.url) {
  main().catch((/** @type {unknown} */ error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}