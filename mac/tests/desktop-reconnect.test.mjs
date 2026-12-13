import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter, getEventListeners, setMaxListeners } from 'node:events';
import { createServer } from 'node:http';
import { syncBuiltinESMExports } from 'node:module';
import { createCodexBridge } from '../clients/desktop/codex-bridge.mjs';
import { createGateway } from '../clients/desktop/gateway.mjs';
import { startNativeProvider } from '../clients/desktop/native-provider.mjs';
import { subscribe } from '../clients/desktop/streams.mjs';

const turn = () => new Promise(r => setImmediate(r));
const config = { server: 'https://fixture.invalid', token: 'fixture-device-token' };
const frame = n => `id: ${n}\r\ndata: {"channel":"fixture","payload":${n}}\r\n\r\n`;
const eventStream = { headers: { 'Content-Type': 'text/event-stream' } };

test('SSE backoff, cursor preservation, teardown, bad SSE/late 401, and Codex-less provider', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 0 });
  syncBuiltinESMExports();
  t.mock.method(performance, 'now', () => Date.now());
  const attempts = [];
  const received = [];
  const ctrl = new AbortController();
  setMaxListeners(100, ctrl.signal);
  let held;
  const mock = t.mock.method(globalThis, 'fetch', async (_u, opts) => {
    const n = attempts.push(opts.headers['Last-Event-ID']);
    return new Response(new ReadableStream({ start(s) { s.enqueue(Buffer.from(frame(n))); if (n === 7) held = s; else s.close(); } }), eventStream);
  });
  const run = subscribe(config, '/events', ({ data }) => received.push(data.payload), ctrl.signal);
  t.after(async () => { ctrl.abort(); held?.close(); await run; t.mock.timers.reset(); syncBuiltinESMExports(); });
  await turn();
  for (let i = 0; i < 6; i++) {
    t.mock.timers.tick(Math.min(500 * 2 ** Math.min(i, 5), 10000));
    await turn();
    assert.deepEqual([attempts.length, attempts[i + 1]], [i + 2, String(i + 1)]);
  }
  t.mock.timers.tick(60000);
  held.close();
  held = null;
  await turn();
  t.mock.timers.tick(500);
  await turn();
  ctrl.abort();
  await run;
  assert.deepEqual([attempts.length, received.length, getEventListeners(ctrl.signal, 'abort').length], [8, 8, 0]);

  const badCtrl = new AbortController();
  const stages = [];
  mock.mock.mockImplementation(async () => new Response(frame(1), { headers: { 'Content-Type': 'text/html' } }));
  await subscribe(config, '/events', () => stages.push('frame'), badCtrl.signal, {
    onDisconnected: () => { stages.push('down'); badCtrl.abort(); },
  });
  const late = Promise.withResolvers();
  const stopped = new AbortController();
  let unauth = 0;
  mock.mock.mockImplementation(() => late.promise);
  const r2 = subscribe(config, '/events', () => {}, stopped.signal, { onUnauthorized: () => unauth++ });
  stopped.abort();
  late.resolve(new Response(null, { status: 401 }));
  await r2;
  assert.deepEqual([stages, unauth], [['down'], 0]);

  const codex = await createCodexBridge({ profile: 'u', config, root: 'u', decideLocalUse: () => {}, findExecutable: async () => undefined });
  const cap = [];
  mock.mock.mockImplementation(async u => (cap.push(new URL(u).pathname), new Response('', eventStream)));
  const provider = startNativeProvider({
    config,
    computer: { tools: codex.tools, call: codex.call, disconnected: () => codex.stop(), close: () => codex.close() },
  });
  t.after(() => provider.close());
  await turn();
  t.mock.timers.tick(500);
  await turn();
  assert.deepEqual(cap, ['/desktop-capabilities/requests', '/desktop-capabilities/requests']);
});

test('gateway reconnects real loopback SSE, resets empty ID and stops on 401', { timeout: 7000 }, async t => {
  const cursors = [];
  const msgs = [];
  const revoked = Promise.withResolvers();
  const server = createServer((req, res) => {
    const n = cursors.push(req.headers['last-event-id']);
    if (n > 2) return res.writeHead(401).end();
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    if (n === 1) { res.write(frame(1)); res.end('id: unfinished\ndata: {'); }
    else res.end(': heartbeat\n\nid:\ndata: {"channel":"fixture","payload":2}\n\n');
  });
  server.listen(0, '127.0.0.1');
  await new Promise(r => server.once('listening', r));
  const gw = createGateway({ ...config, server: `http://127.0.0.1:${server.address().port}` }, revoked.resolve);
  const port = Object.assign(new EventEmitter(), { start() {}, close() {}, postMessage: v => msgs.push(v) });
  const detach = gw.attach(port);
  t.after(async () => { gw.close(); detach(); server.closeAllConnections(); await new Promise(r => server.close(r)); });
  port.emit('message', { data: { kind: 'lifecycle', phase: 'hello' } });
  await revoked.promise;
  assert.deepEqual([cursors, msgs.filter(m => m.family === 'fixture').map(m => m.payload), gw.getState()],
    [[undefined, '1', undefined], [1, 2], 'disconnected']);
  await assert.rejects(gw.command('empty'), /Disconnected|已退出/);
});
