// Full installed CLI/profile regression. Uses scripted inference, never keys.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, readdirSync, watch, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve, join, delimiter, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { fact } from '../test/fixtures/profile-provider.mjs';

const repo = resolve('.');
const npmCli = process.env.npm_execpath;
assert.ok(npmCli, 'Run through npm run test:profile');
const npm = (args, cwd) => execFileSync(process.execPath, [npmCli, ...args], {
  cwd, encoding: 'utf8', timeout: 300_000, stdio: 'pipe',
});
// Cache only the host installation. Every test gets a new profile and store.
const runtime = resolve(process.env.DSH_PROFILE_TEST_RUNTIME ?? '.artifacts/profile-runtime');
console.log('Installing pinned dsh test runtime (cached on subsequent runs)');
mkdirSync(runtime, { recursive: true });
writeFileSync(join(runtime, 'package.json'), JSON.stringify({ private: true, type: 'module', dependencies: {
  '@deepseek-ai/dsh': '0.2.2-rc.5', '@deepseek-ai/dsh-sdk-client': '0.2.2-rc.5', pnpm: '11.28.5',
} }));
npm(['install', '--ignore-scripts', '--no-audit', '--no-fund'], runtime);
const cli = join(runtime, 'node_modules/@deepseek-ai/dsh/lib/bin.js');
const { DeepSeekHarness } = await import(pathToFileURL(join(runtime, 'node_modules/@deepseek-ai/dsh-sdk-client/lib/index.js')).href);
const root = mkdtempSync(join(tmpdir(), 'dsh-profile-'));
const profile = 'adapter-test';
const home = join(root, 'home');
const env = { ...process.env, DSH_HOME: home };
const pathKey = Object.keys(env).find(k => k.toLowerCase() === 'path') ?? 'PATH';
env[pathKey] = join(runtime, 'node_modules/.bin') + delimiter + (env[pathKey] ?? '');
// Clear inherited credentials: the configured endpoint is an unused loopback URL.
delete env.DSH_EVAL_API_KEY;
const dsh = args => execFileSync(process.execPath, [cli, ...args], {
  cwd: root, env, encoding: 'utf8', timeout: 300_000, stdio: 'pipe',
});
const readRows = dir => readdirSync(dir).filter(f => f.endsWith('.logfmt')).map(f => readFileSync(join(dir, f), 'utf8')).join('\n');
function until(dir, predicate) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { watcher.close(); reject(new Error('Scripted profile did not produce the expected receipt')); }, 30_000);
    const check = () => { if (predicate()) { clearTimeout(timer); watcher.close(); resolve(); } };
    const watcher = watch(dir, check); check();
  });
}
try {
  const packed = JSON.parse(npm(['pack', '--ignore-scripts', '--json', '--pack-destination', root], repo))[0];
  const manifest = JSON.parse(readFileSync(join(repo, 'package.json'), 'utf8'));
  const engineVersion = manifest.peerDependencies['opencode-self-improvement'];
  assert.match(engineVersion, /^\d+\.\d+\.\d+$/);
  assert.equal(manifest.devDependencies['opencode-self-improvement'], engineVersion);
  dsh(['--profile', profile, '--from-default-profile', 'sdk', '--dump-config']);
  // Exercise the documented bundle flow and pnpm's default security policy.
  console.log('Installing packed adapter and engine peer into a fresh dsh profile');
  dsh(['plugin', '--profile', profile, 'add', '--ignore-scripts',
    `opencode-self-improvement@${engineVersion}`, join(root, packed.filename)]);
  const installedEngine = JSON.parse(readFileSync(join(home, 'profiles', profile,
    'node_modules/opencode-self-improvement/package.json'), 'utf8'));
  assert.equal(installedEngine.version, engineVersion, 'the fresh pnpm profile must use the registry release');
  console.log(`Installed engine ${installedEngine.version} through the pnpm-backed plugin manager`);
  const config = dsh(['--profile', profile, '--dump-config']);
  assert.match(config, /id: osi-memory/);
  // Apply the README row itself: a stale package name makes dsh silently skip
  // the patch, including a user's opt-out, while still exiting successfully.
  const documentedRow = readFileSync(join(repo, 'README.md'), 'utf8')
    .match(/```yaml\r?\n(- id: osi-memory[\s\S]*?)```/)[1];
  const optOutPatch = join(root, 'documented-opt-out.patch.yml');
  writeFileSync(optOutPatch, documentedRow.replace('autoCapture: true', 'autoCapture: false'));
  for (const mode of ['native', 'ptc']) {
    const store = join(root, mode, 'memory');
    const evidence = join(store, 'evidence');
    mkdirSync(evidence, { recursive: true });
    const project = join(root, mode, 'project');
    const foreign = join(root, mode, 'foreign');
    for (const dir of [project, foreign]) {
      mkdirSync(dir, { recursive: true });
      execFileSync('git', ['init', '--quiet', dir]);
      writeFileSync(join(dir, 'README.md'), fact);
    }
    for (const scenario of ['capture', 'recall', 'foreign', 'shutdown', 'compaction', 'foreign-compaction', 'opt-out']) {
      const records = join(root, mode, `${scenario}.jsonl`);
      writeFileSync(records, '');
      const patch = join(root, mode, `${scenario}.patch.yml`);
      writeFileSync(patch, JSON.stringify([
        { id: 'llm-pi-ai', config: { providers: { 'profile-test': { api: 'openai-completions', baseURL: 'http://127.0.0.1:1/v1',
          models: [{ id: 'scripted', contextWindow: 262144, maxTokens: 4096 }] } } } },
        { id: 'agent-default-model', config: { provider: 'profile-test', model: 'scripted' } },
        { id: 'osi-memory', config: { options: { autoCapture: ['capture', 'shutdown', 'opt-out'].includes(scenario) } } },
        ...(mode === 'ptc' ? [{ id: 'tool-executor-native', disabled: true }, { id: 'tool-executor-ptc', disabled: false },
          { id: 'tool-fs', config: { applyPatch: false } }] : []),
        { insert: [{ id: 'profile-test-provider', name: pathToFileURL(join(repo, 'test/fixtures/profile-provider.mjs')).href,
          config: { mode, scenario, records } }] },
      ]));
      const cwd = scenario.startsWith('foreign') ? foreign : project;
      const harness = new DeepSeekHarness({ dshBin: cli, profile, dshHome: home,
        patches: scenario === 'opt-out' ? [patch, optOutPatch] : [patch],
        processCwd: cwd, cwd, env: { ...env, OPENCODE_MEMORY_DIR: store },
        provider: 'profile-test', model: 'scripted', initializeTimeoutMs: 60_000, requestTimeoutMs: 60_000 });
      try {
        const session = harness.session();
        const result = await session.run(`For the azurite workspace, explain the durable pnpm convention and use the appropriate read or recall tool. Evaluation: ${scenario}.`
          + (scenario.includes('compaction') ? ' Investigated src/pre-compaction-only.ts.'
            + ' Temporary investigation detail about README.md.'.repeat(250) : ''));
        assert.equal(result.finishReason, 'completed', `${mode}/${scenario} must complete`);
        const seen = () => readFileSync(records, 'utf8');
        if (scenario === 'capture') {
          await until(evidence, () => /ev=auto_capture_finish\b/.test(readRows(evidence)));
          assert.match(readRows(evidence), /ev=auto_capture_promoted\b/);
          assert.match(seen(), /read_grounded/);
        } else if (scenario === 'recall') {
          assert.match(seen(), /memory_in_system/);
          assert.match(seen(), /recalled_via_tool/);
        } else if (scenario === 'foreign') {
          assert.match(seen(), /foreign_isolated/);
        } else if (scenario === 'opt-out') {
          assert.match(seen(), /capture_opt_out_verified/);
        } else if (scenario.includes('compaction')) {
          const completions = () => (readRows(evidence).match(/ev=t2_compaction\b/g) ?? []).length;
          const before = completions();
          if (scenario === 'compaction') {
            const failed = await session.run('/compact');
            assert.equal(failed.finishReason, 'error');
            assert.ok(failed.events.some(e => e.type === 'compaction/end' && e.data.error));
            assert.equal(completions(), before, 'failed summary must not finish core bookkeeping');
          }
          for (let pass = 1; pass <= 2; pass++) {
            if (pass > 1) await session.run('Continue reviewing README.md; keep prior file details.');
            const compacted = await session.run('/compact');
            if (compacted.finishReason !== 'completed') {
              const diagnostic = compacted.events.filter(e => e.type === 'compaction/end').map(e => e.data.error ?? '').join('\n');
              console.log({ summaryFailure: {
                shrink: diagnostic.includes('not smaller'), prefix: diagnostic.includes('summary prefix differs'),
                anchor: diagnostic.includes('missing summary anchor'), fact: diagnostic.includes('missing summary fact'),
                readonly: /read only|readonly|not extensible/.test(diagnostic), records: seen(),
              } });
            }
            assert.equal(compacted.finishReason, 'completed', `${mode}/${scenario} compaction ${pass}`);
            assert.match(seen(), new RegExp('summary_anchored_' + (pass + (scenario === 'compaction' ? 1 : 0))));
            assert.ok(compacted.events.some(e => e.type === 'compaction/summary'));
            assert.ok(compacted.events.some(e => e.type === 'compaction/end' && !e.data.error));
            await until(evidence, () => completions() === before + pass);
          }
          assert.ok(!seen().includes('capture_started'), 'anchors do not add an extraction request');
        } else {
          await until(join(root, mode), () => seen().includes('capture_started'));
        }
      } finally { await harness.close(); }
      if (scenario === 'shutdown') {
        assert.match(readFileSync(records, 'utf8'), /capture_cancelled/);
        assert.match(readRows(evidence), /reason=host_shutdown/);
      }
      if (scenario === 'opt-out') {
        assert.ok(!readFileSync(records, 'utf8').includes('capture_started'), 'the documented opt-out must suppress capture');
      }
      console.log(`PASS full CLI ${mode}/${scenario}`);
    }
  }
} finally {
  assert.ok(resolve(root).startsWith(resolve(tmpdir()) + sep));
  rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
}
