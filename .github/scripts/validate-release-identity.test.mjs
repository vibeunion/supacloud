import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validateReleaseIdentity } from './validate-release-identity.mjs';

const path = 'packages/edge-runtime';
const config = { packages: { [path]: { component: 'edge-runtime' } } };
test('Release identity permits the exact manifest, package and release tag identity', () => {
  validateReleaseIdentity(path, '0.30.0', config, '0.30.0', 'edge-runtime-v0.30.0');
});
for (const [version, packageVersion, tag] of [
  ['0.30.0', '0.30.0', 'edge-runtime-v0.29.6'],
  ['0.29.6', '0.30.0', 'edge-runtime-v0.29.6'],
  ['0.30.0', '0.30.0', 'cli-v0.30.0'],
  ['0.30.0', '0.30.0', undefined],
  ['0.30.0\ninjection', '0.30.0', 'edge-runtime-v0.30.0'],
]) {
  test(`Release identity refuses inconsistent identity ${JSON.stringify([version, packageVersion, tag])}`, () => {
    assert.throws(() => validateReleaseIdentity(path, version, config, packageVersion, tag));
  });
}

const platformdPath = 'crates/platformd';
const platformdConfig = { packages: { [platformdPath]: { component: 'management-api' } } };
test('Release identity supports crates/* release packages such as crates/platformd', () => {
  validateReleaseIdentity(platformdPath, '0.2.3', platformdConfig, '0.2.3', 'management-api-v0.2.3');
});
for (const unsupported of ['crates/platformd/extra', 'crates/../platformd', 'src/platformd']) {
  test(`Release identity rejects unsupported release path ${JSON.stringify(unsupported)}`, () => {
    assert.throws(() => validateReleaseIdentity(unsupported, '0.2.3',
      { packages: { [unsupported]: { component: 'management-api' } } }, '0.2.3', 'management-api-v0.2.3'),
    /Unsupported release identity/);
  });
}
