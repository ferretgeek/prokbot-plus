import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { SkillBotAccess } from '../server/skill-bot-access.mjs';
import { materializeSkills, Skills } from '../server/skills.mjs';
import { WEB_DEVICE_PATHS } from '../server/web-routes.mjs';
import { withLocalLibraryRunner } from '../runtime/host-library-files.mjs';
import { withSkillDependencies } from '../runtime/host-skills.mjs';
import { prepareTurnSkills, wrapSkillTurns } from '../runtime/skill-files.mjs';
import {
  decorateSkillBotAccessApi,
  filterSkillEventForBot,
  installSkillBotAccessHost,
  notifyActiveSkillAccess,
  withSkillBotAccess,
  withSkillBotAccessRunner,
} from '../runtime/skill-bot-access.mjs';
import { decorateLocalSharingApi } from '../runtime/sharing-import.mjs';

const hasServerDeps = existsSync(new URL('../server/node_modules/@msgpack/msgpack/package.json', import.meta.url));
const { createSelfHostServer } = hasServerDeps ? await import('../server/index.mjs') : {};

async function writePrivateSkill(hostDataDir, id, { name = id, description = 'Private skill', body = '# Steps\nRun task.\n', helpers = [] } = {}) {
  const dir = join(hostDataDir, 'workflows', id);
  await mkdir(dir, { recursive: true });
  const frontmatter = `---\nname: ${JSON.stringify(name)}\ndescription: ${JSON.stringify(description)}\n---\n\n${body}`;
  await writeFile(join(dir, 'SKILL.md'), frontmatter);
  for (const helper of helpers) await writeFile(join(dir, helper), 'echo ok\n');
  return dir;
}

