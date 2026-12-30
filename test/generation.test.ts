import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Context } from '@deepseek-ai/cordis';
import Sessions from '@deepseek-ai/dsh-session';
import Projections from '@deepseek-ai/dsh-session-projection';
import Llm, { LlmAdapter, LlmError, ReasoningEffortId } from '@deepseek-ai/dsh-llm';
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm';
import type { CaptureGenerateOptions } from 'opencode-self-improvement/host';
import { createCapture } from '../src/capture.js';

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

test('a coded provider refusal is named by a fixed phrase and never by provider text', async () => {
  const ctx = new Context();
  const opaque = 'pT4kW9sZ2nX7cV5bM1jH8gF3dL6qR0yA';
  let failure: unknown;
  class Provider extends LlmAdapter {
    override async resolveModel(provider: string, model: string) {
      // An unknown model fails here, before a stream exists.
      if (model === 'unprepared') throw failure;
      return { provider, id: model, name: model };
    }
    override async *stream(): AsyncIterable<StreamChunk> { throw failure; }
  }
  try {
    for (const service of [Sessions, Projections, Llm]) await ctx.plugin(service);
    ctx.llm.registerAdapter(['configured'], new Provider());
    const capture = await createCapture(ctx, { shutdownGrantMs: null,
      async verify() { return { shutdownGrantMs: null }; } }, () => {}, () => {});
    const message = async (model: string) => {
      const error = await capture.host.generateText!({ sessionID: 'test', model: { providerID: 'configured', id: model },
        prompt: 'Only this supplied prompt', signal: new AbortController().signal }).then(() => undefined, (e: unknown) => e);
      assert.ok(error instanceof Error);
      assert.equal(error.cause, undefined);
      return error.message;
    };
    const generic = 'Capture provider request failed';
    const phrases = {
      QUOTA: ': quota exhausted', ACCOUNT_QUOTA: ': quota exhausted', AUTH: ': authentication failed',
      UNKNOWN_MODEL: ': model unavailable', MODEL_UNSUPPORTED: ': model unavailable', RATE_LIMIT: ': rate limited',
      // The same model can recover from these, so they must not suspend capture.
      MISSING_CREDENTIAL: '', INVALID_CREDENTIAL: '', ACCOUNT_SIGN_IN_REQUIRED: '', ACCOUNT_TOKEN_INVALID: '',
      NO_ADAPTER: '', SERVER: '', TIMEOUT: '',
    } as const;
    for (const [code, phrase] of Object.entries(phrases)) for (const model of ['model', 'unprepared']) {
      failure = new LlmError(opaque, code as keyof typeof phrases);
      assert.equal(await message(model), generic + phrase, `${code} from ${model}`);
    }
    // One blocked prompt must not stop capture, however dsh reports the 403.
    failure = new LlmError(opaque, 'AUTH', { status: 403 });
    assert.equal(await message('model'), generic);
    for (const text of [`403 ${opaque}`, `OpenAI API error (403): ${opaque}`, `{"code":403,"message":"${opaque}"}`]) {
      failure = new LlmError(text, 'AUTH');
      assert.equal(await message('model'), generic, text);
    }
    // A rejected credential still stops it, even if its text mentions a 403.
    for (const text of [`401 ${opaque} 403`, `OpenAI API error (401): ${opaque}`]) {
      failure = new LlmError(text, 'AUTH');
      assert.equal(await message('model'), generic + phrases.AUTH, text);
    }
    // Only dsh's own error type is trusted, and inspecting others must not throw.
    failure = Object.assign(new Error(opaque), { code: 'AUTH' });
    assert.equal(await message('unprepared'), generic);
    failure = Object.defineProperty(new Error(opaque), 'code', { get() { throw new Error(opaque); } });
    assert.equal(await message('unprepared'), generic);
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
      return model === 'reasoned'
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
    ctx.llm.registerAdapter(['configured'], new Provider());
    const capture = await createCapture(ctx, { shutdownGrantMs: null,
      async verify() { return { shutdownGrantMs: null }; } }, () => {}, () => {});
    const generate = (id: string, options?: CaptureGenerateOptions) =>
      capture.host.generateText!({ sessionID: 'test', model: { providerID: 'configured', id },
        prompt: 'Only this supplied prompt', signal: new AbortController().signal, options });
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
