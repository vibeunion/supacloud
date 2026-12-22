import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { assertElysiaAppPublication, assertPublishedDependencies, prepareCommandPackage } from './prepare-command-package.mjs';
import { REGISTRY_RETRY_DELAYS_MS, waitForRegistryTarball } from './npm-registry-visibility.mjs';
import { resolveManagementRecovery } from './recover-management-release.mjs';
import { publishNpmPackage } from './publish-npm-package.mjs';
import { isRecord } from './package-validation.mjs';

test('failed delivery publication blocks its consumers without blocking independent packages', () => {
  const workflow = readFileSync(new URL('../workflows/release-please.yml', import.meta.url), 'utf8');
  /** @param {string} name */
  const step = (name) => workflow.split(`- name: ${name}\n`)[1]?.split('\n      - name:')[0] ?? '';
  assert.match(step('Publish delivery contracts to NPM'), /id: publish_delivery/);
  for (const name of ['Publish app compiler to NPM', 'Publish cli to NPM', 'Publish admin to NPM']) {
    assert.match(step(name), /!cancelled\(\) && steps\.publish_delivery\.outcome == 'success'/);
    assert.match(step(name), /inputs\.recover_npm == true/);
  }
  assert.match(step('Publish app compiler to NPM'), /id: publish_compiler/);
  assert.match(step('Publish cli to NPM'), /id: publish_cli/);
  for (const name of ['Publish cli to NPM', 'Publish admin to NPM']) {
    // A skipped compiler step still permits CLI-only and admin-only releases.
    assert.match(step(name), /steps\.publish_compiler\.outcome != 'failure'/);
  }
  assert.match(step('Publish admin to NPM'), /steps\.publish_cli\.outcome != 'failure'/);
  assert.doesNotMatch(step('Publish command contracts to NPM'), /steps\.publish_delivery/);
});

test('delivery and compiler publish with OIDC without bootstrap token injection', () => {
  const workflow = readFileSync(new URL('../workflows/release-please.yml', import.meta.url), 'utf8');
  const job = workflow.split('\n  publish-npm:\n')[1]?.split(/\n  [a-z][a-z-]+:\n/)[0] ?? '';
  assert.match(job, /environment: npm-publish/);
  assert.match(job, /id-token: write/);
  assert.match(job, /runs-on: ubuntu-latest/);
  for (const name of ['Publish delivery contracts to NPM', 'Publish app compiler to NPM']) {
    const step = job.split(`- name: ${name}\n`)[1]?.split('\n      - name:')[0] ?? '';
    assert.match(step, /publish-npm-package\.mjs/);
    assert.doesNotMatch(step, /NODE_AUTH_TOKEN|NPM_BOOTSTRAP_TOKEN/);
  }
});

test('publish E404 reports OIDC configuration checks instead of polling visibility', async () => {
  /** @type {string[]} */
  const calls = [];
  await assert.rejects(publishNpmPackage({
    name: '@supacloud/delivery',
    version: '0.2.0',
    runNpm: async (args) => {
      calls.push(args[0] ?? '');
      throw notFoundError('@supacloud/delivery@0.2.0');
    },
    sleep: async () => assert.fail('Rejected publication must not retry visibility'),
  }), (error) => {
    assert.ok(error instanceof Error);
    assert.match(error.message, /npm rejected publication of @supacloud\/delivery@0\.2\.0 with E404; this is not registry propagation delay/);
    assert.match(error.message, /Trusted Publisher configured for @supacloud\/delivery/);
    assert.match(error.message, /workflow filename, environment name, and permission for direct npm publish/);
    assert.match(error.message, /publish it manually first, then configure its Trusted Publisher/);
    assert.match(error.message, /npm whoami does not verify OIDC authentication/);
    assert.doesNotMatch(error.message, /NPM_BOOTSTRAP_TOKEN/);
    return true;
  });
  assert.deepEqual(calls, ['view', 'publish']);
});

const recoveryInput = {
  repository: 'vibeunion/supacloud',
  ref: 'refs/heads/main',
  event: 'workflow_dispatch',
  recoverNpm: 'false',
  tag: 'management-api-v0.87.0',
  workflowCommit: 'a'.repeat(40),
};
const recoveryCommit = 'a'.repeat(40);
/**
 * @param {{ commit?: string, unmerged?: boolean, version?: string, release?: Record<string, unknown> }} [overrides]
 * @returns {(command: string, args: readonly string[]) => string}
 */
