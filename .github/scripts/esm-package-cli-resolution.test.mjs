import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { resolveLiteCommand } from '../../packages/cli/src/shared/tools/lite-cli-command.ts';

test('explicit SUPACLOUD_STANDALONE_BIN takes priority over SUPACLOUD_LITE_CLI_BIN and PATH', async t => {
  const workdir = await mkdtemp(join(tmpdir(), 'supacloud-standalone-bin-'));
  t.after(() => rm(workdir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }));

  assert.deepEqual(
    resolveLiteCommand(workdir, {
      SUPACLOUD_STANDALONE_BIN: ' /opt/supacloud/bin/supacloud-standalone ',
      SUPACLOUD_LITE_CLI_BIN: '/opt/legacy/supacloud-lite',
    }),
    ['/opt/supacloud/bin/supacloud-standalone'],
  );
  assert.deepEqual(
    resolveLiteCommand(workdir, { SUPACLOUD_LITE_CLI_BIN: ' /opt/custom/supacloud-standalone ' }),
    ['/opt/custom/supacloud-standalone'],
  );
});

test('rejects NUL bytes in explicit binary overrides and defaults to supacloud-standalone on PATH', async t => {
  const workdir = await mkdtemp(join(tmpdir(), 'supacloud-standalone-path-'));
  t.after(() => rm(workdir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }));

  assert.throws(() => resolveLiteCommand(workdir, { SUPACLOUD_STANDALONE_BIN: 'bad\0path' }), /Invalid SUPACLOUD_STANDALONE_BIN/);
  assert.throws(() => resolveLiteCommand(workdir, { SUPACLOUD_LITE_CLI_BIN: 'bad\0path' }), /Invalid SUPACLOUD_LITE_CLI_BIN/);
  assert.deepEqual(resolveLiteCommand(workdir, {}), ['supacloud-standalone']);
});
