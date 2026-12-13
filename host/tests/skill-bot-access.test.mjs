import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import test from 'node:test';
import { httpClient, readJson, setTestEnv, startAdminHost, startServer, tempDir, textFile } from './fixtures.mjs';
import { SkillBotAccess } from '../server/skill-bot-access.mjs';
import { materializeSkills, Skills } from '../server/skills.mjs';
import { WEB_DEVICE_PATHS } from '../server/web-routes.mjs';
import { withLocalLibraryRunner } from '../runtime/host-library-files.mjs';
import {
  decorateSkillBotAccessApi, filterSkillEventForBot, installSkillBotAccessHost,
  notifyActiveSkillAccess, withSkillBotAccess, withSkillBotAccessRunner,
} from '../runtime/skill-bot-access.mjs';

const hasServerDeps = existsSync(new URL('../server/node_modules/@msgpack/msgpack/package.json', import.meta.url));

async function writePrivateSkill(hostDataDir, id, name = id) {
  const dir = join(hostDataDir, 'workflows', id);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'SKILL.md'), `---\nname: ${JSON.stringify(name)}\ndescription: "Private"\n---\n\n# Steps\n`);
}
const skill = (id, name, desc, allowedBotIds) => ({
  id, name, description: desc, files: [textFile('SKILL.md', `# ${name}\n\n${desc}\n`)],
  ...(allowedBotIds === undefined ? {} : { allowedBotIds }),
});

