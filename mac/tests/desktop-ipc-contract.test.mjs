import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, readFile, rmdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createGateway } from '../clients/desktop/gateway.mjs';
import { createLocalServices, desktopEdges, probeLocalMethod } from '../clients/desktop/local-services.mjs';

const turn = () => new Promise(r => setImmediate(r));
const flush = async () => { for (let i = 0; i < 6; i++) await turn(); };
const config = { server: 'https://fixture.invalid', token: 'unused-fixture' };

function attach(gw) {
  const replies = [];
  const port = Object.assign(new EventEmitter(), { start() {}, close() { this.emit('close'); }, postMessage: f => replies.push(f) });
  const dispose = gw.attach(port);
  const send = data => port.emit('message', { data });
  const req = id => send({ kind: 'request', requestId: id, method: 'listAgents', args: {} });
  return { port, replies, dispose, send, req, cancel: id => send({ kind: 'cancel', requestId: id }) };
}

test('IPC probe, local services, wireCall routing, accountSlot, and desktopEdges', async t => {
  const profile = await mkdtemp(path.join(os.tmpdir(), 'desktop-ipc-fixture-'));
  t.after(() => rmdir(profile));
  t.mock.method(console, 'error', () => {});
  let invoked = 0;
  const requests = [];
  const listing = { files: [{ name: 'a.txt', path: 'a.txt', sizeBytes: 3 }], totalBytes: 3, canEdit: true };
  const call = await createLocalServices(profile, {}, {
    settings: { fixtureView: () => ++invoked },
    request: async (p, body, _s, method) => (requests.push([p, body, method]), method === 'GET' ? listing : {}),
  });

  const declared = new Set(['fixtureView', 'unused', 'toString']);
  assert.deepEqual([
    probeLocalMethod(false, declared, call, 'fixtureView'), probeLocalMethod(true, declared, call, 'fixtureView'),
    probeLocalMethod(true, declared, call, 'toString'), invoked, await call('fixtureView'),
  ], [{ ok: false, value: false }, { ok: true, value: true }, { ok: true, value: false }, 0, 1]);

  const clips = Array.from({ length: 101 }, (_, i) => ({ key: i.toString(16).padStart(32, '0'), variant: 'gif-128' }));
  assert.deepEqual(await call('prefetchAvatarClips', { objects: clips }), { accepted: clips.slice(0, 100) });
  for (const m of ['toString', 'openGrokBotAddToX']) await assert.rejects(call(m, {}), /does not implement/, m);
  assert.equal((await call('getCursorAuthStatus')).accountGeneration, 1);
  assert.match(await readFile(new URL('../clients/desktop/main.mjs', import.meta.url), 'utf8'),
    /postMessage\('sand:coordinator-port',\s*\{\s*accountSlot:\s*auth\.authId\s*\}/);

  const wire = (n, body) => call('wireCall', { agentId: 'bot-1', route: `cursor:aiserver.v1.GrokBotService/${n}`, body });
  assert.deepEqual(await wire('ListGrokBotAgentFiles', { agentId: 'bot-1' }), { kind: 'reply', json: listing });
  assert.deepEqual(await wire('DeleteGrokBotAgentFile', { agentId: 'bot-1', name: 'a.txt' }), { kind: 'reply', json: {} });
  assert.deepEqual(requests, [['/local/files?agentId=bot-1', null, 'GET'], ['/local/files', { agentId: 'bot-1', name: 'a.txt' }, 'DELETE']]);
  assert.deepEqual(await call('wireCall', { route: '__proto__', body: {} }), { kind: 'unserved', route: '__proto__' });

  const { main, others } = desktopEdges(
    'Fc={getThemeState:t().noArgs};M=ge("main",{methods:{...Fc,getVoiceCallEngine:t().noArgs}}),'
    + 'S=ge("spotlight",{methods:{readSettings:t().noArgs}});',
  );
  assert.deepEqual([[...main].sort(), [...others].map(([e, ns]) => [e, [...ns]])],
    [['getThemeState', 'getVoiceCallEngine'], [['spotlight', ['readSettings']]]]);
});

test('coordinator dedup, cancel, teardown, lifecycle isolation, and 401 handling', async t => {
  const calls = [];
  const mock = t.mock.method(globalThis, 'fetch', (_u, { signal }) => {
    const p = Promise.withResolvers();
    calls.push({ signal, finish: (v, s = 200) => p.resolve(Response.json(v, { status: s })) });
    return p.promise;
  });
  let revoked = 0;
  const gw = createGateway(config, () => { revoked++; });
  t.after(() => gw.close());
  const p1 = attach(gw);
  const p2 = attach(gw);
  p1.req('same');
  p1.req('same');
  p2.req('same');
  p1.cancel('same');
  assert.deepEqual(calls.map(c => c.signal.aborted), [true, false]);
  calls[1].finish(['second']);
  calls[0].finish(['stale']);
  await turn();
  assert.deepEqual([p2.replies[0].outcome, p1.replies[0].outcome.failure.code], [{ status: 'ok', value: ['second'] }, 'cancelled']);

  const bad = attach(gw);
  bad.send({ kind: 'lifecycle', phase: 'hello', protocolVersion: 4 });
  assert.deepEqual([bad.port.listenerCount('message'), bad.replies], [0, []]);

  const a = attach(gw);
  a.send({ kind: 'lifecycle', phase: 'hello', protocolVersion: 3 });
  a.req('work');
  a.send({ kind: 'lifecycle', phase: 'shutdown', reason: 'requested', detail: null });
  assert.equal(calls.at(-1).signal.aborted, true);
  calls.at(-1).finish({ error: 'late' }, 401);
  await turn();
  assert.deepEqual([revoked, a.replies], [0, [{ kind: 'lifecycle', phase: 'ready', protocolVersion: 3 }]]);
  p1.port.close();
  p1.dispose();
  assert.equal(p1.port.listenerCount('message'), 0);

  let statusCode = 200;
  const seen = [];
  mock.mock.mockImplementation(async (url, opts) => {
    assert.deepEqual([opts.headers.Authorization, opts.redirect], [`Bearer ${config.token}`, 'error']);
    seen.push(url);
    return url.endsWith('/connect/status')
      ? new Response(JSON.stringify({ deviceId: 'fixture' }), { status: statusCode })
      : Response.json({ error: 'unauth' }, { status: 401 });
  });
  const pf = attach(gw);
  pf.req('c1');
  pf.req('c2');
  await flush();
  assert.deepEqual([revoked, seen.filter(u => u.endsWith('/connect/status')).length], [0, 1]);
  statusCode = 404;
  pf.req('legacy');
  await flush();
  assert.deepEqual([revoked, pf.replies.at(-1)?.outcome.failure.httpStatus], [1, 401]);

  // Once device status also returns 401, the gateway revokes the device and blocks further Host requests on that port.
  const gw2 = createGateway(config, () => { revoked++; });
  t.after(() => gw2.close());
  statusCode = 401;
  const before = seen.length;
  const pr = attach(gw2);
  pr.req('revoked-call');
  await flush();
  assert.equal(revoked, 2);
  const afterRevoke = seen.length;
  assert.ok(afterRevoke > before);
  pr.req('after-revoke');
  await flush();
  assert.equal(seen.length, afterRevoke);
});
