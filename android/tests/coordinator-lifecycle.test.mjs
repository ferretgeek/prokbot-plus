import assert from 'node:assert/strict';
import { cp, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setImmediate as turn } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

const root = await mkdtemp(join(tmpdir(), 'prokbot-android-coordinator-'));
test.after(() => rm(root, { recursive: true, force: true }));
for (const file of ['gateway.js', 'native.js', 'native-common.js']) {
  await cp(new URL(`../client/${file}`, import.meta.url), join(root, file));
}
await cp(new URL('../../mac/clients/desktop/i18n.mjs', import.meta.url), join(root, 'desktop', 'i18n.mjs'));
const { createGateway } = await import(pathToFileURL(join(root, 'gateway.js')));

const hello = { kind: 'lifecycle', phase: 'hello', protocolVersion: 3 };
const shutdown = { kind: 'lifecycle', phase: 'shutdown', reason: 'requested', detail: null };
const down = generation => ({ generation, reason: 'stream-error', cause: null });

class Port extends EventTarget {
  frames = [];
  closed = false;
  start() {}
  close() { this.closed = true; this.dispatchEvent(new Event('close')); }
  postMessage(f) { this.frames.push(f); }
  send(data) { this.dispatchEvent(new MessageEvent('message', { data })); }
  request(requestId) { this.send({ kind: 'request', requestId, method: 'listAgents', args: {} }); }
  payloads(family) { return this.frames.filter(f => f.kind === 'event' && f.family === family).map(f => f.payload); }
}

function openStream(call) {
  let w;
  const body = new ReadableStream({ start(c) { w = c; } });
  call.signal.addEventListener('abort', () => w.error(call.signal.reason), { once: true });
  call.resolve(new Response(body, { headers: { 'Content-Type': 'Text/Event-Stream; charset=utf-8' } }));
  return w;
}

test('hello/SSE lifecycle, bad SSE rejection, incompatible hello, and shutdown/401 isolation', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const calls = [];
  t.mock.method(globalThis, 'fetch', (url, init) => {
    const p = Promise.withResolvers();
    calls.push({ url, ...init, ...p });
    return p.promise;
  });
  const states = [];
  let unauth = 0;
  const gw = createGateway({ onStateChanged: s => states.push(s), onUnauthorized: () => unauth++ });
  t.after(() => { gw.close(); for (const c of calls) c.reject(new Error('closed')); });
  const attach = () => { const p = new Port(); gw.attach(p); return p; };

  const p1 = attach();
  p1.send(hello);
  const s1 = openStream(calls[0]);
  await turn();
  s1.enqueue(new TextEncoder().encode('id: demo-1\ndata: {"channel":"fixture","payload":{"n":1}}\n\n'));
  s1.close();
  await turn();
  t.mock.timers.tick(500);
  await turn();
  assert.equal(calls[1].headers['Last-Event-ID'], 'demo-1');
  openStream(calls[1]);
  await turn();
  assert.deepEqual([p1.frames.filter(f => f.kind === 'lifecycle'), p1.payloads('fixture'), p1.payloads('transport-down'), states],
    [[{ kind: 'lifecycle', phase: 'ready', protocolVersion: 3 }], [{ n: 1 }], [down(1)], ['online', 'reconnecting', 'online']]);

  const bad = attach();
  bad.send({ ...hello, protocolVersion: 4 });
  assert.deepEqual([bad.closed, bad.frames], [true, []]);

  const badSse = attach();
  badSse.send(hello);
  calls.at(-1).resolve(new Response('data: {}\n\n', { status: 200, headers: { 'Content-Type': 'text/html' } }));
  await turn();
  assert.deepEqual([badSse.payloads('transport-connected'), badSse.payloads('transport-down')], [[], [down(0)]]);
  badSse.send(shutdown);

  const b = attach();
  b.send(hello);
  openStream(calls.at(-1));
  await turn();
  p1.request('same');
  b.request('same');
  const beforeShut = [...p1.frames];
  p1.send(shutdown);
  assert.deepEqual([p1.closed, b.closed, calls.at(-2).signal.aborted, calls.at(-1).signal.aborted], [true, false, true, false]);
  calls.at(-2).resolve(new Response(null, { status: 401 }));
  calls.at(-1).resolve(Response.json(['live']));
  await turn();
  assert.deepEqual([p1.frames, b.frames.at(-1).outcome, gw.getState(), unauth],
    [beforeShut, { status: 'ok', value: ['live'] }, 'online', 0]);
  b.request('live-401');
  calls.at(-1).resolve(new Response(null, { status: 401 }));
  await turn();
  assert.deepEqual([unauth, b.frames.at(-1).outcome.failure.httpStatus], [1, 401]);
});
