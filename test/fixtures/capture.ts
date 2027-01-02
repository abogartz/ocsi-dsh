import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, readdirSync, watch, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { execFileSync } from 'node:child_process';
import { Context } from '@deepseek-ai/cordis';
import Agents from '@deepseek-ai/dsh-agent';
import AgentLoop from '@deepseek-ai/dsh-agent-loop';
import { SessionId } from '@deepseek-ai/dsh-session';
import Sessions from '@deepseek-ai/dsh-session-store';
import { MemorySessionDataService } from '@deepseek-ai/dsh-agent-loop-testkit';
import Projections from '@deepseek-ai/dsh-session-projection';
import SystemPrompt from '@deepseek-ai/dsh-system-prompt';
import Tools from '@deepseek-ai/dsh-tools';
import * as NativeTools from '@deepseek-ai/dsh-tool-registry-native';
import Llm, { LlmAdapter, LlmError, createUserMessage, ReasoningEffortId, ToolCallId } from '@deepseek-ai/dsh-llm';
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm';

const root = process.env.DSH_ADAPTER_TEST_ROOT!;
const project = join(root, 'project');
const foreign = join(root, 'foreign');
for (const dir of [project, foreign]) {
  mkdirSync(dir, { recursive: true });
  execFileSync('git', ['init', '-q', dir]);
}
// Emulate launch provenance only. Real CLI artifacts are audited below; the
// actual agent loop, provider dispatch and capture are not mocked callbacks.
process.argv[1] = process.env.DSH_CAPTURE_TEST_CLI!;
const fact = 'For this repository, always use pnpm to install dependencies and run project scripts.';
writeFileSync(join(project, 'README.md'), fact);
const opaque = 'xQ9m2Nv7La4Tz8Rw6Bc3Yp5Ds1Hk0UeF';
const reasoning = 'REASONING_ONLY_CANARY_NEVER_CAPTURE';
const evidenceDir = join(process.env.OPENCODE_MEMORY_DIR!, 'evidence');
mkdirSync(evidenceDir, { recursive: true });
const evidence = () => readdirSync(evidenceDir).filter(f => f.endsWith('.logfmt'))
  .map(f => readFileSync(join(evidenceDir, f), 'utf8')).join('\n');
function receipt(predicate: (lines: string) => boolean) {
  return new Promise<string>(resolve => {
    const changed = () => { const lines = evidence(); if (predicate(lines)) { watcher.close(); resolve(lines); } };
    const watcher = watch(evidenceDir, changed);
    changed();
  });
}
const finishes = () => (evidence().match(/ev=auto_capture_finish\b/g) ?? []).length;
const text = (value: string): StreamChunk[] => [
  { type: 'block-start', index: 0, blockType: 'text' },
  { type: 'text-delta', index: 0, text: value },
  { type: 'block-end', index: 0, block: { type: 'text', text: value } },
  { type: 'finish', reason: { kind: 'stop' } },
];
const held = new Map<string, { entered: ReturnType<typeof Promise.withResolvers<GenerateOptions>>;
  release: ReturnType<typeof Promise.withResolvers<void>> }>();
for (const id of ['writer', 'shutdown', 'timeout']) held.set(id, {
  entered: Promise.withResolvers<GenerateOptions>(), release: Promise.withResolvers<void>(),
});
const reasoningEfforts = ['none', 'low', 'medium', 'high'].map(id =>
  ({ id: ReasoningEffortId(id), name: id[0].toUpperCase() + id.slice(1) }));
