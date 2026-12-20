import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { NPM_REGISTRY, waitForRegistryVersion } from './npm-registry-visibility.mjs';
import { comparePrecedence, isRecord, stableVersionPrecedence } from './package-validation.mjs';

const INTERNAL_SCOPE = '@supacloud/';
const EXACT_VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const LOCAL_REFERENCE = /^file:\.\.\/([A-Za-z0-9._-]+)$/;
const MAX_NPM_OUTPUT_BYTES = 16 * 1024 * 1024;
/** Operators this repository uses in internal peer ranges. Unsupported syntax fails closed. */
const COMPARATOR_PATTERN = /^(\^|~|>=|<=|>|<|=)?(\*|\d+\.\d+\.\d+)$/;
const PEERS_ONLY_FLAG = '--peers-only';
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
  'approval',
  'cli',
  'commands',
  'compiler',
  'contracts',
  'db',
  'db-zenstack',
  'delivery',
  'elysia',
  'function-adapter',
  'host',
  'model-tooling',
  'query',
  'supacloud',
  'supacloud-js',
  'supacloud-lite',
  'testing',
  'worker',
];

/** @param {string} directory */
function packageName(directory) {
  if (directory === 'supacloud-js') return '@supacloud/js';
  if (directory === 'supacloud-lite') return '@supacloud/lite';
  return `@supacloud/${directory}`;
}

/**
 * @typedef {{
 *   directory: string,
 *   name: string,
 *   version: string,
 *   dependencies: Record<string, string>,
 *   peerDependencies: Record<string, string>,
 * }} Manifest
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

/** @param {unknown} section @returns {Record<string, string>} */
function stringRanges(section) {
  /** @type {Record<string, string>} */
  const strings = {};
  if (!isRecord(section)) return strings;
  for (const [dependency, range] of Object.entries(section)) {
    if (typeof range === 'string') strings[dependency] = range;
  }
  return strings;
}

/** @param {string} root @param {string} directory */
async function readManifest(root, directory) {
  const candidate = JSON.parse(await readFile(resolve(root, 'packages', directory, 'package.json'), 'utf8'));
  if (!isRecord(candidate) || typeof candidate['name'] !== 'string' || typeof candidate['version'] !== 'string') {
    throw new Error(`packages/${directory}/package.json has no name or version`);
  }
  return {
    directory,
    name: candidate['name'],
    version: candidate['version'],
    dependencies: stringRanges(candidate['dependencies']),
    peerDependencies: stringRanges(candidate['peerDependencies']),
  };
}

/** @param {bigint[]} precedence @returns {bigint[]} */
function caretCeiling([major = 0n, minor = 0n, patch = 0n]) {
  if (major > 0n) return [major + 1n, 0n, 0n];
  if (minor > 0n) return [0n, minor + 1n, 0n];
  return [0n, 0n, patch + 1n];
}

/**
 * @param {bigint[]} version
 * @param {string} comparator
 * @param {string} range
 * @returns {boolean}
 */
function satisfiesComparator(version, comparator, range) {
  const match = COMPARATOR_PATTERN.exec(comparator);
  if (match === null) {
    throw new Error(`Peer range "${range}" uses the unsupported comparator "${comparator}"`);
  }
  const operator = match[1] ?? '';
  const bound = match[2];
  if (bound === undefined) throw new Error(`Peer range "${range}" has no version`);
  if (bound === '*') return operator === '' || operator === '=';
  const boundPrecedence = stableVersionPrecedence(bound, `peer range "${range}"`);
  const comparison = comparePrecedence(version, boundPrecedence);
  if (operator === '^') {
    return comparison >= 0 && comparePrecedence(version, caretCeiling(boundPrecedence)) < 0;
  }
  if (operator === '~') {
    const [major = 0n, minor = 0n] = boundPrecedence;
    return comparison >= 0 && comparePrecedence(version, [major, minor + 1n, 0n]) < 0;
  }
  if (operator === '>=') return comparison >= 0;
  if (operator === '>') return comparison > 0;
  if (operator === '<=') return comparison <= 0;
  if (operator === '<') return comparison < 0;
  return comparison === 0;
}

