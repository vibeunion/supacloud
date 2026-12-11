import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { requiredSiblingVersions, unpublishedSiblings } from './verify-npm-release-graph.mjs';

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

/** @param {string} name @param {string} version @param {Record<string, string>} dependencies */
function manifest(directory, name, version, dependencies = {}) {
  return { directory, name, version, dependencies };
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