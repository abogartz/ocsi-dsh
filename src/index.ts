import type { Context } from '@deepseek-ai/cordis';
import type { Agent } from '@deepseek-ai/dsh-agent';
import type {} from '@deepseek-ai/dsh-tools';
import type {} from '@deepseek-ai/dsh-system-prompt';
import type {} from '@deepseek-ai/dsh-session';
import type { MemoryHost, LifecycleHandlers, MemorySetupOptions } from 'opencode-self-improvement/host';
import { tsImport } from 'tsx/esm/api';
import { installedLifetime } from './lifetime.js';
import { createCapture, parseCaptureOptions } from './capture.js';
import { registerCompaction } from './compaction.js';

export const name = 'ocsi-dsh';
export const inject = ['tools', 'systemPrompt', 'sessions', 'llm', 'sessionProjections'];
export const EXPECTED_API_VERSION = '0.1.0';
let engineImport: Promise<typeof import('opencode-self-improvement/host')> | undefined;

export interface Config {
  options?: MemorySetupOptions['options'];
}

/** Native tools/context and capture when the installed launcher's lifetime verifies. */
export async function apply(ctx: Context, config: Config = {}): Promise<void> {
  // The engine ships TypeScript; scope transpilation to this import instead of
  // depending on the host launcher having installed a global TS loader.
  const engine: typeof import('opencode-self-improvement/host') =
    await (engineImport ??= tsImport('opencode-self-improvement/host', import.meta.url).catch(() => {
      // Fixed diagnostic: loader errors may include local paths or source text.
      throw new Error(`Cannot load opencode-self-improvement/host. This dsh adapter requires adapter API ${EXPECTED_API_VERSION}. Install the exact engine artifact pinned in the adapter README; matching the npm package version alone is insufficient.`);
    }));
  engine.assertAdapterApiVersion(EXPECTED_API_VERSION);
  let handlers: LifecycleHandlers | undefined;
  let closing = false;
  const unregister: Array<() => void> = [];
  const active = new Set<Promise<unknown>>();
  function track<T>(work: Promise<T>): Promise<T> {
    active.add(work);
    void work.then(() => active.delete(work), () => active.delete(work));
    return work;
  }
  const identity = (agent: Agent) => handlers?.identity({
    sessionID: agent.id, directory: agent.session.header.cwd,
  });
  let capture: Awaited<ReturnType<typeof createCapture>> | undefined;
  let unverified = false;
  const hasCompaction = ctx.get('compaction') !== undefined;
  const autoCapture = config.options?.autoCapture;
  const invalidSwitch = autoCapture !== undefined && typeof autoCapture !== 'boolean';
  if (invalidSwitch) {
    console.warn('[ocsi-dsh] Automatic capture disabled because autoCapture must be boolean. Use unquoted true or false.');
  } else if (autoCapture !== false) {
    const lifetime = await installedLifetime().catch(() => undefined);
    if (lifetime) {
      capture = await createCapture(ctx, lifetime,
        (sessionID, directory) => handlers?.identity({ sessionID, directory }),
        (sessionID, reason) => engine.reportCaptureSkipped('dsh', sessionID, reason),
        config.options?.captureModel === undefined ? parseCaptureOptions(config.options?.captureOptions) : undefined);
    } else {
      unverified = true;
      // Record the decision even if subsequent engine setup fails. Persistence
      // is best-effort when the evidence store itself cannot be written.
      engine.reportCaptureDisabled('dsh');
      console.warn('[ocsi-dsh] Automatic capture disabled: installed dsh shutdown contract could not be verified. Manual memory tools and context remain available.');
    }
  }
  const captureStatus = capture
    ? 'dsh automatic capture: enabled for eligible completed turns (verified launcher; engine gates apply).'
    : unverified
      ? 'dsh automatic capture: DISABLED — unverified host lifetime. Use the pinned standard CLI; manual tools and context remain available.'
      : invalidSwitch
        ? 'dsh automatic capture: DISABLED by configuration (autoCapture must be boolean).'
        : 'dsh automatic capture: DISABLED by configuration (autoCapture: false).';
  const host: MemoryHost = {
    apiVersion: EXPECTED_API_VERSION,
    harness: 'dsh',
    capabilities: {
      tools: true, identityEvents: true, usageReceipts: false,
      toolEvents: true, promptEvents: true,
      context: { system: true, toolResults: false, observedToolResults: false,
        promptDependentCache: 'unknown' },
      compaction: hasCompaction ? 'split' : 'unavailable',
      shutdown: { cooperative: 'best-effort', forcedExit: 'no-cleanup' },
    },
    tools: {
      directories: { async fromSession(id) {
        // Never fall back to process.cwd() for an unidentified session.
        return capture?.directory(id) ?? ctx.sessions.list().find(session => session.id === id)?.header.cwd;
      } },
      async registerTools(register) {
        register({ add(tool) {
          unregister.push(ctx.tools.register({
            name: tool.name, description: tool.description,
            parameters: JSON.parse(JSON.stringify(tool.input)),
            output: { schema: { type: 'string' },
              render: (_args, value) => [{ type: 'text', text: String(value) }] },
            async execute(args, exec) {
              if (closing) throw new Error('Memory adapter is shutting down');
              exec.signal.throwIfAborted();
              if (!exec.agent) throw new Error('Memory tools require a dsh session');
              identity(exec.agent);
              return track(tool.execute(args, {
                sessionID: exec.agent.id, callID: exec.callId,
              }).then(result => tool.name === 'memory_status'
                ? `${captureStatus}\n\n${result.content}` : result.content));
            },
          }));
        } });
      },
    },
    lifecycle: { async register(value) {
      handlers = value;
      const compaction = hasCompaction ? registerCompaction(ctx, value, () => closing, track) : undefined;
      if (compaction) unregister.push(() => compaction.dispose());
      const pendingPrompts = new Map<string, Promise<void>>();
      unregister.push(ctx.on('tools/execute', async (exec, next) => {
        if (closing || !exec.agent) return next();
        identity(exec.agent);
        const event = { sessionID: exec.agent.id, callID: exec.callId,
          tool: exec.name === 'pwsh' ? 'shell' : exec.name };
        await track(value.beforeTool(event));
        const result = await next();
        // Host tools can outlive an unload. Only join our own hook work.
        if (closing) return result;
        const output = result.value;
        const shell = exec.name === 'bash' || exec.name === 'pwsh';
        const exitCode = shell && output && typeof output === 'object'
          && 'exitCode' in output && typeof output.exitCode === 'number'
          && Number.isFinite(output.exitCode) ? output.exitCode : undefined;
        // An interrupted command can exit zero. Skip the hook entirely so
        // the engine cannot infer a pass from the rendered shell text.
        if (shell && output && typeof output === 'object' && (
          ('timedOut' in output && output.timedOut === true)
          || ('aborted' in output && output.aborted === true)
          || ('stopped' in output && output.stopped !== undefined)
        )) return result;
        if (shell && exitCode === undefined) return result;
        // A failed read must not establish grounding. Failed shell results
        // still supply failure evidence to the engine's write gates.
        if (result.isError && !(exitCode !== undefined && exitCode !== 0)) return result;
        // This slice observes evidence only; it does not mutate native results.
        const text = result.content.filter(part => part.type === 'text')
          .map(part => part.text).join('\n');
        const args = exec.arguments;
        const fileArgs = ['read', 'edit', 'write'].includes(exec.name)
          && args && typeof args === 'object' && 'file_path' in args
          && typeof args.file_path === 'string' ? { ...args, filePath: args.file_path } : args;
        await track(value.afterTool({ ...event, args: fileArgs, text,
          metadata: exitCode === undefined ? {} : { exitCode }, appendResult: () => false }));
        return result;
      }));
      // dsh assembles the system prompt BEFORE agent/pre-step. Inbox claims
      // precede assembly, but are synchronous notifications: queue prompt
      // observation here and join it at the actual context-delivery boundary.
      unregister.push(ctx.on('agent/inbox/claimed', ({ agent, message }) => {
        if (closing || message.source.kind !== 'user' || agent.session.header.origin === 'subagent') return;
        identity(agent);
        const text = message.content.filter(part => part.type === 'text')
          .map(part => part.text).join('\n');
        const prior = pendingPrompts.get(agent.id) ?? Promise.resolve();
        const work = track(prior.then(() => value.prompt({ sessionID: agent.id, text })));
        pendingPrompts.set(agent.id, work);
        const release = () => { if (pendingPrompts.get(agent.id) === work) pendingPrompts.delete(agent.id); };
        void work.then(release, release);
      }));
      unregister.push(ctx.on('system-prompt/assemble', async (_assembly, context, next) => {
        const assembly = await next();
        const agent = context.scope as Agent | undefined;
        if (closing || !agent?.session?.header || !agent.id) return assembly;
        return track((async () => {
          await compaction?.settled(agent.id);
          await pendingPrompts.get(agent.id);
          identity(agent);
          const parts: string[] = [];
          await value.context({ sessionID: agent.id, observedResults: [],
            appendSystem: text => parts.push(text),
          });
          // One section, even when empty: dsh allows a name once, and since 0.3
          // it sends only changed sections. Leaving this out would keep the
          // previous memories in the conversation. The order places it last.
          assembly.sections.push({ name: 'osi-memory', order: 20_000,
            text: parts.join('\n\n'), interpolate: false });
          return assembly;
        })());
      }));
      return { async dispose() {
        closing = true;
        capture?.stop();
        for (const release of unregister.splice(0)) release();
        await Promise.allSettled([...active]);
        handlers = undefined;
      } };
    } },
    capture: capture?.host ?? { subscribedEvents: [],
      ...(unverified ? { captureDisabledReason: 'unverified_host_lifetime' as const } : {}) },
  };
  const runtime = await engine.setupMemory(host, {
    options: { ...config.options, autoCapture: capture !== undefined },
  }).catch(error => { capture?.stop(); throw error; });
  try {
    ctx.effect(() => () => runtime.dispose());
  } catch (error) {
    // Setup can finish after the owning fiber has already been disposed.
    await runtime.dispose();
    throw error;
  }
}