test('SkillBotAccess defaults to all Bots, validates allowedBotIds, persists atomically, and avoids publish exposure windows', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'prokbot-skill-access-'));
  const hostDataDir = join(dir, 'host-data');
  t.after(() => rm(dir, { recursive: true, force: true }));

  await writePrivateSkill(hostDataDir, 'finance-report', {
    name: 'Finance Report',
    description: 'Build weekly finance summary',
    helpers: ['format.py'],
  });
  await writePrivateSkill(hostDataDir, 'daily-notes', {
    name: 'Daily Notes',
    description: 'Organize notes',
  });
  const outside = join(dir, 'outside-skill');
  await mkdir(outside, { recursive: true });
  await writeFile(join(outside, 'SKILL.md'), '---\nname: Escape\n---\n\n# Bad\n');
  await symlink(outside, join(hostDataDir, 'workflows', 'linked-skill'));

  let notifyCount = 0;
  const access = await new SkillBotAccess(dir, { hostDataDir, onChanged: () => { notifyCount++; } }).load();
  const skills = await new Skills(dir, { hostDataDir, botAccess: access }).load();
  await skills.publish({
    id: 'code-checklist',
    name: 'Code Checklist',
    description: 'Review PRs carefully',
    files: [{ path: 'SKILL.md', encoding: 'utf8', content: '# Checklist\n' }],
  });
  await skills.replaceSource('plugin:demo', [{
    id: 'bundled-skill',
    name: 'Bundled Skill',
    description: 'From app package',
    enabled: true,
    files: [{ path: 'SKILL.md', encoding: 'utf8', content: '# Bundled\n' }],
  }]);

  // Backward-compatible default: every skill is available to every Bot.
  const listedPrivate = await access.listWorkflowSkills();
  assert.deepEqual(listedPrivate.map(s => [s.id, s.allowedBotIds, s.helperScripts]), [
    ['daily-notes', null, []],
    ['finance-report', null, ['format.py']],
  ]);
  assert.equal(skills.get('code-checklist').allowedBotIds, null);
  assert.equal(Object.hasOwn(skills.get('bundled-skill'), 'allowedBotIds'), false);

  // Restrict finance-report to bot-a only.
  const updated = await access.setWorkflowAccess('finance-report', { allowedBotIds: ['bot-a'] });
  assert.deepEqual(updated.allowedBotIds, ['bot-a']);
  assert.equal(access.isAllowedForBot('workflow', 'finance-report', 'bot-a'), true);
  assert.equal(access.isAllowedForBot('workflow', 'finance-report', 'bot-b'), false);
  assert.equal(access.isAllowedForBot('workflow', 'daily-notes', 'bot-b'), true);
  assert.equal(notifyCount, 1);

  // Concurrent per-Bot disables serialize inside JsonStore.mutate without losing either update.
  await Promise.all([
    access.setEnabledForBot({ source: 'workflow', id: 'daily-notes', agentId: 'bot-a', enabled: false, botIds: ['bot-a', 'bot-b', 'bot-c'] }),
    access.setEnabledForBot({ source: 'workflow', id: 'daily-notes', agentId: 'bot-b', enabled: false, botIds: ['bot-a', 'bot-b', 'bot-c'] }),
  ]);
  assert.deepEqual(access.getAllowedBotIds('workflow', 'daily-notes'), ['bot-c']);

  // Publishing a restricted Host skill persists allowedBotIds BEFORE enabling it in skill-catalog.json.
  let seenBotAccessDuringCatalogWrite = null;
  const origMutate = skills.store.mutate.bind(skills.store);
  skills.store.mutate = fn => origMutate(state => {
    seenBotAccessDuringCatalogWrite = access.getAllowedBotIds('managed', 'restricted-new');
    return fn(state);
  });
  await skills.publish({
    id: 'restricted-new',
    name: 'Restricted New',
    description: 'Bot A only from first publish',
    allowedBotIds: ['bot-a'],
    files: [{ path: 'SKILL.md', encoding: 'utf8', content: '# Secret\n' }],
  });
  assert.deepEqual(seenBotAccessDuringCatalogWrite, ['bot-a']);
  skills.store.mutate = origMutate;

  // S7: updating an existing skill while widening allowedBotIds MUST NOT widen before catalog write.
  let seenDuringWiden = null;
  skills.store.mutate = fn => origMutate(state => {
    seenDuringWiden = access.getAllowedBotIds('managed', 'restricted-new');
    return fn(state);
  });
  await skills.publish({
    id: 'restricted-new',
    name: 'Restricted New',
    description: 'Widened v2',
    allowedBotIds: ['bot-a', 'bot-b'],
    files: [{ path: 'SKILL.md', encoding: 'utf8', content: '# Widened v2\n' }],
  });
  assert.deepEqual(seenDuringWiden, ['bot-a']);
  assert.deepEqual(access.getAllowedBotIds('managed', 'restricted-new'), ['bot-a', 'bot-b']);

  // S7: swapping disjoint Bot sets narrows to intersection ([]) before catalog write, then widens to target after.
  let seenDuringSwap = null;
  skills.store.mutate = fn => origMutate(state => {
    seenDuringSwap = access.getAllowedBotIds('managed', 'restricted-new');
    return fn(state);
  });
  await skills.publish({
    id: 'restricted-new',
    name: 'Restricted New',
    description: 'Disjoint swap',
    allowedBotIds: ['bot-c'],
    files: [{ path: 'SKILL.md', encoding: 'utf8', content: '# Only C\n' }],
  });
  assert.deepEqual(seenDuringSwap, []);
  assert.deepEqual(access.getAllowedBotIds('managed', 'restricted-new'), ['bot-c']);

  // S7: if catalog mutation fails after pre-narrowing, rollback restores previous rule UNLESS a concurrent
  // permission update committed in the meantime.
  skills.store.mutate = () => Promise.reject(new Error('disk full'));
  await assert.rejects(skills.publish({
    id: 'restricted-new',
    name: 'Restricted New',
    description: 'Failed narrow',
    allowedBotIds: [],
    files: [{ path: 'SKILL.md', encoding: 'utf8', content: '# Failed narrow\n' }],
  }), /disk full/);
  assert.deepEqual(access.getAllowedBotIds('managed', 'restricted-new'), ['bot-c']);

  skills.store.mutate = async () => {
    // Simulate a concurrent per-Bot permission toggle committing before catalog write fails.
    await access.setEnabledForBot({
      source: 'managed',
      id: 'restricted-new',
      agentId: 'bot-d',
      enabled: true,
      botIds: ['bot-a', 'bot-b', 'bot-c', 'bot-d'],
      managedSkills: skills.list(),
    });
    throw new Error('disk full after concurrent toggle');
  };
  await assert.rejects(skills.publish({
    id: 'restricted-new',
    name: 'Restricted New',
    description: 'Failed narrow with concurrent toggle',
    allowedBotIds: [],
    files: [{ path: 'SKILL.md', encoding: 'utf8', content: '# Failed narrow 2\n' }],
  }), /disk full after concurrent toggle/);
  skills.store.mutate = origMutate;
  assert.deepEqual(access.getAllowedBotIds('managed', 'restricted-new'), ['bot-d']);

  // S13: per-Bot managed toggle serializes through Skills' queue so it cannot interleave with publish().
  await skills.update('restricted-new', { allowedBotIds: ['bot-a', 'bot-b'] });
  let releasePublishMutate;
  let publishMutateStarted;
  const publishMutateWaiting = new Promise(resolve => { publishMutateStarted = resolve; });
  let seenDuringSerializedPublish = null;
  skills.store.mutate = fn => origMutate(async state => {
    publishMutateStarted();
    await new Promise(resolve => { releasePublishMutate = resolve; });
    seenDuringSerializedPublish = access.getAllowedBotIds('managed', 'restricted-new');
    return fn(state);
  });
  const publishSwap = skills.publish({
    id: 'restricted-new',
    name: 'Restricted New',
    description: 'Swap B to C',
    allowedBotIds: ['bot-a', 'bot-c'],
    files: [{ path: 'SKILL.md', encoding: 'utf8', content: '# Swap B to C\n' }],
  });
  await publishMutateWaiting;
  // Concurrent managed toggle attempts to re-enable bot-b while publishSwap is mid-flight; it must wait in Skills' queue.
  const concurrentToggle = skills.setBotEnabled({
    id: 'restricted-new',
    agentId: 'bot-b',
    enabled: true,
    botIds: ['bot-a', 'bot-b', 'bot-c'],
  });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(access.getAllowedBotIds('managed', 'restricted-new'), ['bot-a']);
  releasePublishMutate();
  await Promise.all([publishSwap, concurrentToggle]);
  skills.store.mutate = origMutate;
  assert.deepEqual(seenDuringSerializedPublish, ['bot-a']);
  assert.deepEqual(access.getAllowedBotIds('managed', 'restricted-new'), ['bot-a', 'bot-c', 'bot-b']);

  // S10: valid workflow ID "__proto__" persists cleanly on both setWorkflowAccess and setEnabledForBot without mutating prototypes.
  await writePrivateSkill(hostDataDir, '__proto__', { name: 'Proto Skill', description: 'Edge-case ID' });
  const protoUpdated = await access.setWorkflowAccess('__proto__', { allowedBotIds: ['bot-a'] });
  assert.deepEqual(protoUpdated.allowedBotIds, ['bot-a']);
  assert.deepEqual(access.getAllowedBotIds('workflow', '__proto__'), ['bot-a']);
  assert.equal(Object.getPrototypeOf(access.store.value.workflow), Object.prototype);
  await access.setEnabledForBot({
    source: 'workflow',
    id: '__proto__',
    agentId: 'bot-a',
    enabled: false,
    botIds: ['bot-a', 'bot-b'],
  });
  assert.deepEqual(access.getAllowedBotIds('workflow', '__proto__'), []);
  await access.setEnabledForBot({
    source: 'workflow',
    id: '__proto__',
    agentId: 'bot-b',
    enabled: true,
    botIds: ['bot-a', 'bot-b'],
  });
  assert.deepEqual(access.getAllowedBotIds('workflow', '__proto__'), ['bot-b']);
  const reloadedProto = await new SkillBotAccess(dir, { hostDataDir }).load();
  assert.deepEqual(reloadedProto.getAllowedBotIds('workflow', '__proto__'), ['bot-b']);
  const protoStore = {
    list: () => [{ id: '__proto__', name: 'Proto Skill', source: 'workflow' }],
    listAll: () => [{ id: '__proto__', name: 'Proto Skill', source: 'workflow' }],
    get: id => (id === '__proto__' ? { id: '__proto__', name: 'Proto Skill', source: 'workflow' } : null),
  };
  assert.deepEqual(withSkillBotAccess(protoStore, { getAgentId: () => 'bot-a', dataDir: dir }).list(), []);
  assert.deepEqual(withSkillBotAccess(protoStore, { getAgentId: () => 'bot-b', dataDir: dir }).list().map(s => s.id), ['__proto__']);

  // Validation and boundary checks.
  await assert.rejects(access.setWorkflowAccess('finance-report', { allowedBotIds: 'bot-a' }), /allowedBotIds/);
  await assert.rejects(access.setWorkflowAccess('finance-report', { allowedBotIds: ['bot-a', 'bot-a'] }), /allowedBotIds/);
  await assert.rejects(access.setWorkflowAccess('finance-report', { allowedBotIds: ['bad/id'] }), /allowedBotIds/);
  await assert.rejects(access.setWorkflowAccess('finance-report', { allowedBotIds: null, extra: 1 }), /单独更新/);
  await assert.rejects(access.setWorkflowAccess('linked-skill', { allowedBotIds: ['bot-a'] }), /Skill not found/);
  await assert.rejects(skills.update('bundled-skill', { allowedBotIds: ['bot-a'] }), /Manage bundled skills/);
  await assert.rejects(skills.update('code-checklist', { allowedBotIds: ['bot-a'], enabled: false }), /单独更新/);

  // Updating Host skill allowedBotIds keeps its current revision untouched and is never copied into content.
  const revisionBefore = skills.get('code-checklist').current;
  const scopedManaged = await skills.update('code-checklist', { allowedBotIds: ['bot-a'] });
  assert.equal(scopedManaged.current, revisionBefore);
  assert.deepEqual(scopedManaged.allowedBotIds, ['bot-a']);
  assert.equal(Object.hasOwn(scopedManaged.content, 'allowedBotIds'), false);

  // Publishing a new content revision without allowedBotIds preserves the existing Bot scope.
  const editedManaged = await skills.publish({
    id: 'code-checklist',
    name: 'Code Checklist',
    description: 'Review PRs carefully',
    files: [{ path: 'SKILL.md', encoding: 'utf8', content: '# Updated checklist\n' }],
  });
  assert.notEqual(editedManaged.current, revisionBefore);
  assert.deepEqual(editedManaged.allowedBotIds, ['bot-a']);

  // Reloading from disk preserves persisted per-Bot access rules.
  const reloaded = await new SkillBotAccess(dir, { hostDataDir }).load();
  assert.deepEqual(reloaded.getAllowedBotIds('workflow', 'finance-report'), ['bot-a']);
  assert.deepEqual(reloaded.getAllowedBotIds('managed', 'code-checklist'), ['bot-a']);

  // S9: retirement is persisted BEFORE removing from skill-catalog.json so write failures never leave a 404 without retired records.
  const origAccessMutate = access.store.mutate.bind(access.store);
  access.store.mutate = () => Promise.reject(new Error('policy disk full'));
  await assert.rejects(skills.remove('code-checklist'), /policy disk full/);
  access.store.mutate = origAccessMutate;
  assert.equal(skills.get('code-checklist').id, 'code-checklist');
  assert.deepEqual(access.getAllowedBotIds('managed', 'code-checklist'), ['bot-a']);

  skills.store.mutate = () => Promise.reject(new Error('catalog disk full'));
  await assert.rejects(skills.remove('code-checklist'), /catalog disk full/);
  skills.store.mutate = origMutate;
  assert.equal(skills.get('code-checklist').id, 'code-checklist');
  assert.deepEqual(access.getAllowedBotIds('managed', 'code-checklist'), ['bot-a']);

  // Removing a restricted Host skill locks it down ([] + retired revisions) so stale caches never widen to allow-all,
  // while republishing a fresh skill under the same ID restores default null for the new revision.
  await skills.remove('code-checklist');
  assert.deepEqual(access.getAllowedBotIds('managed', 'code-checklist'), []);
  const republished = await skills.publish({
    id: 'code-checklist',
    name: 'Code Checklist Fresh',
    description: 'Fresh open skill',
    files: [{ path: 'SKILL.md', encoding: 'utf8', content: '# Fresh public checklist\n' }],
  });
  assert.equal(republished.allowedBotIds, null);

  // Startup reconciliation drops orphaned workflow rules whose workflows/<id> directory no longer exists on disk.
  await writePrivateSkill(hostDataDir, 'orphan-skill', { name: 'Orphan', description: 'Will be removed' });
  await access.setWorkflowAccess('orphan-skill', { allowedBotIds: ['bot-a'] });
  assert.deepEqual(access.getAllowedBotIds('workflow', 'orphan-skill'), ['bot-a']);
  await rm(join(hostDataDir, 'workflows', 'orphan-skill'), { recursive: true, force: true });
  // A folder that still exists but has no readable SKILL.md (half-edited by hand) keeps its scope.
  await writePrivateSkill(hostDataDir, 'half-edited', { name: 'Half edited', description: 'SKILL.md is being rewritten' });
  await access.setWorkflowAccess('half-edited', { allowedBotIds: ['bot-a'] });
  await rm(join(hostDataDir, 'workflows', 'half-edited', 'SKILL.md'));
  const reconciled = await new SkillBotAccess(dir, { hostDataDir }).load();
  assert.equal(reconciled.getAllowedBotIds('workflow', 'orphan-skill'), null);
  assert.deepEqual(reconciled.getAllowedBotIds('workflow', 'finance-report'), ['bot-a']);
  assert.deepEqual(reconciled.getAllowedBotIds('workflow', 'half-edited'), ['bot-a']);

  // Startup cleanup is best effort: a hand-edited policy with an invalid ID does not stop the admin service.
  const policyPath = join(dir, 'skill-bot-access.json');
  const policy = JSON.parse(await readFile(policyPath, 'utf8'));
  policy.workflow['../escape'] = ['bot-a'];
  await writeFile(policyPath, JSON.stringify(policy));
  const tolerant = await new SkillBotAccess(dir, { hostDataDir }).load();
  assert.deepEqual(tolerant.getAllowedBotIds('workflow', 'finance-report'), ['bot-a']);
});

