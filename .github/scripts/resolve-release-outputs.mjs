import { execFileSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { isSupportedReleasePath, validateReleaseIdentity } from './validate-release-identity.mjs';

/** @param {string} command @param {string[]} args */
const execute = (command, args) => execFileSync(command, args, { encoding: 'utf8' }).trim();

/** @param {string} revision @param {string} file @param {typeof execute} run */
const readAt = (revision, file, run) => JSON.parse(run('git', ['show', `${revision}:${file}`]));

/** @param {string} sha @param {typeof execute} run */
function changedReleasePaths(sha, run) {
  const current = readAt(sha, '.release-please-manifest.json', run);
  const previous = readAt(`${sha}^`, '.release-please-manifest.json', run);
  return Object.keys(current).filter(path => current[path] !== previous[path]);
}

/** @param {string} repository @param {string} sha @param {typeof execute} run */
function mergedReleasePrs(repository, sha, run) {
  /** @type {Array<{ number: number, merged_at?: string, merge_commit_sha?: string,
   * base?: { ref?: string, repo?: { full_name?: string } },
   * head?: { ref?: string, repo?: { full_name?: string } } }>} */
  const prs = JSON.parse(run('gh', ['api', `repos/${repository}/commits/${sha}/pulls`]));
  return prs.filter(pr => pr.merged_at && pr.merge_commit_sha === sha
    && pr.base?.ref === 'main' && pr.base?.repo?.full_name === repository
    && pr.head?.repo?.full_name === repository
    && pr.head?.ref === 'release-please--branches--main');
}

/** @param {{ repository: string, event: string, ref: string, sha: string }} input
 * @param {typeof execute} [run] */
export function canCreateReleases(input, run = execute) {
  if (input.repository !== 'vibeunion/supacloud' || input.ref !== 'refs/heads/main'
    || !['push', 'workflow_dispatch'].includes(input.event)
    || !/^[a-f0-9]{40}$/.test(input.sha)) {
    return false;
  }
  return changedReleasePaths(input.sha, run).length > 0
    && mergedReleasePrs(input.repository, input.sha, run).length === 1;
}

/**
 * @param {{ outcome: string, outputs: Record<string, string>, repository: string,
 *   event: string, ref: string, sha: string }} input
 * @param {typeof execute} [run]
 * @returns {Record<string, string>}
 */
export function resolveReleaseOutputs(input, run = execute) {
  if (input.outcome === 'success') {
    if (!/^[a-f0-9]{40}$/.test(input.sha)) throw new Error('Invalid release source commit');
    /** @param {string} file */
    const read = file => JSON.parse(run('git', ['show', `${input.sha}:${file}`]));
    const current = read('.release-please-manifest.json');
    const config = read('release-please-config.json');
    const released = Object.entries(input.outputs)
      .filter(([key, value]) => key.endsWith('--release_created') && value === 'true')
      .map(([key]) => key.slice(0, -'--release_created'.length));
    const declared = JSON.parse(input.outputs['paths_released'] || '[]');
    if (!Array.isArray(declared) || new Set(declared).size !== declared.length
      || declared.length !== released.length || declared.some(path => !released.includes(path))
      || (input.outputs['releases_created'] === 'true') !== (released.length > 0)) {
      throw new Error('Inconsistent release output inventory');
    }
    for (const path of released) {
      // A delayed release from another commit cannot use this event's parent
      // manifest to establish completeness. Recover it explicitly instead.
      if (input.outputs[`${path}--sha`] !== input.sha) {
        throw new Error(`Release output source mismatch: ${path}`);
      }
      // Validate paths before using them in a git object lookup.
      validateReleaseIdentity(path, current[path], config, current[path], input.outputs[`${path}--tag_name`]);
      validateReleaseIdentity(path, current[path], config, read(`${path}/package.json`).version,
        input.outputs[`${path}--tag_name`]);
      if (input.outputs[`${path}--version`] !== undefined
        && input.outputs[`${path}--version`] !== current[path]) {
        throw new Error(`Release output version mismatch: ${path}`);
      }
    }
    // Dispatch with no new releases is an intentional npm-only retry. Normal
    // pushes (and dispatches creating releases) must cover every manifest bump.
    if (input.event === 'push' || released.length > 0) {
      for (const path of changedReleasePaths(input.sha, run)) {
        if (!released.includes(path)) {
          throw new Error(`Missing changed release output: ${path}`);
        }
      }
    }
    return input.outputs;
  }
  if (input.outcome !== 'failure' || input.repository !== 'vibeunion/supacloud'
    || input.event !== 'push' || input.ref !== 'refs/heads/main'
    || !/^[a-f0-9]{40}$/.test(input.sha)) {
    throw new Error('Release Please failed outside an eligible release push');
  }
  /** @param {string} command @param {string[]} args */
  const json = (command, args) => JSON.parse(run(command, args));
  const releasePrs = mergedReleasePrs(input.repository, input.sha, run);
  if (releasePrs.length === 0) {
    // The release-please action also fails on ordinary pushes, for example when
    // it cannot force-update its own open release PR branch because the merge
    // queue just closed it. Such a push released nothing, so there is nothing to
    // recover: throwing here only paints a healthy main push red. A push that
    // really did bump versions without a merged release PR is still fail-closed.
    const changed = changedReleasePaths(input.sha, run);
    if (changed.length > 0) {
      throw new Error(`Changed release without a merged Release Please PR: ${changed.join(', ')}`);
    }
    // Annotate instead of staying silent: the action did fail, and hiding that
    // is how the next real failure goes unnoticed.
    console.log(`::warning::release-please failed on ${input.sha} but no release version changed; nothing to recover`);
    return {};
  }
  if (releasePrs.length > 1) throw new Error('Expected one merged Release Please PR for the exact commit');
  /** @param {string} revision @param {string} file */
  const read = (revision, file) => json('git', ['show', `${revision}:${file}`]);
  const current = read(input.sha, '.release-please-manifest.json');
  const previous = read(`${input.sha}^`, '.release-please-manifest.json');
  const config = read(input.sha, 'release-please-config.json');
  /** @type {Record<string, string>} */
  const outputs = {};
  const paths = [];
  // Recover only when every changed release is present and still unpublished downstream.
  // Never replay over existing or partially uploaded assets.
  for (const [path, version] of Object.entries(current)) {
    if (previous[path] === version) continue;
    const component = config.packages?.[path]?.component;
    if (!isSupportedReleasePath(path) || typeof component !== 'string'
      || !/^[a-z0-9-]+$/.test(component) || typeof version !== 'string'
      || !/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(version)) {
      throw new Error('Unsupported release identity');
    }
    const tag = `${component}-v${version}`;
    if (read(input.sha, `${path}/package.json`).version !== version
      || run('git', ['rev-parse', '--verify', `refs/tags/${tag}^{commit}`]) !== input.sha) {
      throw new Error(`Release source mismatch: ${tag}`);
    }
    const release = json('gh', ['api', `repos/${input.repository}/releases/tags/${tag}`]);
    if (release.tag_name !== tag || release.target_commitish !== input.sha
      || release.draft !== false || release.prerelease !== false || !release.published_at
      || !Array.isArray(release.assets) || release.assets.length !== 0) {
      throw new Error(`Release must be published, exact-source and empty: ${tag}`);
    }
    outputs[`${path}--release_created`] = 'true';
    outputs[`${path}--tag_name`] = tag;
    paths.push(path);
  }
  if (paths.length === 0) throw new Error('No changed releases to recover');
  // Repair only the lifecycle labels after all identities have been validated.
  run('gh', ['issue', 'edit', String(releasePrs[0]?.number), '--repo', input.repository,
    '--add-label', 'autorelease: tagged', '--remove-label', 'autorelease: pending']);
  return { ...outputs, releases_created: 'true', paths_released: JSON.stringify(paths) };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const input = {
    outcome: process.env['RELEASE_ACTION_OUTCOME'] ?? '',
    outputs: JSON.parse(process.env['RELEASE_ACTION_OUTPUTS'] ?? '{}'),
    repository: process.env['GITHUB_REPOSITORY'] ?? '',
    event: process.env['GITHUB_EVENT_NAME'] ?? '',
    ref: process.env['GITHUB_REF'] ?? '',
    sha: process.env['GITHUB_SHA'] ?? '',
  };
  const outputs = process.argv[2] === '--plan'
    ? { create: String(canCreateReleases(input)) }
    : resolveReleaseOutputs(input);
  for (const [key, value] of Object.entries(outputs)) {
    const delimiter = `output_${crypto.randomUUID()}`;
    appendFileSync(process.env['GITHUB_OUTPUT'] ?? '', `${key}<<${delimiter}\n${value}\n${delimiter}\n`);
  }
}
