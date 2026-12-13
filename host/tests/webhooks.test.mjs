import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { join } from 'node:path';
import test from 'node:test';
import { httpClient, startAdminHost, startServer, tempDir } from './fixtures.mjs';
import { startLocalWebhooks } from '../runtime/host-webhooks.mjs';
import { webhookSignature } from '../server/webhooks.mjs';

const AGENT_ID = 'a1b2c3d4-0000-4000-8000-000000000001', AGENT_ID_2 = 'a1b2c3d4-0000-4000-8000-000000000002';
const TOKEN = 'test-internal-token-webhooks-0123456789abcdef';

function createTranscriptMock({ enumeration = 'listAllAutomationDefinitions', agents = [{ id: AGENT_ID }, { id: AGENT_ID_2 }] } = {}) {
  const byAgent = new Map(), log = [];
  let seq = 0;
  const listFor = id => (byAgent.has(id) ? byAgent.get(id) : byAgent.set(id, []).get(id));
  const find = (a, id) => { const x = listFor(a).find(e => e.id === id); if (!x) throw new Error('missing'); return x; };
  const mock = {
    log, byAgent,
    getAgentAutomations: async a => structuredClone(listFor(a)),
    createAgentAutomation: async (a, s, p) => (listFor(a).push({ id: `auto-${++seq}`, ...structuredClone(s), provenance: p }), structuredClone(listFor(a))),
    updateAgentAutomation: async (a, id, s) => (Object.assign(find(a, id), structuredClone(s)), structuredClone(listFor(a))),
    setAgentAutomationEnabled: async (a, id, en) => ((find(a, id).isEnabled = Boolean(en)), structuredClone(listFor(a))),
    deleteAgentAutomation: async (a, id) => { const l = listFor(a), i = l.findIndex(e => e.id === id); if (i < 0) throw new Error('missing'); l.splice(i, 1); return structuredClone(l); },
    runServerAutomationForEvent: async p => (log.push(p.automation.id), 'ok'),
  };
  if (enumeration === 'listAgentsSync' || enumeration === 'listAllAutomationDefinitions') mock.listAgentsSync = () => structuredClone(agents);
  if (enumeration && enumeration !== 'listAgentsSync') {
    mock[enumeration] = async () => [...byAgent].flatMap(([agentId, l]) =>
      structuredClone(l).map(a => (enumeration === 'listAllAutomationDefinitions' ? { agentId, automation: a } : { agentId, ...a })),
    );
  }
  return mock;
}

function signedRequest({ id, key }, eventId, bodyObj) {
  const path = `/hooks/v1/${id}`, body = Buffer.from(JSON.stringify(bodyObj), 'utf8'), ts = String(Math.floor(Date.now() / 1000));
  return {
    method: 'POST', path, body,
    headers: {
      'content-type': 'application/json', 'x-grokbot-timestamp': ts, 'x-grokbot-event-id': eventId,
      'x-grokbot-signature': `sha256=${webhookSignature(key, path, ts, eventId, body)}`,
    },
  };
}

