import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

/** @param {string} path */
export function isSupportedReleasePath(path) {
  return /^(?:packages|crates)\/[a-z0-9-]+$/.test(path);
}

/**
 * @param {string} path
 * @param {unknown} version
 * @param {{ packages?: Record<string, { component?: unknown }> }} config
 * @param {unknown} packageVersion
 * @param {unknown} tag
 */
export function validateReleaseIdentity(path, version, config, packageVersion, tag) {
  const component = config.packages?.[path]?.component;
  if (!isSupportedReleasePath(path) || typeof component !== 'string'
    || !/^[a-z0-9-]+$/.test(component) || typeof version !== 'string'
    || !/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(version)) {
    throw new Error(`Unsupported release identity: ${path}`);
  }
  if (packageVersion !== version || tag !== `${component}-v${version}`) {
    throw new Error(`Release source mismatch: ${path} (${tag})`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const path = process.env['RELEASE_PACKAGE_PATH'] ?? 'packages/edge-runtime';
  /** @param {string} file */
  const read = file => JSON.parse(readFileSync(file, 'utf8'));
  validateReleaseIdentity(path, read('.release-please-manifest.json')[path],
    read('release-please-config.json'), read(`${path}/package.json`).version, process.env['RELEASE_TAG']);
}
