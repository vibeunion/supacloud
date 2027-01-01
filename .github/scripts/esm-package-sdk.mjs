import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export const SDK_NODE_RANGE = '>=24.0.0';
export const SDK_ENTRYPOINTS = Object.freeze({
  '.': 'index', './task-events': 'task-events', './contracts': 'contracts', './reactive': 'reactive', './realtime': 'realtime',
  './query': 'query', './miniprogram': 'miniprogram', './office': 'office',
});
export const CONTRACTS_ENTRYPOINTS = Object.freeze({ '.': 'index', './client': 'client', './browser': 'browser' });
export const COMMANDS_ENTRYPOINTS = Object.freeze({ '.': 'index', './typebox': 'typebox' });
export const APP_ENTRYPOINTS = Object.freeze({
  '.': 'index', './core': 'core', './contracts': 'contract_client', './browser': 'browser',
  './browser-compat': 'browser_compat', './execution': 'execution', './reactive': 'reactive',
  './rxjs': 'rxjs', './angular': 'angular', './http': 'http', './runtime': 'runtime',
  './aspects': 'aspects', './pending-work': 'pending-work',
});
export const HOST_ENTRYPOINTS = Object.freeze({ '.': 'index', './router': 'router', './schema': 'schema' });
export const AOT_RUNTIME_PACKAGES = Object.freeze({
  '@supacloud/commands': COMMANDS_ENTRYPOINTS,
  '@supacloud/app': APP_ENTRYPOINTS,
  '@supacloud/host': HOST_ENTRYPOINTS,
});
const ALLOWED_AOT_CONDITIONS = new Set(['aot', 'types', 'supacloud-source', 'bun', 'import', 'default']);
export const SDK_SPECIFIERS = Object.freeze(Object.keys(SDK_ENTRYPOINTS).map(
  path => '@supacloud/js' + (path === '.' ? '' : path.slice(1)),
));

/** @param {unknown} value @returns {value is Record<string, unknown>} */
function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Validate Bun `--aot` type-preserving entrypoint contracts for first-party
 * runtime packages whose exports lead with `./dist/<file>.aot.ts`.
 * @param {Record<string, unknown>} manifest
 * @param {Record<string, string>} entries
 * @returns {string[]}
 */
function checkAotRuntimePackageContract(manifest, entries) {
  const name = manifest.name;
  const errors = [];
  if (manifest.main !== './dist/index.js') errors.push(`${name}.main: expected ./dist/index.js`);
  if (manifest.types !== './dist/index.d.ts') errors.push(`${name}.types: expected ./dist/index.d.ts`);
  if (manifest.module !== undefined && manifest.module !== './dist/index.js') {
    errors.push(`${name}.module: expected ./dist/index.js`);
  }
  const exports = manifest.exports;
  if (!isRecord(exports)) return [...errors, `${name}: explicit exports are required`];
  if (Object.keys(exports).sort().join(',') !== Object.keys(entries).sort().join(',')) {
    errors.push(`${name}: public subpaths must match the AOT acceptance inventory`);
  }
  for (const [subpath, file] of Object.entries(entries)) {
    const entry = exports[subpath];
    if (!isRecord(entry)) {
      errors.push(`${name}${subpath}: export entry must declare leading aot condition with types and import targets`);
      continue;
    }
    const keys = Object.keys(entry);
    if (keys[0] !== 'aot' || entry.aot !== `./dist/${file}.aot.ts`) {
      errors.push(`${name}${subpath}: leading aot condition must point to ./dist/${file}.aot.ts`);
    }
    if (entry.types !== `./dist/${file}.d.ts`) {
      errors.push(`${name}${subpath}: types condition must point to ./dist/${file}.d.ts`);
    }
    if (entry.import !== `./dist/${file}.js`) {
      errors.push(`${name}${subpath}: import condition must point to ./dist/${file}.js`);
    }
    if (entry.default !== undefined && entry.default !== `./dist/${file}.js`) {
      errors.push(`${name}${subpath}: default condition must point to ./dist/${file}.js`);
    }
    for (const key of keys) {
      if (!ALLOWED_AOT_CONDITIONS.has(key)) {
        errors.push(`${name}${subpath}: unexpected export condition ${key}`);
      }
    }
    const typesIndex = keys.indexOf('types');
    const importIndex = keys.indexOf('import');
    const defaultIndex = keys.indexOf('default');
    if (typesIndex === -1 || (importIndex !== -1 && typesIndex > importIndex) || (defaultIndex !== -1 && typesIndex > defaultIndex)) {
      errors.push(`${name}${subpath}: types condition must precede import and default conditions`);
    }
  }
  return errors;
}

