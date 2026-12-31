import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, readFileSync, writeFileSync, unlinkSync, renameSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { execFileSync } from 'node:child_process';
import { build } from 'esbuild';
import { cliFixture } from './helpers/cli.js';

const VERSION_DECLARATION = /ADAPTER_API_VERSION\w* = "0\.1\.0"/;

/** Locate the file that declares the version inside the engine artifact this runtime actually loads. */
function resolveVersionDeclaration(engine: string): string {
  const manifest = JSON.parse(readFileSync(join(engine, 'package.json'), 'utf8'));
  const host = manifest.exports['./host'];
  const entry = typeof host === 'string' ? host : host.node ?? host.default;
  assert.equal(typeof entry, 'string', 'the installed engine must expose a ./host entry');
  const seen = new Set<string>();
  const pending = [resolve(engine, entry)];
  while (pending.length) {
    const file = pending.pop()!;
    if (seen.has(file) || !existsSync(file)) continue;
    seen.add(file);
    const text = readFileSync(file, 'utf8');
    if (VERSION_DECLARATION.test(text)) return file;
    for (const match of text.matchAll(/(?:^|[\s;])(?:export|import)\b[^;]*?from\s*["'](\.[^"']+)["']/g)) {
      pending.push(resolve(dirname(file), match[1]));
    }
  }
  throw new Error(`no module in ${engine} declares the adapter API version`);
}