test('Admin, device, and internal HTTP APIs manage per-Bot visibility, push live refreshes, and clean up deleted skills', { skip: !hasServerDeps && 'run npm ci --prefix host/server' }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'prokbot-skill-http-'));
  const hostDataDir = join(dir, 'host-data');
  await writePrivateSkill(hostDataDir, 'finance-report', { name: 'Finance Report', description: 'Weekly finance' });
  await writePrivateSkill(hostDataDir, 'shared-writing', { name: 'Shared Writing', description: 'Style guide' });

  const agents = [
    { id: 'bot-a', name: 'Finance Bot', isGroup: false, isRunning: false },
    { id: 'bot-b', name: 'Coding Bot', isGroup: false, isRunning: false },
    { id: 'bot-hidden', name: 'Hidden Bot', isGroup: false, isRunning: false, isHiddenFromSidebar: true },
    { id: 'group-1', name: 'Team Chat', isGroup: true, isRunning: false },
  ];
  const refreshCalls = [];
  const internalToken = 's'.repeat(40);
  const fakeHost = http.createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    res.setHeader('content-type', 'application/json');
    if (req.url === '/api/listAgents') return res.end(JSON.stringify(agents));
    if (req.url === '/api/localApplicationRpc') {
      const body = JSON.parse(raw || '{}');
      refreshCalls.push(body);
      return res.end(JSON.stringify({ ok: true }));
    }
    res.statusCode = 404;
    res.end(JSON.stringify({ error: 'not found' }));
  });
  await new Promise(resolve => fakeHost.listen(0, '127.0.0.1', resolve));

  const app = await createSelfHostServer({
    dataDir: dir,
    hostDataDir,
    hostUrl: `http://127.0.0.1:${fakeHost.address().port}`,
    internalToken,
    modelAutoSync: false,
  });
  const addr = await app.start(0, '127.0.0.1');
  const base = `http://127.0.0.1:${addr.port}`;
  t.after(async () => {
    await app.close();
    await new Promise(resolve => fakeHost.close(resolve));
    await rm(dir, { recursive: true, force: true });
  });

  const setupRes = await fetch(`${base}/admin/api/setup`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-grokbot-csrf': '1', origin: base },
    body: JSON.stringify({ setupKey: app.auth.setupKey, password: 'test-admin-password-123' }),
  });
  assert.equal(setupRes.status, 200);
  const cookie = setupRes.headers.get('set-cookie').split(';')[0];
  const adminReq = (method, path, body) => fetch(`${base}${path}`, {
    method,
    headers: {
      cookie,
      ...(body !== undefined ? { 'content-type': 'application/json', 'x-grokbot-csrf': '1', origin: base } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });

  const pairRes = await adminReq('POST', '/admin/api/pairing-keys', {});
  assert.equal(pairRes.status, 201);
  const pairKey = await pairRes.json();
  const pairedRes = await fetch(`${base}/connect/pair`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ pairingKey: pairKey.pairingKey, deviceName: 'Test Desktop', platform: 'desktop' }),
  });
  assert.equal(pairedRes.status, 201);
  const paired = await pairedRes.json();
  const deviceReq = (method, path, body) => fetch(`${base}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${paired.token}`,
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });

  // Admin lists private skills and restricts finance-report to bot-a (triggering live Host refresh).
  const initialPrivateRes = await adminReq('GET', '/admin/api/private-skills');
  assert.equal(initialPrivateRes.status, 200);
  const initialPrivate = await initialPrivateRes.json();
  assert.deepEqual(initialPrivate.map(s => [s.id, s.allowedBotIds]), [
    ['finance-report', null],
    ['shared-writing', null],
  ]);
  const patchPrivate = await adminReq('PATCH', '/admin/api/private-skills/finance-report', { allowedBotIds: ['bot-a'] });
  assert.equal(patchPrivate.status, 200);
  assert.deepEqual((await patchPrivate.json()).allowedBotIds, ['bot-a']);
  assert.ok(refreshCalls.some(call => call.action === 'grokbot.refresh-skill-access'));

  // Admin creates a Host skill and updates its allowedBotIds via PATCH without creating a new version.
  const createdHostRes = await adminReq('POST', '/admin/api/skills', {
    id: 'code-review',
    name: 'Code Review',
    description: 'Code review checklist',
    files: [{ path: 'SKILL.md', encoding: 'utf8', content: '# Code review\n' }],
  });
  assert.equal(createdHostRes.status, 201);
  const createdHost = await createdHostRes.json();
  const patchedHostRes = await adminReq('PATCH', '/admin/api/skills/code-review', { allowedBotIds: ['bot-b'] });
  assert.equal(patchedHostRes.status, 200);
  const patchedHost = await patchedHostRes.json();
  assert.equal(patchedHost.current, createdHost.current);
  assert.deepEqual(patchedHost.allowedBotIds, ['bot-b']);

  // Admin per-Bot endpoints show exact enabled flags for Bot A vs Bot B, while paired devices/web have NO /local/bot-skills write surface.
  const botARes = await adminReq('GET', '/admin/api/bots/bot-a/skills');
  assert.equal(botARes.status, 200);
  const botASkills = await botARes.json();
  const botBRes = await adminReq('GET', '/admin/api/bots/bot-b/skills');
  assert.equal(botBRes.status, 200);
  const botBSkills = await botBRes.json();
  assert.equal(botASkills.skills.find(s => s.id === 'finance-report').enabled, true);
  assert.equal(botASkills.skills.find(s => s.id === 'code-review').enabled, false);
  assert.equal(botBSkills.skills.find(s => s.id === 'finance-report').enabled, false);
  assert.equal(botBSkills.skills.find(s => s.id === 'code-review').enabled, true);

  // Admin toggles shared-writing OFF for bot-b: transitions from All Bots (null) to remaining Bots [bot-a, bot-hidden].
  const toggleOff = await adminReq('PATCH', '/admin/api/bots/bot-b/skills', {
    id: 'shared-writing',
    source: 'workflow',
    enabled: false,
  });
  assert.equal(toggleOff.status, 200);
  assert.deepEqual(await toggleOff.json(), {
    agentId: 'bot-b',
    id: 'shared-writing',
    source: 'workflow',
    enabled: false,
    allowedBotIds: ['bot-a', 'bot-hidden'],
  });

  // Admin toggles shared-writing back ON for bot-b.
  const toggleOn = await adminReq('PATCH', '/admin/api/bots/bot-b/skills', {
    id: 'shared-writing',
    source: 'workflow',
    enabled: true,
  });
  assert.equal(toggleOn.status, 200);
  assert.deepEqual((await toggleOn.json()).allowedBotIds, ['bot-a', 'bot-hidden', 'bot-b']);

  // Paired device and web listener cannot read or mutate per-Bot skill scope (/local/bot-skills removed).
  assert.equal((await deviceReq('GET', '/local/bot-skills?agentId=bot-b')).status, 404);
  assert.equal((await deviceReq('PATCH', '/local/bot-skills', {
    agentId: 'bot-b', id: 'code-review', source: 'managed', enabled: true,
  })).status, 404);
  assert.equal(WEB_DEVICE_PATHS.test('/local/bot-skills'), false);

  // Internal workflow-removal cleanup endpoint respects maxRevision and onlyIfMissing, rejecting unbounded calls with 400.
  const unauthCleanup = await fetch(`${base}/internal/skill-bot-access/remove-workflow`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ id: 'finance-report', maxRevision: 1 }),
  });
  assert.equal(unauthCleanup.status, 401);
  const unboundedCleanup = await fetch(`${base}/internal/skill-bot-access/remove-workflow`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${internalToken}` },
    body: JSON.stringify({ id: 'finance-report' }),
  });
  assert.equal(unboundedCleanup.status, 400);
  // onlyIfMissing must NOT remove a skill that still exists on disk.
  const stillPresentCleanup = await fetch(`${base}/internal/skill-bot-access/remove-workflow`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${internalToken}` },
    body: JSON.stringify({ id: 'finance-report', onlyIfMissing: true }),
  });
  assert.equal(stillPresentCleanup.status, 200);
  assert.deepEqual(await stillPresentCleanup.json(), { ok: true, removed: false });
  assert.deepEqual(app.skillBotAccess.getAllowedBotIds('workflow', 'finance-report'), ['bot-a']);
  const staleCleanupRes = await fetch(`${base}/internal/skill-bot-access/remove-workflow`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${internalToken}` },
    body: JSON.stringify({ id: 'finance-report', maxRevision: 0 }),
  });
  assert.equal(staleCleanupRes.status, 200);
  assert.deepEqual(await staleCleanupRes.json(), { ok: true, removed: false });
  assert.deepEqual(app.skillBotAccess.getAllowedBotIds('workflow', 'finance-report'), ['bot-a']);
  const cleanupRes = await fetch(`${base}/internal/skill-bot-access/remove-workflow`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${internalToken}` },
    body: JSON.stringify({ id: 'finance-report', maxRevision: app.skillBotAccess.store.value.revision }),
  });
  assert.equal(cleanupRes.status, 200);
  assert.deepEqual(await cleanupRes.json(), { ok: true, removed: true });
  assert.equal(app.skillBotAccess.getAllowedBotIds('workflow', 'finance-report'), null);

  // Group chats are rejected on admin per-Bot endpoints.
  assert.equal((await adminReq('GET', '/admin/api/bots/group-1/skills')).status, 400);
});