async function createHarness(t, transcriptOptions = {}) {
  const dir = await tempDir(t, 'grokbot-webhooks-test-');
  const { origin: coreUrl } = await startServer(t, (req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(req.url === '/api/listAgents' ? [{ id: AGENT_ID, name: 'Bot' }] : null));
  });
  const { host, origin: baseUrl, api } = await startAdminHost(t, { dataDir: dir, hostUrl: coreUrl, vncUrl: coreUrl, forkVncUrl: coreUrl, internalToken: TOKEN });
  const transcript = createTranscriptMock(transcriptOptions), logs = [], internal = httpClient(baseUrl, { authorization: 'Bearer ' + TOKEN });
  let polls = 0;
  const call = async (m, b = {}) => { if (m === 'state') polls++; return (await internal('POST', '/internal/webhooks/' + m, b, 200)).json(); };
  const admin = async (m, b, id) => (await api(m, '/admin/api/webhooks' + (id ? '/' + id : ''), b, 200)).json();
  const create = (name, prompt = 'Handle ' + name, eventTypes = []) => admin('POST', { name, agentId: AGENT_ID, prompt, eventTypes, ratePerMinute: 30, enabled: true });
  const edit = ({ id, name, agentId, prompt, eventTypes, ratePerMinute, enabled }, c) => admin('PUT', { name, agentId, prompt, eventTypes, ratePerMinute, enabled, ...c }, id);
  const remove = hook => admin('DELETE', undefined, hook.id);
  const send = async (hook, eventId, type = 'push', status = 202) => {
    const { path, ...opts } = signedRequest(hook, eventId, { type });
    const res = await fetch(baseUrl + path, opts);
    assert.equal(res.status, status, eventId);
    await res.json();
  };
  const context = { deps: { transcript, 'turn-execution': { isRunReady: async () => true } }, host: { log: m => logs.push(m) }, onStop() {} };
  const startWorker = async ({ customCall = call, reconcileInterval = 0, now = Date.now } = {}) => {
    const w = await startLocalWebhooks(context, { call: customCall, interval: 600_000, reconcileInterval, now, directory: dir });
    t.after(() => w.close());
    await w.tick();
    return w;
  };
  const file = join(dir, 'webhook-automations.json');
  return {
    webhooks: host.webhooks, transcript, logs, stateCalls: () => polls, baseUrl, call, admin, create, edit, remove, send, context, startWorker,
    readMappings: async () => JSON.parse(await readFile(file, 'utf8')).mappings,
    seed: m => writeFile(file, JSON.stringify({ version: 1, mappings: m })),
    automation: async id => (await transcript.getAgentAutomations(AGENT_ID)).find(a => a.id === id),
  };
}