class Provider extends LlmAdapter {
  requests: GenerateOptions[] = [];
  readRequested = false;
  override async resolveModel(provider: string, model: string) {
    return model === 'reasoning-model'
      ? { provider, id: model, name: model,
          reasoning: { efforts: reasoningEfforts, defaultEffort: ReasoningEffortId('high') } }
      : { provider, id: model, name: model };
  }
  override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.requests.push(options);
    if (options.purpose === 'osi-memory-capture') {
      assert.equal(options.system, undefined);
      assert.equal(options.tools, undefined);
      assert.equal(options.messages.length, 1);
      assert.equal(options.messages[0].role, 'user');
      assert.ok(!JSON.stringify(options.messages).includes(reasoning));
      if (String(options.sessionId).startsWith('long-')) {
        assert.match(JSON.stringify(options.messages), /LATE_USER_FACT_46/);
        assert.ok(!JSON.stringify(options.messages).includes('SYNTHETIC_COMPACTION_SUMMARY'));
      }
      if (options.sessionId === 'provider-error') throw new Error(`Credential rejected: ${opaque}`);
      if (options.sessionId === 'provider-refused') throw new LlmError(`Credential rejected: ${opaque}`, 'AUTH', { status: 401 });
      const hold = held.get(String(options.sessionId));
      if (hold) { hold.entered.resolve(options); await hold.release.promise; }
      // Deliberately ignores cancellation; adapter/core must refuse the late answer.
      yield* text(options.sessionId === 'writer'
        ? JSON.stringify([{ type: 'preference', scope: 'build', content: fact, status: 'settled',
          kw: ['README'], guided: true, original: fact }])
        : '[]');
      return;
    }
    if (options.sessionId === 'writer' && !this.readRequested) {
      this.readRequested = true;
      const call = { type: 'tool-call' as const, id: ToolCallId('grounding-read'), name: 'read',
        arguments: JSON.stringify({ file_path: join(project, 'README.md') }) };
      yield { type: 'block-start', index: 0, blockType: 'tool-call' };
      yield { type: 'tool-call-delta', index: 0, id: call.id, name: call.name, argumentsDelta: call.arguments };
      yield { type: 'block-end', index: 0, block: call };
      yield { type: 'finish', reason: { kind: 'tool-calls' } };
      return;
    }
    yield { type: 'block-start', index: 0, blockType: 'reasoning' };
    yield { type: 'reasoning-delta', index: 0, text: reasoning };
    yield { type: 'block-end', index: 0, block: { type: 'reasoning', text: reasoning } };
    yield* text('I understand the repository convention and will use pnpm for dependency installation and script execution. '
      + 'This applies to future work in this repository as well as the current task. I have completed the requested review without changing any files.');
  }
}
const ctx = new Context();
try {
  for (const service of [Llm, Sessions, MemorySessionDataService, Projections, SystemPrompt, Tools, NativeTools, Agents]) {
    await ctx.plugin(service);
  }
  await ctx.plugin(AgentLoop, { agents: [] });
  const provider = new Provider();
  ctx.llm.registerAdapter(['scripted', 'lightweight'], provider);
  ctx.tools.register({ name: 'read', description: 'Read project convention', parameters: { type: 'object' },
    output: { schema: { type: 'string' }, render: (_, value) => [{ type: 'text', text: String(value) }] },
    async execute() { return readFileSync(join(project, 'README.md'), 'utf8'); },
  });
  const plugin = await import(process.env.DSH_ADAPTER_MODULE ?? '../../dist/index.js');
  if (process.env.DSH_CAPTURE_STARTUP_DISPOSAL_TEST) {
    // Hold the startup heartbeat's asynchronous package read after capture has
    // subscribed. Dispose the real fiber while setupMemory is still pending.
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let armed = false;
    const unsubscribe = ctx.on('internal/listener', function (event) {
      if (event === 'session/event') armed = true;
    });
    const originalRead = fs.readFile;
    fs.readFile = (async (...args: Parameters<typeof fs.readFile>) => {
      if (armed && String(args[0]).replaceAll('\\', '/').endsWith('/package.json')) {
        armed = false;
        entered.resolve();
        await release.promise;
      }
      return originalRead(...args);
    }) as typeof fs.readFile;
    syncBuiltinESMExports();
    try {
      const fiber = ctx.plugin(plugin, { options: { autoCapture: true } });
      await entered.promise;
      const disposal = fiber.dispose();
      release.resolve();
      await disposal;
      await receipt(lines => /ev=auto_capture_dispose\b/.test(lines));
      assert.equal(ctx.tools.getAll().filter(tool => tool.name.startsWith('memory_')).length, 0);
    } finally {
      release.resolve();
      fs.readFile = originalRead;
      syncBuiltinESMExports();
      unsubscribe();
    }
  } else if (process.env.DSH_CAPTURE_SETUP_FAILURE_TEST) {
    const register = ctx.tools.register.bind(ctx.tools);
    ctx.tools.register = (tool) => {
      if (tool.name.startsWith('memory_')) throw new Error('scripted setup failure');
      return register(tool);
    };
    await assert.rejects(plugin.apply(ctx), /scripted setup failure/);
    assert.match(evidence(), /auto_capture_disabled.*unverified_host_lifetime/);
  } else {
    const fiber = ctx.plugin(plugin, { directory: project, options: { autoCapture: true,
      captureOptions: {
        'scripted/conversation-model': { temperature: 0.35 },
        'scripted/reasoning-model': { temperature: 0.6, reasoning_effort: 'low' },
      },
      ...(process.env.DSH_CAPTURE_TIMEOUT_TEST ? { captureRequestTimeoutMs: 1_000 } : {}),
      ...(process.env.DSH_CAPTURE_SAMPLING_TEST
        ? { generateOverrides: { options: { temperature: 0, reasoning_effort: 'none' } } } : {}) } });
    await fiber;
    assert.equal(ctx.tools.getAll().filter(t => t.name.startsWith('memory_')).length, 14);
    const handles: Awaited<ReturnType<typeof ctx.agents.create>>[] = [];
    const send = async (id: string, message = fact, directory = project, model = 'conversation-model', origin?: 'subagent') => {
      const handle = await ctx.agents.create({ sessionId: SessionId(id), meta: { cwd: directory, ...(origin ? { origin } : {}) },
        agentOptions: { provider: 'scripted', model } });
      handles.push(handle);
      if (id.startsWith('long-')) {
        const events = Array.from({ length: 45 }, (_, i) => handle.agent.session.append('user/message',
          createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: `Earlier request ${i}` }] }), { surfaceOp: 'append' }));
        if (id === 'long-compacted') handle.agent.session.append('user/message',
          createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'SYNTHETIC_COMPACTION_SUMMARY' }] }),
          { surfaceOp: { op: 'replace', startSeq: events[0].seq, endSeq: events[44].seq }, sourceEventSeqs: events.map(e => e.seq) });
      }
      handle.agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: message }] }));
      await handle.agent.whenIdle();
      return handle;
    };
    const recall = async (agent: (typeof handles)[number]['agent']) => {
      const result = await ctx.tools.execute({ agent, signal: new AbortController().signal, calls: [
        { type: 'tool-call', id: ToolCallId('recall'), name: 'memory_recall', arguments: JSON.stringify({ query: 'pnpm', max: 20 }) },
      ] });
      return JSON.stringify(result);
    };
    if (process.env.DSH_CAPTURE_UNVERIFIED_TEST) {
      const unverified = await send('unverified');
      assert.equal(provider.requests.filter(r => r.purpose).length, 0);
      assert.match(evidence(), /auto_capture_disabled.*unverified_host_lifetime/);
      const status = await ctx.tools.execute({ agent: unverified.agent, signal: new AbortController().signal, calls: [
        { type: 'tool-call', id: ToolCallId('status'), name: 'memory_status', arguments: '{}' },
      ] });
      assert.match(JSON.stringify(status), /dsh automatic capture: DISABLED — unverified host lifetime/);
      assert.ok(!JSON.stringify(status).includes('autoCapture: false'));
    } else if (process.env.DSH_CAPTURE_TIMEOUT_TEST) {
      const count = finishes();
      const done = receipt(lines => (lines.match(/ev=auto_capture_finish\b/g) ?? []).length > count);
      await send('timeout');
      const request = await held.get('timeout')!.entered.promise;
      assert.match(await done, /reason=request_timeout/);
      assert.ok(request.signal?.aborted);
      held.get('timeout')!.release.resolve();
    } else if (process.env.DSH_CAPTURE_SAMPLING_TEST) {
      const completed = finishes();
      const done = receipt(lines => (lines.match(/ev=auto_capture_finish\b/g) ?? []).length > completed);
      await send('sampler', fact, project, 'reasoning-model');
      await done;
      const capture = provider.requests
        .filter(r => r.purpose === 'osi-memory-capture' && r.sessionId === 'sampler').at(-1);
      assert.ok(capture, 'expected an osi-memory-capture request for the sampler session');
      assert.equal(capture.model, 'reasoning-model');
      // The sampling lock beats the route's materialized default effort on the wire.
      assert.equal(capture.temperature, 0);
      assert.equal(capture.reasoningEffort, 'none');
    } else {
      let stops = 0;
      ctx.on('agent/turn-stopping', ({ agent }) => {
        if (agent.id === 'writer' && ++stops === 1) {
          agent.steer(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'FINAL_STEERED_DETAIL' }] }));
        }
      });
      await send('delegated-task', 'MODEL_AUTHORED_TASK: ' + fact, project, 'conversation-model', 'subagent');
      const writer = await send('writer');
      const request = await held.get('writer')!.entered.promise;
      assert.equal(provider.requests.filter(r => r.sessionId === 'delegated-task'
        && r.purpose === 'osi-memory-capture').length, 0);
      assert.equal(stops, 2);
      assert.match(JSON.stringify(request.messages), /FINAL_STEERED_DETAIL/);
      assert.equal(request.model, 'conversation-model');
      assert.equal(request.provider, 'scripted');
      assert.equal(request.temperature, 0.35);
      const primary = provider.requests.filter(r => r.purpose !== 'osi-memory-capture');
      assert.ok(primary.length > 0 && primary.every(r => r.temperature === undefined));
      const done = receipt(lines => /ev=auto_capture_finish\b/.test(lines));
      // Pause the actual filesystem publication after the answer, before persistence.
      // This exercises the real engine's cleanup join without private engine imports.
      const writing = Promise.withResolvers<void>();
      const allowWrite = Promise.withResolvers<void>();
      const originalWrite = fs.writeFile;
      fs.writeFile = async (...args: Parameters<typeof fs.writeFile>) => {
        if (String(args[0]).startsWith(process.env.OPENCODE_MEMORY_DIR!)
          && String(args[1]).includes(fact)) { writing.resolve(); await allowWrite.promise; }
        return originalWrite(...args);
      };
      syncBuiltinESMExports();
      try {
        held.get('writer')!.release.resolve();
        await writing.promise;
        let disposed = false;
        const disposal = fiber.dispose().then(() => { disposed = true; });
        await new Promise<void>(resolve => setImmediate(resolve));
        assert.equal(disposed, false, 'shutdown must join a post-answer filesystem write');
        allowWrite.resolve();
        await disposal;
        await done;
        // README is present only in the real read's file_path, not its output.
        // The file target must reach the ledger to attest this guided candidate.
        assert.match(evidence(), /ev=auto_capture_promoted[^\n]*guided=true/);
      } finally { allowWrite.resolve(); fs.writeFile = originalWrite; syncBuiltinESMExports(); }
      const afterWrite = ctx.plugin(plugin, { options: { autoCapture: false } });
      await afterWrite;
      assert.ok((await recall(writer.agent)).includes(fact), evidence());
      const outsider = await send('foreign', 'pnpm dependency convention', foreign);
      assert.ok(!(await recall(outsider.agent)).includes(fact));
      await afterWrite.dispose();
      // Disabling a verified capture plugin still preserves existing manual tools.
      await fiber.dispose();
      const readerFiber = ctx.plugin(plugin, { directory: project, options: { autoCapture: false } });
      await readerFiber;
      await send('reader', 'Which pnpm dependency convention should I use?');
      assert.ok(provider.requests.at(-1)!.messages.some(m => m.role === 'system' && JSON.stringify(m).includes(fact)));
      await readerFiber.dispose();

      // Profile values arrive untyped. A malformed switch must not arm the
      // provider, even on a verified CLI with a working capture model.
      for (const [index, autoCapture] of ['false', 'true', null, 1, opaque].entries()) {
        const invalid = ctx.plugin(plugin, { options: { autoCapture } });
        await invalid;
        const id = 'invalid-switch-' + index;
        const { agent } = await send(id);
        const status = await ctx.tools.execute({ agent, signal: new AbortController().signal, calls: [
          { type: 'tool-call', id: ToolCallId('status'), name: 'memory_status', arguments: '{}' },
        ] });
        assert.match(JSON.stringify(status), /DISABLED by configuration.*autoCapture must be boolean/);
        assert.ok(!JSON.stringify(status).includes(opaque));
        assert.ok((await recall(agent)).includes(fact));
        await invalid.dispose();
        assert.equal(provider.requests.filter(r => r.sessionId === id && r.purpose === 'osi-memory-capture').length, 0);
      }

      const override = ctx.plugin(plugin, { directory: project, options: {
        captureModel: 'lightweight/cheap-model',
        captureOptions: { 'lightweight/cheap-model': { temperature: 0.7 } },
        generateOverrides: { options: { temperature: 0 } },
      } });
      await override;
      // A coded refusal reaches evidence under its own reason. A plain error stays generic.
      for (const [id, reason] of [['provider-error', 'capture_threw'], ['provider-refused', 'auth_failed']]) {
        const own = (lines: string) => lines.split('\n').filter(line => new RegExp(`(?:^| )session=${id}(?: |$)`).test(line));
        const settled = receipt(lines => own(lines).some(line => line.startsWith('ev=auto_capture_finish ')));
        await send(id);
        const receipts = own(await settled);
        for (const event of ['auto_capture_refused', 'auto_capture_finish']) {
          assert.ok(receipts.some(line => line.startsWith(`ev=${event} `) && new RegExp(` reason=${reason}(?: |$)`).test(line)),
            `expected ${event} with reason=${reason} for ${id}`);
        }
        const failed = provider.requests.find(r => r.sessionId === id && r.purpose === 'osi-memory-capture');
        assert.ok(failed, `expected a capture request for ${id}`);
        assert.equal(failed.provider, 'lightweight');
        assert.equal(failed.model, 'cheap-model');
        assert.equal(failed.temperature, undefined);
      }
      assert.ok(!evidence().includes(opaque));
      for (const id of ['long-original', 'long-compacted']) {
        const completed = finishes();
        const late = receipt(lines => (lines.match(/ev=auto_capture_finish\b/g) ?? []).length > completed);
        await send(id, 'LATE_USER_FACT_46: Always use pnpm when maintaining repository scripts.');
        await late;
        assert.ok(provider.requests.some(r => r.sessionId === id && r.purpose));
      }
      await send('shutdown');
      const pending = await held.get('shutdown')!.entered.promise;
      await send('queued-at-shutdown');
      await override.dispose();
      assert.ok(pending.signal?.aborted, 'shutdown must cancel the provider signal');
      assert.match(evidence(), /reason=host_shutdown/);
      assert.match(evidence(), /ev=auto_capture_skipped.*reason=host_shutdown/);
      held.get('shutdown')!.release.resolve();
      await new Promise<void>(resolve => setImmediate(resolve));
      assert.equal(provider.requests.filter(r => r.sessionId === 'queued-at-shutdown' && r.purpose).length, 0);
      assert.ok(!evidence().includes(opaque));
    }
    await fiber.dispose();
    for (const handle of handles) await handle.dispose();
  }
} finally { await ctx.fiber.dispose(); }
