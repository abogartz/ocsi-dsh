import type { Context } from '@deepseek-ai/cordis';
import { LlmError, joinAssistantStreamText } from '@deepseek-ai/dsh-llm';
import type { LlmCallControls, LlmResolvedModelInfo } from '@deepseek-ai/dsh-llm';
import { SessionId } from '@deepseek-ai/dsh-session';
import type {} from '@deepseek-ai/dsh-session-projection';
import { z } from 'zod';
import type { CaptureLifetime, CaptureTranscript, MemoryCaptureHost, SessionModelRef, CaptureSkipReason } from 'opencode-self-improvement/host';

declare module '@deepseek-ai/dsh-llm' {
  interface LlmRequestPurposeMap { 'osi-memory-capture': true }
}

const stateSchema = z.object({
  model: z.object({ providerID: z.string(), id: z.string() }).nullable(),
  messages: z.array(z.object({ role: z.enum(['user', 'assistant']).optional(), text: z.string(), timestamp: z.number() })),
});
type State = z.infer<typeof stateSchema>;
type Snapshot = { sessionID: string; directory: string; transcript: CaptureTranscript; model: SessionModelRef | null };

// The core rides the capture sampling lock as semantic intent; dsh effort
// ids are adapter-owned opaque values, so the only provider knowledge
// visible here is what the model advertises. Match an advertised effort by
// id, then name; anything the route cannot express is ignored — capture
// never fails over a sampling field it cannot carry.
const THINKING_EFFORT_ALIASES: Readonly<Record<string, readonly string[]>> = {
  // The core knob's no-thinking wire spelling is "none".
  off: ['off', 'none'],
};
function withThinking(proposed: Readonly<LlmCallControls>, info: LlmResolvedModelInfo,
  thinking: string): LlmCallControls {
  const efforts = info.reasoning?.efforts;
  if (!efforts) return { ...proposed };
  const wanted = thinking.toLowerCase();
  const names = THINKING_EFFORT_ALIASES[wanted] ?? [wanted];
  const effort = efforts.find(e => names.includes(e.id.toLowerCase()))
    ?? efforts.find(e => names.includes(e.name.toLowerCase()));
  return effort ? { ...proposed, reasoningEffort: effort.id } : { ...proposed };
}

// The engine sorts provider refusals by error message. Give it a fixed phrase
// for dsh's stable failure code, never the provider's own text. Every other
// failure stays generic, because a match can suspend capture for the session.
// That includes missing keys and sign-ins: dsh reads them again per request, so
// the same model can recover.
const REFUSALS: ReadonlyMap<string, string> = new Map([
  ['QUOTA', 'quota exhausted'],
  ['ACCOUNT_QUOTA', 'quota exhausted'],
  ['AUTH', 'authentication failed'],
  ['UNKNOWN_MODEL', 'model unavailable'],
  ['MODEL_UNSUPPORTED', 'model unavailable'],
  ['RATE_LIMIT', 'rate limited'],
]);

// dsh uses AUTH for every 403, which can also mean one blocked prompt or too
// many requests at once. Its pi-ai provider keeps the status only in the text:
// a leading status wins, otherwise it looks for one anywhere. Read it that way.
const forbidden = ({ failure, message }: LlmError) => failure.status === 403
  || /\b403\b/.test(/^[45]\d\d\b/.exec(message)?.[0] ?? message);

