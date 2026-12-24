import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { resolveWebConsoleRecovery } from './recover-web-console-release.mjs';

const tagCommit = 'a'.repeat(40);
const workflowCommit = 'b'.repeat(40);
const recoveryInput = {
  repository: 'vibeunion/supacloud',
  ref: 'refs/heads/main',
  event: 'workflow_dispatch',
  tag: 'web-console-v0.76.2',
  workflowCommit,
};
const emptyRelease = {
  tagName: recoveryInput.tag, isDraft: false, isPrerelease: false, assets: [],
};

/**
 * @param {{ head?: string, tagCommit?: string, unmerged?: boolean,
 * version?: string, release?: Record<string, unknown> }} [overrides]
 */
function recoveryRunner(overrides = {}) {
  /** @param {string} command @param {readonly string[]} args */
  return (command, args) => {
    if (command === 'git' && args[0] === 'rev-parse') {
      return args[1] === 'HEAD' ? overrides.head ?? workflowCommit : overrides.tagCommit ?? tagCommit;
    }
    if (command === 'git' && args[0] === 'merge-base') {
      assert.deepEqual(args, ['merge-base', '--is-ancestor', tagCommit, 'HEAD']);
      if (overrides.unmerged) throw new Error('Tag is not on main');
      return '';
    }
    if (command === 'git' && args[0] === 'show') {
      assert.deepEqual(args, ['show', `${tagCommit}:packages/web-console/package.json`]);
      return JSON.stringify({ version: overrides.version ?? '0.76.2' });
    }
    if (command === 'gh') {
      assert.deepEqual(args, ['release', 'view', recoveryInput.tag, '--repo', recoveryInput.repository,
        '--json', 'tagName,isDraft,isPrerelease,assets']);
      return JSON.stringify({ ...emptyRelease, ...overrides.release });
    }
    throw new Error(`Unexpected command: ${command} ${args.join(' ')}`);
  };
}

test('Given valid empty web-console release tag on main, When recovering, Then preserves tagCommit and signs workflowCommit', () => {
  assert.deepEqual(resolveWebConsoleRecovery(recoveryInput, recoveryRunner()), {
    tag: recoveryInput.tag, sourceCommit: workflowCommit, tagCommit,
  });
});

test('Given untrusted source or nonempty release, When recovering Web Console, Then fail closed', () => {
  for (const overrides of [
    { head: tagCommit }, { tagCommit: 'invalid' }, { unmerged: true }, { version: '0.76.1' },
    { release: { assets: [{ name: 'web-console-build.tar.gz' }] } }, { release: { assets: null } },
    { release: { isDraft: true } }, { release: { isPrerelease: true } },
    { release: { tagName: 'web-console-v0.76.1' } },
  ]) assert.throws(() => resolveWebConsoleRecovery(recoveryInput, recoveryRunner(overrides)));
  for (const input of [
    { repository: 'other/repo' }, { event: 'push' }, { ref: 'refs/heads/other' },
    { tag: 'web-console-v0.76.2\n' }, { tag: 'web-console-v0.76.2-beta' },
    { tag: 'management-api-v0.76.2' }, { workflowCommit: 'invalid' },
  ]) assert.throws(() => resolveWebConsoleRecovery({ ...recoveryInput, ...input }, recoveryRunner()));
});

test('Given release-please workflow, When publishing Web Console artifacts, Then builds exact tagged tree and attests without overwriting recovery release', () => {
  const workflow = readFileSync(new URL('../workflows/release-please.yml', import.meta.url), 'utf8');
  const job = workflow.split('\n  publish-web-console-artifacts:\n')[1] ?? '';
  assert.ok(job.includes('ref: ${{ needs.release-please.outputs.web_console_source_commit || needs.release-please.outputs.web_console_tag_name }}'));
  assert.ok(job.includes('git archive "$BUILD_COMMIT" | tar -x -C "$build_root"'));
  assert.ok(job.includes('generate-release-manifest.ts'));
  assert.ok(job.includes('--component web-console'));
  assert.ok(job.includes('--source-digest "$(git rev-parse HEAD)"'));
  assert.ok(job.includes('RECOVERY_TAG_COMMIT: ${{ needs.release-please.outputs.web_console_tag_commit }}'));
  const uploadStep = job.split('Upload Web Console artifacts to GitHub Release')[1] ?? '';
  const upload = uploadStep.split('if [[ -n "$RECOVERY_TAG" ]]; then')[1]?.split('\n          else')[0] ?? '';
  assert.ok(upload.includes('test "$(git rev-parse "refs/tags/$RELEASE_TAG^{commit}")" = "$RECOVERY_TAG_COMMIT"'));
  assert.ok(upload.includes('test "$(git rev-parse HEAD)" = "$GITHUB_SHA"'));
  assert.ok(upload.includes("'.assets | length'"));
  assert.ok(upload.includes('gh release upload "$RELEASE_TAG" release-assets/*'));
  assert.ok(!upload.includes('--clobber'));
});
