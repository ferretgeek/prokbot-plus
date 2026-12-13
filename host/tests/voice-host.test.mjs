import assert from 'node:assert/strict';
import test from 'node:test';
import { VoiceHostSession } from '../server/voice-host.mjs';

const earlier = Array.from({ length: 8 }, (_, i) => ({ id: `old-${i}`, text: `Earlier ${i}` }));

function fakeHost({ answer = null, isStillWorking = false, sentDuringTurn = [], initial = earlier, failSentReads = false, reloadIds = false, onNudge } = {}) {
  const calls = [];
  let sent = [...initial];
  const hostCall = async (method, args) => {
    calls.push(method);
    if (method === 'readVoiceCallSentMessages') {
      assert.equal(args.id, 'bot-1');
      if (failSentReads) throw new Error('Host unavailable');
      return sent.slice(-8);
    }
    if (method === 'nudgeVoiceCall') {
      if (onNudge) return onNudge();
      await new Promise(r => setImmediate(r));
      sent = [...sent, ...sentDuringTurn];
      if (reloadIds) sent = sent.map((item, i) => ({ ...item, id: `outline-${i}` }));
      return { answer, refusal: null, isStillWorking };
    }
    if (method === 'recordVoiceCall') return {};
    throw new Error(`Unexpected Host method ${method}`);
  };
  return { hostCall, calls };
}
const session = host => new VoiceHostSession({ hostCall: host.hostCall, agentId: 'bot-1', callId: 'call-1' });

test('plain-text answers, SendToUser fallback, truncation, fail-closed guards, and cancellations', async () => {
  const plainHost = fakeHost({ answer: ' Yes, I can hear you. ', sentDuringTurn: [{ id: 's-1', text: 'Chat only' }] });
  assert.deepEqual(await session(plainHost).turn({ id: 't1', text: 'Can you hear me?' }),
    { id: 't1', text: 'Yes, I can hear you.', isStillWorking: false, status: 'answered' });
  assert.deepEqual(plainHost.calls.sort(), ['nudgeVoiceCall', 'readVoiceCallSentMessages']);

  const voice = session(fakeHost({ sentDuringTurn: [{ id: 'n1', text: '听得见，你好！' }, { id: 'n2', text: 'Anything else?' }] }));
  const reply = await voice.turn({ id: 't1', text: '你能听见我说话吗？' });
  assert.deepEqual([reply.text, reply.status], ['听得见，你好！\nAnything else?', 'answered']);
  voice.spoken('t1', '听得见，你好！');
  assert.deepEqual((await voice.end()).turns.map(t => t.text), ['你能听见我说话吗？', '听得见，你好！']);

  const long = await session(fakeHost({ sentDuringTurn: [{ id: 'long', text: 'This sentence is part of a long chat reply. '.repeat(200) }] })).turn({ id: 't1', text: 'All' });
  assert.ok(long.text.length <= 4000 && long.text.length > 3900 && long.text.endsWith('reply.'));

  const emptyHost = fakeHost();
  await assert.rejects(session(emptyHost).turn({ id: 't1', text: 'Hi' }), e => e.status === 503 && /no voice answer/.test(e.message));
  assert.equal(emptyHost.calls.filter(m => m === 'readVoiceCallSentMessages').length, 2);

  const sentDuringTurn = [{ id: 'new', text: 'Sent to chat' }];
  for (const opts of [{ reloadIds: true }, { initial: [] }, { failSentReads: true }]) {
    await assert.rejects(session(fakeHost({ sentDuringTurn, ...opts })).turn({ id: 't', text: 'Hi' }), e => e.status === 503);
  }
  assert.deepEqual(await session(fakeHost({ sentDuringTurn, isStillWorking: true })).turn({ id: 't', text: 'Hi' }),
    { id: 't', text: '', isStillWorking: true, status: 'working' });

  // Active and queued cancellations abort cleanly without trailing reads or extra nudges.
  let release, unblock;
  const h1 = fakeHost({ onNudge: () => new Promise(r => { release = r; }) });
  const active = session(h1), pending = active.turn({ id: 't1', text: 'Hello?' });
  while (!release) await new Promise(r => setImmediate(r));
  active.cancel('t1'); release({ answer: null, refusal: null, isStillWorking: false });
  await assert.rejects(pending, e => e.name === 'AbortError');
  await active.queue;
  assert.deepEqual(h1.calls.sort(), ['nudgeVoiceCall', 'readVoiceCallSentMessages']);

  const h2 = fakeHost({ onNudge: async () => { await new Promise(r => { unblock = r; }); return { answer: 'First', refusal: null }; } });
  const queued = session(h2), [first, second] = [queued.turn({ id: 't1', text: 'First?' }), queued.turn({ id: 't2', text: 'Second?' })];
  while (!unblock) await new Promise(r => setImmediate(r));
  queued.cancel('t2'); unblock();
  assert.equal((await first).text, 'First');
  await assert.rejects(second, e => e.name === 'AbortError');
  await queued.queue;
  assert.equal(h2.calls.filter(m => m === 'nudgeVoiceCall').length, 1);
});