/**
 * npm semantics: `||` separates alternatives, whitespace separates comparators
 * inside one alternative, and every comparator of an alternative must hold.
 * @param {string} version @param {string} range @returns {boolean}
 */
export function satisfiesRange(version, range) {
  if (typeof range !== 'string' || range.trim() === '') {
    throw new Error('Peer range is empty');
  }
  const precedence = stableVersionPrecedence(version, `version "${version}"`);
  return range.split('||').some((alternative) => {
    const comparators = alternative.trim().split(/\s+/).filter((entry) => entry.length > 0);
    if (comparators.length === 0) throw new Error(`Peer range "${range}" has an empty alternative`);
    return comparators.every((comparator) => satisfiesComparator(precedence, comparator, range));
  });
}

/**
 * A peer range ships verbatim in the published tarball, and npm refuses to
 * install a dependant whose peer range excludes the sibling version the same
 * release publishes (ERESOLVE). Bun does not enforce peer ranges, so the
 * workspace installs that graph happily and nobody notices until a consumer
 * runs npm. `@supacloud/db@0.30.0` declared
 * `"@supacloud/db-zenstack": "^0.1.0 || ^0.2.0 || ^0.3.0"` while the same
 * release published `@supacloud/db-zenstack@0.5.1`.
 *
 * Every internal peer of a package in this release plan must accept the sibling
 * version this plan publishes. Optional peers are included: they are optional
 * to install, but still rejected by npm when installed at an excluded version.
 *
 * @param {Manifest[]} manifests
 * @returns {{ dependant: string, peer: string, range: string, published: string }[]}
 */
export function incompatiblePeers(manifests) {
  const byName = new Map(manifests.map((manifest) => [manifest.name, manifest]));
  /** @type {{ dependant: string, peer: string, range: string, published: string }[]} */
  const incompatible = [];
  for (const manifest of manifests) {
    for (const [peer, range] of Object.entries(manifest.peerDependencies)) {
      const sibling = byName.get(peer);
      if (sibling === undefined) continue;
      if (satisfiesRange(sibling.version, range)) continue;
      incompatible.push({
        dependant: `${manifest.name}@${manifest.version}`,
        peer,
        range,
        published: sibling.version,
      });
    }
  }
  return incompatible.sort((left, right) => `${left.dependant}${left.peer}`.localeCompare(`${right.dependant}${right.peer}`));
}

async function main() {
  const root = process.cwd();
  const flags = process.argv.slice(2);
  const unsupportedFlag = flags.find((flag) => flag !== PEERS_ONLY_FLAG);
  if (unsupportedFlag !== undefined) throw new Error(`Unsupported argument: ${unsupportedFlag}`);
  /** @type {Manifest[]} */
  const manifests = [];
  for (const directory of PUBLISHED_PACKAGES) manifests.push(await readManifest(root, directory));
  const internalPeers = manifests.reduce(
    (total, manifest) => total
      + Object.keys(manifest.peerDependencies).filter((peer) => manifests.some((sibling) => sibling.name === peer)).length,
    0,
  );
  const incompatible = incompatiblePeers(manifests);
  if (incompatible.length > 0) {
    throw new Error(
      'Published peer ranges exclude the sibling versions this release publishes:\n'
      + `${incompatible
        .map((entry) => `  ${entry.dependant} declares peer ${entry.peer}@${entry.range}, but publishes ${entry.published}`)
        .join('\n')}\n`
      + 'npm refuses to install a dependant whose peer range excludes the installed sibling (ERESOLVE); bun '
      + 'installs it silently, so the workspace never sees the mismatch. Widen the peer range in '
      + 'packages/<directory>/package.json so it accepts the sibling version before publishing.',
    );
  }
  if (flags.includes(PEERS_ONLY_FLAG)) {
    console.log(`Peer ranges accept the release plan: ${internalPeers} internal peer declarations.`);
    return;
  }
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
  console.log(
    `Release graph is closed: ${dependencies.length} sibling versions resolve, ${internalPeers} peer declarations match.`,
  );
}

const entrypoint = process.argv[1];
if (entrypoint && pathToFileURL(resolve(entrypoint)).href === import.meta.url) {
  main().catch((/** @type {unknown} */ error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}