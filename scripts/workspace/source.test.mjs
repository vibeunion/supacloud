import * as ts from "../../packages/db/src/typescript.ts";
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { test } from 'node:test';
import { readWorkspace } from './model.mjs';
import { checkSourceBoundaries, importSites, productionSources, publicSubpath } from './source.mjs';
function fixture(t, source, extra = {}) {
  const root = mkdtempSync(resolve(tmpdir(), 'supacloud-source-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const put = (path, data) => { mkdirSync(dirname(resolve(root, path)), { recursive: true }); writeFileSync(resolve(root, path), typeof data === 'string' ? data : JSON.stringify(data)); };
  for (const name of ['client', 'server']) {
    put(`packages/${name}/package.json`, { name: `@test/${name}`, exports: { '.': './src/index.ts', './public': './src/public.ts' }, ...(name === 'client' ? extra : {}) });
    put(`packages/${name}/project.json`, { name: `@test/${name}`, tags: [`type:${name}`] });
    put(`packages/${name}/src/index.ts`, name === 'client' ? source : 'export const value = 1;');
    put(`packages/${name}/src/public.ts`, 'export const value = 1;');
  }
  return { root, put, check: async (rules = []) => (await checkSourceBoundaries(readWorkspace(root), ts, rules)) };
}

test('AST sites include re-exports, type imports, require and literal dynamic imports, not comments or strings', async () => {
  const source = (await ts.createSourceFile('test.ts', `
    // import 'comment';
    const text = "import 'string'";
    import type { A } from 'type';
    export { A } from 'export';
    import C = require('equals');
    type D = import('type-query').D;
    require('require'); require.resolve('resolve');
    import('dynamic'); import(variable);
  `, ts.ScriptTarget.Latest, true));
  assert.deepEqual((await importSites(ts, source)).map((site) => site.specifier), ['type', 'export', 'equals', 'type-query', 'require', 'resolve', 'dynamic', null]);
  assert.equal((await importSites(ts, source)).every((site) => site.line > 0 && site.column > 0), true);
});

test('public exports honor conditions, wildcard specificity, null blocks and traversal rejection', () => {
  const exports = { '.': { import: './index.js' }, './*': './dist/*.js', './internal/*': null, './private': null };
  assert.equal(publicSubpath(exports, '.'), true);
  assert.equal(publicSubpath(exports, './public'), true);
  assert.equal(publicSubpath(exports, './private'), false);
  assert.equal(publicSubpath(exports, './internal/foo'), false);
  assert.equal(publicSubpath(exports, './foo/../private'), false);
  assert.equal(publicSubpath(undefined, './private'), false);
  assert.equal(publicSubpath({ import: './index.js', types: './index.d.ts' }, '.'), true);
  assert.equal(publicSubpath(null, '.'), false);
});

test('declared public package entrypoint passes without inventing an architecture rule', async (t) => {
  const { check } = fixture(t, "import {value} from '@test/server/public';", { dependencies: { '@test/server': 'file:../server' } });
  const report = (await check());
  assert.equal(report.diagnostics.length, 0);
  assert.equal(report.edges.length, 1);
});

test('deep imports and undeclared internal packages produce positioned diagnostics', async (t) => {
  const { check } = fixture(t, "import {value} from '@test/server/src/index';");
  const report = (await check());
  assert.deepEqual(report.diagnostics.map((diagnostic) => diagnostic.code), ['WS_PRIVATE_IMPORT', 'WS_UNDECLARED_IMPORT']);
  assert.equal(report.diagnostics[0].file, 'packages/client/src/index.ts');
  assert.equal(report.diagnostics[0].line, 1);
});

test('relative cross-package paths cannot bypass export checks', async (t) => {
  const { check } = fixture(t, "export {value} from '../../server/src/index';");
  assert.equal((await check()).diagnostics[0].code, 'WS_PRIVATE_IMPORT');
});

test('TypeScript path aliases resolve to the owned source package', async (t) => {
  const { put, check } = fixture(t, "import {value} from '@hidden/server';");
  put('packages/client/tsconfig.json', { compilerOptions: { baseUrl: '.', paths: { '@hidden/*': ['../*/src/index.ts'] } } });
  assert.equal((await check()).diagnostics[0].code, 'WS_PRIVATE_IMPORT');
});

test('the caller supplies existing tag rules; imports cannot evade banned target tags', async (t) => {
  const { check } = fixture(t, "import type {value} from '@test/server';", { dependencies: { '@test/server': '^1' } });
  const report = (await check([{ sourceTag: 'type:client', bannedDependenciesWithTags: ['type:server'], description: 'Client may not import server.' }]));
  assert.equal(report.diagnostics[0].code, 'WS_BOUNDARY_VIOLATION');
  assert.equal(report.diagnostics[0].message, 'Client may not import server.');
});

test('computed imports are explicitly reported as unverified, not silently proven safe', async (t) => {
  const { check } = fixture(t, 'const target = process.argv[2]; import(target);');
  const report = (await check());
  assert.equal(report.notes[0].code, 'WS_DYNAMIC_IMPORT');
  assert.equal(report.diagnostics.length, 0);
});

test('production scan excludes tests, generated sources and fixtures', async (t) => {
  const { root, put, check } = fixture(t, 'export const x = 1;');
  for (const file of ['src/private.test.ts', 'src/private.test-fixtures.ts', 'src/fixtures/private.ts', 'src/generated/private.ts']) put(`packages/client/${file}`, "import '@test/server/private';");
  assert.equal(productionSources(resolve(root, 'packages/client/src')).length, 2);
  assert.equal((await check()).diagnostics.length, 0);
});

test('invalid source and invalid configs fail instead of declaring a clean scan', async (t) => {
  const { put, check } = fixture(t, 'import {');
  assert.equal((await check()).diagnostics[0].code, 'WS_SOURCE_PARSE');
  put('packages/client/tsconfig.json', '{');
  assert.ok((await check()).diagnostics.some((diagnostic) => diagnostic.code === 'WS_TSCONFIG'));
});

test('a declared content mapper is not reported as a tsconfig error', async (t) => {
  const { put, check } = fixture(t, 'export const x = 1;');
  put('packages/client/tsconfig.json', {
    compilerOptions: { moduleResolution: 'bundler' },
    include: ['src/**/*'],
    contentMappers: [{ package: '@sveltejs/ts-content-mapper', extensions: ['.svelte'] }],
  });
  assert.deepEqual((await check()).diagnostics, []);
});