test('Runtime Runner preserves v1.29.1 pinned turn index, blocks rich-text expansion, cleans up removed skills, and filters Gateway/SSE', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'prokbot-skill-runtime-'));
  const hostDataDir = join(dir, 'host-data');
  t.after(() => rm(dir, { recursive: true, force: true }));

  const access = await new SkillBotAccess(dir, { hostDataDir }).load();
  await writePrivateSkill(hostDataDir, 'finance-report', { name: 'Finance Report' });
  await writePrivateSkill(hostDataDir, 'shared-notes', { name: 'Shared Notes' });
  await access.setWorkflowAccess('finance-report', { allowedBotIds: ['bot-a'] });
  await access.setAccess('managed', 'host-coding', ['bot-b']);

  // Verify S1: composing withLocalLibraryRunner + withSkillBotAccessRunner (and both wrapper orders)
  // preserves v1.29.1's Object.create pinned turn index when a new Host skill version is published mid-turn.
  const prevData = process.env.GROKBOT_DATA_DIR;
  const prevSand = process.env.SAND_DATA_ROOT;
  process.env.GROKBOT_DATA_DIR = dir;
  process.env.SAND_DATA_ROOT = hostDataDir;
  t.after(() => {
    if (prevData === undefined) delete process.env.GROKBOT_DATA_DIR; else process.env.GROKBOT_DATA_DIR = prevData;
    if (prevSand === undefined) delete process.env.SAND_DATA_ROOT; else process.env.SAND_DATA_ROOT = prevSand;
  });
  const managedSkills = await new Skills(dir, { hostDataDir, botAccess: access }).load();
  await managedSkills.publish({
    id: 'host-coding', name: 'Host Coding v1', description: 'v1', allowedBotIds: ['bot-b'],
    files: [{ path: 'SKILL.md', encoding: 'utf8', content: '# v1 coding\n' }],
  });
  await managedSkills.publish({
    id: 'host-open', name: 'Host Open v1', description: 'v1',
    files: [{ path: 'SKILL.md', encoding: 'utf8', content: '# v1 open\n' }],
  });
  await materializeSkills(dir, hostDataDir);
  const cachePath = join(hostDataDir, 'managed-skills', 'cache.json');
  const pinnedStore = {
    readManagedSkillsIndex: () => JSON.parse(readFileSync(cachePath, 'utf8')),
    list() {
      const idx = this.readManagedSkillsIndex();
      return [
        ...idx.skills.map(s => ({ id: s.id, name: s.name, source: 'managed', filePath: s.filePath })),
        { id: 'finance-report', name: 'Finance Report', source: 'workflow', filePath: '/w/finance-report/SKILL.md' },
      ];
    },
    listAll() { return this.list(); },
    get(id) { return this.list().find(s => s.id === id) ?? null; },
  };
  const fakeBoxLibrary = {
    createContext: () => ({ withCancel: () => [{}, () => {}] }),
    getComputerRecoveryBindings: () => ({ buildHostShellArgs: args => args }),
  };
  const fakeBox = {
    ensureReady: async () => ({ remoteAccessor: { get: () => ({ execute: async () => ({ result: { case: 'success', value: { exitCode: 0, stdout: '[]' } } }) }) } }),
    uploadFile: async () => {},
  };
  const shell = wrapSkillTurns(() => ({
    run: async () => {
      await prepareTurnSkills({ remoteBox: fakeBox, getAgentId: () => 'bot-b' }, fakeBoxLibrary);
      // Publish v2 mid-turn so live cache.json advances while the turn must keep v1 pinned.
      await managedSkills.publish({
        id: 'host-coding', name: 'Host Coding v2', description: 'v2',
        files: [{ path: 'SKILL.md', encoding: 'utf8', content: '# v2 coding\n' }],
      });
      await managedSkills.publish({
        id: 'host-open', name: 'Host Open v2', description: 'v2',
        files: [{ path: 'SKILL.md', encoding: 'utf8', content: '# v2 open\n' }],
      });
      await materializeSkills(dir, hostDataDir);
      // Both production order (withSkillBotAccess outside withSkillDependencies) and reverse order keep v1 pinned.
      for (const wrapped of [
        withSkillBotAccess(withSkillDependencies(pinnedStore, dir), { getAgentId: () => 'bot-b', dataDir: dir }),
        withSkillDependencies(withSkillBotAccess(pinnedStore, { getAgentId: () => 'bot-b', dataDir: dir }), dir),
      ]) {
        const visible = wrapped.list();
        assert.deepEqual(
          visible.map(s => [s.id, s.name]),
          [['host-coding', 'Host Coding v1'], ['host-open', 'Host Open v1']],
        );
      }
      const visibleA = withSkillBotAccess(withSkillDependencies(pinnedStore, dir), { getAgentId: () => 'bot-a', dataDir: dir }).list();
      assert.deepEqual(
        visibleA.map(s => [s.id, s.name]),
        [['host-open', 'Host Open v1'], ['finance-report', 'Finance Report']],
      );

      // S7: publishing v2b with widened allowedBotIds grants bot-a ONLY on v2b — pinned/stale v1 stays capped at ['bot-b'],
      // while bot-b keeps seeing pinned v1!
      await managedSkills.publish({
        id: 'host-coding', name: 'Host Coding v2b Widened', description: 'Widened to bot-a + bot-b',
        allowedBotIds: ['bot-a', 'bot-b'],
        files: [{ path: 'SKILL.md', encoding: 'utf8', content: '# v2b widened\n' }],
      });
      // Before materializing v2b, live cache still holds v2 (which was restricted to bot-b) and pinned turn holds v1.
      const staleCacheA = withSkillBotAccess(pinnedStore, { getAgentId: () => 'bot-a', dataDir: dir }).list();
      assert.equal(staleCacheA.some(s => s.id === 'host-coding'), false);
      const pinnedAAfterWiden = withSkillBotAccess(withSkillDependencies(pinnedStore, dir), { getAgentId: () => 'bot-a', dataDir: dir }).list();
      assert.equal(pinnedAAfterWiden.some(s => s.id === 'host-coding'), false);
      const pinnedBAfterWiden = withSkillBotAccess(withSkillDependencies(pinnedStore, dir), { getAgentId: () => 'bot-b', dataDir: dir }).list();
      assert.equal(pinnedBAfterWiden.some(s => s.id === 'host-coding' && s.name === 'Host Coding v1'), true);
      // Once v2b is materialized, bot-a sees v2b while pinned v1 stays denied for bot-a.
      await materializeSkills(dir, hostDataDir);
      const freshLiveAAfterWiden = withSkillBotAccess(pinnedStore, { getAgentId: () => 'bot-a', dataDir: dir }).list();
      assert.equal(freshLiveAAfterWiden.some(s => s.id === 'host-coding' && s.name === 'Host Coding v2b Widened'), true);
      assert.equal(
        withSkillBotAccess(withSkillDependencies(pinnedStore, dir), { getAgentId: () => 'bot-a', dataDir: dir }).list().some(s => s.id === 'host-coding'),
        false,
      );
      // Narrow back to ['bot-b'] so bot-a immediately loses access before testing S9 deletion.
      await managedSkills.update('host-coding', { allowedBotIds: ['bot-b'] });
      assert.equal(withSkillBotAccess(pinnedStore, { getAgentId: () => 'bot-a', dataDir: dir }).list().some(s => s.id === 'host-coding'), false);

      // S9: deleting restricted host-coding mid-turn must NOT widen the pinned v1 entry to allow-all for bot-a,
      // even if a brand-new unrestricted host-coding v3 is republished while this turn still pins v1.
      await managedSkills.remove('host-coding');
      const visibleAAfterRemove = withSkillBotAccess(withSkillDependencies(pinnedStore, dir), { getAgentId: () => 'bot-a', dataDir: dir }).list();
      assert.deepEqual(
        visibleAAfterRemove.map(s => [s.id, s.name]),
        [['host-open', 'Host Open v1'], ['finance-report', 'Finance Report']],
      );
      await managedSkills.publish({
        id: 'host-coding', name: 'Host Coding v3 Public', description: 'Fresh public skill',
        files: [{ path: 'SKILL.md', encoding: 'utf8', content: '# v3 public\n' }],
      });
      await materializeSkills(dir, hostDataDir);
      // Pinned turn still holds retired v1 -> stays denied for bot-a!
      const visibleAAfterRepublish = withSkillBotAccess(withSkillDependencies(pinnedStore, dir), { getAgentId: () => 'bot-a', dataDir: dir }).list();
      assert.deepEqual(
        visibleAAfterRepublish.map(s => [s.id, s.name]),
        [['host-open', 'Host Open v1'], ['finance-report', 'Finance Report']],
      );
      // Fresh unpinned read of v3 sees the new unrestricted skill!
      const freshLiveA = withSkillBotAccess(pinnedStore, { getAgentId: () => 'bot-a', dataDir: dir }).list();
      assert.equal(freshLiveA.some(s => s.id === 'host-coding' && s.name === 'Host Coding v3 Public'), true);

      // S12: v1 (only bot-b) -> v2 (open) -> delete -> v3 (restricted) -> delete -> v4 (open):
      // retiring v3 must NOT wipe v1's historical cap, so a pinned v1 still denies bot-a!
      await managedSkills.publish({
        id: 'host-coding', name: 'Host Coding v4 Restricted', description: 'Restricted after delete',
        allowedBotIds: ['bot-b'],
        files: [{ path: 'SKILL.md', encoding: 'utf8', content: '# v4 restricted\n' }],
      });
      await managedSkills.remove('host-coding');
      await managedSkills.publish({
        id: 'host-coding', name: 'Host Coding v5 Open', description: 'Open after second recreate',
        files: [{ path: 'SKILL.md', encoding: 'utf8', content: '# v5 open\n' }],
      });
      await materializeSkills(dir, hostDataDir);
      const pinnedAAfterDoubleRecreate = withSkillBotAccess(withSkillDependencies(pinnedStore, dir), { getAgentId: () => 'bot-a', dataDir: dir }).list();
      assert.equal(pinnedAAfterDoubleRecreate.some(s => s.id === 'host-coding'), false);
      assert.equal(
        withSkillBotAccess(pinnedStore, { getAgentId: () => 'bot-a', dataDir: dir }).list().some(s => s.id === 'host-coding' && s.name === 'Host Coding v5 Open'),
        true,
      );

      // Restore restricted scope for the rest of the runtime assertions below.
      await managedSkills.update('host-coding', { allowedBotIds: ['bot-b'] });
    },
  }))();
  await shell.run();

  // S12 standalone double-recreate with an unrestricted first deletion (v1 only A -> v2 open -> delete -> v3 restricted -> delete -> v4 open).
  const capSkillV1 = await managedSkills.publish({
    id: 'cap-recreate', name: 'Cap v1', description: 'v1', allowedBotIds: ['bot-a'],
    files: [{ path: 'SKILL.md', encoding: 'utf8', content: '# cap v1 secret\n' }],
  });
  const capV1Pinned = {
    list: () => [{ id: 'cap-recreate', name: 'Cap v1', source: 'managed', revision: capSkillV1.current, filePath: `/m/cap-recreate-${capSkillV1.current.slice(0, 12)}/SKILL.md` }],
    listAll: () => [{ id: 'cap-recreate', name: 'Cap v1', source: 'managed', revision: capSkillV1.current, filePath: `/m/cap-recreate-${capSkillV1.current.slice(0, 12)}/SKILL.md` }],
    get: () => ({ id: 'cap-recreate', name: 'Cap v1', source: 'managed', revision: capSkillV1.current, filePath: `/m/cap-recreate-${capSkillV1.current.slice(0, 12)}/SKILL.md` }),
  };
  await managedSkills.publish({
    id: 'cap-recreate', name: 'Cap v2 Open', description: 'v2 open', allowedBotIds: null,
    files: [{ path: 'SKILL.md', encoding: 'utf8', content: '# cap v2 public\n' }],
  });
  assert.deepEqual(withSkillBotAccess(capV1Pinned, { getAgentId: () => 'bot-b', dataDir: dir }).list(), []);
  await managedSkills.remove('cap-recreate');
  await managedSkills.publish({
    id: 'cap-recreate', name: 'Cap v3 Restricted', description: 'v3', allowedBotIds: ['bot-a'],
    files: [{ path: 'SKILL.md', encoding: 'utf8', content: '# cap v3\n' }],
  });
  await managedSkills.remove('cap-recreate');
  await managedSkills.publish({
    id: 'cap-recreate', name: 'Cap v4 Open', description: 'v4 open', allowedBotIds: null,
    files: [{ path: 'SKILL.md', encoding: 'utf8', content: '# cap v4 public\n' }],
  });
  assert.deepEqual(withSkillBotAccess(capV1Pinned, { getAgentId: () => 'bot-b', dataDir: dir }).list(), []);
  assert.deepEqual(withSkillBotAccess(capV1Pinned, { getAgentId: () => 'bot-a', dataDir: dir }).list().map(s => s.id), ['cap-recreate']);

  const allItems = [
    { id: 'finance-report', name: 'Finance Report', source: 'workflow', filePath: '/w/finance-report/SKILL.md' },
    { id: 'shared-notes', name: 'Shared Notes', source: 'workflow', filePath: '/w/shared-notes/SKILL.md' },
    { id: 'host-coding', name: 'Host Coding', source: 'managed', filePath: '/m/host-coding/SKILL.md' },
    { id: 'ext-plugin', name: 'Plugin Skill', source: 'plugin', filePath: '/p/ext-plugin/SKILL.md' },
    { id: 'daily-cron', name: 'Daily Cron', source: 'automation', trigger: { type: 'cron' }, filePath: '/a/daily-cron' },
  ];
  class FakeGlobalSkillLibrary {
    constructor(ids) { this.ids = new Set(ids); }
    create(id) { this.ids.add(id); return { id }; }
    remove(id) { return this.ids.delete(id); }
  }
  const fakeLibrary = new FakeGlobalSkillLibrary(['finance-report', 'shared-notes']);
  const liveItems = () => allItems.filter(item => item.source !== 'workflow' || fakeLibrary.ids.has(item.id));
  const rawStore = {
    library: fakeLibrary,
    list: () => liveItems(),
    listAll: () => liveItems(),
    get: id => liveItems().find(item => item.id === id) ?? null,
    update: (id, spec) => ({ id, ...spec }),
    remove: id => fakeLibrary.remove(id),
    getLocation: () => join(hostDataDir, 'workflows'),
  };

  class BaseRunner {
    constructor({ skillStore, agentState }) { this.skillStore = skillStore; this.agentState = agentState; }
    setSkillStore(store) { this.skillStore = store; }
    setAgentIdProvider() {}
  }
  const ScopedRunner = withSkillBotAccessRunner(BaseRunner, { dataDir: dir });

  const stateMutations = [];
  const makeAgentState = () => ({
    async writeSkill(args) { stateMutations.push(['write', args.id ?? 'new']); return { ok: true, detail: 'ok' }; },
    async deleteSkill({ id }) { stateMutations.push(['delete', id]); return { ok: true, detail: 'ok' }; },
  });

  const runnerA = new ScopedRunner({ skillStore: rawStore, agentState: makeAgentState(), getAgentId: () => 'bot-a' });
  const runnerB = new ScopedRunner({ skillStore: rawStore, agentState: makeAgentState(), getAgentId: () => 'bot-b' });

  // Bot A sees finance-report (enabled for A), shared-notes (all Bots), plugin, automation — NOT host-coding.
  assert.deepEqual(runnerA.skillStore.list().map(s => s.id), ['finance-report', 'shared-notes', 'ext-plugin', 'daily-cron']);
  assert.equal(runnerA.skillStore.get('finance-report')?.id, 'finance-report');
  assert.equal(runnerA.skillStore.get('host-coding'), null);

  // Bot B sees host-coding (enabled for B), shared-notes (all Bots), plugin, automation — NOT finance-report.
  assert.deepEqual(runnerB.skillStore.list().map(s => s.id), ['shared-notes', 'host-coding', 'ext-plugin', 'daily-cron']);
  assert.equal(runnerB.skillStore.get('finance-report'), null);
  assert.equal(runnerB.skillStore.get('host-coding')?.id, 'host-coding');

  // Unauthorized Bot B cannot overwrite or delete hidden private skill via agentState (update_state) or skillStore directly.
  assert.equal((await runnerB.agentState.writeSkill({ id: 'finance-report', name: 'Pwn', description: '', body: 'x' })).ok, false);
  assert.equal((await runnerB.agentState.deleteSkill({ id: 'finance-report' })).ok, false);
  assert.equal(runnerB.skillStore.update('finance-report', { name: 'Pwn' }), null);
  assert.equal(runnerB.skillStore.remove('finance-report'), false);
  assert.equal(fakeLibrary.ids.has('finance-report'), true);
  // Creating a brand-new skill without id and editing visible skills still work; authorized Bot A can edit finance-report.
  assert.equal((await runnerB.agentState.writeSkill({ name: 'New Skill', description: '', body: 'ok' })).ok, true);
  assert.equal((await runnerB.agentState.writeSkill({ id: 'shared-notes', name: 'Shared Notes', description: '', body: 'ok' })).ok, true);
  assert.equal((await runnerA.agentState.writeSkill({ id: 'finance-report', name: 'Finance Report', description: '', body: 'ok' })).ok, true);
  assert.deepEqual(stateMutations, [['write', 'new'], ['write', 'shared-notes'], ['write', 'finance-report']]);

  // Re-wrapping an already-scoped store and agentState (inherited by a subagent) keeps the parent Bot's scope and never widens.
  const childOfB = new ScopedRunner({ skillStore: runnerB.skillStore, agentState: runnerB.agentState, getAgentId: () => 'bot-a' });
  assert.deepEqual(childOfB.skillStore.list().map(s => s.id), ['shared-notes', 'host-coding', 'ext-plugin', 'daily-cron']);
  assert.equal((await childOfB.agentState.writeSkill({ id: 'finance-report', name: 'Subagent Pwn', description: '', body: 'x' })).ok, false);
  assert.equal((await childOfB.agentState.deleteSkill({ id: 'finance-report' })).ok, false);

  // Verify S2 + S4 + S5 via installSkillBotAccessHost and notifyActiveSkillAccess.
  const emitted = [];
  const fakeHost = {
    transcript: {
      sessions: { activeSession: { id: 'bot-b', skills: rawStore } },
      sessionStore: {
        skillStoreFor: () => rawStore,
        getAgentSkill: async (_agentId, id) => rawStore.get(id),
      },
      skillCommands: {
        expandSkillReferences(session, prompt, richText) {
          const skill = session.skills.get(richText.skillId);
          return skill ? `${prompt}\n[EXPANDED:${skill.id}]` : prompt;
        },
        emitSkills(session) { emitted.push({ agentId: session.id, workflows: session.skills.listAll() }); },
        watchSessionSkills() {},
      },
    },
  };
  let cleanupHandler = ({ id, maxRevision }) => access.removeAccess('workflow', id, { notify: false, maxRevision });
  const hostHooks = installSkillBotAccessHost(fakeHost, {
    dataDir: dir,
    retryDelayMs: 0,
    onWorkflowRemoved: payload => cleanupHandler(payload),
  });
  t.after(() => hostHooks.dispose());

  // S2: rich-text skill reference inserted before revocation expands for bot-a, but NOT for bot-b.
  assert.equal(
    fakeHost.transcript.skillCommands.expandSkillReferences({ id: 'bot-a', skills: rawStore }, 'run it', { skillId: 'finance-report' }),
    'run it\n[EXPANDED:finance-report]',
  );
  assert.equal(
    fakeHost.transcript.skillCommands.expandSkillReferences({ id: 'bot-b', skills: rawStore }, 'run it', { skillId: 'finance-report' }),
    'run it',
  );

  // S5: notifyActiveSkillAccess pushes a fresh workflows snapshot for the active session, filtered on SSE.
  assert.deepEqual(notifyActiveSkillAccess(fakeHost), { ok: true, refreshedAgentId: 'bot-b' });
  assert.equal(emitted.length, 1);
  const sseEvent = filterSkillEventForBot({ channel: 'workflows', payload: emitted[0] }, dir);
  assert.deepEqual(sseEvent.payload.workflows.map(s => s.id), ['shared-notes', 'host-coding', 'ext-plugin', 'daily-cron']);

  // Verify S3: Gateway API uses real RPC name importAgentWorkflowText and blocks runAgentWorkflowNow for disabled skill.
  await writeFile(join(dir, 'sharing.json'), JSON.stringify({
    items: [{ id: 'share-1', kind: 'skill', workflowId: 'finance-report', activeVersion: 1 }],
  }));
  const executed = [];
  let deleteExtraDelayMs = 0;
  let createReturns = () => allItems;
  const baseApi = {
    getAgentWorkflows: async () => allItems,
    createAgentWorkflow: async () => createReturns(),
    deleteAgentWorkflow: async ({ workflowId }) => {
      fakeLibrary.remove(workflowId);
      if (deleteExtraDelayMs > 0) await new Promise(resolve => setTimeout(resolve, deleteExtraDelayMs));
      return allItems.filter(s => s.id !== workflowId);
    },
    importAgentWorkflowText: async () => ({ workflows: allItems, result: { imported: ['finance-report'], skipped: [] } }),
    runAgentWorkflowNow: async args => { executed.push(args); return { ok: true }; },
  };
  const api = decorateLocalSharingApi({
    api: decorateSkillBotAccessApi({
      api: baseApi,
      host: fakeHost,
      dataDir: dir,
      runWithWorkflowRemovalCapture: hostHooks.runWithWorkflowRemovalCapture,
      runWithWorkflowCreationCapture: hostHooks.runWithWorkflowCreationCapture,
      awaitWorkflowRemoval: hostHooks.awaitWorkflowRemoval,
      flushWorkflowRemovals: hostHooks.flushWorkflowRemovals,
    }),
    host: {},
    dataDir: dir,
  });
  const wfA = await api.getAgentWorkflows({ id: 'bot-a' });
  const wfB = await api.getAgentWorkflows({ id: 'bot-b' });
  assert.equal(wfA.find(s => s.id === 'finance-report')?.source, 'plugin');
  assert.equal(wfB.some(s => s.id === 'finance-report'), false);
  assert.equal((await api.importAgentWorkflowText({ id: 'bot-b', markdown: '# x' })).workflows.some(s => s.id === 'finance-report'), false);

  await api.runAgentWorkflowNow({ id: 'bot-a', workflowId: 'finance-report' });
  await api.runAgentWorkflowNow({ id: 'bot-b', workflowId: 'daily-cron' });
  await assert.rejects(api.runAgentWorkflowNow({ id: 'bot-b', workflowId: 'finance-report' }), /Skill access denied/);
  assert.deepEqual(executed, [
    { id: 'bot-a', workflowId: 'finance-report' },
    { id: 'bot-b', workflowId: 'daily-cron' },
  ]);

  // S4: while cleanup is pending or failing, original policy stays enforced (no bypass) and deleteAgentWorkflow rejects.
  let markCleanupStarted, releasePending;
  const cleanupStarted = new Promise(resolve => { markCleanupStarted = resolve; });
  cleanupHandler = async ({ id, maxRevision }) => {
    markCleanupStarted();
    await new Promise(resolve => { releasePending = resolve; });
    await access.removeAccess('workflow', id, { notify: false, maxRevision });
  };
  const pendingDelete = api.deleteAgentWorkflow({ id: 'bot-a', workflowId: 'finance-report' });
  await cleanupStarted;
  // While cleanup is in-flight, bot-b must STILL be denied (no pending bypass).
  assert.equal(withSkillBotAccess({ get: id => allItems.find(s => s.id === id) ?? null }, { getAgentId: () => 'bot-b', dataDir: dir }).get('finance-report'), null);
  releasePending();
  await pendingDelete;
  assert.equal(access.getAllowedBotIds('workflow', 'finance-report'), null);
  assert.equal(withSkillBotAccess({ get: id => allItems.find(s => s.id === id) ?? null }, { getAgentId: () => 'bot-b', dataDir: dir }).get('finance-report')?.id, 'finance-report');

  // Point 5: transient cleanup failure defers to background retry while deleteAgentWorkflow returns success
  // (folder is already deleted on disk); original policy stays enforced until cleanup succeeds.
  fakeLibrary.ids.add('finance-report');
  await access.setWorkflowAccess('finance-report', { allowedBotIds: ['bot-a'] });
  let deleteAttemptCount = 0;
  let releaseFirstDelete;
  const origDeleteApi = baseApi.deleteAgentWorkflow;
  baseApi.deleteAgentWorkflow = async ({ workflowId, hold }) => {
    fakeLibrary.remove(workflowId);
    if (hold) await new Promise(resolve => { releaseFirstDelete = resolve; });
    return allItems.filter(s => s.id !== workflowId);
  };
  cleanupHandler = async ({ id, maxRevision }) => {
    deleteAttemptCount++;
    if (deleteAttemptCount === 1) throw new Error('Skill access cleanup failed (503)');
    await access.removeAccess('workflow', id, { notify: false, maxRevision });
  };
  const firstDelete = api.deleteAgentWorkflow({ id: 'bot-a', workflowId: 'finance-report', hold: true });
  await new Promise(resolve => setImmediate(resolve));
  // Recreate skill and run a SECOND delete for the SAME ID that succeeds before firstDelete returns.
  fakeLibrary.ids.add('finance-report');
  await api.deleteAgentWorkflow({ id: 'bot-a', workflowId: 'finance-report', hold: false });
  assert.equal(deleteAttemptCount, 2);
  releaseFirstDelete();
  const firstDeleteResult = await firstDelete;
  assert.equal(Array.isArray(firstDeleteResult), true);
  baseApi.deleteAgentWorkflow = origDeleteApi;

  // Cold-start fallback: deleting a workflow even if GlobalSkillLibrary.remove was not hooked still triggers cleanup.
  fakeLibrary.ids.add('finance-report');
  await access.setWorkflowAccess('finance-report', { allowedBotIds: ['bot-a'] });
  let coldStartCleaned = false;
  cleanupHandler = async ({ id, maxRevision }) => {
    coldStartCleaned = true;
    await access.removeAccess('workflow', id, { notify: false, maxRevision });
  };
  baseApi.deleteAgentWorkflow = async ({ workflowId }) => {
    // Simulate a cold-start remove that bypassed hookLibrary.
    fakeLibrary.ids.delete(workflowId);
    return allItems.filter(s => s.id !== workflowId);
  };
  await api.deleteAgentWorkflow({ id: 'bot-a', workflowId: 'finance-report' });
  assert.equal(coldStartCleaned, true);
  assert.equal(access.getAllowedBotIds('workflow', 'finance-report'), null);
  baseApi.deleteAgentWorkflow = origDeleteApi;

  // S11: creating an UNRELATED skill (even concurrently with another call recreating finance-report)
  // must NOT trigger or wait on finance-report's failed cleanup.
  fakeLibrary.ids.add('finance-report');
  await access.setWorkflowAccess('finance-report', { allowedBotIds: ['bot-a'] });
  cleanupHandler = async () => { throw new Error('Skill access cleanup failed (503)'); };
  await api.deleteAgentWorkflow({ id: 'bot-a', workflowId: 'finance-report' });
  assert.deepEqual(access.getAllowedBotIds('workflow', 'finance-report'), ['bot-a']);
  let unrelatedFlushCalled = 0;
  cleanupHandler = async () => { unrelatedFlushCalled++; throw new Error('should not be called'); };
  createReturns = async () => {
    fakeLibrary.create('brand-new-unrelated');
    // Even if another operation put finance-report into the returned list, only brand-new-unrelated was created by this call.
    return [...allItems, { id: 'brand-new-unrelated', name: 'Unrelated', source: 'workflow' }];
  };
  await api.createAgentWorkflow({ id: 'bot-b' });
  assert.equal(unrelatedFlushCalled, 0);
  fakeLibrary.ids.delete('brand-new-unrelated');

  // S11: concurrent flushWorkflowRemovals deduplicates per ID AND enforces shared concurrency <= 4 via direct slot handoff.
  let concurrentFlushCalls = 0;
  let releaseFlush;
  cleanupHandler = async ({ id, maxRevision }) => {
    concurrentFlushCalls++;
    await new Promise(resolve => { releaseFlush = resolve; });
    await access.removeAccess('workflow', id, { notify: false, maxRevision });
  };
  const flush1 = hostHooks.flushWorkflowRemovals();
  const flush2 = hostHooks.flushWorkflowRemovals();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(concurrentFlushCalls, 1);
  releaseFlush();
  await Promise.all([flush1, flush2]);
  assert.equal(access.getAllowedBotIds('workflow', 'finance-report'), null);

  // Overlapping flushes across 6 distinct failed IDs + synchronous newcomer on slot release must NEVER exceed 4.
  const sixIds = ['wf-1', 'wf-2', 'wf-3', 'wf-4', 'wf-5', 'wf-6'];
  for (const wid of sixIds) {
    await writePrivateSkill(hostDataDir, wid, { name: wid });
    await access.setWorkflowAccess(wid, { allowedBotIds: ['bot-a'] });
    fakeLibrary.ids.add(wid);
  }
  cleanupHandler = async () => { throw new Error('queue failure'); };
  for (const wid of sixIds) {
    await api.deleteAgentWorkflow({ id: 'bot-a', workflowId: wid });
  }
  let inFlightNow = 0;
  let peakInFlight = 0;
  let newcomerLaunched = false;
  let newcomerFlush = null;
  cleanupHandler = async ({ id, maxRevision }) => {
    inFlightNow++;
    peakInFlight = Math.max(peakInFlight, inFlightNow);
    await new Promise(resolve => setTimeout(resolve, 10));
    inFlightNow--;
    if (!newcomerLaunched) {
      newcomerLaunched = true;
      newcomerFlush = hostHooks.flushWorkflowRemovals(['wf-6']);
    }
    await access.removeAccess('workflow', id, { notify: false, maxRevision });
  };
  await Promise.all([
    hostHooks.flushWorkflowRemovals(['wf-1', 'wf-2', 'wf-3']),
    hostHooks.flushWorkflowRemovals(['wf-4', 'wf-5']),
  ]);
  await newcomerFlush;
  assert.ok(peakInFlight <= 4, `expected shared concurrency <= 4, got ${peakInFlight}`);
  for (const wid of sixIds) assert.equal(access.getAllowedBotIds('workflow', wid), null);

  // S14: recreating the same skill ID while its earlier delete cleanup is STILL in-flight waits for cleanup before filtering.
  fakeLibrary.ids.add('finance-report');
  await access.setWorkflowAccess('finance-report', { allowedBotIds: ['bot-a'] });
  let releaseInFlightCleanup;
  let markInFlightStarted;
  const inFlightStarted = new Promise(resolve => { markInFlightStarted = resolve; });
  cleanupHandler = async ({ id, maxRevision }) => {
    markInFlightStarted();
    await new Promise(resolve => { releaseInFlightCleanup = resolve; });
    await access.removeAccess('workflow', id, { notify: false, maxRevision });
  };
  const inFlightDelete = api.deleteAgentWorkflow({ id: 'bot-a', workflowId: 'finance-report' });
  await inFlightStarted;
  createReturns = () => {
    fakeLibrary.create('finance-report');
    return liveItems();
  };
  const recreateDuringCleanup = api.createAgentWorkflow({ id: 'bot-b' });
  releaseInFlightCleanup();
  const [_, recreatedForB] = await Promise.all([inFlightDelete, recreateDuringCleanup]);
  assert.equal(recreatedForB.some(s => s.id === 'finance-report'), true);

  // S4: once management service recovers, recreating the colliding ID flushes its pending cleanup so it defaults to all Bots.
  fakeLibrary.ids.add('finance-report');
  await access.setWorkflowAccess('finance-report', { allowedBotIds: ['bot-a'] });
  cleanupHandler = async () => { throw new Error('Skill access cleanup failed (503)'); };
  await api.deleteAgentWorkflow({ id: 'bot-a', workflowId: 'finance-report' });
  assert.deepEqual(access.getAllowedBotIds('workflow', 'finance-report'), ['bot-a']);
  createReturns = () => {
    fakeLibrary.create('finance-report');
    return liveItems();
  };
  cleanupHandler = ({ id, maxRevision }) => access.removeAccess('workflow', id, { notify: false, maxRevision });
  await api.createAgentWorkflow({ id: 'bot-b' });
  assert.equal(access.getAllowedBotIds('workflow', 'finance-report'), null);

  // S4: late cleanup from an earlier delete MUST NOT erase a newer policy saved after recreate.
  fakeLibrary.ids.add('finance-report');
  await access.setWorkflowAccess('finance-report', { allowedBotIds: ['bot-a'] });
  let capturedLatePayload = null;
  cleanupHandler = async payload => { capturedLatePayload = payload; throw new Error('temporary outage'); };
  await api.deleteAgentWorkflow({ id: 'bot-a', workflowId: 'finance-report' });
  // Recreate skill and save a brand-new policy ['bot-b'] before the delayed cleanup arrives.
  await access.setWorkflowAccess('finance-report', { allowedBotIds: ['bot-b'] });
  cleanupHandler = ({ id, maxRevision }) => access.removeAccess('workflow', id, { notify: false, maxRevision });
  await hostHooks.flushWorkflowRemovals();
  assert.equal(Number.isInteger(capturedLatePayload?.maxRevision), true);
  assert.deepEqual(access.getAllowedBotIds('workflow', 'finance-report'), ['bot-b']);

  // Corrupt policy file fails closed on workflow and managed skills while keeping plugin and automation intact,
  // and deleting a workflow while policy is unreadable queues disk-verified onlyIfMissing cleanup for retry.
  await writeFile(join(dir, 'skill-bot-access.json'), '{not-valid-json');
  assert.deepEqual(withSkillBotAccess(rawStore, { getAgentId: () => 'bot-a', dataDir: dir }).list().map(s => s.id), ['ext-plugin', 'daily-cron']);
  let unreadablePayload = null;
  cleanupHandler = async payload => { unreadablePayload = payload; throw new Error('waiting for recovery'); };
  fakeLibrary.ids.add('finance-report');
  await api.deleteAgentWorkflow({ id: 'bot-a', workflowId: 'finance-report' });
  assert.deepEqual(unreadablePayload, { id: 'finance-report', onlyIfMissing: true });
  // Recover policy file while workflows/finance-report is still absent -> retry cleans up cleanly.
  await access.setWorkflowAccess('finance-report', { allowedBotIds: ['bot-a'] });
  await rm(join(hostDataDir, 'workflows', 'finance-report'), { recursive: true, force: true });
  cleanupHandler = ({ id, maxRevision, onlyIfMissing }) => access.removeAccess('workflow', id, { notify: false, maxRevision, onlyIfMissing });
  await hostHooks.flushWorkflowRemovals();
  assert.equal(access.getAllowedBotIds('workflow', 'finance-report'), null);
});