test('SkillBotAccess validates scope, isolates symlinks and __proto__, locks removals, and reconciles', async t => {
  const dir = await tempDir(t, 'prokbot-skill-access-'), hostDataDir = join(dir, 'host-data');
  await writePrivateSkill(hostDataDir, 'finance-report', 'Finance Report');
  await writePrivateSkill(hostDataDir, '__proto__', 'Proto');
  const outside = join(dir, 'outside-skill');
  await mkdir(outside, { recursive: true });
  await writeFile(join(outside, 'SKILL.md'), '---\nname: Escape\n---\n');
  await symlink(outside, join(hostDataDir, 'workflows', 'linked-skill'));

  const access = await new SkillBotAccess(dir, { hostDataDir }).load();
  const skills = await new Skills(dir, { hostDataDir, botAccess: access }).load();
  await skills.publish(skill('code-checklist', 'Code Checklist', 'Review PRs'));
  await skills.replaceSource('plugin:demo', [{ ...skill('bundled', 'Bundled', 'App'), enabled: true }]);
  assert.deepEqual((await access.listWorkflowSkills()).map(s => s.id), ['finance-report', '__proto__']);

  await access.setWorkflowAccess('__proto__', { allowedBotIds: ['bot-b'] });
  assert.equal(Object.getPrototypeOf(access.store.value.workflow), Object.prototype);
  const protoStore = { list: () => [{ id: '__proto__', name: 'Proto', source: 'workflow' }] };
  assert.deepEqual([
    withSkillBotAccess(protoStore, { getAgentId: () => 'bot-a', dataDir: dir }).list(),
    withSkillBotAccess(protoStore, { getAgentId: () => 'bot-b', dataDir: dir }).list().map(s => s.id),
  ], [[], ['__proto__']]);

  for (const allowedBotIds of ['bot-a', ['bot-a', 'bot-a'], ['bad/id']]) {
    await assert.rejects(access.setWorkflowAccess('finance-report', { allowedBotIds }), /allowedBotIds/);
  }
  await assert.rejects(access.setWorkflowAccess('linked-skill', { allowedBotIds: ['bot-a'] }), /Skill not found/);
  await assert.rejects(skills.update('bundled', { allowedBotIds: ['bot-a'] }), /Manage bundled skills/);
  await assert.rejects(skills.update('code-checklist', { allowedBotIds: ['bot-a'], enabled: false }), /单独更新/);

  await skills.update('code-checklist', { allowedBotIds: ['bot-a'] });
  await skills.remove('code-checklist');
  assert.deepEqual([access.getAllowedBotIds('managed', 'code-checklist'), (await skills.publish(skill('code-checklist', 'Fresh', 'Open'))).allowedBotIds], [[], null]);

  // Mid-publish isolation: never expose new/swapped skills before narrowing, serialize toggles, and keep concurrent updates on rollback.
  const origMutate = skills.store.mutate.bind(skills.store);
  let seenMidPublish = null;
  skills.store.mutate = fn => origMutate(state => {
    seenMidPublish = access.getAllowedBotIds('managed', 'restricted-new');
    return fn(state);
  });
  await skills.publish(skill('restricted-new', 'Restricted', 'First', ['bot-a']));
  assert.deepEqual(seenMidPublish, ['bot-a']);
  await skills.publish(skill('restricted-new', 'Restricted', 'Widen', ['bot-a', 'bot-b']));
  assert.deepEqual([seenMidPublish, access.getAllowedBotIds('managed', 'restricted-new')], [['bot-a'], ['bot-a', 'bot-b']]);
  await skills.publish(skill('restricted-new', 'Restricted', 'Swap', ['bot-c']));
  assert.deepEqual([seenMidPublish, access.getAllowedBotIds('managed', 'restricted-new')], [[], ['bot-c']]);
  skills.store.mutate = () => Promise.reject(new Error('disk full'));
  await assert.rejects(skills.publish(skill('restricted-new', 'Restricted', 'Fail', [])), /disk full/);
  assert.deepEqual(access.getAllowedBotIds('managed', 'restricted-new'), ['bot-c']);
  skills.store.mutate = async () => {
    await access.setEnabledForBot({
      source: 'managed', id: 'restricted-new', agentId: 'bot-d', enabled: true,
      botIds: ['bot-a', 'bot-b', 'bot-c', 'bot-d'], managedSkills: skills.list(),
    });
    throw new Error('disk full 2');
  };
  await assert.rejects(skills.publish(skill('restricted-new', 'Restricted', 'Fail2', [])), /disk full 2/);
  assert.deepEqual(access.getAllowedBotIds('managed', 'restricted-new'), ['bot-d']);
  let release;
  const started = Promise.withResolvers();
  skills.store.mutate = fn => origMutate(async state => {
    started.resolve();
    await new Promise(r => { release = r; });
    seenMidPublish = access.getAllowedBotIds('managed', 'restricted-new');
    return fn(state);
  });
  await skills.update('restricted-new', { allowedBotIds: ['bot-a', 'bot-b'] });
  const swapping = skills.publish(skill('restricted-new', 'Restricted', 'Serialized', ['bot-a', 'bot-c']));
  await started.promise;
  const toggled = skills.setBotEnabled({ id: 'restricted-new', agentId: 'bot-b', enabled: true, botIds: ['bot-a', 'bot-b', 'bot-c'] });
  await new Promise(r => setImmediate(r));
  assert.deepEqual(access.getAllowedBotIds('managed', 'restricted-new'), ['bot-a']);
  release();
  await Promise.all([swapping, toggled]);
  skills.store.mutate = origMutate;
  assert.deepEqual([seenMidPublish, access.getAllowedBotIds('managed', 'restricted-new')], [['bot-a'], ['bot-a', 'bot-c', 'bot-b']]);

  for (const id of ['orphan', 'half-edited']) { await writePrivateSkill(hostDataDir, id); await access.setWorkflowAccess(id, { allowedBotIds: ['bot-a'] }); }
  await rm(join(hostDataDir, 'workflows', 'orphan'), { recursive: true, force: true });
  await rm(join(hostDataDir, 'workflows', 'half-edited', 'SKILL.md'));
  const policyPath = join(dir, 'skill-bot-access.json'), policy = await readJson(policyPath);
  policy.workflow['../escape'] = ['bot-a'];
  await writeFile(policyPath, JSON.stringify(policy));
  const reloaded = await new SkillBotAccess(dir, { hostDataDir }).load();
  assert.deepEqual([reloaded.getAllowedBotIds('workflow', 'orphan'), reloaded.getAllowedBotIds('workflow', 'half-edited')], [null, ['bot-a']]);
});

