import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { requiredSiblingVersions, incompatiblePeers, satisfiesRange, unpublishedSiblings } from './verify-npm-release-graph.mjs';

const registry = 'https://registry.npmjs.org';
/** @param {string} packageSpec */
const viewArgs = (packageSpec) => ['view', packageSpec, 'version', '--json', `--registry=${registry}`];

/** @param {string} packageSpec */
function npmNotFoundError(packageSpec) {
  return Object.assign(new Error(`npm view failed for ${packageSpec}`), {
    stderr: `npm error code E404\nnpm error 404 Not Found - GET https://registry.npmjs.org/${packageSpec}`,
  });
}

/** @param {Array<string | Error>} responses version strings, or errors */
function recordingRunner(responses) {
  /** @type {string[][]} */
  const calls = [];
  return {
    calls,
    /** @param {string[]} arguments_ */
    run: async (arguments_) => {
      calls.push(arguments_);
      const response = responses.shift();
      if (response === undefined) throw new Error('No npm fixture response remaining');
      if (response instanceof Error) throw response;
      return { stdout: `${JSON.stringify(response)}\n`, stderr: '' };
    },
  };
}

/**
 * @param {string} directory
 * @param {string} name
 * @param {string} version
 * @param {Record<string, string>} dependencies
 * @param {Record<string, string>} peerDependencies
 */
function manifest(directory, name, version, dependencies = {}, peerDependencies = {}) {
  return { directory, name, version, dependencies, peerDependencies };
}

describe('release graph closure', () => {
  test('resolves a local sibling reference to the version that will be published', () => {
    const required = requiredSiblingVersions([
      manifest('db', '@supacloud/db', '0.30.0'),
      manifest('compiler', '@supacloud/compiler', '0.74.1', { '@supacloud/db': 'file:../db' }),
    ]);

    assert.deepEqual(required, [
      {
        dependant: '@supacloud/compiler@0.74.1',
        dependency: '@supacloud/db',
        range: 'file:../db',
        required: '0.30.0',
      },
    ]);
  });

  test('ignores ranges that npm resolves and flags nothing when every pin resolves', async () => {
    const runner = recordingRunner(['0.17.1']);
    const result = await unpublishedSiblings([
      manifest('contracts', '@supacloud/contracts', '0.17.1'),
      manifest('db', '@supacloud/db', '0.30.0', { '@supacloud/contracts': 'file:../contracts' }),
      manifest('cli', '@supacloud/cli', '0.137.1', { '@supacloud/compiler': '^0.74.0' }),
    ], { runNpm: runner.run, delays: [] });

    assert.deepEqual(result.missing, []);
    assert.deepEqual(result.dependencies, ['@supacloud/contracts@0.17.1']);
    assert.deepEqual(runner.calls, [viewArgs('@supacloud/contracts@0.17.1')]);
  });

  test('reports the sibling version that a dependant pins but npm does not have', async () => {
    const runner = recordingRunner([npmNotFoundError('@supacloud/db@0.30.0')]);
    const result = await unpublishedSiblings([
      manifest('db', '@supacloud/db', '0.30.0'),
      manifest('compiler', '@supacloud/compiler', '0.74.1', { '@supacloud/db': 'file:../db' }),
      manifest('db-zenstack', '@supacloud/db-zenstack', '0.5.1', { '@supacloud/db': '0.30.0' }),
    ], { runNpm: runner.run, delays: [] });

    assert.deepEqual(result.missing, ['@supacloud/db@0.30.0']);
    assert.equal(runner.calls.length, 1);
  });

  test('fails on a local reference whose package is not in the published set', async () => {
    const runner = recordingRunner([]);
    const result = await unpublishedSiblings([
      manifest('compiler', '@supacloud/compiler', '0.74.1', { '@supacloud/db': 'file:../missing' }),
    ], { runNpm: runner.run, delays: [] });

    assert.deepEqual(result.missing, ['@supacloud/db@unknown local package']);
    assert.deepEqual(runner.calls, []);
  });
});

describe('peer range compatibility', () => {
  test('evaluates the operators used by internal peer ranges', () => {
    assert.equal(satisfiesRange('0.5.2', '^0.5.0'), true);
    assert.equal(satisfiesRange('0.6.0', '^0.5.0'), false);
    assert.equal(satisfiesRange('1.4.9', '^1.2.3'), true);
    assert.equal(satisfiesRange('2.0.0', '^1.2.3'), false);
    assert.equal(satisfiesRange('0.0.3', '^0.0.3'), true);
    assert.equal(satisfiesRange('0.0.4', '^0.0.3'), false);
    assert.equal(satisfiesRange('0.5.9', '~0.5.3'), true);
    assert.equal(satisfiesRange('0.6.0', '~0.5.3'), false);
    assert.equal(satisfiesRange('0.30.1', '0.30.1'), true);
    assert.equal(satisfiesRange('0.30.2', '0.30.1'), false);
    assert.equal(satisfiesRange('0.31.0', '>=0.30.1 <0.32.0'), true);
    assert.equal(satisfiesRange('0.32.0', '>=0.30.1 <0.32.0'), false);
    assert.equal(satisfiesRange('0.1.0', '^0.1.0 || ^0.2.0 || ^0.3.0'), true);
    assert.equal(satisfiesRange('0.5.2', '^0.1.0 || ^0.2.0 || ^0.3.0'), false);
    assert.equal(satisfiesRange('9.9.9', '*'), true);
  });

  test('rejects peer ranges whose syntax it cannot evaluate', () => {
    assert.throws(() => satisfiesRange('0.5.2', 'workspace:*'), /unsupported comparator/);
    assert.throws(() => satisfiesRange('0.5.2', '0.5.x'), /unsupported comparator/);
    assert.throws(() => satisfiesRange('0.5.2', ''), /empty/);
  });

  test('flags the peer range that shipped with @supacloud/db@0.30.0', () => {
    const incompatible = incompatiblePeers([
      manifest('db', '@supacloud/db', '0.30.0', {}, {
        '@supacloud/db-zenstack': '^0.1.0 || ^0.2.0 || ^0.3.0',
      }),
      manifest('db-zenstack', '@supacloud/db-zenstack', '0.5.1'),
    ]);

    assert.deepEqual(incompatible, [
      {
        dependant: '@supacloud/db@0.30.0',
        peer: '@supacloud/db-zenstack',
        range: '^0.1.0 || ^0.2.0 || ^0.3.0',
        published: '0.5.1',
      },
    ]);
  });

  test('accepts the widened range and optional peers that admit the published sibling', () => {
    const incompatible = incompatiblePeers([
      manifest('db', '@supacloud/db', '0.30.1', {}, { '@supacloud/db-zenstack': '^0.5.0' }),
      manifest('db-zenstack', '@supacloud/db-zenstack', '0.5.2'),
    ]);

    assert.deepEqual(incompatible, []);
  });

  test('ignores peers published outside this release plan', () => {
    const incompatible = incompatiblePeers([
      manifest('app', '@supacloud/app', '0.43.0', {}, { '@angular/core': '^20.0.0' }),
    ]);

    assert.deepEqual(incompatible, []);
  });
});