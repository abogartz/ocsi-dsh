import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, sep, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { cliFixture } from './helpers/cli.js';

test('native capture: settled turn, model route, persistence, isolation, failure and cancellation', () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-capture-'));
  try {
    const cli = cliFixture(root);
    const run = (name: string, extra = {}) => {
      const scenario = join(root, name);
      mkdirSync(scenario);
      const result = spawnSync(process.execPath, ['--import', 'tsx', fileURLToPath(new URL('./fixtures/capture.ts', import.meta.url))], {
        env: { ...process.env, DSH_ADAPTER_TEST_ROOT: scenario, OPENCODE_MEMORY_DIR: join(scenario, 'memory'),
          DSH_CAPTURE_TEST_CLI: cli, ...extra }, timeout: 60_000, encoding: 'utf8', stdio: 'pipe',
      });
      assert.equal(result.status, 0, `${result.error ?? ''}\n${result.stdout}\n${result.stderr}`);
      assert.ok(!(result.stdout + result.stderr).includes('xQ9m2Nv7La4Tz8Rw6Bc3Yp5Ds1Hk0UeF'));
      if (name === 'normal') assert.equal((result.stderr.match(/autoCapture must be boolean/g) ?? []).length, 5);
    };
    run('normal');
    run('startup-disposal', { DSH_CAPTURE_STARTUP_DISPOSAL_TEST: '1' });
    run('timeout', { DSH_CAPTURE_TIMEOUT_TEST: '1' });
    // The launcher's file names change with every dsh build. Find the one that
    // holds the shutdown controller, as the adapter does.
    const lib = dirname(cli);
    const controller = join(lib, readdirSync(lib).find(file => /^profile-boot-.*\.js$/.test(file))!);
    const published = readFileSync(controller, 'utf8');
    const replace = (from: string, to: string) => {
      assert.equal(published.split(from).length, 2, `the launcher must contain "${from}" once`);
      writeFileSync(controller, published.replace(from, to));
    };
    // Code outside the controller may change without turning capture off.
    writeFileSync(controller, `${published}\nfunction unrelated() {}\n`);
    run('sampling', { DSH_CAPTURE_SAMPLING_TEST: '1' });
    replace('5e3', '50');
    run('changed-limit', { DSH_CAPTURE_UNVERIFIED_TEST: '1' });
    replace('createProcessShutdown(dispose);', 'createProcessShutdown(dispose, 50);');
    run('changed-caller', { DSH_CAPTURE_UNVERIFIED_TEST: '1' });
    run('failed-setup', { DSH_CAPTURE_SETUP_FAILURE_TEST: '1' });
  } finally {
    assert.ok(resolve(root).startsWith(resolve(tmpdir()) + sep));
    rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
  }
});