test('external webhook HTTP entry, redaction, key rotation, and claim remain fail-closed', async t => {
  const { webhooks, transcript, baseUrl, create, admin, send, edit, remove, call, startWorker } = await createHarness(t);

  assert.equal((await fetch(`${baseUrl}/internal/webhooks/state`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status, 401);
  const saved = await create('State Check', 'Secret prompt');
  assert.deepEqual(await call('state'), { hooks: [{ id: saved.id, agentId: AGENT_ID, enabled: true, revision: saved.revision, enableEpoch: 0 }] });
  assert.equal('key' in (await admin('GET'))[0], false);
  const { key } = await admin('POST', undefined, saved.id + '/rotate');
  await send(saved, 'retired', 'ping', 401);
  await send({ ...saved, key }, 'active');
  const [ev] = await admin('GET', undefined, 'events');
  assert.deepEqual([ev.eventId, 'body' in ev], ['active', false]);
  await remove(saved);

  for (const action of ['disable', 'delete']) {
    const hook = await create('FailClosed-' + action);
    await send(hook, action, 'ping');
    await (action === 'disable' ? edit(hook, { enabled: false }) : remove(hook));
    const event = webhooks.store.value.events.find(e => e.eventId === action);
    assert.deepEqual([event.state, 'body' in event], ['cancelled', false]);
    await send(hook, action + '-after', 'ping', 404);
  }

  // Mid-body revoke returns 401; pre-claimed event skips when disabled.
  const hook = await create('Inflight'), { path, body, headers, method } = signedRequest(hook, 'ev-inflight', { type: 'mid', pad: 'x'.repeat(32) });
  const inflight = await new Promise((resolve, reject) => {
    const req = http.request(baseUrl + path, { method, headers: { ...headers, 'content-length': body.length } }, resolve);
    req.on('error', reject);
    const receive = webhooks.receive;
    webhooks.receive = function (...args) {
      webhooks.receive = receive;
      const pending = receive.apply(this, args);
      edit(hook, { enabled: false }).then(() => req.end(body.subarray(8)), err => req.destroy(err));
      return pending;
    };
    req.write(body.subarray(0, 8));
  });
  assert.deepEqual([inflight.statusCode, (await new Response(inflight).json()).error], [401, 'Webhook was revoked']);

  const held = await create('Held'), workerId = '22222222-2222-4222-8222-222222222222';
  await send(held, 'ev-held', 'ping');
  assert.equal((await call('claim', { worker: workerId })).event.eventId, 'ev-held');
  await edit(held, { enabled: false });
  await startWorker({ customCall: (m, b) => call(m, { ...b, worker: workerId }) });
  assert.deepEqual([webhooks.store.value.events.find(e => e.eventId === 'ev-held').state, transcript.log.length], ['skipped', 0]);
});

test('reconcile throttles, syncs edits/client-disable, retries deletion, and protects reused IDs', async t => {
  let clock = 1_000_000;
  const agents = [{ id: AGENT_ID }, { id: AGENT_ID_2 }], h = await createHarness(t, { agents });
  const origUpdate = h.transcript.updateAgentAutomation;
  h.transcript.updateAgentAutomation = (a, id, { name, prompt, trigger }) => origUpdate(a, id, { name, prompt, trigger });

  const worker = await h.startWorker({ reconcileInterval: 30_000, now: () => clock });
  const hook = await h.create('Watcher', 'Prompt v1', ['push']);
  await h.send(hook, 'ev-1'); await worker.tick();
  const autoId = (await h.readMappings())[hook.id].id, runs = () => h.transcript.log.filter(id => id === autoId).length;

  const disabled = await h.edit(hook, { enabled: false });
  clock += 29_000; await worker.tick();
  assert.equal(h.stateCalls(), 0);
  h.context.deps['turn-execution'].isRunReady = async () => false;
  clock += 1_000; await worker.tick();
  assert.deepEqual([h.stateCalls(), (await h.automation(autoId)).isEnabled], [1, false]);

  h.context.deps['turn-execution'].isRunReady = async () => true;
  const reenabled = await h.edit(disabled, { name: 'Watcher v2', prompt: 'Prompt v2', enabled: true });
  clock += 30_000; await worker.tick();
  await h.send(hook, 'ev-2'); await worker.tick();
  const v2 = await h.automation(autoId);
  assert.deepEqual([v2.name, v2.prompt, v2.isEnabled, runs()], [`Watcher v2 · ${hook.id.slice(0, 8)}`, 'Prompt v2', true, 2]);

  await h.transcript.setAgentAutomationEnabled(AGENT_ID, autoId, false);
  h.transcript.updateAgentAutomation = (a, id, { name, prompt, trigger }) => origUpdate(a, id, { name, prompt, trigger, isEnabled: true });
  const afterPrompt = await h.edit(reenabled, { name: 'Watcher v3', prompt: 'Prompt v3' });
  await h.send(hook, 'ev-3'); await worker.tick();
  assert.deepEqual([(await h.automation(autoId)).isEnabled, runs()], [false, 2]);
  await h.edit(await h.edit(afterPrompt, { enabled: false }), { enabled: true });
  await h.send(hook, 'ev-4'); await worker.tick();
  assert.deepEqual([(await h.automation(autoId)).isEnabled, runs()], [true, 3]);

  const hookB = await h.create('Hook B'), hookC = await h.create('Hook C');
  for (const [hk, ev] of [[hookB, 'ev-b'], [hookC, 'ev-c']]) { await h.send(hk, ev); await worker.tick(); }
  const map = await h.readMappings(), realDel = h.transcript.deleteAgentAutomation;
  h.transcript.deleteAgentAutomation = async () => { h.transcript.deleteAgentAutomation = realDel; throw new Error('busy'); };
  await h.remove(hook); clock += 30_000; await worker.tick();
  assert.ok((await h.readMappings())[hook.id]);
  clock += 30_000; await worker.tick();
  assert.deepEqual([(await h.readMappings())[hook.id], await h.automation(autoId)], [undefined, undefined]);

  const list = h.transcript.byAgent.get(AGENT_ID);
  list.splice(list.findIndex(i => i.id === map[hookC.id].id), 1);
  list.find(i => i.id === map[hookB.id].id).id = map[hookC.id].id;
  await h.remove(hookC); clock += 30_000; await worker.tick();
  await h.send(hookB, 'ev-b2'); await worker.tick();
  assert.equal(h.webhooks.store.value.events.find(e => e.eventId === 'ev-b2').state, 'completed');

  const origGet = h.transcript.getAgentAutomations;
  h.transcript.getAgentAutomations = async id => (agents.some(a => a.id === id) ? origGet(id) : Promise.reject(new Error('gone')));
  await h.remove(hookB); agents.splice(0, 1); clock += 30_000; await worker.tick();
  assert.equal((await h.readMappings())[hookB.id], undefined);

  // A malformed state response missing `hooks` must never wipe existing automations or mappings.
  const safe = await createHarness(t);
  const kept = await safe.create('Keep Me');
  await safe.send(kept, 'ev-keep');
  const keepWorker = await safe.startWorker({
    reconcileInterval: 1,
    call: async (m, b) => (m === 'state' ? {} : safe.call(m, b)),
  });
  await keepWorker.tick();
  assert.ok((await safe.readMappings())[kept.id]);
  assert.equal((await safe.transcript.getAgentAutomations(AGENT_ID)).length, 1);
});

test('legacy mappings reconcile by marker across enumeration APIs and worker close does not wait', async t => {
  const keptId = 'abababab-0000-4000-8000-000000000001', delId = 'cdcdcdcd-0000-4000-8000-000000000002', sameId = 'production-deployment-notifications-for-main-clu';
  const routine = id => ({ id: sameId, name: `Deploy · ${id.slice(0, 8)}`, prompt: 'Go', trigger: { type: 'webhook' }, isEnabled: true });

  for (const enumeration of ['listAllAutomationDefinitions', 'listAllAutomations', 'listAgentsSync']) {
    const { seed, transcript, startWorker, readMappings } = await createHarness(t, { enumeration });
    transcript.byAgent.set(AGENT_ID, [routine(keptId)]); transcript.byAgent.set(AGENT_ID_2, [routine(delId)]);
    await seed({ [delId]: { id: sameId, revision: 'legacy' } });
    await startWorker();
    assert.deepEqual([transcript.byAgent.get(AGENT_ID).length, transcript.byAgent.get(AGENT_ID_2).length, await readMappings()], [1, 0, {}], enumeration);
  }
  const missing = await createHarness(t, { enumeration: null });
  await missing.seed({ [delId]: { id: 'auto-unknown', revision: 'legacy' } });
  await missing.startWorker();
  assert.ok((await missing.readMappings())[delId] && missing.logs.some(m => m.includes('without agentId')));

  const slowHook = { id: 'ffffffff-0000-4000-8000-000000000001', agentId: AGENT_ID, name: 'Slow', prompt: 'Run', enabled: true, revision: 'r1' };
  const started = Promise.withResolvers();
  const slowWorker = await startLocalWebhooks({
    deps: {
      transcript: {
        getAgentAutomations: async () => [{ id: 'a1', name: `Slow · ${slowHook.id.slice(0, 8)}`, prompt: 'Run', isEnabled: true, trigger: { type: 'webhook' } }],
        runServerAutomationForEvent: () => { started.resolve(); return new Promise(() => {}); },
      },
      'turn-execution': { isRunReady: async () => true },
    },
    host: { log() {} }, onStop() {},
  }, {
    call: async m => (m === 'claim' ? { event: { id: 'e1', eventId: 'ev1', runUuid: 'r1', body: '{}', digest: 'd', type: '', receivedAt: 0 }, hook: slowHook } : m === 'state' ? { hooks: [slowHook] } : null),
    interval: 600_000, directory: await tempDir(t, 'grokbot-webhooks-close-'),
  });
  await started.promise;
  assert.equal(await Promise.race([slowWorker.close().then(() => 'closed'), new Promise(r => setTimeout(r, 1000, 'waiting').unref())]), 'closed');
});