test('Admin, device, and internal HTTP APIs enforce per-Bot visibility and cleanup guards', {
  skip: !hasServerDeps && 'run npm ci --prefix host/server',
}, async t => {
  const dir = await tempDir(t, 'prokbot-skill-http-'), hostDataDir = join(dir, 'host-data');
  await writePrivateSkill(hostDataDir, 'finance-report', 'Finance Report');
  await writePrivateSkill(hostDataDir, 'shared-writing', 'Shared Writing');
  const agents = [
    { id: 'bot-a', name: 'Finance', isGroup: false }, { id: 'bot-b', name: 'Coding', isGroup: false },
    { id: 'bot-hidden', name: 'Hidden', isGroup: false, isHiddenFromSidebar: true }, { id: 'group-1', name: 'Team', isGroup: true },
  ];
  const refreshCalls = [], internalToken = 's'.repeat(40);
  const { origin: hostUrl } = await startServer(t, async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    res.setHeader('content-type', 'application/json');
    if (req.url === '/api/listAgents') return res.end(JSON.stringify(agents));
    if (req.url === '/api/localApplicationRpc') { refreshCalls.push(JSON.parse(raw || '{}')); return res.end('{"ok":true}'); }
    res.statusCode = 404; res.end('{}');
  });

  const { host: app, origin: base, api } = await startAdminHost(t, { dataDir: dir, hostDataDir, hostUrl, internalToken });
  const admin = async (m, p, b, s = 200) => { const r = await api(m, '/admin/api/' + p, b, s); return s < 400 ? r.json() : r; };
  const { pairingKey } = await admin('POST', 'pairing-keys', {}, 201);
  const anon = httpClient(base);
  const paired = await anon('POST', '/connect/pair', { pairingKey, deviceName: 'Desktop', platform: 'desktop' }, 201);
  const deviceReq = httpClient(base, { authorization: `Bearer ${(await paired.json()).token}` });

  assert.deepEqual((await admin('PATCH', 'private-skills/finance-report', { allowedBotIds: ['bot-a'] })).allowedBotIds, ['bot-a']);
  assert.ok(refreshCalls.some(c => c.action === 'grokbot.refresh-skill-access'));
  const created = await admin('POST', 'skills', skill('code-review', 'Code Review', 'Checklist'), 201);
  const patched = await admin('PATCH', 'skills/code-review', { allowedBotIds: ['bot-b'] });
  assert.deepEqual([patched.current, patched.allowedBotIds], [created.current, ['bot-b']]);

  for (const [bot, fin, rev] of [['bot-a', true, false], ['bot-b', false, true]]) {
    const { skills } = await admin('GET', `bots/${bot}/skills`);
    assert.deepEqual([skills.find(s => s.id === 'finance-report').enabled, skills.find(s => s.id === 'code-review').enabled], [fin, rev]);
  }
  const toggle = enabled => admin('PATCH', 'bots/bot-b/skills', { id: 'shared-writing', source: 'workflow', enabled });
  assert.deepEqual((await toggle(false)).allowedBotIds, ['bot-a', 'bot-hidden']);
  await admin('GET', 'bots/group-1/skills', undefined, 400);
  await deviceReq('GET', '/local/bot-skills?agentId=bot-b', undefined, 404);
  await deviceReq('PATCH', '/local/bot-skills', { agentId: 'bot-b', id: 'code-review', source: 'managed', enabled: true }, 404);
  assert.equal(WEB_DEVICE_PATHS.test('/local/bot-skills'), false);

  const cleanup = '/internal/skill-bot-access/remove-workflow', internal = httpClient(base, { authorization: `Bearer ${internalToken}` });
  await anon('POST', cleanup, { id: 'finance-report', maxRevision: 1 }, 401);
  await internal('POST', cleanup, { id: 'finance-report' }, 400);
  assert.deepEqual(await (await internal('POST', cleanup, { id: 'finance-report', maxRevision: 0 }, 200)).json(), { ok: true, removed: false });
  const maxRevision = app.skillBotAccess.store.value.revision;
  assert.deepEqual(await (await internal('POST', cleanup, { id: 'finance-report', maxRevision }, 200)).json(), { ok: true, removed: true });
  assert.equal(app.skillBotAccess.getAllowedBotIds('workflow', 'finance-report'), null);
});

