import assert from 'node:assert/strict';
import test from 'node:test';
import { Notifications } from '../server/notifications.mjs';
import { startServer, tempDir } from './fixtures.mjs';

async function stream(t, options) {
  const notifications = await new Notifications(await tempDir(t), options).load();
  t.after(() => notifications.close());
  const { origin } = await startServer(t, (req, res) => notifications.subscribe(req, res));
  async function replay(cursor, expected, live = false) {
    const res = await fetch(`${origin}/notifications/events`, { headers: cursor ? { 'Last-Event-ID': cursor } : {}, signal: AbortSignal.timeout(5000) });
    assert.equal(res.status, 200);
    let data = '', connected = false;
    for await (const chunk of res.body.pipeThrough(new TextDecoderStream())) {
      data += chunk;
      if (!connected && data.includes(': connected\n\n')) {
        assert.deepEqual([...data.matchAll(/^id: (\S+)$/gm)].map(m => m[1]), expected);
        if (!live) return;
        connected = true;
        await notifications.publish({ id: 'live', type: 'test', agentId: 'agent', title: 'Live', body: '' });
      }
      if (connected && data.includes('id: live\n')) return;
    }
    assert.fail('Stream ended during notification replay');
  }
  return { notifications, replay };
}

test('long and >256KB retained notification backlogs replay completely without closing the stream', async t => {
  const { notifications, replay } = await stream(t), ids = Array.from({ length: 400 }, (_, i) => 'n' + i);
  for (const id of ids) await notifications.publish({ id, type: 'completed', agentId: 'agent', title: 'Done', body: 'x'.repeat(1500) });
  await replay(ids[0], ids.slice(1), true);

  const big = await stream(t, { retain: 1000 });
  const items = Array.from({ length: 600 }, (_, i) => ({
    id: 'n-' + i, type: 'message', agentId: 'agent-1', title: 'T ' + i, body: 'A'.repeat(900),
    createdAt: new Date(1_700_000_000_000 + i * 1000).toISOString(), deepLink: 'grokbot-local://agent/agent-1',
  }));
  await big.notifications.store.mutate(s => { s.items = items; });
  const bigIds = items.map(i => i.id);
  await big.replay(undefined, bigIds.slice(-50));
  await big.replay('n-200', bigIds.slice(201));
});
