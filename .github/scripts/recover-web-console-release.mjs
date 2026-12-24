import { execFileSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

/**
 * @typedef {object} WebConsoleRecoveryInput
 * @property {string | undefined} repository
 * @property {string | undefined} ref
 * @property {string | undefined} event
 * @property {string | undefined} tag
 * @property {string | undefined} workflowCommit
 */

/**
 * @param {string} command
 * @param {readonly string[]} args
 * @returns {string}
 */
const execute = (command, args) => execFileSync(command, args, { encoding: 'utf8' }).trim();

/**
 * Validates a manual recovery request for an existing empty `web-console-v*`
 * GitHub Release. The build job extracts the exact `tagCommit` via `git archive`
 * so the static archive is built from the exact tagged Web Console tree even
 * when `main` has advanced, while signing provenance from `workflowCommit` on `main`.
 *
 * @param {WebConsoleRecoveryInput} input
 * @param {(command: string, args: readonly string[]) => string} [run]
 * @returns {{ tag: string, sourceCommit: string, tagCommit: string }}
 */
export function resolveWebConsoleRecovery(input, run = execute) {
  if (input.repository !== 'vibeunion/supacloud'
    || input.ref !== 'refs/heads/main'
    || input.event !== 'workflow_dispatch') {
    throw new Error('Web Console recovery requires an isolated manual run on main');
  }
  if (typeof input.tag !== 'string' || input.tag !== input.tag.trim()
    || !/^web-console-v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(input.tag)) {
    throw new Error('Recovery requires an exact stable Web Console release tag');
  }
  const tagCommit = run('git', ['rev-parse', '--verify', `refs/tags/${input.tag}^{commit}`]);
  if (!/^[0-9a-f]{40}$/.test(tagCommit)) throw new Error('Invalid release commit');
  if (typeof input.workflowCommit !== 'string' || !/^[0-9a-f]{40}$/.test(input.workflowCommit)
    || run('git', ['rev-parse', 'HEAD']) !== input.workflowCommit) {
    throw new Error('Recovery checkout must match the signing workflow commit');
  }
  run('git', ['merge-base', '--is-ancestor', tagCommit, 'HEAD']);
  const manifest = JSON.parse(run('git', ['show', `${tagCommit}:packages/web-console/package.json`]));
  if (`web-console-v${manifest.version}` !== input.tag) {
    throw new Error('Release tag does not match the tagged package version');
  }
  const release = JSON.parse(run('gh', [
    'release', 'view', input.tag, '--repo', input.repository,
    '--json', 'tagName,isDraft,isPrerelease,assets',
  ]));
  if (release.tagName !== input.tag || release.isDraft !== false || release.isPrerelease !== false
    || !Array.isArray(release.assets) || release.assets.length !== 0) {
    throw new Error('Recovery requires an existing published stable release with no assets');
  }
  return { tag: input.tag, sourceCommit: input.workflowCommit, tagCommit };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const result = resolveWebConsoleRecovery({
    repository: process.env['GITHUB_REPOSITORY'],
    ref: process.env['GITHUB_REF'],
    event: process.env['GITHUB_EVENT_NAME'],
    tag: process.env['RELEASE_TAG'],
    workflowCommit: process.env['GITHUB_SHA'],
  });
  appendFileSync(
    process.env['GITHUB_OUTPUT'] ?? '',
    `tag=${result.tag}\nsource_commit=${result.sourceCommit}\ntag_commit=${result.tagCommit}\n`,
  );
}