/**
 * Public client packages publish native MJS/CJS with matching declarations.
 * Installed-consumer processes verify their actual dependency graphs.
 * @param {Record<string, unknown>} manifest
 * @returns {string[]}
 */
export function checkSdkModuleContract(manifest) {
  const name = manifest.name;
  const aotRuntimeEntries = typeof name === 'string' && Object.hasOwn(AOT_RUNTIME_PACKAGES, name)
    ? AOT_RUNTIME_PACKAGES[name]
    : undefined;
  if (aotRuntimeEntries) return checkAotRuntimePackageContract(manifest, aotRuntimeEntries);
  const entries = name === '@supacloud/js' ? SDK_ENTRYPOINTS
    : name === '@supacloud/contracts' ? CONTRACTS_ENTRYPOINTS : undefined;
  if (!entries) return [];
  const errors = [];
  if (name === '@supacloud/js' && (!isRecord(manifest.engines) || manifest.engines.node !== SDK_NODE_RANGE)) {
    errors.push(`${name}: documented Node engine must be ${SDK_NODE_RANGE}`);
  }
  const exports = manifest.exports;
  if (!isRecord(exports)) return [...errors, `${name}: explicit exports are required`];
  if (Object.keys(exports).sort().join(',') !== Object.keys(entries).sort().join(',')) {
    errors.push(`${name}: public subpaths must match the consumer acceptance inventory`);
  }
  for (const [path, file] of Object.entries(entries)) {
    const expected = {
      import: { types: `./dist/${file}.d.mts`, default: `./dist/${file}.mjs` },
      require: { types: `./dist/${file}.d.cts`, default: `./dist/${file}.cjs` },
    };
    const expectedWithAot = {
      aot: `./dist/${file}.aot.ts`,
      ...expected,
    };
    // Exact order prevents a default condition from shadowing either loader,
    // while the leading Bun `aot` condition is required on @supacloud/contracts.
    const serialized = JSON.stringify(exports[path]);
    const valid = name === '@supacloud/contracts'
      ? serialized === JSON.stringify(expectedWithAot)
      : serialized === JSON.stringify(expected) || serialized === JSON.stringify(expectedWithAot);
    if (!isRecord(exports[path]) || !valid) {
      errors.push(`${name}${path}: import/require must point to matching MJS/CJS runtime and declarations${name === '@supacloud/contracts' ? ' with leading aot entrypoint' : ''}`);
    }
  }
  const fallbacks = { main: './dist/index.cjs', module: './dist/index.mjs', types: './dist/index.d.mts' };
  for (const [field, target] of Object.entries(fallbacks)) {
    if (manifest[field] !== target) errors.push(`${name}.${field}: expected ${target}`);
  }
  return errors;
}

