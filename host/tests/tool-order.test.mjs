import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { serializeToolCalls } from '../runtime/model-common.mjs';
import { awaitToolCallTurn, recordToolCallOrder } from '../runtime/reliability/tool-order.mjs';

const msg = toolCallId => ({ toolCallId, toolName: 'SendToUser' });
const call = (toolCallId, toolName) => ({ type: 'tool-call', toolCallId, toolName, args: {} });
async function run(id, log, ms, signal) {
  const release = await awaitToolCallTurn(id, signal);
  try { log.push(`start ${id}`); await delay(ms); log.push(`end ${id}`); } finally { release(); }
}

test('messages run in written order while non-message tools and other responses run freely', async () => {
  serializeToolCalls([call('m1', 'SendToUser'), call('s1', 'WebSearch'), call('m2', 'SendToUser'), call('m3', 'SendToAgent')]);
  const log = [], sep = [];
  await Promise.all([run('m3', log, 1), run('m2', log, 1), run('s1', log, 30), run('m1', log, 20)]);
  assert.deepEqual([log[0], log.filter(l => l.startsWith('start m'))], ['start s1', ['start m1', 'start m2', 'start m3']]);
  assert.ok(log.indexOf('end m1') < log.indexOf('start m2') && log.indexOf('end m2') < log.indexOf('start m3'));

  recordToolCallOrder([msg('a1')]);
  recordToolCallOrder([msg('b1')]);
  await Promise.all([run('b1', sep, 1), run('a1', sep, 10), run('unknown', sep, 1)]);
  assert.ok(sep.indexOf('start b1') < sep.indexOf('end a1') && sep.includes('start unknown'));
});

test('maxWaitMs timeout, cancellation, reused ID isolation, and duplicate-ID rejection', async () => {
  recordToolCallOrder([msg('lost'), msg('next')]);
  const t0 = Date.now();
  (await awaitToolCallTurn('next', undefined, { maxWaitMs: 50 }))();
  assert.ok(Date.now() - t0 >= 45);
  (await awaitToolCallTurn('lost'))();

  recordToolCallOrder([msg('first'), msg('second')]);
  const ac = new AbortController(), rel = await awaitToolCallTurn('first');
  const waiting = awaitToolCallTurn('second', ac.signal);
  setTimeout(() => ac.abort(), 10);
  const t1 = Date.now();
  (await waiting)();
  rel();
  assert.ok(Date.now() - t1 < 1000);

  recordToolCallOrder([msg('call_0'), msg('x-after')]);
  recordToolCallOrder([msg('y-before'), msg('call_0'), msg('y-after')]);
  const log = [];
  await Promise.all([run('y-after', log, 1), run('call_0', log, 1), run('x-after', log, 1), run('y-before', log, 20)]);
  assert.ok(log.indexOf('end y-before') < log.indexOf('start y-after'));
  assert.ok(log.indexOf('start x-after') < log.indexOf('end y-before'));
  recordToolCallOrder([msg('call_0')]);
  const t2 = Date.now();
  (await awaitToolCallTurn('call_0'))();
  assert.ok(Date.now() - t2 < 1000);
  assert.throws(() => recordToolCallOrder([msg('twice'), msg('twice')]), /repeated in one response/);
});
