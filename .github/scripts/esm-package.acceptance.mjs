import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, readFile, writeFile, rm, lstat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { prepareCommandPackage } from './prepare-command-package.mjs';
import { checkEsmPack, normalizeNpmPackReports } from './esm-package-policy.mjs';
import { writeSdkConsumers, checkConsumerTypes } from './esm-package-sdk.mjs';
// Run after building these packages. Installation is outside the checkout and
// uses real tarballs, never workspace links or source-resolution conditions.
const root = fileURLToPath(new URL('../../', import.meta.url));
const args = process.argv.slice(2);
assert.ok(args.length === 0 || (args.length === 1 && args[0] === '--sdk-only'),
  'Usage: esm-package.acceptance.mjs [--sdk-only]');
const sdkOnly = args[0] === '--sdk-only';
const directories = sdkOnly ? ['contracts', 'query', 'supacloud-js']
  : ['contracts', 'db', 'delivery', 'app', 'query', 'supacloud-js', 'compiler'];
const publicConsumers = new Set(['@supacloud/app', '@supacloud/js', '@supacloud/compiler']);
const scratch = await mkdtemp(join(tmpdir(), 'supacloud-esm-consumer-'));
const env = { ...process.env };
delete env.NODE_PATH;
delete env.NODE_OPTIONS;
delete env.BUN_OPTIONS;

/** @param {string} command @param {string[]} args @param {string} cwd */
function run(command, args, cwd) {
  return execFileSync(command, args, {
    cwd, env, encoding: 'utf8', timeout: 600_000, maxBuffer: 32 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'inherit'],
  });
}

/** @param {string} directory @param {string} destination */
function pack(directory, destination) {
  const rawReports = JSON.parse(run('npm', [
    'pack', '--ignore-scripts', '--json', '--pack-destination', destination,
  ], directory));
  const entryCount = Array.isArray(rawReports) ? rawReports.length : (rawReports !== null && typeof rawReports === 'object' ? Object.keys(rawReports).length : 0);
  const reports = normalizeNpmPackReports(rawReports);
  assert.equal(entryCount, 1, 'npm pack must report exactly one package');
  assert.equal(reports.length, 1, 'npm pack must report exactly one package');
  const report = reports[0];
  assert.equal(basename(report.filename), report.filename, 'pack filename must not contain directories');
  assert.ok(Array.isArray(report.files), 'npm pack must report its file inventory');
  return { path: join(destination, report.filename), files: report.files.map(file => file.path) };
}

