import assert from 'node:assert/strict';
import { join } from 'node:path';
import test from 'node:test';
import { fullServerDeps, startAdminHost, startServer, tempDir, textFile } from './fixtures.mjs';
import { Applications, BUILDER_ID } from '../server/applications.mjs';
import { ConnectorStore } from '../server/connectors-store.mjs';
import { Plugins } from '../server/plugins.mjs';
import { Skills } from '../server/skills.mjs';

const remote = { id: 'demo', name: 'Demo', url: 'https://mcp.example.test/' };
const invalid = { status: 400, message: '指令长度无效' };
const stdioPkg = (id, entry = 'app.js', version = '1.0.0') => ({
  schemaVersion: 1, kind: 'grokbot-app', id, version, name: id, description: 'Demo',
  runtime: { kind: 'node-stdio', entry }, files: [textFile(entry, 'export {};')],
});

test('connector saves default, preserve, replace, clear and validate customInstructions', async t => {
  const dir = await tempDir(t);
  const store = await new ConnectorStore(dir).load();
  const value = ' \n' + '🙂'.repeat(7999);
  assert.deepEqual([
    value.length, (await store.save(remote)).customInstructions,
    (await store.save({ ...remote, customInstructions: value }, remote.id)).customInstructions,
    (await store.save({ ...remote, name: 'Renamed' }, remote.id)).customInstructions,
  ], [16000, '', value, value]);
  const reloaded = await new ConnectorStore(dir).load();
  assert.equal(reloaded.public(reloaded.find(remote.id)).customInstructions, value);
  await reloaded.save({ ...remote, id: 'other' });
  const [otherRow, revBefore] = [reloaded.find('other'), reloaded.data.revision];
  for (const bad of [null, 17, {}, value + 'x']) {
    await assert.rejects(reloaded.save({ ...remote, customInstructions: bad }, remote.id), invalid);
    assert.deepEqual([reloaded.find(remote.id).customInstructions, reloaded.find('other')], [value, otherRow]);
  }
  assert.deepEqual([
    reloaded.data.revision,
    (await reloaded.save({ ...remote, customInstructions: '' }, remote.id)).customInstructions,
    (await reloaded.save({ ...remote, id: 'second', customInstructions: 'Second' })).customInstructions,
  ], [revBefore, '', 'Second']);
});

test('instruction-only updates skip sessions/revisions and stay safe across concurrent rebuilds', async t => {
  const dir = await tempDir(t);
  const store = await new ConnectorStore(dir).load();
  const closed = [];
  const hostCall = async () => assert.fail('unexpected hostCall');
  const connectors = { store, resolve: id => store.find(id), mcp: { close: async id => closed.push(id) } };
  const plugins = await new Plugins(dir, { connectors, skills: await new Skills(dir).load(), hostCall }).load();
  const apps = await new Applications({ connectors, plugins, hostCall }).load();
  const pkg = stdioPkg('sample');
  await plugins.publish(pkg);
  await plugins.update(pkg.id, { enabled: true });
  await store.update(store.find(pkg.id), r => { r.installed = true; });
  await store.save({ ...remote, enabled: false });
  closed.length = 0;
  const revBefore = store.data.revision;
  for (const id of [remote.id, BUILDER_ID, pkg.id]) {
    assert.equal((await apps.update(id, { customInstructions: 'local' })).customInstructions, 'local');
    await assert.rejects(apps.update(id, { customInstructions: null }), invalid);
    await assert.rejects(apps.update(id, { customInstructions: '', enabled: false }), { status: 400 });
  }
  assert.deepEqual([closed, store.data.revision], [[], revBefore]);
  connectors.mcp.close = async () => { await apps.update(pkg.id, { customInstructions: 'during rebuild' }); };
  await plugins.update(pkg.id, { enabled: false });
  assert.equal(apps.get(pkg.id).customInstructions, 'during rebuild');
});

