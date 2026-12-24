import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const COMPONENT = /^[a-z0-9-]+$/;

/** @param {string} value */
export function parseVersion(value) {
  if (typeof value !== 'string') return null;
  const match = VERSION.exec(value);
  return match ? match.slice(1).map(BigInt) : null;
}

/** @param {string} left @param {string} right */
export function compareVersions(left, right) {
  const a = parseVersion(left);
  const b = parseVersion(right);
  if (!a || !b) throw new Error(`Invalid release version comparison: ${left} vs ${right}`);
  for (let index = 0; index < 3; index += 1) {
    if (a[index] !== b[index]) return a[index] < b[index] ? -1 : 1;
  }
  return 0;
}

/**
 * @param {string} component
 * @param {string[]} tags
 */
export function highestTaggedVersion(component, tags) {
  let highest = null;
  for (const tag of tags) {
    const prefix = `${component}-v`;
    if (!tag.startsWith(prefix)) continue;
    const version = tag.slice(prefix.length);
    if (!parseVersion(version)) continue;
    if (highest === null || compareVersions(version, highest) > 0) highest = version;
  }
  return highest;
}

/**
 * Only enforce versions that are actually being bumped in this revision, so
 * existing historical tag anomalies do not block unrelated main pushes.
 *
 * @param {Record<string, unknown>} currentManifest
 * @param {Record<string, unknown>} previousManifest
 */
export function changedReleaseVersions(currentManifest, previousManifest) {
  const changed = {};
  for (const [path, version] of Object.entries(currentManifest)) {
    if (previousManifest[path] === version) continue;
    changed[path] = version;
  }
  return changed;
}

/**
 * @param {{
 *   currentManifest: Record<string, unknown>,
 *   previousManifest: Record<string, unknown>,
 *   config: { packages?: Record<string, { component?: unknown }> },
 *   tags: string[],
 * }} input
 */
export function assertMonotonicReleaseVersions({ currentManifest, previousManifest, config, tags }) {
  const checks = [];
  for (const [path, version] of Object.entries(changedReleaseVersions(currentManifest, previousManifest))) {
    const component = config.packages?.[path]?.component;
    if (typeof component !== 'string' || !COMPONENT.test(component)
      || typeof version !== 'string' || !parseVersion(version)) {
      throw new Error(`Unsupported release identity: ${path}`);
    }
    const highest = highestTaggedVersion(component, tags);
    if (highest !== null && compareVersions(version, highest) <= 0) {
      throw new Error(`Release version regression blocked: ${path} (${component}) ${version} must be greater than existing tag ${component}-v${highest}`);
    }
    checks.push({ path, component, version, highest });
  }
  return checks;
}

function execute(command, args) {
  return execFileSync(command, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

/** @param {{ revision?: string, run?: (command: string, args: string[]) => string }} options */
export function validateRevision({ revision = 'HEAD', run = execute } = {}) {
  const currentManifest = JSON.parse(run('git', ['show', `${revision}:.release-please-manifest.json`]));
  const previousManifest = JSON.parse(run('git', ['show', `${revision}^:.release-please-manifest.json`]));
  const config = JSON.parse(run('git', ['show', `${revision}:release-please-config.json`]));
  const tags = run('git', ['tag', '--list']).split('\n').filter(Boolean);
  // A retry on the release merge commit sees the tags this release already
  // created pointing at HEAD. Exclude those so only historical tags can block.
  const releasedAtRevision = new Set(
    run('git', ['tag', '--points-at', revision]).split('\n').filter(Boolean),
  );
  return assertMonotonicReleaseVersions({
    currentManifest,
    previousManifest,
    config,
    tags: tags.filter(tag => !releasedAtRevision.has(tag)),
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const checks = validateRevision();
  if (checks.length === 0) {
    console.log('No release version changes to validate.');
  } else {
    for (const { path, component, version, highest } of checks) {
      console.log(`${path}: ${component} ${highest ?? 'unreleased'} -> ${version}`);
    }
  }
}
