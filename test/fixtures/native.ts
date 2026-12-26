import assert from 'node:assert/strict';
import { mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { Context } from '@deepseek-ai/cordis';
import SessionStore, { SessionId } from '@deepseek-ai/dsh-session';
import SystemPrompt from '@deepseek-ai/dsh-system-prompt';
import Tools from '@deepseek-ai/dsh-tools';
import * as NativeExecutor from '@deepseek-ai/dsh-tool-executor-native';
import Llm, { ToolCallId, createUserMessage } from '@deepseek-ai/dsh-llm';
import Projections from '@deepseek-ai/dsh-session-projection';
import { agentEvents } from '@deepseek-ai/dsh-agent';
import type { Agent } from '@deepseek-ai/dsh-agent';

async function run() {
  const root = process.env.DSH_ADAPTER_TEST_ROOT!;
  assert.ok(root);
  const directory = join(root, 'project');
  const foreign = join(root, 'foreign');
  for (const path of [directory, foreign]) {
    mkdirSync(path);
    execFileSync('git', ['init', '-q', path]);
  }
  const ctx = new Context();
  try {
    await ctx.plugin(SessionStore);
    await ctx.plugin(SystemPrompt);
    await ctx.plugin(Tools);
    await ctx.plugin(NativeExecutor);
    await ctx.plugin(Llm);
    await ctx.plugin(Projections);
    const plugin = await import(process.env.DSH_ADAPTER_MODULE ?? '../../dist/index.js');
    // Legacy/untyped profile input must not restore a configured owner fallback.
    const fiber = ctx.plugin(plugin, { directory, options: { autoCapture: false } });
    await fiber;
    assert.equal(ctx.tools.schemas().filter(t => t.name.startsWith('memory_')).length, 14);
    // Real Session + native event routing/executor. The agent driver is deliberately
    // absent here: this is an interface integration test, not a live-model run.
    function agent(id: string, cwd?: string): Agent {
      return { id: SessionId(id), session: ctx.sessions.create(SessionId(id), { meta: { cwd } }) } as Agent;
    }
    const first = agent('first', directory);
    const ungrounded = agent('ungrounded', directory);
    let calls = 0;
    async function invoke(who: Agent | undefined, name: string, args: unknown) {
      const batch = await ctx.tools.execute({ agent: who, signal: new AbortController().signal,
        calls: [{ type: 'tool-call', id: ToolCallId(`call-${++calls}`), name, arguments: JSON.stringify(args) }] });
      return batch.results[0].result.content.filter(p => p.type === 'text').map(p => p.text).join('\n');
    }
    ctx.tools.register({ name: 'read', description: 'Scripted read evidence', parameters: { type: 'object' },
      output: { schema: { type: 'string' }, render: (_, value) => [{ type: 'text', text: String(value) }] },
      async execute(args) {
        if ((args as { fail?: boolean }).fail) throw new Error('scripted read failure');
        return 'observed project documentation';
      } });
    await invoke(ungrounded, 'read', { fail: true });
    assert.match(await invoke(ungrounded, 'memory_remember', {
      type: 'learning', scope: 'azurite', status: 'settled',
      content: 'When azurite deployment reports a stale manifest: rebuild the project manifest using the cobalt queue before retrying the release.',
    }), /^Write blocked/);
    await invoke(first, 'read', {});
    const fact = 'When azurite deployment reports a stale manifest: rebuild the project manifest using the cobalt queue before retrying the release.';
    const ownerless = agent('ownerless');
    await invoke(ownerless, 'read', {});
    const refused = await invoke(ownerless, 'memory_remember', {
      type: 'preference', scope: 'ownership', content: 'Always use the OWNERLESS_CANARY tool for this repository.', status: 'settled',
    });
    assert.ok(!refused.startsWith('Remembered:'), refused);
    assert.match(refused, /unresolved|unknown|resolve|repository/i);
    assert.ok(!(await invoke(first, 'memory_recall', { query: 'OWNERLESS_CANARY', max: 20 })).includes('OWNERLESS_CANARY'));
    assert.match(await invoke(first, 'memory_remember', {
      type: 'learning', scope: 'azurite', content: fact, status: 'settled',
    }), /^Remembered:/);
    const globalFact = 'When preparing reports, use Celsius for all temperature values.';
    assert.match(await invoke(first, 'memory_remember', {
      type: 'preference', scope: 'reporting', content: globalFact, status: 'settled', global: true,
    }), /^Remembered:/);
    assert.match(await invoke(undefined, 'memory_recall', { query: 'azurite' }), /require a dsh session/);
    const second = agent('second', directory);
    const other = agent('other', foreign);
    for (const [who, visible] of [[second, true], [other, false]] as const) {
      assert.ok((await invoke(who, 'memory_recall', { query: 'Celsius temperature reports' })).includes(globalFact));
      assert.equal((await invoke(who, 'memory_recall', { query: 'azurite cobalt deployment' })).includes(fact), visible);
      agentEvents(ctx, who).emit('agent/inbox/claimed', {
        message: createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'azurite cobalt deployment' }] }), turn: 1,
      });
      const assembly = await ctx.systemPrompt.assemble({ scope: who });
      assert.equal(assembly.sections.some(s => s.text.includes(fact)), visible);
    }
    const status = await invoke(first, 'memory_status', {});
    assert.match(status, /capture/i);
    assert.match(status, /dsh automatic capture: DISABLED by configuration/);
    const evidence = () => readdirSync(join(root, 'memory', 'evidence'))
      .filter(f => f.endsWith('.logfmt'))
      .map(f => readFileSync(join(root, 'memory', 'evidence', f), 'utf8')).join('\n');
    ctx.tools.register({ name: 'edit', description: 'Scripted file edit', parameters: { type: 'object' },
      output: { schema: { type: 'string' }, render: (_, value) => [{ type: 'text', text: String(value) }] },
      async execute() { return 'file updated'; },
    });
    for (const shell of ['bash', 'pwsh']) {
      ctx.tools.register({ name: shell, description: 'Scripted native shell result', parameters: { type: 'object' },
        output: { schema: { type: 'object' }, render: () => [{ type: 'text', text: 'started job' }] },
        async execute(args) { return args; },
      });
      const cases = [
        { kind: 'background', jobId: 'job-1' },
        { kind: 'promoted', jobId: 'job-2', timeoutMs: 120000 },
        { kind: 'foreground', exitCode: null, signal: 'SIGKILL' },
        { kind: 'foreground', exitCode: '0' },
        { kind: 'foreground', exitCode: 0, timedOut: true },
        { kind: 'foreground', exitCode: 0, aborted: true },
        { kind: 'foreground', exitCode: 0, stopped: 'cancelled' },
        { kind: 'foreground', exitCode: 0, timedOut: false, aborted: false, expected: 'PASS' },
        { kind: 'foreground', exitCode: 1, expected: 'FAIL' },
      ];
      for (const [index, { expected, ...result }] of cases.entries()) {
        const recoveries = () => (evidence().match(/ev=t4_learning\b/g) ?? []).length;
        const before = recoveries();
        const who = agent(`${shell}-gate-${index}`, directory);
        await invoke(who, shell, { command: 'npm test', exitCode: 1 });
        await invoke(who, 'edit', { file_path: 'src/invoice.ts' });
        await invoke(who, shell, { command: 'npm test', ...result });
        const log = evidence().split('\n').filter(l => `${l} `.includes(`sid=${who.id} `));
        const statuses = log.filter(l => l.startsWith('ev=gate_check '))
          .map(l => /status=(\w+)/.exec(l)?.[1]);
        assert.deepEqual(statuses, expected ? ['FAIL', expected] : ['FAIL'], `${shell}: ${JSON.stringify(result)}`);
        assert.equal(recoveries() - before, expected === 'PASS' ? 1 : 0);
      }
    }
    // A host tool can unload the adapter without waiting for its own completion.
    ctx.tools.register({ name: 'unload-memory', description: 'Unload the plugin', parameters: { type: 'object' },
      output: { schema: { type: 'string' }, render: (_, value) => [{ type: 'text', text: String(value) }] },
      async execute() { await fiber.dispose(); return 'unloaded'; },
    });
    assert.equal(await invoke(first, 'unload-memory', {}), 'unloaded');
    assert.equal(ctx.tools.schemas().filter(t => t.name.startsWith('memory_')).length, 0);
    assert.equal((await ctx.systemPrompt.assemble({ scope: second })).sections.some(s => s.text.includes(fact)), false);
  } finally {
    await ctx.fiber.dispose();
  }
}

await run();