test('packed adapter installs outside checkout and runs under plain Node', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-package-'));
  const npmCli = process.env.npm_execpath;
  assert.ok(npmCli, 'Run with npm test so the native npm CLI entry point is available');
  const npm = (args: string[], cwd: string) => execFileSync(process.execPath, [npmCli, ...args], {
    cwd, encoding: 'utf8', timeout: 180_000, stdio: 'pipe',
  });
  try {
    const packed = JSON.parse(npm(['pack', '--ignore-scripts', '--json', '--pack-destination', root], process.cwd()))[0];
    assert.ok(packed.files.some((f: { path: string }) => f.path === 'cordis.patch.yml'));
    assert.ok(!packed.files.some((f: { path: string }) => /(^|\/)(test|node_modules|\.artifacts)\//.test(f.path)));
    const source = JSON.parse(readFileSync('package.json', 'utf8'));
    // Exercise the documented registry peer, not a source checkout or archive.
    assert.equal(source.dependencies['opencode-self-improvement'], undefined);
    assert.match(source.peerDependencies['opencode-self-improvement'], /^\d+\.\d+\.\d+(?:-[\w.-]+)?(?:\+[\w.-]+)?$/,
      'pin an exact engine peer, not a compatibility range');
    assert.equal(source.devDependencies['opencode-self-improvement'], source.peerDependencies['opencode-self-improvement'],
      'development and installed consumers must use the same registry release');
    const engine = `opencode-self-improvement@${source.devDependencies['opencode-self-improvement']}`;
    writeFileSync(join(root, 'package.json'), JSON.stringify({ private: true, type: 'module' }));
    npm(['install', '--ignore-scripts', '--no-audit', '--no-fund', join(root, packed.filename),
      engine,
      '@deepseek-ai/dsh-tool-executor-native@0.2.2-rc.5', '@deepseek-ai/dsh-agent-loop@0.2.2-rc.5',
      '@deepseek-ai/dsh-session-projection@0.2.2-rc.5'], root);
    const manifest = JSON.parse(readFileSync(join(root, 'node_modules/ocsi-dsh/package.json'), 'utf8'));
    assert.equal(manifest.dsh.bundle.patch, './cordis.patch.yml');
    const installedEngine = join(root, 'node_modules/opencode-self-improvement');
    const lockedEngine = JSON.parse(readFileSync(join(root, 'package-lock.json'), 'utf8'))
      .packages['node_modules/opencode-self-improvement'];
    const expectedEngine = JSON.parse(readFileSync('package-lock.json', 'utf8'))
      .packages['node_modules/opencode-self-improvement'];
    assert.equal(lockedEngine.resolved,
      `https://registry.npmjs.org/opencode-self-improvement/-/opencode-self-improvement-${source.peerDependencies['opencode-self-improvement']}.tgz`);
    assert.equal(lockedEngine.integrity, expectedEngine.integrity, 'the clean consumer must install the pinned registry artifact');
    assert.equal(JSON.parse(readFileSync(join(installedEngine, 'package.json'), 'utf8')).version,
      source.peerDependencies['opencode-self-improvement'], 'the installed engine must satisfy the exact peer');
    // Compile only the test driver. The installed adapter loads its TS engine
    // itself: no global --import tsx or source-checkout aliases in this process.
    await build({ entryPoints: ['test/fixtures/native.ts'], outfile: join(root, 'scenario.mjs'), format: 'esm', platform: 'node', packages: 'external' });
    execFileSync(process.execPath, [join(root, 'scenario.mjs')], {
      cwd: root, timeout: 60_000, stdio: 'pipe',
      env: { ...process.env, DSH_ADAPTER_TEST_ROOT: root, OPENCODE_MEMORY_DIR: join(root, 'memory'),
        DSH_ADAPTER_MODULE: 'ocsi-dsh' },
    });
    const loopRoot = join(root, 'agent-loop');
    mkdirSync(loopRoot);
    await build({ entryPoints: ['test/fixtures/agent-loop.ts'], outfile: join(root, 'agent-loop.mjs'), format: 'esm', platform: 'node', packages: 'external' });
    execFileSync(process.execPath, [join(root, 'agent-loop.mjs')], {
      cwd: root, timeout: 60_000, stdio: 'pipe',
      env: { ...process.env, DSH_ADAPTER_TEST_ROOT: loopRoot, OPENCODE_MEMORY_DIR: join(loopRoot, 'memory'),
        DSH_ADAPTER_MODULE: 'ocsi-dsh' },
    });
    const captureRoot = join(root, 'capture');
    mkdirSync(captureRoot);
    const cli = cliFixture(root);
    await build({ entryPoints: ['test/fixtures/capture.ts'], outfile: join(root, 'capture.mjs'), format: 'esm', platform: 'node', packages: 'external' });
    execFileSync(process.execPath, [join(root, 'capture.mjs')], {
      cwd: root, timeout: 60_000, stdio: 'pipe',
      env: { ...process.env, DSH_ADAPTER_TEST_ROOT: captureRoot, OPENCODE_MEMORY_DIR: join(captureRoot, 'memory'),
        DSH_CAPTURE_TEST_CLI: cli, DSH_ADAPTER_MODULE: 'ocsi-dsh' },
    });

    await build({ entryPoints: ['test/fixtures/version-rejection.ts'], outfile: join(root, 'reject-version.mjs'),
      format: 'esm', platform: 'node', packages: 'external' });
    const rejectVersion = (mode: string, version = '') => execFileSync(process.execPath, [join(root, 'reject-version.mjs')], {
      cwd: root, timeout: 60_000, stdio: 'pipe', env: { ...process.env,
        OPENCODE_MEMORY_DIR: join(root, `rejected-${mode}-${version}-store`),
        DSH_VERSION_REJECTION: mode, DSH_REJECTED_API: version },
    });
    // Deliberate fault in this disposable installed artifact, not a mock guard.
    // Replace the file to avoid modifying any package-manager hardlinked cache.
    const versionFile = resolveVersionDeclaration(installedEngine);
    const original = readFileSync(versionFile, 'utf8');
    const replaceVersion = (value: string) => { unlinkSync(versionFile); writeFileSync(versionFile, value); };
    try {
      for (const version of ['0.0.9', '0.1.1', '0.2.0']) {
        const changed = original.replace(/(ADAPTER_API_VERSION\w* = )"0\.1\.0"/, `$1"${version}"`);
        assert.notEqual(changed, original, 'update the fault injection when the public API changes');
        replaceVersion(changed);
        rejectVersion('mismatch', version);
      }
    } finally { replaceVersion(original); }

    // Exercise an actual older registry artifact that lacks /host.
    // No dependency-tree or manifest imitation of this failure.
    const legacy = join(root, 'legacy-engine');
    mkdirSync(legacy);
    const registry = JSON.parse(npm(['pack', 'opencode-self-improvement@0.41.1', '--ignore-scripts',
      '--json', '--pack-destination', legacy], root))[0];
    execFileSync('tar', ['-xf', join(legacy, registry.filename), '-C', legacy]);
    const registryManifest = JSON.parse(readFileSync(join(legacy, 'package/package.json'), 'utf8'));
    assert.equal(registryManifest.version, '0.41.1');
    assert.equal(registryManifest.exports['./host'], undefined);
    const savedEngine = join(root, 'saved-engine');
    renameSync(installedEngine, savedEngine);
    try {
      renameSync(join(legacy, 'package'), installedEngine);
      rejectVersion('missing-export');
    } finally {
      renameSync(installedEngine, join(legacy, 'package'));
      renameSync(savedEngine, installedEngine);
    }
  } finally {
    assert.ok(resolve(root).startsWith(resolve(tmpdir()) + sep));
    rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
  }
});
