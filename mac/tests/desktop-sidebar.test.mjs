import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createLocalServices } from '../clients/desktop/local-services.mjs';

test('sidebar IPC, 1.11.0 Host settings wire routes, and active-account persistence preload filter', async t => {
  const profile = await mkdtemp(path.join(os.tmpdir(), 'desktop-sidebar-'));
  t.after(() => rm(profile, { recursive: true, force: true }));
  const requests = [];
  const settings = {};
  let failure = false;
  const command = async (method, args) => {
    requests.push(method);
    if (failure) throw new Error('Host unavailable');
    if (method === 'setHostSettings') Object.assign(settings, args);
    return { sidebarSections: [], ...settings };
  };
  const open = () => createLocalServices(profile, {}, { command });

  const call = await open();
  assert.deepEqual([await call('getHostPinnedAgents'), await call('getHostSidebarSections')], [null, []]);
  const wire = (route, body) => call('wireCall', { agentId: null, route, body, accountSlot: 'workspace', accountGeneration: 1 });
  assert.deepEqual(await wire('box:getHostSettings', {}), { kind: 'reply', json: { pinnedAgentIds: [], sidebarSections: [] } });

  const pinnedAgentIds = ['bot-b', 'bot-a'];
  const sections = [{ id: 'section-work', name: '工作', agentIds: ['bot-a'] }];
  assert.deepEqual(await call('setHostPinnedAgents', { pinnedAgentIds }), pinnedAgentIds);
  assert.deepEqual(await wire('box:setHostSettings', { sidebarSections: sections, sidebarSectionsBase: [] }),
    { kind: 'reply', json: { sidebarSections: sections } });
  const reopened = await open();
  assert.deepEqual([await reopened('getHostPinnedAgents'), await reopened('getHostSidebarSections')], [pinnedAgentIds, sections]);
  const count = requests.length;
  assert.equal(await reopened('getServerPinnedAgents'), null);
  await assert.rejects(wire('box:setHostSettings', { pinnedAgentIds, sidebarSections: sections }), /either/);
  await assert.rejects(wire('box:setHostSettings', { notifications: {} }), /either/);
  assert.equal(requests.length, count);
  failure = true;
  await assert.rejects(wire('box:setHostSettings', { pinnedAgentIds: [] }), /Host unavailable/);

  const active = 'sand.client.slice.account.workspace.';
  const entries = {
    'sand.client.slice.client-meta.account-slot': '{"schemaVersion":1,"value":"workspace"}',
    [`${active}ui-agent-refs`]: '{"schemaVersion":1,"value":{"pinnedAgentIds":["bot-a"]}}',
    [`${active}transcript.replicas.bot-a`]: 'excluded transcript',
    'sand.client.slice.account.other.ui-agent-refs': 'excluded other account',
  };
  for (const [key, value] of Object.entries(entries)) await call('writeClientPersistence', { key, value });
  const restarted = await open();
  assert.deepEqual(
    await restarted('readManyClientPersistence', { include: ['sand.', active], exclude: ['sand.client.slice.account.', `${active}transcript.replicas.`] }),
    Object.fromEntries(Object.entries(entries).slice(0, 2)),
  );
  assert.deepEqual(await restarted('readManyClientPersistence', { include: [], exclude: [] }), {});
  assert.deepEqual(
    await restarted('readManyClientPersistence', { include: [active], exclude: [active] }),
    Object.fromEntries(Object.entries(entries).filter(([k]) => k.startsWith(active))),
  );
});