/** Own only host translation. Selection, cooldowns, redaction and gates are core policy. */
export async function createCapture(ctx: Context, lifetime: CaptureLifetime,
  identify: (sessionID: string, directory: string) => void,
  skipped: (sessionID: string, reason: CaptureSkipReason) => void) {
  const projection = await ctx.sessionProjections.register({
    key: 'osiCapture', stateVersion: 1, stateSchema,
    init: (): State => ({ model: null, messages: [] }),
    apply(state, event) {
      if (event.type === 'request/header') {
        const { provider, model } = event.data.header.config;
        return { ...state, model: { providerID: provider, id: model } };
      }
      // One stable slot per message/attempt. Surface replacement (including
      // compaction) appends a blank; it never truncates or renumbers the log.
      if (!['user/message', 'assistant/message', 'assistant/attempt', 'tool/result',
        'system/message', 'developer/message'].includes(event.type)) return state;
      let message: State['messages'][number] = { text: '', timestamp: event.time };
      if (event.type === 'user/message' && event.surfaceOp === 'append'
        && !event.sourceEventSeqs && event.data.source.kind === 'user') {
        message = { ...message, role: 'user', text: event.data.content
          .filter(part => part.type === 'text').map(part => part.text).join('\n') };
      } else if (event.type === 'assistant/message' && event.surfaceOp === 'append'
        && !event.data.interrupted) {
        message = { ...message, role: 'assistant', text: joinAssistantStreamText(event.data.stream) };
      }
      return { ...state, messages: [...state.messages, message] };
    },
  });
  const cancellation = new AbortController();
  const queue: Snapshot[] = [];
  let active: Snapshot | undefined;
  let stopped = false;
  let wake: (() => void) | undefined;
  let release = () => {};
  const subscribe = () => ctx.on('session/event', (session, event) => {
    if (stopped || event.type !== 'turn/end' || event.data.reason.kind !== 'completed') return;
    const directory = session.header.cwd;
    if (!directory) { skipped(session.id, 'capture_unavailable'); return; }
    identify(session.id, directory);
    if (queue.length >= 64) { skipped(session.id, 'queue_full'); return; }
    try {
      const state = projection.stateOf(session);
      // All values are from this exact committed boundary, before any await.
      queue.push({ sessionID: session.id, directory,
        transcript: state.messages, model: state.model });
      wake?.();
    } catch { skipped(session.id, 'capture_unavailable'); }
  });
  function stop() {
    if (stopped) return;
    stopped = true;
    release();
    for (const job of queue.splice(0)) {
      identify(job.sessionID, job.directory);
      skipped(job.sessionID, 'host_shutdown');
    }
    // This is explicit host exit, not a competing deadline. Core joins local
    // writes after an answer; an unanswered request records host_shutdown.
    cancellation.abort('host_shutdown');
    wake?.();
  }
  const host: MemoryCaptureHost = {
    lifetime, requestGrantMs: () => null, cancellation: cancellation.signal,
    subscribedEvents: ['session/event:turn/end'],
    async *turnEndEvents(signal) {
      if (stopped || signal.aborted) return;
      release = subscribe();
      signal.addEventListener('abort', stop, { once: true });
      try {
        while (!stopped && !signal.aborted) {
          if (!queue.length) {
            await new Promise<void>(resolve => { wake = resolve; });
            wake = undefined;
            continue;
          }
          active = queue.shift()!;
          identify(active.sessionID, active.directory);
          try { yield { sessionID: active.sessionID }; }
          finally { active = undefined; }
        }
      } finally { signal.removeEventListener('abort', stop); stop(); }
    },
    async readTranscript(id) { return active && active.sessionID === id ? active.transcript : undefined; },
    defaultModel(id) { return active && active.sessionID === id ? active.model : null; },
    async generateText({ sessionID, model, prompt, signal, options }) {
      try {
        signal.throwIfAborted();
        // Native preparation freezes provider registration/defaults and owns
        // authentication. No keys, ambient messages or tools enter this call.
        // The sampling lock, when core rides one, enters through the prepared
        // call's controls: dsh rejects config drift after preparation, and
        // route defaults materialize only for omitted fields, so an expressed
        // value beats the route default on the wire. Knob absent: identical.
        const controls: LlmCallControls = {};
        if (options?.temp !== undefined) controls.temperature = options.temp;
        const thinking = options?.thinking;
        const call = await ctx.llm.prepareCall({ provider: model.providerID, model: model.id, ...controls },
          signal, thinking === undefined ? undefined : (proposed, info) => withThinking(proposed, info, thinking));
        signal.throwIfAborted();
        const parts: string[] = [];
        let complete = false;
        for await (const chunk of call.stream({ ...call.config, signal, sessionId: SessionId(sessionID),
          purpose: 'osi-memory-capture', messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }] })) {
          signal.throwIfAborted();
          if (complete) throw new Error('Invalid capture stream');
          if (chunk.type === 'text-delta') parts.push(chunk.text);
          if (chunk.type === 'finish') {
            if (chunk.reason.kind === 'error') throw LlmError.fromFailure(chunk.reason.failure);
            if (chunk.reason.kind !== 'stop') throw new Error('Incomplete capture response');
            complete = true;
          }
        }
        if (!complete) throw new Error('Incomplete capture response');
        signal.throwIfAborted();
        return parts.join('');
      } catch (error) {
        // Provider messages can echo opaque credentials. Never forward them,
        // even as Error.cause, to core evidence or console rendering.
        if (signal.aborted) throw new Error('Capture request cancelled');
        const refusal = error instanceof LlmError && !forbidden(error) ? REFUSALS.get(error.code) : undefined;
        throw new Error(`Capture provider request failed${refusal ? `: ${refusal}` : ''}`);
      }
    },
  };
  return { host, stop,
    directory(id: string) { return active?.sessionID === id ? active.directory : undefined; },
  };
}
