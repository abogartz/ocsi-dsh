// Test-only provider at the native LLM waterfall. The profile still prepares
// its declared model and runs its real tools, projections and shutdown path.
import assert from 'node:assert/strict';
import { appendFileSync } from 'node:fs';
export const name = 'profile-test-provider';
export const inject = ['llm'];
export const fact = 'For the azurite workspace, always use pnpm to install dependencies and run project scripts.';
const text = function* (value) {
  yield { type: 'block-start', index: 0, blockType: 'text' };
  yield { type: 'text-delta', index: 0, text: value };
  yield { type: 'block-end', index: 0, block: { type: 'text', text: value } };
  yield { type: 'finish', reason: { kind: 'stop' } };
};
export function apply(ctx, config) {
  const record = event => appendFileSync(config.records, JSON.stringify({ event }) + '\n');
  let calls = 0;
  let summaryCalls = 0;
  let previousSystem;
  let previousTools;
  ctx.on('llm/stream', async function* (request) {
    if (request.purpose === 'compaction') {
      record('summary_entered');
      assert.equal(request.provider, 'profile-test');
      assert.equal(request.model, 'scripted');
      assert.ok(JSON.stringify(request.messages.filter(m => m.role === 'system')) === previousSystem, 'summary prefix differs');
      record('summary_prefix_preserved');
      assert.equal(JSON.stringify(request.tools), previousTools);
      const last = JSON.stringify(request.messages.at(-1));
      if (config.scenario === 'compaction') {
        assert.ok(last.includes('Durable memory to preserve in this summary'), 'missing summary anchor');
        assert.ok(last.includes(fact), 'missing summary fact');
        assert.equal((last.match(/Durable memory to preserve/g) ?? []).length, 1);
      } else {
        assert.ok(!last.includes('Durable memory to preserve'));
      }
      const earlierSuccess = summaryCalls >= (config.scenario === 'compaction' ? 2 : 1);
      if (earlierSuccess) assert.ok(request.messages.some(m => m.source?.kind === 'compact-checkpoint'
        && JSON.stringify(m.content).includes('src/pre-compaction-only.ts')), 'earlier file details survive in the native checkpoint');
      summaryCalls++;
      record('summary_anchored_' + summaryCalls);
      if (config.scenario === 'compaction' && summaryCalls === 1) {
        throw new Error('Synthetic summary failure before retry');
      }
      // Leave native summary formatting, source tags and file tracking intact.
      yield* text('## Files and Code\n- src/pre-compaction-only.ts: investigated before the first compaction.\n## Critical Context\n- '
        + (config.scenario === 'compaction' ? fact : 'No durable project memory.') + '\n');
      return;
    }
    if (request.purpose === 'osi-memory-capture') {
      record('capture_started');
      assert.equal(request.temperature, 0.35);
      assert.equal(request.tools, undefined);
      assert.equal(request.system, undefined);
      assert.equal(request.messages.length, 1);
      assert.equal(request.messages[0].role, 'user');
      if (config.scenario === 'shutdown') {
        await new Promise(resolve => {
          if (request.signal.aborted) resolve();
          else request.signal.addEventListener('abort', resolve, { once: true });
        });
        record('capture_cancelled');
        request.signal.throwIfAborted();
      }
      yield* text(JSON.stringify([{ type: 'preference', scope: 'build', content: fact, status: 'settled', kw: ['azurite', 'pnpm'] }]));
      return;
    }
    const system = JSON.stringify(request.messages.filter(m => m.role === 'system'));
    previousSystem = system;
    previousTools = JSON.stringify(request.tools);
    if (config.scenario.includes('compaction')) {
      // Enough history to make a native compact smaller even with framing.
      yield* text('Reviewed README.md. ' + 'Temporary investigation detail. '.repeat(250));
      return;
    }
    if (config.mode === 'native') {
      assert.equal(request.tools.filter(t => t.name.startsWith('memory_')).length, 14);
    } else {
      assert.deepEqual(request.tools.map(t => t.name), ['run_code']);
      assert.ok(system.includes('memory_remember'));
      assert.ok(system.includes('memory_recall'));
    }
    if (config.scenario === 'recall') {
      assert.ok(system.includes(fact), 'saved fact must reach the first outgoing request after restart');
      record('memory_in_system');
    } else if (config.scenario === 'foreign') {
      assert.ok(!system.includes(fact), 'foreign project must not receive the fact');
      assert.ok(!system.includes('Persistent memory (opencode-self-improvement)'));
      record('foreign_isolated');
    }
    if (calls++ === 0 && config.scenario !== 'foreign') {
      const name = config.scenario === 'opt-out' ? 'memory_status' : config.scenario === 'recall' ? 'memory_recall' : 'read';
      const args = name === 'read' ? { file_path: 'README.md' } : name === 'memory_status' ? {} : { query: 'azurite pnpm', max: 20 };
      const program = `await tools.${name}(${JSON.stringify(args)})`;
      // dsh 0.3 replaced a program's top-level return with inspect(...).
      const code = request.tools[0].description.includes('inspect(') ? `inspect(${program})` : `return ${program}`;
      const call = { type: 'tool-call', id: 'profile-tool-call', name: config.mode === 'ptc' ? 'run_code' : name,
        arguments: JSON.stringify(config.mode === 'ptc'
          ? { description: 'Check project convention', code } : args) };
      yield { type: 'block-start', index: 0, blockType: 'tool-call' };
      yield { type: 'tool-call-delta', index: 0, id: call.id, name: call.name, argumentsDelta: call.arguments };
      yield { type: 'block-end', index: 0, block: call };
      yield { type: 'finish', reason: { kind: 'tool-calls' } };
      return;
    }
    if (config.scenario === 'opt-out') {
      assert.match(JSON.stringify(request.messages.filter(m => m.role === 'tool')), /DISABLED by configuration/);
      record('capture_opt_out_verified');
    } else if (config.scenario !== 'foreign') {
      assert.ok(JSON.stringify(request.messages.filter(m => m.role === 'tool')).includes(fact), 'real tool result must contain the fact');
      record(config.scenario === 'recall' ? 'recalled_via_tool' : 'read_grounded');
    }
    yield* text('The azurite repository uses pnpm for dependency installation and project scripts. '
      + 'This is a durable repository convention that applies to future work. '
      + 'I have read and understood the project documentation. No source files have been changed during this evaluation.');
  });
}
