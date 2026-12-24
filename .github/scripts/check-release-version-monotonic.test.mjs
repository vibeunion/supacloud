import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  assertMonotonicReleaseVersions,
  compareVersions,
  highestTaggedVersion,
  validateRevision,
} from './check-release-version-monotonic.mjs';

const config = {
  packages: {
    'crates/platformd': { component: 'management-api' },
    'packages/compiler': { component: 'compiler' },
  },
};

test('allows management-api to jump above all historical tags', () => {
  const checks = assertMonotonicReleaseVersions({
    currentManifest: { 'crates/platformd': '0.171.0' },
    previousManifest: { 'crates/platformd': '0.5.0' },
    config,
    tags: ['management-api-v0.5.0', 'management-api-v0.6.0', 'management-api-v0.170.0'],
  });
  assert.deepEqual(checks, [{
    path: 'crates/platformd',
    component: 'management-api',
    version: '0.171.0',
    highest: '0.170.0',
  }]);
});

test('rejects regression below the historical highest tag', () => {
  assert.throws(() => assertMonotonicReleaseVersions({
    currentManifest: { 'crates/platformd': '0.6.0' },
    previousManifest: { 'crates/platformd': '0.5.0' },
    config,
    tags: ['management-api-v0.5.0', 'management-api-v0.170.0'],
  }), /Release version regression blocked: crates\/platformd \(management-api\) 0\.6\.0 must be greater than existing tag management-api-v0\.170\.0/);
});

test('rejects duplicate existing version and ignores other components or non-semver tags', () => {
  assert.throws(() => assertMonotonicReleaseVersions({
    currentManifest: { 'packages/compiler': '0.94.1' },
    previousManifest: { 'packages/compiler': '0.94.0' },
    config,
    tags: ['compiler-v0.94.1', 'management-api-v9.0.0', 'compiler-vnext', 'compiler-v0.95.0-rc.1'],
  }), /packages\/compiler/);
  assert.equal(highestTaggedVersion('compiler', ['management-api-v9.0.0', 'compiler-v0.94.1', 'compiler-vnext']), '0.94.1');
  assert.equal(compareVersions('0.100.0', '0.99.9'), 1);
});

test('does not block unrelated pushes whose manifest versions did not change', () => {
  const checks = assertMonotonicReleaseVersions({
    currentManifest: { 'crates/platformd': '0.5.0' },
    previousManifest: { 'crates/platformd': '0.5.0' },
    config,
    tags: ['management-api-v0.170.0'],
  });
  assert.deepEqual(checks, []);
});

test('validateRevision reads git objects and tags', () => {
  const seen = [];
  const run = (command, args) => {
    seen.push(args.join(' '));
    if (args[1].includes('^:.release-please-manifest.json')) return JSON.stringify({ 'crates/platformd': '0.5.0' });
    if (args[1].endsWith(':.release-please-manifest.json')) return JSON.stringify({ 'crates/platformd': '0.171.0' });
    if (args[1].endsWith(':release-please-config.json')) return JSON.stringify(config);
    if (args[0] === 'tag' && args[1] === '--points-at') return '';
    if (args[0] === 'tag') return 'management-api-v0.170.0\nmanagement-api-v0.171.0\n';
    throw new Error(`Unexpected command: ${command} ${args.join(' ')}`);
  };
  assert.throws(() => validateRevision({ run }), /must be greater than existing tag management-api-v0\.171\.0/);
  assert.ok(seen.includes('tag --list'));
});

test('validateRevision ignores tags already created on the release commit', () => {
  const run = (command, args) => {
    if (args[1]?.includes('^:.release-please-manifest.json')) return JSON.stringify({ 'crates/platformd': '0.5.0' });
    if (args[1]?.endsWith(':.release-please-manifest.json')) return JSON.stringify({ 'crates/platformd': '0.171.0' });
    if (args[1]?.endsWith(':release-please-config.json')) return JSON.stringify(config);
    if (args[0] === 'tag' && args[1] === '--points-at') return 'management-api-v0.171.0\n';
    if (args[0] === 'tag') return 'management-api-v0.170.0\nmanagement-api-v0.171.0\n';
    throw new Error(`Unexpected command: ${command} ${args.join(' ')}`);
  };
  assert.deepEqual(validateRevision({ run }), [{
    path: 'crates/platformd',
    component: 'management-api',
    version: '0.171.0',
    highest: '0.170.0',
  }]);
});