function recoveryRunner(overrides = {}) {
  return (command, args) => {
    if (command === 'git' && args[0] === 'rev-parse') return overrides.commit ?? recoveryCommit;
    if (command === 'git' && args[0] === 'merge-base') {
      assert.deepEqual(args, ['merge-base', '--is-ancestor', recoveryCommit, 'HEAD']);
      if (overrides.unmerged) throw new Error('Not on main');
      return '';
    }
    if (command === 'git' && args[0] === 'show') return JSON.stringify({ version: overrides.version ?? '0.87.0' });
    if (command === 'gh') return JSON.stringify({
      tagName: recoveryInput.tag, isDraft: false, isPrerelease: false, assets: [], ...overrides.release,
    });
    throw new Error('Unexpected recovery command');
  };
}
test('Management recovery resolves the exact tagged commit without creating a release', () => {
  assert.deepEqual(resolveManagementRecovery(recoveryInput, recoveryRunner()), {
    tag: recoveryInput.tag, sourceCommit: recoveryCommit,
  });
});
test('Management recovery rejects untrusted context and malformed tags before reading commands', () => {
  for (const input of [
    { ref: 'refs/heads/feature' }, { event: 'push' }, { repository: 'other/repo' },
    { recoverNpm: 'true' }, { tag: 'main' }, { tag: 'management-api-v0.87.0\ninjected=true' },
    { tag: 'management-api-v0.87.0\n' },
    { tag: 'management-api-v0.87.0-beta' }, { tag: 'edge-runtime-v0.87.0' },
  ]) {
    let called = false;
    assert.throws(() => resolveManagementRecovery({ ...recoveryInput, ...input }, () => { called = true; return ''; }));
    assert.equal(called, false);
  }
});
test('Management recovery rejects unmerged commits, mismatched versions and occupied releases', () => {
  for (const overrides of [
    { commit: 'not-a-sha' }, { unmerged: true }, { version: '0.88.0' },
    { release: { assets: [{ name: 'existing-binary' }] } }, { release: { assets: null } },
    { release: { isDraft: true } }, { release: { isPrerelease: true } },
    { release: { tagName: 'management-api-v0.86.0' } },
  ]) assert.throws(() => resolveManagementRecovery(recoveryInput, recoveryRunner(overrides)));
});
test('Management recovery fails closed when the signing workflow is newer than the tagged source', () => {
  assert.throws(
    () => resolveManagementRecovery({ ...recoveryInput, workflowCommit: 'b'.repeat(40) }, recoveryRunner()),
    /provenance protocol upgrade/,
  );
});
test('Management recovery pins source and preserves signed non-overwriting publication', () => {
  const workflow = readFileSync(new URL('../workflows/release-please.yml', import.meta.url), 'utf8');
  assert.match(workflow, /if: \$\{\{ inputs\.recover_management_tag == '' && inputs\.recover_edge_runtime_tag == '' && inputs\.recover_elysia != true && inputs\.recover_query != true \}\}/);
  assert.match(workflow, /ref: \$\{\{ needs\.release-please\.outputs\.management_api_source_commit \|\| needs\.release-please\.outputs\.management_api_tag_name \}\}/);
  const management = workflow.split('  publish-management-api-binaries:')[1]?.split('  publish-edge-runtime-binaries:')[0] ?? '';
  assert.match(management, /--source-commit "\$\(git rev-parse HEAD\)"/);
  assert.match(management, /uses: actions\/attest-build-provenance@v4/);
  assert.match(management, /--source-digest "\$\(git rev-parse HEAD\)"/);
  assert.ok(management.indexOf('name: Verify recovered assets') < management.indexOf('name: Upload binaries'));
  const recoveryUpload = management.split('if [[ -n "$RECOVERY_TAG" ]]; then')[1]?.split('else')[0] ?? '';
  assert.match(recoveryUpload, /refs\/tags\/\$RELEASE_TAG\^\{commit\}/);
  assert.match(recoveryUpload, /\.assets \| length/);
  assert.match(recoveryUpload, /gh release upload "\$RELEASE_TAG" release-assets\/\*/);
  assert.doesNotMatch(recoveryUpload, /--clobber/);
});

