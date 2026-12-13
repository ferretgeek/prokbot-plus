import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { Notifications } from '../server/notifications.mjs';
import { tempDir } from './fixtures.mjs';

test('Notifications SSE catches up events published while backpressured on drain without duplicates', async t => {
  const notifications = await new Notifications(await tempDir(t), { retain: 100 }).load();
  t.after(() => notifications.close());
  const pub = id => notifications.publish({ id, type: 'message', agentId: 'agent-1', title: id, body: id });
  await pub('n-1');
  await pub('n-2');

  const chunks = [];
  const res = Object.assign(new EventEmitter(), {
    destroyed: false, writableEnded: false, writableLength: 0, writeHead() {}, flushHeaders() {},
    write(chunk) { return chunks.push(chunk) > 1; },
    destroy() { this.destroyed = true; this.emit('close'); },
  });
  notifications.subscribe({ headers: {} }, res);
  assert.deepEqual([notifications.clients.has(res), notifications.pending.has(res)], [false, true]);

  await pub('n-3');
  res.emit('drain');
  assert.deepEqual([notifications.clients.has(res), notifications.pending.has(res)], [true, false]);
  await pub('n-4');

  const output = chunks.join('');
  assert.deepEqual([...output.matchAll(/^id: (n-\d+)$/gm)].map(m => m[1]), ['n-1', 'n-2', 'n-3', 'n-4']);
  assert.ok(output.indexOf('id: n-3\n') < output.indexOf(': connected\n\n'));
  assert.ok(output.indexOf(': connected\n\n') < output.indexOf('id: n-4\n'));
});
