import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Context } from '@deepseek-ai/cordis';
import Sessions from '@deepseek-ai/dsh-session';
import Projections from '@deepseek-ai/dsh-session-projection';
import Llm, { LlmAdapter, ReasoningEffortId } from '@deepseek-ai/dsh-llm';
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm';
import type { CaptureGenerateOptions } from 'opencode-self-improvement/host';
import { createCapture, parseCaptureOptions } from '../src/capture.js';

test('captureOptions keeps exact refs and supported fields with one redacted warning', t => {
  const warn = t.mock.method(console, 'warn', () => {});
  assert.equal(parseCaptureOptions(undefined).size, 0);
  assert.equal(warn.mock.callCount(), 0);
  const parsed = parseCaptureOptions({
    'p/vendor/m': { temperature: 0, reasoning_effort: 'low', maxTokens: 1, stop: ['x'] },
    'p /vendor/m': { temperature: 1 }, 'p/ vendor/m': { temperature: 1 },
    'p/vendor/m ': { temperature: 1 }, ' p/vendor/m': { temperature: 1 },
    'secret-ref': { temperature: 1 }, 'p/': { temperature: 1 }, '/model': { temperature: 1 },
    'p/list': [], 'p/null': null,
    'p/partial': { temperature: 'secret-value', reasoning_effort: 'medium' },
    'p/bad': { temperature: Infinity, reasoning_effort: 1 },
  });
  assert.deepEqual([...parsed], [
    ['p/vendor/m', { temperature: 0, reasoning_effort: 'low' }],
    ['p/partial', { reasoning_effort: 'medium' }],
  ]);
  assert.equal(warn.mock.callCount(), 1);
  assert.doesNotMatch(JSON.stringify(warn.mock.calls[0].arguments), /secret/);
});

test('native generation rejects incomplete responses and hides opaque provider errors', async () => {
  const ctx = new Context();
  const opaque = 'yM7aV3pD8jH2bQ6xL9tN4wR1kF5sC0eG';
  let mode = 'ok';
  let cancellation = new AbortController();
  class Provider extends LlmAdapter {
    override async resolveModel(provider: string, model: string) { return { provider, id: model, name: model }; }
    override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
      assert.equal(options.signal, cancellation.signal);
      assert.equal(options.tools, undefined);
      assert.equal(options.purpose, 'osi-memory-capture');
      if (mode === 'throw') throw new Error(opaque);
      yield { type: 'reasoning-delta', index: 0, text: 'private reasoning' };
      yield { type: 'text-delta', index: 1, text: '[ ]' };
      if (mode === 'missing-finish') return;
      yield { type: 'finish', reason: { kind: mode === 'truncated' ? 'max-tokens' : 'stop' } };
      if (mode === 'abort-after-finish') cancellation.abort('host_shutdown');
    }
  }
  try {
    for (const service of [Sessions, Projections, Llm]) await ctx.plugin(service);
    ctx.llm.registerAdapter(['configured'], new Provider());
    const capture = await createCapture(ctx, { shutdownGrantMs: null,
      async verify() { return { shutdownGrantMs: null }; } }, () => {}, () => {});
    const generate = () => capture.host.generateText!({ sessionID: 'test', model: { providerID: 'configured', id: 'model' },
      prompt: 'Only this supplied prompt', signal: cancellation.signal });
    assert.equal(await generate(), '[ ]');
    for (mode of ['throw', 'missing-finish', 'truncated', 'abort-after-finish']) {
      cancellation = new AbortController();
      await assert.rejects(generate(), error => {
        assert.ok(error instanceof Error);
        assert.equal(error.message, mode === 'abort-after-finish' ? 'Capture request cancelled' : 'Capture provider request failed');
        assert.equal(error.cause, undefined);
        assert.ok(!String(error).includes(opaque));
        return true;
      });
    }
    capture.stop();
  } finally { await ctx.fiber.dispose(); }
});

