import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate as tick } from 'node:timers/promises';
import { createModelSession } from '../runtime/model-session.mjs';
import { awaitToolCallTurn, recordToolCallOrder } from '../runtime/reliability/tool-order.mjs';
import { frames } from './model-fixtures.mjs';

const call = id => ({ toolName: 'SendToUser', toolCallId: id });

test('abandoning a streamed tool batch releases only undelivered calls', async () => {
  const ids = ['delivered-first', 'delivered-second', 'never-delivered'], ac = new AbortController(), releases = [];
  const data = { choices: [{ delta: { tool_calls: ids.map((id, index) => (
    { id, index, function: { name: 'SendToUser', arguments: '{}' } }
  )) }, finish_reason: 'tool_calls' }] };
  const result = createModelSession({
    model: 'fixture', baseUrl: 'http://127.0.0.1', fetchImpl: () => new Response(frames([data, '[DONE]'])),
  }).getExecutor([{ role: 'user', content: 'fixture' }]).stream({ signal: ac.signal }, 'turn', []);
  try {
    for (let i = 0; i < 2; i++) {
      assert.equal((await result.fullStream.next()).value.type, 'tool-call-streaming-start');
      assert.equal((await result.fullStream.next()).value.type, 'tool-call-delta');
      assert.equal((await result.fullStream.next()).value.toolCallId, ids[i]);
    }
    assert.equal((await result.fullStream.next()).value.type, 'tool-call-streaming-start');
    ac.abort();
    await result.fullStream.return();
    const ready = [false, false];
    const waiters = [1, 2].map((idx, pos) => awaitToolCallTurn(ids[idx], undefined, { maxWaitMs: 1000 })
      .then(r => { ready[pos] = true; releases.push(r); }));
    await tick();
    const before = [...ready];
    (await awaitToolCallTurn(ids[0]))();
    await Promise.all(waiters);
    assert.deepEqual(before, [false, true]);
  } finally {
    releases.forEach(r => r());
    await result.fullStream.return();
  }
});

test('unclaimed entries expire during idle and concurrent responses cannot hijack live IDs', async t => {
  recordToolCallOrder(['before-shared', 'live-shared'].map(call));
  recordToolCallOrder(['new-head', 'live-shared'].map(call));
  const releaseHead = await awaitToolCallTurn('before-shared'), started = Date.now();
  (await awaitToolCallTurn('live-shared', undefined, { maxWaitMs: 5000 }))();
  assert.ok(Date.now() - started < 1000);
  releaseHead();
  (await awaitToolCallTurn('new-head'))();
  recordToolCallOrder([call('live-shared')]);
  (await awaitToolCallTurn('live-shared'))();

  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 });
  recordToolCallOrder(['idle-first', 'idle-next'].map(call));
  t.mock.timers.tick(10 * 60_000 + 1);
  let ready = false;
  const waiting = awaitToolCallTurn('idle-next', undefined, { maxWaitMs: 500 }).then(r => { ready = true; r(); });
  await tick();
  assert.equal(ready, true);
  (await awaitToolCallTurn('idle-first'))();
  await waiting;
});