const siblings = new Map([
  ['@supacloud/cli', { name: '@supacloud/cli', version: '0.14.4' }],
  ['@supacloud/contracts', { name: '@supacloud/contracts', version: '0.1.0' }],
  ['@supacloud/commands', { name: '@supacloud/commands', version: '0.1.0' }],
  ['@supacloud/db', { name: '@supacloud/db', version: '0.6.0' }],
  ['@supacloud/delivery', { name: '@supacloud/delivery', version: '0.1.0' }],
]);
test('compiler publication resolves the shared delivery dependency', () => {
  const input = {
    name: '@supacloud/compiler',
    dependencies: { '@supacloud/delivery': 'file:../delivery' },
  };
  const result = prepareCommandPackage(input, siblings);
  assert.deepEqual(result.required, ['@supacloud/delivery@0.1.0']);
  assert.deepEqual(result.package['dependencies'], { '@supacloud/delivery': '0.1.0' });
  assert.equal(input.dependencies['@supacloud/delivery'], 'file:../delivery');
});
test('publication resolves local dependencies and overrides without mutating development manifests', () => {
  const input = {
    name: '@supacloud/elysia',
    dependencies: { '@supacloud/db': 'file:../db', '@supacloud/contracts': 'file:../contracts', jose: '^6.2.11' },
    overrides: { '@supacloud/contracts': 'file:../contracts' },
  };
  const result = prepareCommandPackage(input, siblings);
  assert.deepEqual(result.required, ['@supacloud/contracts@0.1.0', '@supacloud/db@0.6.0']);
  assert.deepEqual(result.package, {
    name: '@supacloud/elysia',
    dependencies: { '@supacloud/db': '0.6.0', '@supacloud/contracts': '0.1.0', jose: '^6.2.11' },
    overrides: { '@supacloud/contracts': '0.1.0' },
  });
  assert.equal(input.dependencies['@supacloud/db'], 'file:../db');
  assert.deepEqual(prepareCommandPackage({ name: '@supacloud/contracts' }, siblings).required, []);
});
test('publication keeps npm overrides compatible with ranged direct dependencies', () => {
  const input = {
    name: '@supacloud/cli',
    dependencies: { '@supacloud/compiler': '^0.57.0' },
    overrides: { '@supacloud/compiler': 'file:../compiler' },
  };
  const localSiblings = new Map([
    ['@supacloud/compiler', { name: '@supacloud/compiler', version: '0.57.0' }],
  ]);
  const result = prepareCommandPackage(input, localSiblings);
  const overrides = /** @type {Record<string, string>} */ (result.package['overrides']);
  assert.equal(overrides['@supacloud/compiler'], '^0.57.0');
  assert.deepEqual(result.required, []);
});
test('publication resolves the admin CLI dependency before npm publish', () => {
  const input = {
    name: '@supacloud/admin',
    dependencies: { '@supacloud/cli': 'file:../cli', ssh2: '^1.17.0' },
  };
  const result = prepareCommandPackage(input, siblings);
  assert.deepEqual(result.required, ['@supacloud/cli@0.14.4']);
  assert.deepEqual(result.package, {
    name: '@supacloud/admin',
    dependencies: { '@supacloud/cli': '0.14.4', ssh2: '^1.17.0' },
  });
  assert.equal(input.dependencies['@supacloud/cli'], 'file:../cli');
});
test('malformed manifests, unknown paths and unstable versions cannot be published', () => {
  for (const manifest of [null, { name: 'x', dependencies: [] },
    { name: 'x', overrides: { '@supacloud/db': {} } },
    { name: 'x', dependencies: { '@supacloud/db': 'file:../../private' } },
    { name: 'x', dependencies: { '@supacloud/unknown': 'file:../unknown' } }]) {
    assert.throws(() => prepareCommandPackage(manifest, siblings));
  }
  assert.throws(() => prepareCommandPackage({ name: 'x', dependencies: { '@supacloud/db': 'file:../db' } },
    new Map([['@supacloud/db', { name: '@supacloud/db', version: '0.7.0-beta' }]])));
});
test('release order and preparation cover every package using local command dependencies', () => {
  const workflow = readFileSync(new URL('../workflows/release-please.yml', import.meta.url), 'utf8');
  const contracts = workflow.indexOf('name: Publish command contracts');
  const commands = workflow.indexOf('name: Publish durable commands');
  const database = workflow.indexOf('name: Publish database governance');
  const app = workflow.indexOf('name: Publish app framework');
  const svelte = workflow.indexOf('name: Publish Svelte lifecycle');
  const elysia = workflow.indexOf('name: Publish elysia adapter');
  const cli = workflow.indexOf('name: Publish cli to NPM');
  const admin = workflow.indexOf('name: Publish admin to NPM');
  const delivery = workflow.indexOf('name: Publish delivery contracts to NPM');
  const compiler = workflow.indexOf('name: Publish app compiler to NPM');
  assert.ok(delivery > 0 && compiler > delivery && cli > compiler);
  assert.ok(contracts > 0 && commands > contracts && database > commands && app > database && svelte > contracts && elysia > database);
  assert.ok(app < elysia, 'app must publish before elysia so the rewritten app version is already on npm');
  assert.ok(cli > 0 && admin > cli, 'admin must publish after its CLI dependency');
  assert.ok(contracts < workflow.indexOf('name: Publish supacloud-js'));
  for (const name of ['admin', 'commands', 'app', 'app-svelte', 'db', 'supacloud-js']) {
    const block = workflow.split(`working-directory: packages/${name}\n`)[1]?.split('\n      - name:')[0];
    assert.ok(block);
    assert.match(block, /prepare-command-package\.mjs[\s\S]*bun install --lockfile-only[\s\S]*bun install --frozen-lockfile/);
  }
});
test('compiler builds local database source before rewriting its publication manifest', () => {
  const workflow = readFileSync(new URL('../workflows/release-please.yml', import.meta.url), 'utf8');
  const block = workflow.split('- name: Publish app compiler to NPM')[1]?.split('\n      - name:')[0];
  assert.ok(block);
  assert.ok(block.indexOf('bun run build') < block.indexOf('prepare-command-package.mjs'));
  assert.match(block, /bun install --frozen-lockfile[\s\S]*bun run build[\s\S]*bun run test:package[\s\S]*prepare-command-package\.mjs[\s\S]*bun install --lockfile-only[\s\S]*publish-npm-package\.mjs/);
  const publication = block.split('prepare-command-package.mjs')[1] ?? '';
  assert.match(publication, /bun install --lockfile-only --registry https:\/\/registry\.npmjs\.org/);
  assert.doesNotMatch(publication, /--frozen-lockfile/);
  assert.match(publication, /publish-npm-package\.mjs[\s\S]*git -C "\$GITHUB_WORKSPACE" checkout -- packages\/compiler\/package\.json packages\/compiler\/bun\.lock/);
  assert.match(block, /SUPACLOUD_NPM_PUBLISH_IGNORE_SCRIPTS:\s*["']1["']/);
});
test('elysia builds local fixtures before preparing its isolated publication', () => {
  const workflow = readFileSync(new URL('../workflows/release-please.yml', import.meta.url), 'utf8');
  const block = workflow.split('- name: Publish elysia adapter to NPM')[1]?.split('\n      - name:')[0];
  assert.ok(block);
  assert.match(block, /git -C "\$GITHUB_WORKSPACE" archive HEAD \| tar -x -C "\$build_root"/);
  assert.match(block, /cd "\$build_root\/packages\/elysia"/);
  assert.match(block, /build-command-dependencies\.ts elysia[\s\S]*bun install --frozen-lockfile[\s\S]*bun run build[\s\S]*prepare-command-package\.mjs[\s\S]*publish-npm-package\.mjs/);
  const publication = block.split('prepare-command-package.mjs')[1];
  assert.ok(publication);
  assert.doesNotMatch(publication, /bun install/);
});
test('elysia archive setup preserves sibling paths when invoked from its package directory', () => {
  const workflow = readFileSync(new URL('../workflows/release-please.yml', import.meta.url), 'utf8');
  const block = workflow.split('- name: Publish elysia adapter to NPM')[1]?.split('\n      - name:')[0];
  const setup = block?.split('run: |')[1]?.split('bun run ../../scripts/build-command-dependencies.ts')[0];
  assert.ok(setup);
  execFileSync('bash', ['-e', '-o', 'pipefail', '-c', `${setup}
    test -f package.json
    test -f ../compiler/package.json
    test -f ../../.github/scripts/prepare-command-package.mjs
  `], {
    cwd: fileURLToPath(new URL('../../packages/elysia', import.meta.url)),
    env: { ...process.env, GITHUB_WORKSPACE: fileURLToPath(new URL('../../', import.meta.url)) },
    stdio: 'pipe',
  });
});
test('targeted Elysia recovery skips unrelated publications and release creation', () => {
  const workflow = readFileSync(new URL('../workflows/release-please.yml', import.meta.url), 'utf8');
  assert.match(workflow, /recover_elysia:\n\s+description: Retry only the Elysia adapter publication[\s\S]*?type: boolean/);
  assert.match(workflow, /if: \$\{\{ inputs\.recover_management_tag == '' && inputs\.recover_edge_runtime_tag == '' && inputs\.recover_elysia != true && inputs\.recover_query != true \}\}/);
  const job = workflow.split('\n  publish-npm:\n')[1]?.split('\n  sync-')[0];
  assert.ok(job);
  assert.match(job, /inputs\.recover_elysia == true && github\.ref == 'refs\/heads\/main'/);
  const steps = job.split('\n      - name:');
  for (const step of steps.filter((entry) => entry.trimStart().startsWith('Publish '))) {
    const condition = step.split('\n').find((line) => line.trimStart().startsWith('if:'));
    assert.ok(condition);
    assert.equal(condition.includes('inputs.recover_elysia == true'), step.includes('Publish elysia adapter to NPM'));
  }
});
test('elysia publication preserves RC support without waiting for build-only overrides', () => {
  const input = JSON.parse(readFileSync(new URL('../../packages/elysia/package.json', import.meta.url), 'utf8'));
  const localSiblings = new Map(
    ['app', 'contracts', 'commands', 'delivery', 'compiler', 'db', 'host'].map((directory) => {
      const pkg = JSON.parse(readFileSync(new URL(`../../packages/${directory}/package.json`, import.meta.url), 'utf8'));
      return [pkg.name, pkg];
    }),
  );
  const result = prepareCommandPackage(input, localSiblings);
  assert.deepEqual(result.required, ['app', 'commands', 'contracts', 'host'].map((name) => {
    const pkg = localSiblings.get(`@supacloud/${name}`);
    return `${pkg.name}@${pkg.version}`;
  }));
  const compatibility = JSON.parse(readFileSync(new URL('../../packages/elysia/compatibility.json', import.meta.url), 'utf8'));
  assert.equal(typeof compatibility.packages?.elysia, 'string');
  assert.deepEqual(result.package['peerDependencies'], { elysia: compatibility.packages.elysia });
  assert.equal(input.overrides['@supacloud/delivery'], 'file:../delivery');
  assert.doesNotMatch(JSON.stringify(result.package), /file:|workspace:|link:/);
});
test('recovery runs the command package graph after a tag-only release', () => {
  const workflow = readFileSync(new URL('../workflows/release-please.yml', import.meta.url), 'utf8');
  assert.match(workflow, /recover_npm:\n\s+description: Retry missing command-package publications[\s\S]*?type: boolean/);
  assert.match(workflow,
    /publish-npm:\n\s+needs: [^\n]+[\s\S]*?if: \$\{\{ always\(\) && needs\.release-please\.result == 'success' && needs\.verify-npm-peers\.result == 'success' && inputs\.recover_management_tag == '' && inputs\.recover_edge_runtime_tag == '' && \(needs\.release-please\.outputs\.releases_created == 'true' \|\| inputs\.recover_npm == true \|\| \(inputs\.recover_elysia == true && github\.ref == 'refs\/heads\/main'\) \|\| \(inputs\.recover_query == true && github\.ref == 'refs\/heads\/main'\)\) \}\}/);
  const contracts = workflow.indexOf('name: Publish command contracts');
  const commands = workflow.indexOf('name: Publish durable commands');
  assert.match(workflow.slice(contracts, commands), /inputs\.recover_npm == true/);
  for (const stepName of [
    'Publish delivery contracts to NPM',
    'Publish supacloud-js to NPM',
    'Publish durable commands to NPM',
    'Publish database governance to NPM',
    'Publish app framework metadata to NPM',
    'Publish Svelte lifecycle binding to NPM',
    'Publish elysia adapter to NPM',
  ]) {
    const start = workflow.indexOf(`- name: ${stepName}`);
    const end = workflow.indexOf('\n      - name:', start + 1);
    assert.ok(start >= 0 && end > start, `missing publish step for ${stepName}`);
    assert.match(workflow.slice(start, end), /inputs\.recover_npm == true/);
  }
});
test('peer range validation blocks every npm publication before it starts', () => {
  const workflow = readFileSync(new URL('../workflows/release-please.yml', import.meta.url), 'utf8');
  assert.match(workflow, /verify-npm-peers:\n    needs: release-please[\s\S]*?--peers-only/);
  assert.match(workflow, /publish-npm:\n    needs: [^\n]*verify-npm-peers/);
  assert.match(workflow, /publish-npm:[\s\S]*?if: \$\{\{ always\(\) && needs\.release-please\.result == 'success' && needs\.verify-npm-peers\.result == 'success'/);
  const npm = workflow.slice(workflow.indexOf('  publish-npm:'), workflow.indexOf('  sync-supacloud-dependencies:'));
  assert.doesNotMatch(npm, /--peers-only/, 'publish-npm must not re-run the blocking peer check after publication starts');
});
test('build fixtures use versioned dependencies without adding them to the runtime graph', () => {
  const input = {
    name: '@supacloud/elysia',
    dependencies: { '@supacloud/contracts': 'file:../contracts' },
    devDependencies: { '@supacloud/db': 'file:../db', '@supacloud/commands': 'file:../commands' },
  };
  const result = prepareCommandPackage(input, siblings);
  assert.deepEqual(result.required, ['@supacloud/contracts@0.1.0']);
  assert.deepEqual(result.package['devDependencies'], { '@supacloud/db': '0.6.0', '@supacloud/commands': '0.1.0' });
  assert.deepEqual(result.package['dependencies'], { '@supacloud/contracts': '0.1.0' });
});
test('clean CI builds local dependencies before checking command consumers', () => {
  const workflow = readFileSync(new URL('../workflows/management-api.yml', import.meta.url), 'utf8');
  for (const name of ['contracts', 'commands', 'app-svelte']) {
    assert.ok(workflow.includes(`working-directory: packages/${name}\n`));
  }
  for (const name of ['app', 'db', 'commands', 'app-svelte', 'elysia', 'supacloud-js']) {
    const block = workflow.split(`working-directory: packages/${name}\n`)[1]?.split('\n          - name:')[0];
    assert.ok(block);
    if (name === 'supacloud-js') {
      assert.match(block, /bun install --ignore-scripts --frozen-lockfile --cwd \.\.\/\.\.\n\s+node \.\.\/\.\.\/scripts\/workspace\/prepare\.mjs supacloud-js\n\s+bun install --frozen-lockfile/);
      assert.match(block, /bun x --no-install tsc -p tsconfig\.commands\.json[\s\S]*bun run typecheck\n[\s\S]*bun run typecheck:test[\s\S]*bun run build[\s\S]*bun run typecheck:consumer[\s\S]*bun test[\s\S]*audit_dependencies\.ts/);
    } else {
      assert.match(block, new RegExp(`build-command-dependencies\\.ts ${name}[\\s\\S]*bun install --frozen-lockfile`));
    }
    if (name === 'elysia') assert.match(block, /generate:example[\s\S]*typecheck/);
  }
});

/** @param {string} spec */
function notFoundError(spec) {
  const error = /** @type {Error & { stderr?: string }} */ (new Error(`Command failed: npm view ${spec} version --json --registry=https://registry.npmjs.org`));
  error.stderr = `npm error code E404\nnpm error 404 No match found for version ${spec.split('@').at(-1)}`;
  return error;
}

test('just-published sibling 404s are retried until npm view and tarball pack succeed', async () => {
  /** @type {number[]} */
  const views = [];
  /** @type {string[]} */
  const packs = [];
  /** @type {number[]} */
  const sleeps = [];
  await assertPublishedDependencies(['@supacloud/app@0.14.0'], {
    delays: [1, 1],
    sleep: async (/** @type {number} */ ms) => {
      sleeps.push(ms);
    },
    runNpm: async (args) => {
      if (args[0] === 'view') {
        views.push(views.length);
        if (views.length < 3) throw notFoundError('@supacloud/app@0.14.0');
        return { stdout: '"0.14.0"\n' };
      }
      if (args[0] === 'pack') {
        packs.push(args[1] ?? '');
        return {};
      }
      throw new Error(`unexpected npm ${args.join(' ')}`);
    },
  });
  assert.deepEqual(views, [0, 1, 2]);
  assert.deepEqual(packs, ['@supacloud/app@0.14.0']);
  assert.deepEqual(sleeps, [1, 1]);
});

test('assertPublishedDependencies waits for the tarball after version metadata is visible', async () => {
  let views = 0;
  let packs = 0;
  /** @type {number[]} */
  const sleeps = [];
  const tarball404 = Object.assign(new Error('npm pack failed'), {
    stderr: 'npm error code E404\nnpm error 404 Not Found - GET https://registry.npmjs.org/@supacloud/db/-/db-0.30.0.tgz',
  });
  await assertPublishedDependencies(['@supacloud/db@0.30.0'], {
    delays: [2, 4],
    sleep: async (/** @type {number} */ ms) => {
      sleeps.push(ms);
    },
    runNpm: async (args) => {
      if (args[0] === 'view') {
        views += 1;
        return { stdout: '"0.30.0"\n' };
      }
      if (args[0] === 'pack') {
        packs += 1;
        if (packs === 1) throw tarball404;
        return {};
      }
      throw new Error(`unexpected npm ${args.join(' ')}`);
    },
  });
  assert.equal(views, 1);
  assert.equal(packs, 2);
  assert.deepEqual(sleeps, [2]);
});

test('persistent registry 404s still fail after retries', async () => {
  let views = 0;
  await assert.rejects(
    () => assertPublishedDependencies(['@supacloud/app@0.14.0'], {
      delays: [0],
      sleep: async () => {},
      runNpm: async () => {
        views += 1;
        throw notFoundError('@supacloud/app@0.14.0');
      },
    }),
    (error) => error instanceof Error && /Registry does not yet list @supacloud\/app@0\.14\.0/.test(error.message) && views === 2,
  );
});

test('non-404 registry errors fail immediately', async () => {
  let views = 0;
  await assert.rejects(
    () => assertPublishedDependencies(['@supacloud/app@0.14.0'], {
      delays: [1, 1],
      sleep: async () => {
        throw new Error('should not sleep');
      },
      runNpm: async () => {
        views += 1;
        throw new Error('EPERM');
      },
    }),
    { message: 'EPERM' },
  );
  assert.equal(views, 1);
});

const compilerSpec = '@supacloud/compiler@0.62.8';
const compilerDownload404 = Object.assign(new Error('npm pack failed'), {
  stderr: 'npm error code E404\nnpm error 404 Not Found - GET https://registry.npmjs.org/@supacloud/compiler/-/compiler-0.62.8.tgz',
});

test('CLI compiler readiness waits for the tarball, not just version metadata', async () => {
  const responses = [Object.assign(new Error('npm pack failed'), {
    stderr: 'npm error code ETARGET\nnpm error notarget No matching version found.',
  }), compilerDownload404];
  /** @type {number[]} */
  const sleeps = [];
  await waitForRegistryTarball(compilerSpec, async (args) => {
    assert.deepEqual(args, [
      'pack', compilerSpec, '--dry-run', '--ignore-scripts', '--prefer-online',
      '--registry=https://registry.npmjs.org',
    ]);
    const response = responses.shift();
    if (response) throw response;
    return {};
  }, { delays: [2, 4], sleep: async (ms) => { sleeps.push(ms); } });
  assert.deepEqual(sleeps, [2, 4]);
});

test('tarball readiness is bounded and does not retry unrelated errors', async () => {
  await assert.rejects(
    waitForRegistryTarball(compilerSpec, async () => { throw compilerDownload404; }, { delays: [] }),
    { message: `Registry tarball is not yet downloadable: ${compilerSpec}` },
  );
  const forbidden = Object.assign(new Error('npm pack failed'), { stderr: 'npm error code E403' });
  await assert.rejects(
    waitForRegistryTarball(compilerSpec, async () => { throw forbidden; }, {
      sleep: async () => assert.fail('Registry authorization failures must not be retried'),
    }),
    (error) => error === forbidden,
  );
});

test('CLI publication synchronizes and prepares the compiler before installing', () => {
  const workflow = readFileSync(new URL('../workflows/release-please.yml', import.meta.url), 'utf8');
  const cli = workflow.split('- name: Publish cli to NPM\n')[1]?.split('\n      - name:')[0] ?? '';
  assert.match(cli, /sync-compiler-dependency\.mjs[\s\S]*prepare-command-package\.mjs[\s\S]*bun install --lockfile-only/);
});

test('lite publication builds sibling command packages before typecheck', () => {
  const workflow = readFileSync(new URL('../workflows/release-please.yml', import.meta.url), 'utf8');
  const start = workflow.indexOf('- name: Publish SupaCloud Lite to NPM');
  const end = workflow.indexOf('\n      - name:', start + 1);
  const block = workflow.slice(start, end);
  assert.match(block, /build-command-dependencies\.ts supacloud-lite/);
  assert.match(block, /bun install --frozen-lockfile[\s\S]*cd \.\.\/db-zenstack && bun install --force --frozen-lockfile/);
  assert.match(block, /bun run check/);
});

test('worker publication rewrites the local delivery dependency before build', () => {
  /** @param {string} name */
  const readPackage = (name) => JSON.parse(readFileSync(new URL(`../../packages/${name}/package.json`, import.meta.url), 'utf8'));
  const names = ['delivery', 'approval', 'worker'];
  const manifests = new Map(names.map((name) => {
    const manifest = readPackage(name);
    return [manifest.name, manifest];
  }));
  const worker = prepareCommandPackage(readPackage('worker'), manifests);
  const dependencies = worker.package['dependencies'];
  assert.ok(isRecord(dependencies));
  assert.equal(dependencies['@supacloud/delivery'], manifests.get('@supacloud/delivery').version);
  assert.deepEqual(worker.required, [`@supacloud/delivery@${manifests.get('@supacloud/delivery').version}`]);
  const workflow = readFileSync(new URL('../workflows/release-please.yml', import.meta.url), 'utf8');
  const delivery = workflow.indexOf('- name: Publish delivery contracts to NPM');
  const workerStep = workflow.indexOf('- name: Publish worker runtime to NPM');
  assert.ok(workerStep > delivery);
  const block = workflow.slice(workerStep).split('\n      - name:')[0] ?? '';
  assert.match(block, /steps\.publish_delivery\.outcome == 'success'/);
  assert.match(block, /prepare-command-package\.mjs[\s\S]*bun install --lockfile-only[\s\S]*bun install --frozen-lockfile[\s\S]*bun run build[\s\S]*publish-npm-package\.mjs/);
});

test('later npm publish steps keep running after an earlier package fails', () => {
  const workflow = readFileSync(new URL('../workflows/release-please.yml', import.meta.url), 'utf8');
  for (const stepName of [
    'Publish function adapter to NPM',
    'Publish app framework metadata to NPM',
  ]) {
    const start = workflow.indexOf(`- name: ${stepName}`);
    const end = workflow.indexOf('\n      - name:', start + 1);
    assert.ok(start >= 0 && end > start, `missing publish step for ${stepName}`);
    assert.match(workflow.slice(start, end), /if: \$\{\{ always\(\) && \(/);
  }
});

test('publish-npm packages declare a GitHub repository URL for provenance', () => {
  const workflow = readFileSync(new URL('../workflows/release-please.yml', import.meta.url), 'utf8');
  const job = workflow.split('\n  publish-npm:\n')[1]?.split('\n  sync-')[0];
  assert.ok(job);
  const directories = [...job.matchAll(/working-directory: packages\/([^\n]+)/g)].flatMap((match) => match[1] ? [match[1]] : []);
  assert.ok(directories.includes('function-adapter'));
  for (const name of directories) {
    const pkg = JSON.parse(readFileSync(new URL(`../../packages/${name}/package.json`, import.meta.url), 'utf8'));
    assert.ok(/github\.com\/vibeunion\/supacloud/.test(String(pkg.repository?.url ?? '')), name);
  }
});

test('registry retries wait long enough for provenance visibility', () => {
  assert.ok(REGISTRY_RETRY_DELAYS_MS.reduce((sum, delay) => sum + delay, 0) >= 10 * 60 * 1000);
});

test('fresh protocol consumers all publish the same exact contracts version', () => {
  /** @param {string} name */
  const readPackage = (name) => JSON.parse(readFileSync(new URL(`../../packages/${name}/package.json`, import.meta.url), 'utf8'));
  const names = ['contracts', 'commands', 'db', 'app', 'host', 'elysia', 'compiler', 'delivery', 'supacloud-js', 'query', 'app-svelte'];
  const manifests = new Map(names.map((name) => {
    const manifest = readPackage(name);
    return [manifest.name, manifest];
  }));
  const contractsVersion = manifests.get('@supacloud/contracts').version;
  for (const name of ['commands', 'db', 'host', 'elysia', 'app', 'app-svelte', 'supacloud-js']) {
    const prepared = prepareCommandPackage(readPackage(name), manifests);
    const dependencies = prepared.package['dependencies'];
    assert.ok(isRecord(dependencies));
    assert.equal(dependencies['@supacloud/contracts'], contractsVersion);
    assert.ok(prepared.required.includes(`@supacloud/contracts@${contractsVersion}`));
  }
});

test('elysia publication rejects a published app version that lacks an imported subpath', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'elysia-app-subpath-'));
  try {
    await assert.rejects(
      () => assertElysiaAppPublication(directory, { dependencies: { '@supacloud/app': '0.39.2' } }, {
        runNpm: async () => { throw new Error('registry must not be consulted'); },
      }),
      /requires dist\/ before rewriting @supacloud\/app/,
    );
    mkdirSync(join(directory, 'dist'));
    writeFileSync(join(directory, 'dist/index.js'), [
      'import { requireFeatureRequestContext } from "@supacloud/app";',
      'import { freezeAspectData } from "@supacloud/app/execution";',
      'import { PendingWorkRegistry } from "@supacloud/app/pending-work";',
    ].join('\n'));
    writeFileSync(join(directory, 'dist/index.d.ts'), 'import { PendingWorkRegistry } from "@supacloud/app/pending-work";\n');
    writeFileSync(join(directory, 'dist/bun-aot.js'), 'import { PendingWorkRegistry } from "@supacloud/app/pending-work";\n');
    writeFileSync(join(directory, 'dist/worker.d.ts'), 'import { PendingWorkRegistry } from "@supacloud/app/pending-work";\n');
    const publishedWithoutPendingWork = {
      '.': { types: './dist/index.d.ts', import: './dist/index.js', default: './dist/index.js' },
      './execution': { types: './dist/execution.d.ts', import: './dist/execution.js', default: './dist/execution.js' },
    };
    const filesWithoutPendingWork = [
      'dist/index.js', 'dist/index.d.ts', 'dist/execution.js', 'dist/execution.d.ts', 'dist/pending_work.d.ts', 'package.json',
    ];
    /**
     * @param {Record<string, unknown>} exportsMap
     * @param {readonly string[]} files
     * @returns {(args: string[]) => Promise<{ stdout: string }>}
     */
    const runNpm = (exportsMap, files) => async (args) => {
      if (args[0] === 'view') return { stdout: `${JSON.stringify(exportsMap)}\n` };
      if (args[0] === 'pack') return { stdout: JSON.stringify([{ files: files.map((path) => ({ path })) }]) };
      throw new Error(`unexpected npm ${args.join(' ')}`);
    };
    const prepared = {
      name: '@supacloud/elysia',
      dependencies: { '@supacloud/app': '0.39.1' },
    };
    await assert.rejects(
      () => assertElysiaAppPublication(directory, prepared, { runNpm: runNpm(publishedWithoutPendingWork, filesWithoutPendingWork) }),
      (error) => {
        assert.ok(error instanceof Error);
        assert.match(error.message, /Refusing to publish @supacloud\/elysia against @supacloud\/app@0\.39\.1/);
        assert.match(error.message, /static import @supacloud\/app\/pending-work is not an export \(\.\/pending-work\)/);
        assert.match(error.message, /Publish a new @supacloud\/app version/);
        return true;
      },
    );
    const publishedWithMissingFile = {
      ...publishedWithoutPendingWork,
      './pending-work': { types: './dist/pending-work.d.ts', import: './dist/pending-work.js', default: './dist/pending-work.js' },
    };
    await assert.rejects(
      () => assertElysiaAppPublication(directory, prepared, { runNpm: runNpm(publishedWithMissingFile, filesWithoutPendingWork) }),
      /runtime file \.\/dist\/pending-work\.js is not in the published tarball/,
    );
    const filesWithPendingWork = [...filesWithoutPendingWork, 'dist/pending-work.js', 'dist/pending-work.d.ts'];
    await assertElysiaAppPublication(directory, prepared, { runNpm: runNpm(publishedWithMissingFile, filesWithPendingWork) });
    await assert.rejects(
      () => assertElysiaAppPublication(directory, { dependencies: { '@supacloud/app': 'file:../app' } }, { runNpm: async () => { throw new Error('registry must not be consulted'); } }),
      /exact @supacloud\/app version, not file:\.\.\/app/,
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('elysia publication checks the registry after the dependency rewrite and before the manifest write', () => {
  const source = readFileSync(new URL('./prepare-command-package.mjs', import.meta.url), 'utf8');
  assert.match(source, /await assertPublishedDependencies\(result\.required\);\n {2}if \(candidate\['name'\] === '@supacloud\/elysia' \|\| candidate\['name'\] === '@supacloud\/host'\) await assertElysiaAppPublication\(directory, result\.package\);\n {2}await writeFile/);
});

test('Lite publishes a current exact database dependency after database publication', () => {
  /** @param {string} name */
  const readPackage = (name) => JSON.parse(readFileSync(new URL(`../../packages/${name}/package.json`, import.meta.url), 'utf8'));
  const names = ['contracts', 'commands', 'db', 'app', 'host', 'elysia', 'compiler', 'delivery'];
  const manifests = new Map(names.map((name) => {
    const manifest = readPackage(name);
    return [manifest.name, manifest];
  }));
  const candidate = readPackage('supacloud-lite');
  assert.equal(candidate.dependencies['@supacloud/db'], 'file:../db');
  assert.equal(candidate.overrides['@supacloud/db'], 'file:../db');
  const prepared = prepareCommandPackage(candidate, manifests);
  const dependencies = prepared.package['dependencies'];
  assert.ok(isRecord(dependencies));
  assert.equal(dependencies['@supacloud/db'], manifests.get('@supacloud/db').version);
  assert.deepEqual(prepared.required, [`@supacloud/db@${manifests.get('@supacloud/db').version}`]);
  const workflow = readFileSync(new URL('../workflows/release-please.yml', import.meta.url), 'utf8');
  const lite = workflow.indexOf('- name: Publish SupaCloud Lite to NPM');
  assert.ok(lite > workflow.indexOf('- name: Publish database governance to NPM'));
  const block = workflow.slice(lite).split('\n      - name:')[0] ?? '';
  assert.match(block, /bun run check[\s\S]*prepare-command-package\.mjs[\s\S]*publish-npm-package\.mjs/);
  assert.match(block, /git -C \"\$GITHUB_WORKSPACE\" archive HEAD \| tar -x -C \"\$build_root\"/);
  assert.match(block, /cd \"\$build_root\/packages\/supacloud-lite\"/);
  assert.doesNotMatch(block.split('prepare-command-package.mjs')[1] ?? '', /bun install/);
  const script = readFileSync(new URL('./prepare-command-package.mjs', import.meta.url), 'utf8');
  assert.match(script, /'supacloud-lite'/);
  assert.match(script, /'@supacloud\/lite'/);
});

test('Realtime core download for Lite npm publication uses !cancelled() so earlier failures do not skip it', () => {
  const workflow = readFileSync(new URL('../workflows/release-please.yml', import.meta.url), 'utf8');
  const download = workflow.split('- name: Download Realtime cores for the npm package\n')[1]?.split('\n      - name:')[0] ?? '';
  assert.match(download, /if:\s*\$\{\{\s*!cancelled\(\)\s*&&\s*needs\.stage-supacloud-lite-realtime-cores\.result == 'success'/);
});


test('native host is published before all npm consumers', () => {
  const workflow = readFileSync(new URL('../workflows/release-please.yml', import.meta.url), 'utf8');
  const host = workflow.indexOf('- name: Publish native host to NPM');
  assert.ok(host > workflow.indexOf('- name: Publish app framework metadata to NPM'));
  const hostStep = workflow.slice(host).split('\n      - name:')[0] ?? '';
  assert.match(hostStep, /outputs\.host_released[\s\S]*inputs\.recover_npm/);
  assert.match(hostStep, /bun run build[\s\S]*prepare-command-package\.mjs[\s\S]*publish-npm-package\.mjs/);
  for (const name of ['SupaCloud Lite', 'elysia adapter', 'cli']) {
    const start = workflow.indexOf(`- name: Publish ${name} to NPM`);
    assert.ok(start > host);
    assert.match(workflow.slice(start).split('\n      - name:')[0] ?? '', /steps\.publish_host\.outcome != 'failure'/);
  }
});