/** @param {'require-first' | 'import-first'} order */
export function sdkRuntimeConsumer(order) {
  if (order !== 'require-first' && order !== 'import-first') throw new Error('Invalid SDK loader order');
  const specs = [...SDK_SPECIFIERS, '@supacloud/contracts', '@supacloud/contracts/client', '@supacloud/contracts/browser'];
  const at = (specifier) => specs.indexOf(specifier);
  const header = order === 'require-first' ? `
'use strict';
const assert = require('node:assert/strict');
const specs = ${JSON.stringify(specs)};
// Deliberately before any dynamic import: this proves cold synchronous loading.
const required = specs.map(spec => require(spec));
(async () => {
const imported = await Promise.all(specs.map(spec => import(spec)));
` : `
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const specs = ${JSON.stringify(specs)};
const imported = await Promise.all(specs.map(spec => import(spec)));
const required = specs.map(spec => require(spec));
`;
  return header + `
for (const [index, spec] of specs.entries()) {
  const esm = imported[index], cjs = required[index];
  assert.notEqual(typeof cjs.then, 'function', spec + ': require must not return a Promise');
  assert.ok(Object.keys(esm).length > 0, spec + ': runtime exports must exist');
  assert.deepEqual(Object.keys(cjs).filter(key => key !== '__esModule').sort(),
    Object.keys(esm).filter(key => key !== '__esModule').sort(), spec + ': API parity');
  assert.strictEqual(require(spec), cjs, spec + ': CJS identity');
  assert.strictEqual(await import(spec), esm, spec + ': ESM identity');
  assert.ok(require.resolve(spec).endsWith('.cjs'), spec + ': native CJS resolution');
  for (const key of Object.keys(esm)) assert.equal(typeof cjs[key], typeof esm[key], spec + ': export kind');
}
for (const modules of [required, imported]) {
  assert.equal(typeof modules[${at('@supacloud/js')}].createSupaCloudClient, 'function');
  assert.equal(typeof modules[${at('@supacloud/js/miniprogram')}].createMiniProgramSupaCloudClient, 'function');
  const error = new modules[${at('@supacloud/js/task-events')}].TaskEventError(400, 'COMPATIBILITY_TEST');
  assert.ok(error instanceof modules[${at('@supacloud/js/task-events')}].TaskEventError);
  assert.equal(error.status, 400);
  assert.equal(error.message, 'COMPATIBILITY_TEST');
  for (const key of Object.keys(modules[${at('@supacloud/js/contracts')}])) {
    assert.strictEqual(modules[${at('@supacloud/js/contracts')}][key], modules[${at('@supacloud/contracts/client')}][key], 'contracts: shared protocol identity ' + key);
  }
}
console.log('SDK synchronous require/import compatibility passed: ${order}');
` + (order === 'require-first' ? `
})().catch(error => { console.error(error); process.exitCode = 1; });
` : '');
}

/** @param {boolean} commonjs */
export function sdkTypeConsumer(commonjs) {
  const imports = commonjs
    ? `import sdk = require('@supacloud/js');\nimport events = require('@supacloud/js/task-events');\nimport contracts = require('@supacloud/js/contracts');\nimport upstream = require('@supabase/supabase-js');\nimport reactive = require('@supacloud/js/reactive');\nimport miniprogram = require('@supacloud/js/miniprogram');`
    : `import * as sdk from '@supacloud/js';\nimport * as events from '@supacloud/js/task-events';\nimport * as contracts from '@supacloud/js/contracts';\nimport * as upstream from '@supabase/supabase-js';\nimport * as reactive from '@supacloud/js/reactive';\nimport * as miniprogram from '@supacloud/js/miniprogram';`;
  const oppositeImport = `
import type { SupabaseClient as OppositeClient } from '@supabase/supabase-js' with { "resolution-mode": "${commonjs ? 'import' : 'require'}" };
`;
  return imports + oppositeImport + `
// The normal integration must type-check too, not just reject invalid calls.
const upstreamClient = upstream.createClient('https://sdk-compat.example.invalid', 'test-anon-key', {
  auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
});
export const integratedClient = sdk.createSupaCloudClient({
  supabase: upstreamClient, projectRef: 'abcd1234', managementApiUrl: 'https://management.example.invalid',
});
// The precise caller client and database schema must survive the adapter.
export const sameClientType: typeof upstreamClient = integratedClient.supabase;
export const workflows = new sdk.SupaCloudWorkflowsClient(upstreamClient);
export const artifacts = new sdk.SupaCloudArtifactsClient(upstreamClient);
declare const oppositeClient: OppositeClient;
export const oppositeSdk = sdk.createSupaCloudClient({ supabase: oppositeClient, projectRef: 'abcd1234', managementApiUrl: 'https://management.example.invalid' });
export const preservedOpposite: OppositeClient = oppositeSdk.supabase;

type Database = { public: {
  Tables: { notes: { Row: { id: number; title: string }; Insert: { id?: number; title: string };
    Update: { title?: string }; Relationships: [] } };
  Views: {}; Functions: {}; Enums: {}; CompositeTypes: {};
} };
const typedUpstream = upstream.createClient<Database>('https://sdk-compat.example.invalid', 'test-anon-key');
const typedSdk = sdk.createSupaCloudClient({ supabase: typedUpstream,
  projectRef: 'abcd1234', managementApiUrl: 'https://management.example.invalid' });
export const sameDatabaseType: typeof typedUpstream = typedSdk.supabase;
// @ts-expect-error Database table names must stay checked across the adapter.
typedSdk.supabase.from('missing_table');
export const query = reactive.observeQuery(signal => typedSdk.supabase.from('notes').select('id').abortSignal(signal));
query.subscribe(response => {
  const id: number | undefined = response.data?.[0]?.id;
  // @ts-expect-error Selecting id does not expose title.
  response.data?.[0]?.title;
});
// @ts-expect-error Query observation requires a lazy query factory.
reactive.observeQuery(Promise.resolve({ error: null }));
// These fail if export resolution silently degrades to any.
type IsAny<T> = 0 extends (1 & T) ? true : false;
export const reactiveHasTypes: IsAny<typeof reactive.observeQuery> = false;
export const factoryHasTypes: IsAny<typeof sdk.createSupaCloudClient> = false;
export const miniprogramFactoryHasTypes: IsAny<typeof miniprogram.createMiniProgramSupaCloudClient> = false;
export const contractHasTypes: IsAny<typeof contracts.createAuthoritativeCommandClient> = false;
export const scopeHasTypes: IsAny<typeof contracts.createCommandScope> = false;
export const clientHasTypes: IsAny<ReturnType<typeof sdk.createSupaCloudClient>> = false;
export const resultHasTypes: IsAny<sdk.SupaCloudTaskSnapshot<{ id: string }>['raw']['result']> = false;
export const result: sdk.SupaCloudTaskSnapshot<{ id: string }>['raw']['result'] = { id: 'typed' };
// @ts-expect-error Task result generics must not be erased.
export const badResult: sdk.SupaCloudTaskSnapshot<{ id: string }>['raw']['result'] = { id: 42 };
export const error: Error = new events.TaskEventError(400, 'TEST');
// @ts-expect-error Status must remain a number in both loaders.
new events.TaskEventError('400', 'TEST');
// @ts-expect-error SDK configuration must remain checked.
sdk.createSupaCloudClient(42);
`;
}