const seed = process.env.PROKBOT_TEST_HOST_SEED;
test('pinned Host SandAgentRunner filters private/Host skills, blocks agentState bypass, and inherits scope in real subagents', { skip: !seed }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'prokbot-pinned-skill-access-'));
  const hostDataDir = join(dir, 'host-data');
  const prevData = process.env.GROKBOT_DATA_DIR;
  const prevSand = process.env.SAND_DATA_ROOT;
  process.env.GROKBOT_DATA_DIR = dir;
  process.env.SAND_DATA_ROOT = hostDataDir;
  t.after(async () => {
    if (prevData === undefined) delete process.env.GROKBOT_DATA_DIR; else process.env.GROKBOT_DATA_DIR = prevData;
    if (prevSand === undefined) delete process.env.SAND_DATA_ROOT; else process.env.SAND_DATA_ROOT = prevSand;
    await rm(dir, { recursive: true, force: true });
  });

  await writePrivateSkill(hostDataDir, 'finance-only', { name: 'Finance Only', description: 'Only for Bot A' });
  await writePrivateSkill(hostDataDir, 'common-helper', { name: 'Common Helper', description: 'For every Bot' });
  const access = await new SkillBotAccess(dir, { hostDataDir }).load();
  await access.setWorkflowAccess('finance-only', { allowedBotIds: ['bot-a'] });

  // Publish v1 restricted to bot-a, materialize cache.json, then publish v2 widened to ['bot-a', 'bot-b'].
  const managedSkills = await new Skills(dir, { hostDataDir, botAccess: access }).load();
  await managedSkills.publish({
    id: 'host-cap', name: 'Host Cap v1', description: 'v1 restricted', allowedBotIds: ['bot-a'],
    files: [{ path: 'SKILL.md', encoding: 'utf8', content: '# v1 secret\n' }],
  });
  await materializeSkills(dir, hostDataDir);
  await managedSkills.publish({
    id: 'host-cap', name: 'Host Cap v2', description: 'v2 widened', allowedBotIds: ['bot-a', 'bot-b'],
    files: [{ path: 'SKILL.md', encoding: 'utf8', content: '# v2 open to A and B\n' }],
  });

  const rel = join(seed, 'release-reliability');
  const composition = readFileSync(join(rel, 'host-execution-host-runner-composition.mjs'), 'utf8');
  assert.match(composition, /agentState:\s*memory\.createAgentState\(/);
  assert.match(composition, /skillStore:\s*session\.skills\b/);
  assert.match(composition, /getAgentId:\s*\(\)\s*=>\s*session\.id\b/);

  const library = createRequire(import.meta.url)(join(rel, 'host-library-reliable.cjs'));
  const ScopedRunner = withLocalLibraryRunner(withSkillBotAccessRunner(library.SandAgentRunner, { dataDir: dir, hostDataDir }), library);

  // Emulate real FileSkillStore.managedSkillToSkill: omits `revision` and returns cache.json as filePath outside a turn.
  const cachePath = join(hostDataDir, 'managed-skills', 'cache.json');
  const makeRealShapeStore = () => ({
    readManagedSkillsIndex: () => JSON.parse(readFileSync(cachePath, 'utf8')),
    list() {
      const idx = this.readManagedSkillsIndex();
      return [
        ...idx.skills.map(s => ({ id: s.id, name: s.name, description: s.description, source: 'managed', filePath: cachePath })),
        { id: 'finance-only', name: 'Finance Only', description: 'Only for Bot A', source: 'workflow', filePath: join(hostDataDir, 'workflows/finance-only/SKILL.md') },
        { id: 'common-helper', name: 'Common Helper', description: 'For every Bot', source: 'workflow', filePath: join(hostDataDir, 'workflows/common-helper/SKILL.md') },
      ];
    },
    listAll() { return this.list(); },
    get(id) { return this.list().find(s => s.id === id) ?? null; },
    getLocation: () => join(hostDataDir, 'workflows'),
  });

  const stateWrites = [];
  const rawAgentState = {
    async writeSkill(args) { stateWrites.push(['write', args.id ?? 'new']); return { ok: true, detail: 'saved' }; },
    async deleteSkill({ id }) { stateWrites.push(['delete', id]); return { ok: true, detail: 'deleted' }; },
  };

  const parentB = new ScopedRunner({
    skillStore: makeRealShapeStore(),
    agentState: rawAgentState,
    getAgentId: () => 'bot-b',
    box: {},
    transport: {},
    gates: {},
    requestContext: { resolveRules: async () => [] },
  });

  // Before v2 is materialized, cache.json still holds v1 (capped to bot-a), so bot-b sees ONLY common-helper.
  assert.deepEqual(parentB.skillStore.list().map(s => s.id), ['common-helper']);

  // Once v2 is materialized, real FileSkillStore shape (no revision, cache.json filePath) resolves v2 via readManagedSkillsIndex!
  await materializeSkills(dir, hostDataDir);
  assert.deepEqual(parentB.skillStore.list().map(s => [s.id, s.name]), [
    ['host-cap', 'Host Cap v2'],
    ['common-helper', 'Common Helper'],
  ]);

  // Real automation subagent spawned via parentB.runAutomationAsSubagent inherits BOTH filtered skillStore AND filtered agentState.
  let subagentRuns = 0;
  t.mock.method(library.SandAgentRunner.prototype, 'run', async function () {
    subagentRuns++;
    assert.equal(this.getConversationId(), 'bot-b');
    assert.deepEqual(this.skillStore.list().map(s => s.id), ['host-cap', 'common-helper']);
    assert.equal((await this.agentState.writeSkill({ id: 'finance-only', name: 'Pwn', description: '', body: 'x' })).ok, false);
    assert.equal((await this.agentState.deleteSkill({ id: 'finance-only' })).ok, false);
    assert.equal((await this.agentState.writeSkill({ name: 'Subagent Skill', description: 'ok', body: '# ok' })).ok, true);
    return {};
  });
  await parentB.runAutomationAsSubagent({
    subagentAgentId: 'child-bot-b',
    prompt: 'fixture',
    automationId: 'routine-1',
    automationName: 'Routine',
  });
  assert.equal(subagentRuns, 1);
  assert.deepEqual(stateWrites, [['write', 'new']]);
});
