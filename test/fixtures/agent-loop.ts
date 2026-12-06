import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { Context } from '@deepseek-ai/cordis';
import Agents from '@deepseek-ai/dsh-agent';
import AgentLoop from '@deepseek-ai/dsh-agent-loop';
import Sessions, { SessionId } from '@deepseek-ai/dsh-session';
import Projections from '@deepseek-ai/dsh-session-projection';
import SystemPrompt from '@deepseek-ai/dsh-system-prompt';
import Tools from '@deepseek-ai/dsh-tools';
import * as Executor from '@deepseek-ai/dsh-tool-executor-native';
import Llm, { LlmAdapter, createUserMessage, ToolCallId } from '@deepseek-ai/dsh-llm';
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm';

const fact = 'When azurite deployment reports a stale manifest: rebuild the project manifest using the cobalt queue before retrying the release.';
const referenceReadback = process.env.DSH_REFERENCE_READBACK === '1';
const referenceFact = 'When preparing operator reports, use Celsius for all temperature values.';
const query = referenceReadback ? 'Celsius temperature operator reports' : 'azurite cobalt deployment';
const text = (value: string): StreamChunk[] => [
  { type: 'block-start', index: 0, blockType: 'text' },
  { type: 'text-delta', index: 0, text: value },
  { type: 'block-end', index: 0, block: { type: 'text', text: value } },
  { type: 'finish', reason: { kind: 'stop' } },
];
const call = (id: string, name: string, args: unknown): StreamChunk[] => [
  { type: 'block-start', index: 0, blockType: 'tool-call' },
  { type: 'tool-call-delta', index: 0, id: ToolCallId(id), name, argumentsDelta: JSON.stringify(args) },
  { type: 'block-end', index: 0, block: { type: 'tool-call', id: ToolCallId(id), name, arguments: JSON.stringify(args) } },
  { type: 'finish', reason: { kind: 'tool-calls' } },
];
class ScriptedProvider extends LlmAdapter {
  requests: GenerateOptions[] = [];
  scripts = new Map<string, StreamChunk[][]>();
  override async resolveModel(provider: string, model: string) { return { provider, id: model, name: model }; }
  override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.requests.push(options);
    const response = this.scripts.get(String(options.sessionId))?.shift();
    assert.ok(response, `Unexpected inference request for ${options.sessionId}`);
    yield* response;
  }
}
const root = process.env.DSH_ADAPTER_TEST_ROOT!;
assert.ok(root);
const project = join(root, 'project');
const foreign = join(root, 'foreign');
for (const directory of [project, foreign]) {
  mkdirSync(directory, { recursive: true });
  execFileSync('git', ['init', '-q', directory]);
}
const ctx = new Context();
try {
  for (const service of [Llm, Sessions, Projections, SystemPrompt, Tools, Executor, Agents]) await ctx.plugin(service);
  await ctx.plugin(AgentLoop, { agents: [] });
  const provider = new ScriptedProvider();
  ctx.llm.registerAdapter(['scripted'], provider);
  const plugin = await import(process.env.DSH_ADAPTER_MODULE ?? '../../dist/index.js');
  const fiber = ctx.plugin(plugin, { directory: project, options: { autoCapture: false } });
  await fiber;
  const failures: unknown[] = [];
  ctx.on('agent/error', event => { failures.push(event.error); });
  const readEntered = Promise.withResolvers<void>();
  const readRelease = Promise.withResolvers<void>();
  ctx.tools.register({ name: 'read', description: 'Controlled project read', parameters: { type: 'object' },
    output: { schema: { type: 'string' }, render: (_, value) => [{ type: 'text', text: String(value) }] },
    async execute(args) {
      if ((args as { hold?: boolean }).hold) { readEntered.resolve(); await readRelease.promise; }
      return 'Verified project documentation';
    },
  });
  const make = (id: string, directory = project) => ctx.agents.create({
    sessionId: SessionId(id), meta: { cwd: directory }, agentOptions: { provider: 'scripted', model: 'test-model' },
  });
  const send = async (id: string, directory = project) => {
    const handle = await make(id, directory);
    handle.agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: query }] }));
    await handle.agent.whenIdle();
    assert.deepEqual(failures, []);
    return handle;
  };
  if (referenceReadback) {
    provider.scripts.set('reference-reader', [text('done')]);
    const reader = await send('reference-reader');
    assert.ok(provider.requests[0].messages.some(m => m.role === 'system' && JSON.stringify(m).includes(referenceFact)),
      'a fresh dsh process must inject memory written by another harness');
    await reader.dispose();
  } else {
    provider.scripts.set('writer', [call('read-1', 'read', {}), call('write-1', 'memory_remember', {
      type: 'learning', scope: 'azurite', content: fact, status: 'settled',
    }), text('done')]);
    const writer = await send('writer');
    assert.equal(provider.requests[0].tools?.filter(t => t.name.startsWith('memory_')).length, 14);
    assert.ok(JSON.stringify(provider.requests.at(-1)?.messages).includes('Remembered:'));
    await writer.dispose();

    // Assert the actual provider request, not merely an intermediate assembly.
    for (const [id, directory, expected] of [['reader', project, true], ['foreign', foreign, false]] as const) {
      provider.scripts.set(id, [text('done')]);
      const handle = await send(id, directory);
      const request = provider.requests.at(-1)!;
      assert.equal(request.messages.some(m => m.role === 'system' && JSON.stringify(m).includes(fact)), expected);
      assert.equal(request.provider, 'scripted');
      assert.equal(request.model, 'test-model');
      await handle.dispose();
    }

    // A stopping notification is not final: another listener can steer another
    // step before the one durable turn/end event is committed.
    let stopping = 0;
    let ended = 0;
    ctx.on('agent/turn-stopping', ({ agent }) => {
      if (agent.id !== 'steered') return;
      if (++stopping === 1) agent.steer(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'one more step' }] }));
    });
    ctx.on('session/event', (session, event) => {
      if (session.id === 'steered' && event.type === 'turn/end') ended++;
    });
    provider.scripts.set('steered', [text('first stop'), text('actual end')]);
    const steered = await send('steered');
    assert.equal(stopping, 2);
    assert.equal(ended, 1);
    await steered.dispose();

    // Unload joins memory work, not an unrelated host read that may never finish.
    provider.scripts.set('draining', [call('held-read', 'read', { hold: true }), text('done')]);
    const draining = await make('draining');
    draining.agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: query }] }));
    await readEntered.promise;
    let disposed = false;
    const disposal = fiber.dispose().then(() => { disposed = true; });
    try {
      // Reach the next event-loop iteration while the read remains blocked. No
      // wall-clock drain deadline is used by the adapter or this assertion.
      await new Promise<void>(resolve => setImmediate(resolve));
      assert.equal(disposed, true, 'an unrelated read must not block unload');
    } finally { readRelease.resolve(); }
    await disposal;
    await draining.agent.whenIdle();
    await draining.dispose();
    assert.equal(ctx.tools.schemas().filter(t => t.name.startsWith('memory_')).length, 0);
    assert.deepEqual(failures, []);
    assert.equal(provider.requests.length, 9, 'capture-disabled integration makes only the scripted conversation calls');
  }
} finally {
  await ctx.fiber.dispose();
}