test('Runtime Runner enforces historical caps, blocks bypasses, keeps subagent scope, and fails closed', async t => {
  const dir = await tempDir(t, 'prokbot-skill-runtime-'), hostDataDir = join(dir, 'host-data');
  setTestEnv(t, { GROKBOT_DATA_DIR: dir, SAND_DATA_ROOT: hostDataDir });
  const access = await new SkillBotAccess(dir, { hostDataDir }).load();
  await writePrivateSkill(hostDataDir, 'finance-report', 'Finance Report');
  await writePrivateSkill(hostDataDir, 'shared-notes', 'Shared Notes');
  await access.setWorkflowAccess('finance-report', { allowedBotIds: ['bot-a'] });

  const managed = await new Skills(dir, { hostDataDir, botAccess: access }).load();
  const { current: rev } = await managed.publish(skill('host-coding', 'Coding v1', 'v1', ['bot-b']));
  const v1 = { list: () => [{ id: 'host-coding', name: 'Coding v1', source: 'managed', revision: rev, filePath: `/m/host-coding-${rev.slice(0, 12)}/SKILL.md` }] };
  await managed.publish(skill('host-coding', 'Coding v2', 'v2', null));
  await managed.remove('host-coding');
  await managed.publish(skill('host-coding', 'Coding v3', 'v3', null));
  assert.deepEqual(withSkillBotAccess(v1, { getAgentId: () => 'bot-a', dataDir: dir }).list(), []);
  assert.deepEqual(withSkillBotAccess(v1, { getAgentId: () => 'bot-b', dataDir: dir }).list().map(s => s.id), ['host-coding']);
  await managed.update('host-coding', { allowedBotIds: ['bot-b'] });

  const allItems = [
    { id: 'finance-report', name: 'Finance', source: 'workflow', filePath: '/w/finance-report/SKILL.md' },
    { id: 'shared-notes', name: 'Shared', source: 'workflow', filePath: '/w/shared-notes/SKILL.md' },
    { id: 'host-coding', name: 'Coding', source: 'managed', filePath: '/m/host-coding/SKILL.md' },
    { id: 'ext-plugin', name: 'Plugin', source: 'plugin', filePath: '/p/ext-plugin/SKILL.md' },
    { id: 'daily-cron', name: 'Cron', source: 'automation', trigger: { type: 'cron' }, filePath: '/a/daily-cron' },
  ];
  const rawStore = {
    list: () => allItems, listAll: () => allItems, get: id => allItems.find(i => i.id === id) ?? null,
    update: (id, spec) => ({ id, ...spec }), remove: () => true, getLocation: () => join(hostDataDir, 'workflows'),
  };
  class BaseRunner {
    constructor({ skillStore, agentState }) { this.skillStore = skillStore; this.agentState = agentState; }
    setSkillStore(s) { this.skillStore = s; }
    setAgentIdProvider() {}
  }
  const ScopedRunner = withSkillBotAccessRunner(BaseRunner, { dataDir: dir }), mutations = [];
  const makeState = () => ({
    writeSkill: async a => (mutations.push(['write', a.id ?? 'new']), { ok: true }),
    deleteSkill: async ({ id }) => (mutations.push(['delete', id]), { ok: true }),
  });
  const runnerA = new ScopedRunner({ skillStore: rawStore, agentState: makeState(), getAgentId: () => 'bot-a' });
  const runnerB = new ScopedRunner({ skillStore: rawStore, agentState: makeState(), getAgentId: () => 'bot-b' });
  assert.deepEqual(runnerA.skillStore.list().map(s => s.id), ['finance-report', 'shared-notes', 'ext-plugin', 'daily-cron']);
  assert.deepEqual(runnerB.skillStore.list().map(s => s.id), ['shared-notes', 'host-coding', 'ext-plugin', 'daily-cron']);
  assert.deepEqual([
    (await runnerB.agentState.writeSkill({ id: 'finance-report', name: 'Pwn' })).ok,
    (await runnerB.agentState.deleteSkill({ id: 'finance-report' })).ok,
    runnerB.skillStore.update('finance-report', { name: 'Pwn' }), runnerB.skillStore.remove('finance-report'),
    (await runnerB.agentState.writeSkill({ name: 'New' })).ok, (await runnerA.agentState.writeSkill({ id: 'finance-report', name: 'Ok' })).ok,
  ], [false, false, null, false, true, true]);
  assert.deepEqual(mutations, [['write', 'new'], ['write', 'finance-report']]);

  // Subagent inheriting runnerB's store/agentState cannot widen to bot-a.
  const childOfB = new ScopedRunner({ skillStore: runnerB.skillStore, agentState: runnerB.agentState, getAgentId: () => 'bot-a' });
  assert.deepEqual(childOfB.skillStore.list().map(s => s.id), ['shared-notes', 'host-coding', 'ext-plugin', 'daily-cron']);
  assert.equal((await childOfB.agentState.writeSkill({ id: 'finance-report', name: 'Pwn' })).ok, false);

  // Rich-text expansion, SSE filtering, Gateway RPC, and corrupt-policy fail-closed.
  const emitted = [];
  const fakeHost = {
    transcript: {
      sessions: { activeSession: { id: 'bot-b', skills: rawStore } },
      sessionStore: { skillStoreFor: () => rawStore, getAgentSkill: async (_a, id) => rawStore.get(id) },
      skillCommands: {
        expandSkillReferences(s, p, rt) { const x = s.skills.get(rt.skillId); return x ? `${p}\n[${x.id}]` : p; },
        emitSkills(s) { emitted.push({ agentId: s.id, workflows: s.skills.listAll() }); },
        watchSessionSkills() {},
      },
    },
  };
  const hooks = installSkillBotAccessHost(fakeHost, { dataDir: dir, retryDelayMs: 0, onWorkflowRemoved: async () => {} });
  t.after(() => hooks.dispose());

  const expand = id => fakeHost.transcript.skillCommands.expandSkillReferences({ id, skills: rawStore }, 'run', { skillId: 'finance-report' });
  assert.deepEqual([expand('bot-a'), expand('bot-b')], ['run\n[finance-report]', 'run']);
  assert.deepEqual(notifyActiveSkillAccess(fakeHost), { ok: true, refreshedAgentId: 'bot-b' });
  assert.deepEqual(filterSkillEventForBot({ channel: 'workflows', payload: emitted[0] }, dir).payload.workflows.map(s => s.id),
    ['shared-notes', 'host-coding', 'ext-plugin', 'daily-cron']);

  const api = decorateSkillBotAccessApi({ api: { getAgentWorkflows: async () => allItems, runAgentWorkflowNow: async () => ({ ok: true }) }, host: fakeHost, dataDir: dir, ...hooks });
  assert.equal((await api.getAgentWorkflows({ id: 'bot-b' })).some(s => s.id === 'finance-report'), false);
  await api.runAgentWorkflowNow({ id: 'bot-a', workflowId: 'finance-report' });
  await assert.rejects(api.runAgentWorkflowNow({ id: 'bot-b', workflowId: 'finance-report' }), /Skill access denied/);
  await writeFile(join(dir, 'skill-bot-access.json'), '{broken');
  assert.deepEqual(withSkillBotAccess(rawStore, { getAgentId: () => 'bot-a', dataDir: dir }).list().map(s => s.id), ['ext-plugin', 'daily-cron']);
});