test('HTTP routes, Bot scope, RPC, instructions stay symmetric across remote/pkg/builtin', { skip: !fullServerDeps }, async t => {
  const core = await startServer(t, (req, res) => {
    const agents = [{ id: 'hidden', name: 'Hidden', isHiddenFromSidebar: true }, { id: 'group', isGroup: true }];
    const body = req.url === '/api/listAgents' ? JSON.stringify(agents) : 'null';
    res.writeHead(200, { 'content-type': 'application/json' }).end(body);
  });
  const { host, api } = await startAdminHost(t, {
    hostUrl: core.origin, vncUrl: core.origin, forkVncUrl: core.origin, internalToken: 'b'.repeat(40),
  });
  const { connectors } = host;
  const { store } = connectors;
  const ok = (m, p, b) => api(m, p, b, 200).then(r => r.json());
  const instr = async id => (await connectors.internal('instructions'))[`host-${id}`];
  assert.deepEqual(await ok('GET', '/admin/api/bot-roster'), { connected: true, agents: [{ id: 'hidden', name: 'Hidden' }] });
  for (const p of [`/admin/api/connectors/${BUILDER_ID}`, `/admin/api/apps/${BUILDER_ID}`]) {
    await api('DELETE', p, undefined, 400);
    await api('PUT', p, { ...remote, id: BUILDER_ID }, 400);
  }
  await api('PATCH', `/admin/api/connectors/${BUILDER_ID}`, { customInstructions: 'x' }, 405);
  const def = { ...remote, description: 'Demo', customInstructions: '  First\nSecond  ', auth: { type: 'oauth2' } };
  const scope = { allowedBotIds: ['dev', 'removed-bot'] };
  await ok('POST', '/admin/api/apps', { ...def, ...scope });
  const row = store.find(remote.id);
  const cred = { accessToken: 'fixture-access', refreshToken: 'fixture-refresh', dcr: true };
  await store.update(row, () => Object.assign(row, { installed: true, credential: store.seal(cred) }));
  const [issuer, redirect] = ['https://issuer.example.test', 'https://admin.example.test/callback'];
  await store.saveRegistration({
    authorizationServer: issuer, redirectUri: redirect, clientId: 'cid', clientSecret: store.seal('fixture-reg'),
  });
  const revScope = connectors.runtime().revision;
  await ok('PATCH', '/admin/api/apps/demo', { allowedBotIds: [] });
  assert.ok(connectors.runtime().revision > revScope && connectors.state().servers.some(s => s.serverIdentifier === 'host-demo'));
  assert.deepEqual((await connectors.internal('bot-access')).servers, ['host-demo']);
  await ok('PUT', '/admin/api/apps/demo', { ...def, ...scope });
  const reloaded = await new ConnectorStore(join(store.directory, '..')).load();
  const saved = reloaded.find(remote.id);
  assert.deepEqual(
    [saved.allowedBotIds, saved.customInstructions, reloaded.unseal(saved.credential),
      reloaded.unsealRegistrationSecret(issuer, redirect, 'cid')],
    [scope.allowedBotIds, def.customInstructions, cred, 'fixture-reg'],
  );
  const exported = await ok('GET', '/admin/api/apps/demo/export');
  assert.doesNotMatch(JSON.stringify(exported), /allowedBotIds|removed-bot|fixture-access|fixture-reg/);
  const imported = await ok('POST', '/admin/api/apps/import', { ...exported, id: 'imported' });
  assert.equal(Object.hasOwn(imported, 'allowedBotIds'), false);
  for (const id of ['imported', BUILDER_ID]) await api('PATCH', `/admin/api/apps/${id}`, scope, 400);
  await ok('PUT', '/admin/api/apps/demo', { ...remote, name: 'Renamed' });
  assert.equal((await ok('GET', '/admin/api/connectors/demo')).customInstructions, def.customInstructions);
  await ok('PUT', '/admin/api/connectors/demo', { ...remote, customInstructions: 'Replaced' });
  assert.equal((await ok('GET', '/admin/api/apps')).apps.find(a => a.id === 'demo').customInstructions, 'Replaced');
  await ok('PUT', '/admin/api/apps/demo', { ...remote, customInstructions: '' });
  assert.equal((await ok('GET', '/admin/api/connectors')).connectors.find(r => r.id === 'demo').customInstructions, '');
  await assert.rejects(
    connectors.route('local', 'PUT', '/local/connectors/demo', { ...remote, customInstructions: 'no' }, 'https://a.test'),
    { status: 403 },
  );
  const revBuiltin = store.data.revision;
  const patchedB = await ok('PATCH', `/admin/api/apps/${BUILDER_ID}`, { customInstructions: def.customInstructions });
  assert.deepEqual(
    [patchedB.kind, await instr(BUILDER_ID), store.data.revision], ['builtin', def.customInstructions, revBuiltin],
  );
  await ok('PATCH', `/admin/api/apps/${BUILDER_ID}`, { customInstructions: '' });
  assert.equal(await instr(BUILDER_ID), '');
  const pkg = stdioPkg('packaged', 'main.mjs');
  await ok('POST', '/admin/api/apps/import', pkg);
  for (const p of ['/admin/api/apps', '/admin/api/connectors']) await api('PUT', `${p}/${pkg.id}`, remote, 409);
  await ok('PATCH', `/admin/api/apps/${pkg.id}`, { enabled: true });
  await ok('PATCH', `/admin/api/apps/${pkg.id}`, { customInstructions: def.customInstructions });
  const upgraded = await ok('POST', '/admin/api/apps/import', { ...pkg, version: '1.0.1' });
  assert.deepEqual(
    [upgraded.customInstructions, Object.hasOwn(upgraded.package, 'customInstructions')], [def.customInstructions, false],
  );
  await ok('POST', `/admin/api/apps/${pkg.id}/connect`, {});
  const revPkg = store.data.revision;
  assert.equal((await ok('PATCH', `/admin/api/apps/${pkg.id}`, { customInstructions: 'installed' })).installed, true);
  assert.equal(await instr(pkg.id), 'installed');
  await connectors.original('setMcpCustomInstructions', { serverId: pkg.id, instructions: 'via rpc' });
  assert.deepEqual([await instr(pkg.id), store.data.revision], ['via rpc', revPkg]);
  await assert.rejects(
    connectors.original('setMcpCustomInstructions', { serverId: pkg.id, instructions: 'x'.repeat(16001) }), invalid,
  );
});
