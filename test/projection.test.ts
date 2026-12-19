import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Context } from '@deepseek-ai/cordis';
import Sessions, { SessionId } from '@deepseek-ai/dsh-session';
import Projections from '@deepseek-ai/dsh-session-projection';
import { createUserMessage } from '@deepseek-ai/dsh-llm';
import { createCapture } from '../src/capture.js';

test('native log projection preserves cursors across compaction and freezes admitted snapshots', async () => {
  const ctx = new Context();
  try {
    await ctx.plugin(Sessions);
    await ctx.plugin(Projections);
    const skips: string[] = [];
    const capture = await createCapture(ctx, { shutdownGrantMs: null,
      async verify() { return { shutdownGrantMs: null }; } }, () => {}, (_id, reason) => skips.push(reason));
    const session = ctx.sessions.create(SessionId('long-session'), { meta: { cwd: process.cwd() } });
    const message = (text: string) => createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] });
    const originals = Array.from({ length: 45 }, (_, i) => session.append('user/message', message(`Original user turn ${i}`), { surfaceOp: 'append' }));
    session.append('request/header', { header: { config: { provider: 'original', model: 'bound-model' } }, reason: 'initial' });
    const abort = new AbortController();
    const events = capture.host.turnEndEvents!(abort.signal)[Symbol.asyncIterator]();
    const firstEvent = events.next();
    const child = ctx.sessions.create(SessionId('delegated-session'), {
      meta: { cwd: process.cwd(), origin: 'subagent' },
    });
    child.append('user/message', message('MODEL_AUTHORED_TASK'), { surfaceOp: 'append' });
    child.append('turn/end', { turn: 1, reason: { kind: 'completed' } });
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } });
    assert.equal((await firstEvent).value?.sessionID, session.id);
    const first = await capture.host.readTranscript!(session.id);
    assert.equal(first?.length, 45);
    assert.equal(first?.[44].text, 'Original user turn 44');
    // New log state and model changes cannot change the in-flight pass.
    const compacted = session.append('user/message', message('SYNTHETIC_SUMMARY_NOT_USER_PROSE'), {
      surfaceOp: { op: 'replace', startSeq: originals[0].seq, endSeq: originals[44].seq },
      sourceEventSeqs: originals.map(event => event.seq),
    });
    session.append('user/message', message('Late real user fact after compaction'), { surfaceOp: 'append' });
    session.append('request/header', { header: { config: { provider: 'next', model: 'new-model' } }, reason: 'change' });
    assert.deepEqual(await capture.host.readTranscript!(session.id), first);
    assert.deepEqual(await capture.host.defaultModel!(session.id), { providerID: 'original', id: 'bound-model' });
    const next = events.next();
    session.append('turn/end', { turn: 2, reason: { kind: 'completed' } });
    await next;
    const second = await capture.host.readTranscript!(session.id);
    assert.deepEqual(second?.slice(0, 45), first);
    assert.equal(second?.[45].text, '');
    assert.equal(second?.[46].text, 'Late real user fact after compaction');
    assert.deepEqual(await capture.host.defaultModel!(session.id), { providerID: 'next', id: 'new-model' });
    session.append('user/message', message('SECOND_SYNTHETIC_SUMMARY'), {
      surfaceOp: { op: 'replace', startSeq: compacted.seq, endSeq: compacted.seq }, sourceEventSeqs: [compacted.seq],
    });
    const thirdEvent = events.next();
    session.append('turn/end', { turn: 3, reason: { kind: 'completed' } });
    await thirdEvent;
    const third = await capture.host.readTranscript!(session.id);
    assert.deepEqual(third?.slice(0, 47), second);
    assert.equal(third?.[47].text, '');
    assert.ok(!JSON.stringify(third).includes('SYNTHETIC'));
    capture.stop();
    await events.return?.();
    assert.deepEqual(skips, []);
  } finally { await ctx.fiber.dispose(); }
});