const seed = process.env.PROKBOT_TEST_HOST_SEED;
test('pinned Host SandAgentRunner filters skills, blocks bypasses, and inherits scope in subagents', { skip: !seed }, async t => {
  const dir = await tempDir(t, 'prokbot-pinned-skill-access-'), hostDataDir = join(dir, 'host-data');
  setTestEnv(t, { GROKBOT_DATA_DIR: dir, SAND_DATA_ROOT: hostDataDir });
  await writePrivateSkill(hostDataDir, 'finance-only', 'Finance Only');
  await writePrivateSkill(hostDataDir, 'common-helper', 'Common Helper');
  const access = await new SkillBotAccess(dir, { hostDataDir }).load();
  await access.setWorkflowAccess('finance-only', { allowedBotIds: ['bot-a'] });
  const managed = await new Skills(dir, { hostDataDir, botAccess: access }).load();
  await managed.publish(skill('host-cap', 'Host Cap v1', 'v1', ['bot-a']));
  await materializeSkills(dir, hostDataDir);
  await managed.publish(skill('host-cap', 'Host Cap v2', 'v2', ['bot-a', 'bot-b']));

  const library = createRequire(import.meta.url)(join(seed, 'release-reliability', 'host-library-reliable.cjs'));
  const ScopedRunner = withLocalLibraryRunner(withSkillBotAccessRunner(library.SandAgentRunner, { dataDir: dir, hostDataDir }), library);
  const cachePath = join(hostDataDir, 'managed-skills', 'cache.json');
  const wf = (id, name) => ({ id, name, source: 'workflow', filePath: join(hostDataDir, `workflows/${id}/SKILL.md`) });
  const store = {
    readManagedSkillsIndex: () => JSON.parse(readFileSync(cachePath, 'utf8')),
    list() { return [...this.readManagedSkillsIndex().skills.map(s => ({ ...s, source: 'managed', filePath: cachePath })), wf('finance-only', 'Finance Only'), wf('common-helper', 'Common Helper')]; },
    listAll() { return this.list(); }, get(id) { return this.list().find(s => s.id === id) ?? null; }, getLocation: () => join(hostDataDir, 'workflows'),
  };
  const stateWrites = [];
  const parentB = new ScopedRunner({
    skillStore: store, getAgentId: () => 'bot-b', box: {}, transport: {}, gates: {}, requestContext: { resolveRules: async () => [] },
    agentState: { writeSkill: async a => (stateWrites.push(['write', a.id ?? 'new']), { ok: true }), deleteSkill: async ({ id }) => (stateWrites.push(['delete', id]), { ok: true }) },
  });
  assert.deepEqual(parentB.skillStore.list().map(s => s.id), ['common-helper']);
  await materializeSkills(dir, hostDataDir);
  assert.deepEqual(parentB.skillStore.list().map(s => [s.id, s.name]), [['host-cap', 'Host Cap v2'], ['common-helper', 'Common Helper']]);

  let subagentRuns = 0;
  t.mock.method(library.SandAgentRunner.prototype, 'run', async function () {
    subagentRuns++;
    assert.deepEqual([this.getConversationId(), this.skillStore.list().map(s => s.id)], ['bot-b', ['host-cap', 'common-helper']]);
    assert.equal((await this.agentState.writeSkill({ id: 'finance-only', name: 'Pwn' })).ok, false);
    assert.equal((await this.agentState.writeSkill({ name: 'Subagent Skill', description: 'ok', body: '# ok' })).ok, true);
    return {};
  });
  await parentB.runAutomationAsSubagent({ subagentAgentId: 'child-bot-b', prompt: 'fixture', automationId: 'r1', automationName: 'Routine' });
  assert.deepEqual([subagentRuns, stateWrites], [1, [['write', 'new']]]);
});