test('native generation applies the capture sampling lock to the wire and ignores what the route cannot express', async () => {
  const ctx = new Context();
  const wire: GenerateOptions[] = [];
  const efforts = (['none', 'low', 'medium', 'high'] as const)
    .map(id => ({ id: ReasoningEffortId(id), name: id[0].toUpperCase() + id.slice(1) }));
  class Provider extends LlmAdapter {
    override async resolveModel(provider: string, model: string) {
      if (model === 'off-route') return { provider, id: model, name: model,
        reasoning: { efforts: [{ id: ReasoningEffortId('off'), name: 'Off' }, ...efforts.slice(1)],
          defaultEffort: ReasoningEffortId('high') } };
      return model === 'reasoned' || model === 'vendor/reasoned'
        ? { provider, id: model, name: model,
            reasoning: { efforts, defaultEffort: ReasoningEffortId('high') } }
        : { provider, id: model, name: model };
    }
    override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
      wire.push(options);
      yield { type: 'text-delta', index: 0, text: '[]' };
      yield { type: 'finish', reason: { kind: 'stop' } };
    }
  }
  try {
    for (const service of [Sessions, Projections, Llm]) await ctx.plugin(service);
    ctx.llm.registerAdapter(['configured', 'other'], new Provider());
    const entries = parseCaptureOptions({
      'configured/vendor/reasoned': { temperature: 0.35, reasoning_effort: 'low' },
      'configured/plain': { reasoning_effort: 'medium' },
      'configured/off-route': { reasoning_effort: 'none' },
    });
    const capture = await createCapture(ctx, { shutdownGrantMs: null,
      async verify() { return { shutdownGrantMs: null }; } }, () => {}, () => {}, entries);
    const generate = (id: string, options?: CaptureGenerateOptions, providerID = 'configured') =>
      capture.host.generateText!({ sessionID: 'test', model: { providerID, id },
        prompt: 'Only this supplied prompt', signal: new AbortController().signal, options });
    await generate('vendor/reasoned');
    assert.equal(wire.at(-1)!.temperature, 0.35);
    assert.equal(wire.at(-1)!.reasoningEffort, 'low');
    await generate('vendor/reasoned', { temp: 0 });
    assert.equal(wire.at(-1)!.temperature, 0);
    assert.equal(wire.at(-1)!.reasoningEffort, 'low');
    await generate('vendor/reasoned', { thinking: 'off' });
    assert.equal(wire.at(-1)!.temperature, 0.35);
    assert.equal(wire.at(-1)!.reasoningEffort, 'none');
    // An unsupported lock leaves the route default in place of the entry's effort.
    await generate('vendor/reasoned', { thinking: 'ultra' });
    assert.equal(wire.at(-1)!.temperature, 0.35);
    assert.equal(wire.at(-1)!.reasoningEffort, 'high');
    await generate('vendor/reasoned', undefined, 'other');
    assert.equal(wire.at(-1)!.temperature, undefined);
    assert.equal(wire.at(-1)!.reasoningEffort, 'high');
    await generate('plain');
    assert.equal(wire.at(-1)!.reasoningEffort, undefined);
    await generate('off-route');
    assert.equal(wire.at(-1)!.reasoningEffort, 'off');
    // The lock reaches the wire and beats the route's materialized default effort.
    assert.equal(await generate('reasoned', { temp: 0, thinking: 'off' }), '[]');
    assert.equal(wire.at(-1)!.temperature, 0);
    assert.equal(wire.at(-1)!.reasoningEffort, 'none');
    // Knob absent: today's behavior stays byte-identical (default effort materializes, no temperature).
    assert.equal(await generate('reasoned'), '[]');
    assert.equal(wire.at(-1)!.temperature, undefined);
    assert.equal(wire.at(-1)!.reasoningEffort, 'high');
    // A route that cannot express a field ignores it; capture still succeeds.
    assert.equal(await generate('plain', { temp: 0.25, thinking: 'off' }), '[]');
    assert.equal(wire.at(-1)!.temperature, 0.25);
    assert.equal(wire.at(-1)!.reasoningEffort, undefined);
    // Temperature alone rides independently of any effort.
    assert.equal(await generate('reasoned', { temp: 0.75 }), '[]');
    assert.equal(wire.at(-1)!.temperature, 0.75);
    assert.equal(wire.at(-1)!.reasoningEffort, 'high');
    // An unknown thinking value the route does not advertise is ignored the same way.
    assert.equal(await generate('reasoned', { thinking: 'ultra' }), '[]');
    assert.equal(wire.at(-1)!.temperature, undefined);
    assert.equal(wire.at(-1)!.reasoningEffort, 'high');
    capture.stop();
  } finally { await ctx.fiber.dispose(); }
});