/** @param {string} directory */
export async function writeSdkConsumers(directory) {
  for (const [path, source] of Object.entries({
    'sdk-require-first.cjs': sdkRuntimeConsumer('require-first'),
    'sdk-import-first.mjs': sdkRuntimeConsumer('import-first'),
    'sdk-consumer.cts': sdkTypeConsumer(true),
    'sdk-consumer.mts': sdkTypeConsumer(false),
  })) await writeFile(join(directory, path), source);
  await writeFile(join(directory, 'tsconfig.sdk.json'), JSON.stringify({
    compilerOptions: {
      target: 'ES2022', module: 'NodeNext', moduleResolution: 'NodeNext',
      strict: true, noEmit: true, skipLibCheck: false, types: ['node'],
    }, files: ['./sdk-consumer.cts', './sdk-consumer.mts'],
  }));
}

/**
 * Compilation failures must abort acceptance; generating a tsconfig is not a
 * type check. The runner is injectable so regression tests exercise failure.
 * @param {string} consumer
 * @param {string} compilerDirectory
 * @param {(command: string, args: string[], cwd: string) => unknown} run
 */
export function checkConsumerTypes(consumer, compilerDirectory, run) {
  console.log('SDK type matrix: TS 5.8.3 strict libraries; TS 7 consumers with skipLibCheck (upstream WebAuthn conflict).');
  // TS 5.8 is the first stable NodeNext model covering require(ESM). Check
  // the entire declaration graph, including upstream libraries, at that floor.
  run('node', [join(consumer, 'node_modules', 'typescript', 'bin', 'tsc'),
    '-p', join(consumer, 'tsconfig.sdk.json')], consumer);
  // Current upstream auth-js WebAuthn declarations conflict with TS 7 lib.dom.
  // Keep current-compiler consumer/negative/any checks without pretending that
  // its third-party declaration audit passes. The strict floor above still runs.
  run('bun', ['run', 'tsc', '-p', join(consumer, 'tsconfig.sdk.json'), '--skipLibCheck'], compilerDirectory);
  run('bun', ['run', 'tsc', '-p', join(consumer, 'tsconfig.json')], compilerDirectory);
}