try {
  const raw = join(scratch, 'raw');
  const packed = join(scratch, 'packed');
  const consumer = join(scratch, 'consumer');
  await Promise.all([raw, packed, consumer].map(path => mkdir(path)));
  const siblings = new Map();
  for (const directory of directories) {
    const manifest = JSON.parse(await readFile(resolve(root, 'packages', directory, 'package.json'), 'utf8'));
    siblings.set(manifest.name, manifest);
  }

  const tarballs = [];
  const specifiers = [];
  for (const directory of directories) {
    const source = resolve(root, 'packages', directory);
    const manifest = JSON.parse(await readFile(join(source, 'package.json'), 'utf8'));
    const original = pack(source, raw);
    assert.deepEqual(checkEsmPack(manifest, original.files), [], `${manifest.name}: source pack contract`);
    const stage = join(scratch, directory);
    await mkdir(stage);
    run('tar', ['-xzf', original.path, '-C', stage], scratch);
    const stagePackage = join(stage, 'package');
    // Use the same dependency normalization as release; do not mutate checkout
    // manifests or accidentally resolve file:../contracts from the workspace.
    const prepared = prepareCommandPackage(manifest, siblings).package;
    await writeFile(join(stagePackage, 'package.json'), `${JSON.stringify(prepared, null, 2)}\n`);
    const artifact = pack(stagePackage, packed);
    assert.deepEqual(checkEsmPack(prepared, artifact.files), [], `${manifest.name}: release pack contract`);
    tarballs.push(artifact.path);
    if (publicConsumers.has(manifest.name)) {
      for (const subpath of Object.keys(manifest.exports)) {
        if (subpath === './package.json') continue;
        assert.ok(subpath === '.' || subpath.startsWith('./'), 'expected explicit public subpaths');
        specifiers.push(manifest.name + (subpath === '.' ? '' : subpath.slice(1)));
      }
    }
  }

  await writeFile(join(consumer, 'package.json'), JSON.stringify({
    name: 'supacloud-esm-installed-consumer', version: '0.0.0', private: true, type: 'module',
  }));
  run('npm', ['install', '--ignore-scripts', '--no-audit', '--no-fund',
    '--prefer-offline', '--fetch-retries=5', '--fetch-retry-mintimeout=20000', '--fetch-retry-maxtimeout=120000',
    ...(sdkOnly ? ['--engine-strict', '@supabase/supabase-js@2.118.0'] : ['@angular/core@22.2.4']), ...tarballs], consumer);
  if (sdkOnly) {
    for (const name of ['@angular/core', '@supacloud/app', '@supacloud/compiler', '@supacloud/delivery']) {
      await assert.rejects(lstat(join(consumer, 'node_modules', name)), { code: 'ENOENT' },
        `${name}: SDK consumers must not acquire server-only dependencies`);
    }
  }
  for (const [name, expected] of siblings) {
    const path = join(consumer, 'node_modules', name);
    assert.equal((await lstat(path)).isSymbolicLink(), false, `${name}: installation must not be a workspace link`);
    const installed = JSON.parse(await readFile(join(path, 'package.json'), 'utf8'));
    assert.equal(installed.version, expected.version, `${name}: installation must use the candidate tarball`);
  }

  await writeFile(join(consumer, 'bridge.cjs'), 'module.exports = () => import("@supacloud/app");\n');
  await writeFile(join(consumer, 'consumer.mjs'), `
import assert from 'node:assert/strict';
import { realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
const specifiers = ${JSON.stringify(specifiers)};
const installedRoot = realpathSync(resolve('node_modules')) + sep;
for (const specifier of specifiers) {
  const path = realpathSync(fileURLToPath(import.meta.resolve(specifier)));
  assert.ok(path.startsWith(installedRoot), specifier + ': must resolve inside the isolated installation');
  await import(specifier); // Type-only subpaths may legitimately export an empty namespace.
}
if (!${sdkOnly}) {
const app = await import('@supacloud/app');
const bridge = createRequire(import.meta.url)('./bridge.cjs');
const fromCommonJs = await bridge();
assert.equal(typeof app.InjectionToken, 'function');
assert.equal(typeof (await import('@supacloud/compiler')).analyzeProject, 'function');
assert.ok(Object.keys(await import('@supacloud/js')).length > 0);
assert.strictEqual(app.InjectionToken, fromCommonJs.InjectionToken);
const shared = await import('@supacloud/contracts/client');
const appContracts = await import('@supacloud/app/contracts');
const sdkContracts = await import('@supacloud/js/contracts');
assert.equal(typeof shared.createAuthoritativeCommandClient, 'function');
assert.strictEqual(appContracts.createAuthoritativeCommandClient, shared.createAuthoritativeCommandClient);
assert.strictEqual(sdkContracts.createAuthoritativeCommandClient, shared.createAuthoritativeCommandClient);
}
console.log('Installed ESM entrypoints and shared identities passed: ' + specifiers.length);
`);
  for (const runtime of ['node', 'bun']) console.log(`${runtime}: ${run(runtime, ['consumer.mjs'], consumer).trim()}`);

  await writeSdkConsumers(consumer);
  for (const runtime of ['node', 'bun']) {
    for (const fixture of ['sdk-require-first.cjs', 'sdk-import-first.mjs']) {
      console.log(`${runtime}: ${run(runtime, [fixture], consumer).trim()}`);
    }
  }

  await writeFile(join(consumer, 'sdk-supabase.cjs'), `
const assert = require('node:assert/strict');
const { createClient, FunctionsHttpError } = require('@supabase/supabase-js');
const { createSupaCloudClient } = require('@supacloud/js');
(async () => {
  let calls = 0;
  const response = new Response(JSON.stringify({ error: 'invalid input' }), {
    status: 400, headers: { 'content-type': 'application/json' },
  });
  const supabase = createClient('https://sdk-compat.example.invalid', 'test-anon-key', {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    global: { fetch: async () => { calls++; return response; } },
  });
  const sdk = createSupaCloudClient({ supabase, projectRef: 'abcd1234',
    managementApiUrl: 'https://management.example.invalid' });
  assert.notEqual(typeof sdk.then, 'function', 'SDK factory must remain synchronous');
  await assert.rejects(sdk.tasks.submit('worker', { body: {} }), error => {
    assert.ok(error instanceof FunctionsHttpError, 'preserve official CJS Supabase error');
    assert.strictEqual(error.context, response, 'preserve response context across module formats');
    return true;
  });
  assert.equal(calls, 1, 'module interop must not introduce a retry');
  console.log('CJS Supabase client + CJS SDK behavior passed');
})().catch(error => { console.error(error); process.exitCode = 1; });
`);
  for (const runtime of ['node', 'bun']) console.log(run(runtime, ['sdk-supabase.cjs'], consumer).trim());

  await writeFile(join(consumer, 'consumer.ts'), specifiers.map((specifier, index) =>
    `import * as API${index} from ${JSON.stringify(specifier)};\nexport const exports${index}: string[] = Object.keys(API${index});`
  ).join('\n') + (sdkOnly ? '' : '\nimport { InjectionToken } from "@supacloud/app";\nexport const token = new InjectionToken<string>("esm-consumer");\n'));
  await writeFile(join(consumer, 'tsconfig.json'), JSON.stringify({
    compilerOptions: {
      target: 'ES2022', module: 'ESNext', moduleResolution: 'bundler', strict: true,
      noEmit: true, skipLibCheck: true, types: ['node'],
    }, files: ['./consumer.ts'],
  }));
  // Pack the resolved Node types directory, rather than persisting a workspace
  // link or asking Bun to reinstall the candidate SDK dependency graph.
  const compilerPackage = sdkOnly ? 'supacloud-js' : 'app';
  const nodeTypes = pack(resolve(root, 'packages', compilerPackage, 'node_modules', '@types', 'node'), raw);
  run('npm', ['install', '--ignore-scripts', '--no-audit', '--no-fund', '--save-dev',
    '--prefer-offline', '--fetch-retries=5', '--fetch-retry-mintimeout=20000', '--fetch-retry-maxtimeout=120000',
    nodeTypes.path, 'typescript@5.8.3'], consumer);
  checkConsumerTypes(consumer, resolve(root, 'packages', compilerPackage), run);
  await writeFile(join(consumer, 'browser.ts'), [
    ...(sdkOnly ? [] : ['export { HttpClient } from "@supacloud/app/browser";']),
    'export { createAuthoritativeCommandClient } from "@supacloud/js/contracts";',
    'export { createSupaCloudClient } from "@supacloud/js";',
    'export { TaskEventError } from "@supacloud/js/task-events";',
    'export { observeQuery, observeTask } from "@supacloud/js/reactive";',
  ].join('\n'));
  run('bun', ['build', 'browser.ts', '--target', 'browser', '--format', 'esm', '--outfile', 'browser.mjs'], consumer);
  console.log('Installed declaration consumer and browser bundle passed.');
} finally {
  await rm(scratch, { recursive: true, force: true });
}
