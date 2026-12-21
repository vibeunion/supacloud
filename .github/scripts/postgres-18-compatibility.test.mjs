import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const workflowsDir = fileURLToPath(new URL('../workflows/', import.meta.url));

// supacloud-platformd depends on supacloud-pingap-edge, whose pingap-config
// dependency builds etcd-client through prost-build. Every job that compiles
// those crates needs protoc; a warm rust-cache can hide a missing installer.
const PROTOBUF_COMPILER_CRATES = ['supacloud-platformd', 'supacloud-pingap-edge'];

function parseWorkflow(path) {
  const parsed = spawnSync('bun', ['--no-env-file', '-e',
    'console.log(JSON.stringify(Bun.YAML.parse(await Bun.file(process.argv[1]).text())))',
    path,
  ], { encoding: 'utf8', timeout: 5000 });
  assert.equal(parsed.status, 0, parsed.stderr);
  return JSON.parse(parsed.stdout);
}

function runScript(step) {
  const run = step.run;
  if (typeof run === 'string') return run;
  const entries = Object.values(run ?? {});
  return entries.filter(entry => typeof entry === 'string').join('\n');
}

function steps(job) {
  return Array.isArray(job.steps) ? job.steps : [];
}

function jobText(job) {
  return steps(job).map(runScript).join('\n');
}

function installsProtoc(job) {
  return steps(job).some(step => /apt-get install[^\n]*protobuf-compiler|protoc/i.test(runScript(step)));
}

function buildsProtoCrate(job) {
  const text = jobText(job);
  if (!/\bcargo\s+(build|test|run|check|clippy|install)\b/.test(text)) return false;
  return PROTOBUF_COMPILER_CRATES.some(crate => text.includes(crate));
}

test('every workflow job that builds platformd or pingap-edge installs protoc', () => {
  const violations = [];
  for (const file of readdirSync(workflowsDir).filter(name => name.endsWith('.yml'))) {
    const workflow = parseWorkflow(join(workflowsDir, file));
    for (const [id, job] of Object.entries(workflow.jobs ?? {})) {
      if (!buildsProtoCrate(job)) continue;
      if (!installsProtoc(job)) violations.push(`${file}#${id}`);
    }
  }
  assert.deepEqual(violations, []);
});

test('the PostgreSQL 18 compatibility job installs protoc before building platformd', () => {
  const workflow = parseWorkflow(join(workflowsDir, 'management-api.yml'));
  const job = workflow.jobs['postgres-18-compatibility'];
  assert.ok(job, 'postgres-18-compatibility job must exist');
  const list = steps(job);
  const installIndex = list.findIndex(step => /protobuf-compiler/.test(runScript(step)));
  const buildIndex = list.findIndex(step => /\bsupacloud-platformd\b/.test(runScript(step)));
  assert.notEqual(installIndex, -1, 'postgres-18-compatibility must install protoc');
  assert.notEqual(buildIndex, -1, 'postgres-18-compatibility must build platformd');
  assert.ok(installIndex < buildIndex, 'protoc must be installed before the platformd build');
});

test('the PostgreSQL 18 compatibility job starts the compose fixture with credentials and waits for health', () => {
  const workflow = parseWorkflow(join(workflowsDir, 'management-api.yml'));
  const job = workflow.jobs['postgres-18-compatibility'];
  // docker/self-host/docker-compose.yml interpolates ${POSTGRES_PASSWORD} with no
  // default; an empty value makes the postgres entrypoint exit and init-db fail
  // with "error connecting to server".
  assert.equal(job.env?.POSTGRES_PASSWORD, 'postgres');
  for (const key of ['JWT_SECRET', 'MASTER_TOKEN', 'SECRETS_ENCRYPTION_KEY', 'DASHBOARD_PASSWORD']) {
    assert.ok(typeof job.env?.[key] === 'string' && job.env[key].length > 0, `${key} must be set for compose interpolation`);
  }
  const list = steps(job);
  const startIndex = list.findIndex(step => /docker compose[^\n]*up -d[^\n]*postgres/.test(runScript(step)));
  const initIndex = list.findIndex(step => /init-db/.test(runScript(step)));
  assert.notEqual(startIndex, -1, 'the compose fixture must be started');
  assert.notEqual(initIndex, -1, 'init-db must run against the fixture');
  assert.ok(startIndex < initIndex, 'the compose fixture must start before init-db');
  const wait = list.slice(startIndex, initIndex).map(runScript).join('\n');
  assert.match(wait, /State\.Health\.Status|pg_isready/, 'the fixture must be waited on before init-db');
  assert.match(wait, /test "\$ready" = "true"|exit 1/, 'the wait must fail closed');
});

test('the protoc installer matches the other Rust build jobs in the workflow', () => {
  const workflow = parseWorkflow(join(workflowsDir, 'management-api.yml'));
  const installer = steps(workflow.jobs['postgres-18-compatibility'])
    .map(runScript)
    .find(run => /protobuf-compiler/.test(run));
  const unitTestInstaller = steps(workflow.jobs['unit-test'])
    .map(runScript)
    .find(run => /protobuf-compiler/.test(run));
  assert.ok(installer, 'postgres-18-compatibility must install its Rust build dependencies');
  assert.equal(installer, unitTestInstaller);
});

test('reviewed workflow files stay parseable', () => {
  for (const file of readdirSync(workflowsDir).filter(name => name.endsWith('.yml'))) {
    const text = readFileSync(join(workflowsDir, file), 'utf8');
    assert.ok(text.includes('jobs:'), `${file} must declare jobs`);
  }
});
