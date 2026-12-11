import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import {
  currentProcessIdentity,
  CursorPlugins,
  materializeCursorPlugins,
  normalizeSubagentKey,
  parseFrontmatter,
  PERMISSION_MODE_DEFAULT,
  PERMISSION_MODE_READONLY,
  readCursorPluginDirectory,
  resolveCursorPluginStateDir,
  validateCursorPluginPackage,
  withCursorPluginLeaseLock,
} from '../server/cursor-plugins.mjs';
import { cursorPluginAdmin } from '../server/cursor-plugins-api.mjs';
import { cursorPluginNumericId, numericId } from '../server/connectors-store.mjs';
import { HttpError, sendJson } from '../server/security.mjs';
import {
  acquireHostLeases,
  BOX_PLUGINS_ROOT,
  currentCursorPlugins,
  MOUNTED_PLUGINS_ROOT,
  pluginsMountedOnBox,
  prepareTurnCursorPlugins,
  releaseHostLeases,
  resolvePluginBoxInstallPath,
  syncCursorPluginFiles,
  wrapCursorPluginTurns,
} from '../runtime/cursor-plugin-files.mjs';
import {
  findPluginSubagent,
  loadPluginSubagents,
  wrapBuildSandSubagentSystemPrompt,
  wrapBuildSubagentConfigs,
  wrapBuildTurnTools,
  wrapSandSubagentHostAdapter,
} from '../runtime/cursor-plugin-subagents.mjs';
import { withSkillDependencies } from '../runtime/host-skills.mjs';
import { constructRecoveredHarness } from '../runtime/recovered-harness.mjs';

const exec = promisify(execFile);
const cli = fileURLToPath(new URL('../tools/host-admin.mjs', import.meta.url));
const hasServerDeps = existsSync(fileURLToPath(new URL('../server/node_modules/', import.meta.url)));

function sampleFiles({ name = 'demo-kit', version = '1.0.0', extraLeafBody = 'Use concise rules.' } = {}) {
  return [
    {
      path: '.cursor-plugin/plugin.json',
      encoding: 'utf8',
      content: JSON.stringify({
        name,
        displayName: 'Demo Kit',
        version,
        description: 'Generic test plugin package',
        skills: './skills/',
        agents: './agents/',
      }, null, 2),
    },
    {
      path: 'skills/entry-flow/SKILL.md',
      encoding: 'utf8',
      content: [
        '---',
        'name: entry-flow',
        'description: Primary workflow skill that references hidden sibling skills.',
        '---',
        '',
        '# Entry Flow',
        'Consult [hidden leaf](../hidden-leaf/SKILL.md) and [guide](references/guide.md).',
      ].join('\n'),
    },
    {
      path: 'skills/entry-flow/references/guide.md',
      encoding: 'utf8',
      content: '# Reference Guide\nDetailed steps.',
    },
    {
      path: 'skills/entry-flow/scripts/helper.sh',
      encoding: 'utf8',
      content: '#!/bin/sh\necho ok\n',
    },
    {
      path: 'skills/hidden-leaf/SKILL.md',
      encoding: 'utf8',
      content: [
        '---',
        'name: hidden-leaf',
        'description: Hidden helper skill loaded by relative path.',
        'disable-model-invocation: true # user or relative-path only',
        '---',
        '',
        '# Hidden Leaf',
        extraLeafBody,
      ].join('\n'),
    },
    {
      path: 'docs/adapter.md',
      encoding: 'utf8',
      content: '# Adapter Notes\nShared documentation inside plugin root.',
    },
    {
      path: 'agents/worker-delegate.md',
      encoding: 'utf8',
      content: [
        '---',
        'name: worker-delegate',
        'description: General plugin delegate that follows entry-flow.',
        'is_background: true',
        'model: upstream-fast-model',
        '---',
        '',
        '# Worker Delegate',
        'Read the entry-flow SKILL.md path given by the parent before doing work.',
      ].join('\n'),
    },
    {
      path: 'agents/strict-auditor.md',
      encoding: 'utf8',
      content: [
        '---',
        'name: strict-auditor',
        'description: Read-only diff reviewer.',
        'readonly: true # 审查专用',
        'tools: Read, WebSearch',
        '---',
        '',
        '# Strict Auditor',
        'Inspect the scoped files and report findings without modifying anything.',
      ].join('\n'),
    },
  ];
}

async function writeTree(root, files) {
  for (const file of files) {
    const dest = join(root, ...file.path.split('/'));
    await mkdir(dirname(dest), { recursive: true });
    await writeFile(dest, Buffer.from(file.content, file.encoding));
  }
}

test('YAML frontmatter, permission validation, reserved subagents, numeric plugin IDs, agents=".", and symlink guards', async t => {
  const parsed = parseFrontmatter([
    '---',
    'name: "quoted-name"',
    'description: >',
    '  First line',
    '  second line',
    'disable-model-invocation: true # inline comment',
    'readonly: true # 审查专用',
    'tools: [Read, WebSearch]',
    '---',
    'Body text.',
  ].join('\n'));
  assert.equal(parsed.hasFrontmatter, true);
  assert.equal(parsed.data.name, 'quoted-name');
  assert.equal(parsed.data.description, 'First line second line\n');
  assert.equal(parsed.data['disable-model-invocation'], true);
  assert.equal(parsed.data.readonly, true);
  assert.deepEqual(parsed.data.tools, ['Read', 'WebSearch']);
  assert.equal(parsed.body, 'Body text.');

  const pkg = validateCursorPluginPackage({ files: sampleFiles() });
  assert.equal(pkg.id, 'demo-kit');
  assert.equal(pkg.skills.length, 2);
  assert.equal(pkg.skills.find(skill => skill.name === 'entry-flow').disableModelInvocation, false);
  assert.equal(pkg.skills.find(skill => skill.name === 'hidden-leaf').disableModelInvocation, true);

  // Leading-digit plugin IDs such as 3d-tools are accepted.
  const numericPkg = validateCursorPluginPackage({ files: sampleFiles({ name: '3d-tools' }) });
  assert.equal(numericPkg.id, '3d-tools');

  // agents: "." skips README.md, docs without frontmatter, and skill reference docs while keeping real agents.
  const dotAgentsPkg = validateCursorPluginPackage({
    files: [
      { path: '.cursor-plugin/plugin.json', encoding: 'utf8', content: JSON.stringify({ name: 'dot-kit', version: '1.0.0', skills: './skills/', agents: '.' }) },
      { path: 'README.md', encoding: 'utf8', content: '# Dot Kit\nPlain documentation.' },
      { path: 'CHANGELOG.md', encoding: 'utf8', content: '---\nname: changelog\ndescription: still a doc\n---\nHistory.' },
      { path: 'notes.md', encoding: 'utf8', content: '# Notes\nNo frontmatter here.' },
      { path: 'skills/s/SKILL.md', encoding: 'utf8', content: '---\nname: s\ndescription: Skill\n---\nBody.' },
      { path: 'skills/s/references/guide.md', encoding: 'utf8', content: '---\nname: guide\ndescription: Skill reference\n---\nNot an agent.' },
      { path: 'agents/real-agent.md', encoding: 'utf8', content: '---\nname: real-agent\ndescription: Real agent\n---\nDo work.' },
    ],
  });
  assert.deepEqual(dotAgentsPkg.agents.map(a => a.name), ['real-agent']);

  const worker = pkg.agents.find(agent => agent.name === 'worker-delegate');
  const auditor = pkg.agents.find(agent => agent.name === 'strict-auditor');
  assert.equal(worker.isBackground, true);
  assert.equal(worker.readonly, false);
  assert.equal(worker.permissionMode, PERMISSION_MODE_DEFAULT);
  assert.equal(auditor.readonly, true);
  assert.equal(auditor.permissionMode, PERMISSION_MODE_READONLY);

  // Invalid or unterminated frontmatter / permission declarations fail closed instead of downgrading to writable.
  for (const badHeader of [
    'name: bad-role\nreadonly: "true"\n',
    'name: bad-role\npermissionMode: admin\n',
    'name: bad-role\npermissionMode: readonly\nreadonly: false\n',
    'name: bad-role\nis_background: "yes"\n',
    'name: bad-role\nreadonly: [unterminated\n',
  ]) {
    const mutated = sampleFiles().map(file => file.path === 'agents/strict-auditor.md'
      ? { ...file, content: `---\n${badHeader}---\nBody.` }
      : file);
    assert.throws(() => validateCursorPluginPackage({ files: mutated }), /Invalid|Unsupported|Conflicting/);
  }
  const unterminated = sampleFiles().map(file => file.path === 'agents/strict-auditor.md'
    ? { ...file, content: '---\nname: strict-auditor\nreadonly: true\n\nMissing closing fence.' }
    : file);
  assert.throws(() => validateCursorPluginPackage({ files: unterminated }), /Unterminated YAML frontmatter/);
  const dotClosed = sampleFiles().map(file => file.path === 'skills/hidden-leaf/SKILL.md'
    ? { ...file, content: '---\nname: hidden-leaf\ndisable-model-invocation: true\n...\nBody.' }
    : file);
  assert.throws(() => validateCursorPluginPackage({ files: dotClosed }), /Unterminated YAML frontmatter/);
  const innerDashKey = sampleFiles().map(file => file.path === 'skills/hidden-leaf/SKILL.md'
    ? { ...file, content: '---\nname: hidden-leaf\n---key: value\ndisable-model-invocation: true\n---\nBody.' }
    : file);
  assert.throws(() => validateCursorPluginPackage({ files: innerDashKey }), /Ambiguous frontmatter delimiter/);
  const badOpening = sampleFiles().map(file => file.path === 'skills/hidden-leaf/SKILL.md'
    ? { ...file, content: '---yaml\nname: hidden-leaf\ndisable-model-invocation: true\n---\nBody.' }
    : file);
  assert.throws(() => validateCursorPluginPackage({ files: badOpening }), /Unterminated YAML frontmatter/);
  const unicodeSep = parseFrontmatter(
    '---\nname: hidden-leaf\ndescription: "before\u2028---"\ndisable-model-invocation: true\n---\nBody.',
  );
  assert.equal(unicodeSep.data['disable-model-invocation'], true);
  assert.equal(unicodeSep.body, 'Body.');

  // Upstream subagent normalization & built-in reservations including executor, coordinator-agent, worker-agent.
  assert.equal(normalizeSubagentKey('auditor-agent'), normalizeSubagentKey('auditor'));
  assert.equal(normalizeSubagentKey('general-purpose-agent'), normalizeSubagentKey('generalPurpose'));
  assert.equal(normalizeSubagentKey('media-review'), normalizeSubagentKey('videoReview'));

  const suffixDuplicate = [
    ...sampleFiles(),
    { path: 'agents/strict-auditor-agent.md', encoding: 'utf8', content: '---\nname: strict-auditor-agent\ndescription: dup\n---\nDup.' },
  ];
  assert.throws(() => validateCursorPluginPackage({ files: suffixDuplicate }), /Duplicate plugin subagent name/);

  for (const reservedName of ['general-purpose-agent', 'executor', 'executor-agent', 'coordinator-agent', 'worker-agent']) {
    const reserved = sampleFiles().map(file => file.path === 'agents/worker-delegate.md'
      ? { ...file, content: `---\nname: ${reservedName}\ndescription: bad\n---\nBody` }
      : file);
    assert.throws(() => validateCursorPluginPackage({ files: reserved }), /conflicts with built-in subagent/, reservedName);
  }

  // Missing manifest or empty plugin rejected.
  assert.throws(() => validateCursorPluginPackage({ files: sampleFiles().filter(f => f.path !== '.cursor-plugin/plugin.json') }), /Missing \.cursor-plugin\/plugin\.json/);
  assert.throws(() => validateCursorPluginPackage({
    files: [{ path: '.cursor-plugin/plugin.json', encoding: 'utf8', content: JSON.stringify({ name: 'empty-kit', version: '1.0.0' }) }],
  }), /at least one skill or subagent/);

  // readCursorPluginDirectory skips .git and node_modules, and refuses symlinks.
  const dir = await mkdtemp(join(tmpdir(), 'prokbot-cursor-dir-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeTree(dir, sampleFiles());
  await mkdir(join(dir, '.git'), { recursive: true });
  await writeFile(join(dir, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  await mkdir(join(dir, 'node_modules', 'ignored'), { recursive: true });
  await writeFile(join(dir, 'node_modules', 'ignored', 'index.js'), 'export {};\n');

  const loaded = await readCursorPluginDirectory(dir);
  assert.equal(loaded.files.some(f => f.path.startsWith('.git/') || f.path.startsWith('node_modules/')), false);

  await symlink('/etc/hosts', join(dir, 'skills', 'escape-link'));
  await assert.rejects(() => readCursorPluginDirectory(dir), /symbolic links/);
});

test('materializeCursorPlugins isolates state from plugin-skills/, caps stored versions, recovers stale same-PID locks, and tolerates startup materialization failure', async t => {
  const root = await mkdtemp(join(tmpdir(), 'prokbot-cursor-mat-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dataDir = join(root, 'data');
  const hostDataDir = join(root, 'host-data');
  const stateDir = resolveCursorPluginStateDir({ dataDir, hostDataDir });
  await mkdir(dataDir, { recursive: true });

  // Stale lock left behind by a crashed previous container with the SAME PID (compose init: true)
  // must be atomically reclaimed on startup instead of deadlocking createSelfHostServer.
  const staleLockDir = join(stateDir, '.leases.lock');
  await mkdir(staleLockDir, { recursive: true, mode: 0o700 });
  await writeFile(
    join(staleLockDir, 'owner.json'),
    JSON.stringify({ pid: process.pid, processInstanceId: 'previous-container-boot', token: 'crashed-token', acquiredAt: Date.now() - 60_000 }),
  );

  const plugins = await new CursorPlugins(dataDir, { hostDataDir }).load();
  t.after(() => plugins.close());

  const v1 = await plugins.publish({ files: sampleFiles({ version: '1.0.0', extraLeafBody: 'Version 1 rule.' }) });
  assert.equal(v1.visibleSkillCount, 1);
  assert.equal(v1.hiddenSkillCount, 1);

  // plugin-skills/ MUST contain ONLY cache.json so FileSkillStore's recursive watcher never fires on locks or leases.
  assert.deepEqual(await readdir(join(hostDataDir, 'plugin-skills')), ['cache.json']);

  const cache = JSON.parse(await readFile(join(hostDataDir, 'plugin-skills', 'cache.json'), 'utf8'));
  const entryRecord = cache.skills.find(skill => skill.pluginId === 'demo-kit' && skill.name === 'entry-flow');
  const hiddenRecord = cache.skills.find(skill => skill.pluginId === 'demo-kit' && skill.name === 'hidden-leaf');
  assert.equal(resolve(dirname(entryRecord.filePath), '../hidden-leaf/SKILL.md'), hiddenRecord.filePath);
  assert.match(await readFile(resolve(dirname(entryRecord.filePath), '../hidden-leaf/SKILL.md'), 'utf8'), /Version 1 rule\./);
  assert.equal((await stat(entryRecord.filePath)).mode & 0o777, 0o444);

  // Hot upgrade to v2 keeps v1 directory readable during the grace window for in-flight runs.
  const v2 = await plugins.publish({ files: sampleFiles({ version: '2.0.0', extraLeafBody: 'Version 2 rule.' }) });
  assert.notEqual(v2.current, v1.current);
  assert.match(await readFile(entryRecord.filePath, 'utf8'), /Entry Flow/);

  // Publishing v3 prunes cursor-plugins.json to retain only current (v3) and previous (v2).
  const v3 = await plugins.publish({ files: sampleFiles({ version: '3.0.0', extraLeafBody: 'Version 3 rule.' }) });
  const storedCatalog = JSON.parse(await readFile(join(dataDir, 'cursor-plugins.json'), 'utf8'));
  const storedDemo = storedCatalog.plugins.find(p => p.id === 'demo-kit');
  assert.equal(storedDemo.versions.length, 2);
  assert.deepEqual(storedDemo.versions.map(v => v.id).sort(), [v2.current, v3.current].sort());

  // Active runtime lease protects retired Host revisions even past retentionMs.
  const revKey = `demo-kit/${v1.current.slice(0, 12)}`;
  await writeFile(
    join(stateDir, 'active-leases.json'),
    JSON.stringify({ ...currentProcessIdentity(), revisions: [revKey] }),
  );
  await materializeCursorPlugins(dataDir, hostDataDir, { retentionMs: 1000, now: Date.now() + 5000 });
  assert.match(await readFile(entryRecord.filePath, 'utf8'), /Entry Flow/);

  // Once the lease is released and the retention window expires, retired v1 is reclaimed.
  await writeFile(
    join(stateDir, 'active-leases.json'),
    JSON.stringify({ ...currentProcessIdentity(), revisions: [] }),
  );
  await materializeCursorPlugins(dataDir, hostDataDir, { retentionMs: 1000, now: Date.now() + 10000 });
  await assert.rejects(() => stat(entryRecord.filePath));

  // Rollback re-materializes previous (v2) cleanly.
  const rolledBack = await plugins.update('demo-kit', { restore: 'previous' });
  assert.equal(rolledBack.current, v2.current);
  assert.equal(rolledBack.installed, true);

  // Legacy cursor-plugins.json without `installed` field defaults to installed=true on load & materialization.
  const rawCatalog = JSON.parse(await readFile(join(dataDir, 'cursor-plugins.json'), 'utf8'));
  delete rawCatalog.plugins[0].installed;
  await writeFile(join(dataDir, 'cursor-plugins.json'), JSON.stringify(rawCatalog, null, 2));
  const reloaded = await new CursorPlugins(dataDir, { hostDataDir }).load();
  t.after(() => reloaded.close());
  assert.equal(reloaded.get('demo-kit').installed, true);
  assert.equal(JSON.parse(await readFile(join(hostDataDir, 'plugin-skills', 'cache.json'), 'utf8')).skills.some(s => s.pluginId === 'demo-kit'), true);

  // Disable hides demo-kit from cache.json.
  await plugins.update('demo-kit', { enabled: false });
  const cacheAfterDisable = JSON.parse(await readFile(join(hostDataDir, 'plugin-skills', 'cache.json'), 'utf8'));
  assert.equal(cacheAfterDisable.skills.some(skill => skill.pluginId === 'demo-kit'), false);

  // Still only cache.json inside plugin-skills/ after all operations.
  assert.deepEqual(await readdir(join(hostDataDir, 'plugin-skills')), ['cache.json']);

  // Live lock held by THIS process instance is never stolen even if acquiredAt is old.
  await mkdir(staleLockDir, { recursive: true, mode: 0o700 });
  await writeFile(
    join(staleLockDir, 'owner.json'),
    JSON.stringify({ ...currentProcessIdentity(), token: 'live-holder', acquiredAt: Date.now() - 60_000 }),
  );
  await assert.rejects(
    () => withCursorPluginLeaseLock(stateDir, async () => {}, { timeoutMs: 80 }),
    /Timed out waiting for cursor plugin lease lock/,
  );
  assert.equal(JSON.parse(await readFile(join(staleLockDir, 'owner.json'), 'utf8')).token, 'live-holder');
  await rm(staleLockDir, { recursive: true, force: true });

  // Concurrent contenders reclaiming the same stale lock never clobber each other's critical section.
  await mkdir(staleLockDir, { recursive: true, mode: 0o700 });
  await writeFile(
    join(staleLockDir, 'owner.json'),
    JSON.stringify({ pid: process.pid, processInstanceId: 'dead-boot-2', token: 'stale-race-token', acquiredAt: Date.now() - 60_000 }),
  );
  let activeHolders = 0;
  let maxConcurrent = 0;
  await Promise.all([1, 2, 3].map(() => withCursorPluginLeaseLock(stateDir, async () => {
    activeHolders++;
    maxConcurrent = Math.max(maxConcurrent, activeHolders);
    await new Promise(r => setTimeout(r, 20));
    activeHolders--;
  })));
  assert.equal(maxConcurrent, 1);

  // Empty or truncated owner.json (e.g. after power loss) falls back to the age-checked orphan path
  // instead of throwing SyntaxError and blocking all plugin operations permanently.
  const past = new Date(Date.now() - 10_000);
  for (const brokenContent of ['', '{"pid":123']) {
    await mkdir(staleLockDir, { recursive: true, mode: 0o700 });
    await writeFile(join(staleLockDir, 'owner.json'), brokenContent);
    await utimes(staleLockDir, past, past);
    let ran = false;
    await withCursorPluginLeaseLock(stateDir, async () => { ran = true; }, { timeoutMs: 200, orphanMs: 50 });
    assert.equal(ran, true);
  }

  // A live reclaimer's marker is never broken solely by age (prevents a stalled reclaimer from
  // later deleting a freshly acquired lock); a dead reclaimer's marker IS broken and recovered.
  await mkdir(staleLockDir, { recursive: true, mode: 0o700 });
  await writeFile(
    join(staleLockDir, 'owner.json'),
    JSON.stringify({ pid: process.pid, processInstanceId: 'dead-boot-3', token: 'stale-reclaim-test', acquiredAt: Date.now() - 60_000 }),
  );
  const reclaimMarker = join(stateDir, '.leases.reclaim.stale-reclaim-test');
  await mkdir(reclaimMarker, { recursive: true, mode: 0o700 });
  await writeFile(
    join(reclaimMarker, 'owner.json'),
    JSON.stringify({ ...currentProcessIdentity(), token: 'live-reclaimer', acquiredAt: Date.now() - 60_000 }),
  );
  await utimes(reclaimMarker, past, past);
  await assert.rejects(
    () => withCursorPluginLeaseLock(stateDir, async () => {}, { timeoutMs: 60, orphanMs: 10 }),
    /Timed out waiting for cursor plugin lease lock/,
  );
  assert.equal(JSON.parse(await readFile(join(reclaimMarker, 'owner.json'), 'utf8')).token, 'live-reclaimer');
  // Once the reclaimer is dead, another contender breaks the dead marker and recovers the lock.
  await writeFile(
    join(reclaimMarker, 'owner.json'),
    JSON.stringify({ pid: process.pid, processInstanceId: 'dead-reclaimer-boot', token: 'dead-reclaimer', acquiredAt: Date.now() - 60_000 }),
  );
  let recoveredAfterDeadReclaimer = false;
  await withCursorPluginLeaseLock(stateDir, async () => { recoveredAfterDeadReclaimer = true; }, { timeoutMs: 300, orphanMs: 10 });
  assert.equal(recoveredAfterDeadReclaimer, true);

  // Startup materialization failure logs a warning and does NOT crash CursorPlugins.load().
  const brokenHostData = join(root, 'broken-host-file');
  await writeFile(brokenHostData, 'not-a-directory');
  const warnings = [];
  const resilient = await new CursorPlugins(join(root, 'data2'), {
    hostDataDir: brokenHostData,
    log: message => warnings.push(message),
  }).load();
  t.after(() => resilient.close());
  assert.equal(warnings.some(msg => msg.includes('initial materialization failed')), true);
});

test('Box sync caches verified revisions, degrades gracefully on Box errors, releases leaked refcounts on lock timeout, and honors O_NOFOLLOW', async t => {
  const root = await mkdtemp(join(tmpdir(), 'prokbot-cursor-box-'));
  t.after(async () => {
    await exec('chmod', ['-R', 'u+w', root]).catch(() => {});
    await rm(root, { recursive: true, force: true });
  });
  const dataDir = join(root, 'data');
  const hostDataDir = join(root, 'host-data');
  const stateDir = resolveCursorPluginStateDir({ dataDir, hostDataDir });
  const remoteHome = join(root, 'remote-box-home');
  await mkdir(dataDir, { recursive: true });
  await mkdir(remoteHome, { recursive: true });

  assert.equal(pluginsMountedOnBox(MOUNTED_PLUGINS_ROOT, { GROKBOT_HOST_MEMORY_MOUNTS: '1' }), true);
  assert.equal(pluginsMountedOnBox(MOUNTED_PLUGINS_ROOT, { GROKBOT_HOST_MEMORY_MOUNTS: '1', GROKBOT_EXECUTION_URL: 'https://remote.example.invalid' }), false);

  const plugins = await new CursorPlugins(dataDir, { hostDataDir }).load();
  t.after(() => plugins.close());
  const v1 = await plugins.publish({ files: sampleFiles({ name: '3d-tools', version: '1.0.0', extraLeafBody: 'V1 box leaf.' }) });

  const uploaded = [];
  const commands = [];
  const mapPath = boxPath => {
    assert.ok(boxPath.startsWith('/home/box/'));
    return join(remoteHome, boxPath.slice('/home/box/'.length));
  };
  const makeRemoteBox = () => {
    const remoteAccessor = {
      get() {
        return {
          async execute(_ctx, args) {
            commands.push(args.command);
            const rewritten = args.command.replaceAll(BOX_PLUGINS_ROOT, join(remoteHome, '.grokbot-plugins'));
            try {
              const { stdout } = await exec('sh', ['-c', rewritten], { cwd: remoteHome });
              return { result: { case: 'success', value: { exitCode: 0, stdout } } };
            } catch (error) {
              return { result: { case: 'success', value: { exitCode: error.code ?? 1, stdout: error.stdout ?? '' } } };
            }
          },
        };
      },
    };
    return {
      async ensureReady() { return { remoteAccessor }; },
      async mcpResourceAccessor() { return remoteAccessor; },
      async uploadFile(_ctx, _agentId, destPath, bytes) {
        uploaded.push(destPath);
        const localDest = mapPath(destPath);
        await mkdir(dirname(localDest), { recursive: true });
        await writeFile(localDest, bytes);
      },
    };
  };
  const remoteBox = makeRemoteBox();
  const library = {
    createContext: () => ({ withCancel: () => [{}, () => {}] }),
    getComputerRecoveryBindings: () => ({ shellExecutorResource: Symbol('shell'), buildHostShellArgs: args => args }),
  };

  let releaseTurn1;
  const turn1Done = new Promise(resolve => { releaseTurn1 = resolve; });
  const runShell = wrapCursorPluginTurns(() => ({
    async run(fn) { return fn(); },
  }))();

  const v1Prefix = `3d-tools-${v1.current.slice(0, 12)}`;
  const syncedV1Dir = join(remoteHome, '.grokbot-plugins', v1Prefix);
  const syncedV1Hidden = join(syncedV1Dir, 'skills', 'hidden-leaf', 'SKILL.md');

  let turn1Paths;
  const turn1Promise = runShell.run(async () => {
    turn1Paths = await prepareTurnCursorPlugins({ remoteBox }, library, { host: hostDataDir, dataDir, env: {} });
    assert.ok(uploaded.some(p => p.includes('/.manifest-')));
    assert.equal(commands.some(cmd => cmd.includes('skills/hidden-leaf/SKILL.md') && cmd.includes('checkFromManifest')), false);
    assert.equal((await stat(syncedV1Hidden)).mode & 0o777, 0o444);
    assert.equal((await stat(join(syncedV1Dir, 'skills', 'hidden-leaf'))).mode & 0o777, 0o555);
    assert.match(await readFile(syncedV1Hidden, 'utf8'), /V1 box leaf\./);
    await turn1Done;
    const repeated = await prepareTurnCursorPlugins({ remoteBox }, library, { host: hostDataDir, dataDir, env: {} });
    assert.equal(repeated.get('3d-tools').boxInstallPath, `${BOX_PLUGINS_ROOT}/${v1Prefix}`);
  });

  while (!turn1Paths) await new Promise(r => setTimeout(r, 10));

  // A subsequent turn with the same verified revision runs only the cheap stat/seal probe
  // (zero file uploads, zero content SHA-256 checks, zero box-published.json rewrites).
  const commandsBeforeCachedTurn = commands.length;
  const uploadsBeforeCachedTurn = uploaded.length;
  const boxPubStatBefore = await stat(join(stateDir, 'box-published.json'));
  await runShell.run(async () => {
    const cachedPaths = await prepareTurnCursorPlugins({ remoteBox }, library, { host: hostDataDir, dataDir, env: {} });
    assert.equal(cachedPaths.get('3d-tools').boxInstallPath, `${BOX_PLUGINS_ROOT}/${v1Prefix}`);
  });
  assert.equal(commands.length, commandsBeforeCachedTurn + 1);
  assert.equal(uploaded.length, uploadsBeforeCachedTurn);
  assert.equal((await stat(join(stateDir, 'box-published.json'))).ino, boxPubStatBefore.ino);

  // If a Bot tampers with a cached Box plugin file (even re-sealing back to 0444/0555),
  // the per-turn stat/ctime probe detects the mismatch on the same Box handle and repairs it.
  await exec('chmod', ['u+w', join(syncedV1Dir, 'skills', 'hidden-leaf')]);
  await exec('chmod', ['u+w', syncedV1Hidden]);
  await writeFile(syncedV1Hidden, 'TAMPERED BY BOT\n');
  await exec('chmod', ['444', syncedV1Hidden]);
  await exec('chmod', ['555', join(syncedV1Dir, 'skills', 'hidden-leaf')]);
  await runShell.run(async () => {
    await prepareTurnCursorPlugins({ remoteBox }, library, { host: hostDataDir, dataDir, env: {} });
  });
  assert.match(await readFile(syncedV1Hidden, 'utf8'), /V1 box leaf\./);
  assert.equal((await stat(syncedV1Hidden)).mode & 0o777, 0o444);
  assert.equal((await stat(join(syncedV1Dir, 'skills', 'hidden-leaf'))).mode & 0o777, 0o555);

  // If ~/.grokbot-plugins is deleted on the Box, the next turn on the same Box handle detects it and restores files.
  await exec('chmod', ['-R', 'u+w', join(remoteHome, '.grokbot-plugins')]);
  await rm(join(remoteHome, '.grokbot-plugins'), { recursive: true, force: true });
  await runShell.run(async () => {
    await prepareTurnCursorPlugins({ remoteBox }, library, { host: hostDataDir, dataDir, env: {} });
  });
  assert.match(await readFile(syncedV1Hidden, 'utf8'), /V1 box leaf\./);
  assert.equal((await stat(syncedV1Hidden)).mode & 0o777, 0o444);

  // Publish v2 while turn 1 is active: Host GC with retentionMs=0 retains Host v1 via active-leases.json.
  const v2 = await plugins.publish({ files: sampleFiles({ name: '3d-tools', version: '2.0.0', extraLeafBody: 'V2 box leaf.' }) });
  const v2Prefix = `3d-tools-${v2.current.slice(0, 12)}`;
  const hostV1Hidden = join(hostDataDir, 'plugins', 'cursor-plugins', '3d-tools', v1.current.slice(0, 12), 'skills', 'hidden-leaf', 'SKILL.md');
  await materializeCursorPlugins(dataDir, hostDataDir, { retentionMs: 0, now: Date.now() + 1000 });
  assert.match(await readFile(hostV1Hidden, 'utf8'), /V1 box leaf\./);

  // Concurrent turn 2 syncs v2 and MUST NOT delete v1 while turn 1 is still active.
  await runShell.run(async () => {
    const turn2Paths = await prepareTurnCursorPlugins({ remoteBox }, library, { host: hostDataDir, dataDir, env: {} });
    assert.equal(turn2Paths.get('3d-tools').boxInstallPath, `${BOX_PLUGINS_ROOT}/${v2Prefix}`);
    assert.match(await readFile(syncedV1Hidden, 'utf8'), /V1 box leaf\./);
    const hostEntryV2 = join(turn2Paths.get('3d-tools').hostInstallPath, 'skills', 'entry-flow', 'SKILL.md');
    const store = withSkillDependencies({
      list: () => [{ id: 'plugin-3d-tools-entry-flow', source: 'plugin', pluginId: '3d-tools', filePath: hostEntryV2 }],
      get: () => ({ id: 'plugin-3d-tools-entry-flow', source: 'plugin', pluginId: '3d-tools', filePath: hostEntryV2 }),
    }, { data: dataDir, host: hostDataDir });
    assert.equal(store.list()[0].filePath, `${BOX_PLUGINS_ROOT}/${v2Prefix}/skills/entry-flow/SKILL.md`);
  });

  // End turn 1, prune Host v1, then run sole turn 3: numeric-leading retired v1 is reclaimed on Box.
  releaseTurn1();
  await turn1Promise;
  await materializeCursorPlugins(dataDir, hostDataDir, { retentionMs: 0, now: Date.now() + 2000 });
  await assert.rejects(() => stat(hostV1Hidden));
  await runShell.run(async () => {
    await prepareTurnCursorPlugins({ remoteBox }, library, { host: hostDataDir, dataDir, env: {} });
  });
  assert.ok(uploaded.some(p => p.includes('/.retire-')));
  await assert.rejects(() => stat(syncedV1Dir));

  // If a prior sync was interrupted before sealing (fresh Box handle / uncached process),
  // next sync still seals the 0755 directory back to 0555 with zero re-uploads.
  const v2RemoteDir = join(remoteHome, '.grokbot-plugins', v2Prefix);
  await exec('chmod', ['-R', 'u+w', v2RemoteDir]);
  assert.equal((await stat(join(v2RemoteDir, 'skills', 'hidden-leaf'))).mode & 0o777, 0o755);
  const uploadsBeforeReseal = uploaded.length;
  await syncCursorPluginFiles({ remoteBox: makeRemoteBox() }, library, { host: hostDataDir, dataDir, env: {} });
  assert.equal(uploaded.slice(uploadsBeforeReseal).some(p => p.includes('/.upload-')), false);
  assert.equal((await stat(join(v2RemoteDir, 'skills', 'hidden-leaf'))).mode & 0o777, 0o555);
  assert.equal((await stat(join(v2RemoteDir, 'skills', 'hidden-leaf', 'SKILL.md'))).mode & 0o777, 0o444);

  // Acquiring a lease for an already-pruned Host revision fails closed under the shared lease lock.
  await assert.rejects(
    () => acquireHostLeases(hostDataDir, [`3d-tools/${v1.current.slice(0, 12)}`], { stateDir }),
    /ENOENT|unavailable/,
  );

  // If releaseHostLeases hits a lock timeout, the in-memory refcount STILL decrements so the next
  // reconcile clears active-leases.json instead of leaking the revision forever.
  const v2RevKey = `3d-tools/${v2.current.slice(0, 12)}`;
  await acquireHostLeases(hostDataDir, [v2RevKey], { stateDir });
  const blockerLock = join(stateDir, '.leases.lock');
  await mkdir(blockerLock, { recursive: true, mode: 0o700 });
  await writeFile(join(blockerLock, 'owner.json'), JSON.stringify({ ...currentProcessIdentity(), token: 'block-release', acquiredAt: Date.now() }));
  const releaseWarnings = [];
  await releaseHostLeases(hostDataDir, [v2RevKey], { stateDir, timeoutMs: 40, log: m => releaseWarnings.push(m) });
  assert.equal(releaseWarnings.some(m => m.includes('failed to flush released host leases')), true);
  await rm(blockerLock, { recursive: true, force: true });
  // Trigger a fresh acquire+release cycle: the earlier decremented refcount is flushed cleanly to empty.
  await acquireHostLeases(hostDataDir, [v2RevKey], { stateDir });
  await releaseHostLeases(hostDataDir, [v2RevKey], { stateDir });
  assert.deepEqual(JSON.parse(await readFile(join(stateDir, 'active-leases.json'), 'utf8')).revisions, []);

  // Remote Box sync failure in prepareTurnCursorPlugins logs, releases leases, hides plugin skills for that turn,
  // and does NOT fail the Bot turn.
  const degradedWarnings = [];
  const failingBox = { async ensureReady() { throw new Error('box unreachable'); } };
  await runShell.run(async () => {
    const degradedPaths = await prepareTurnCursorPlugins({ remoteBox: failingBox }, library, {
      host: hostDataDir,
      dataDir,
      env: {},
      log: m => degradedWarnings.push(m),
    });
    assert.equal(degradedPaths.size, 0);
    assert.deepEqual(currentCursorPlugins().index.skills, []);
    const hostEntryV2 = join(hostDataDir, 'plugins', 'cursor-plugins', '3d-tools', v2.current.slice(0, 12), 'skills', 'entry-flow', 'SKILL.md');
    const store = withSkillDependencies({
      list: () => [{ id: 'plugin-3d-tools-entry-flow', source: 'plugin', pluginId: '3d-tools', filePath: hostEntryV2 }],
      get: () => ({ id: 'plugin-3d-tools-entry-flow', source: 'plugin', pluginId: '3d-tools', filePath: hostEntryV2 }),
    }, { data: dataDir, host: hostDataDir });
    assert.deepEqual(store.list(), []);
  });
  assert.equal(degradedWarnings.some(m => m.includes('skipping plugin skills for this turn')), true);
  assert.deepEqual(JSON.parse(await readFile(join(stateDir, 'active-leases.json'), 'utf8')).revisions, []);

  // Verify O_NOFOLLOW rejects a symlink placed inside .grokbot-plugins when syncCursorPluginFiles runs directly.
  const targetParent = join(remoteHome, '.grokbot-plugins', v2Prefix, 'skills');
  await exec('chmod', ['-R', 'u+w', join(remoteHome, '.grokbot-plugins', v2Prefix)]);
  await rm(join(targetParent, 'entry-flow'), { recursive: true, force: true });
  await symlink('/etc', join(targetParent, 'entry-flow'));
  await assert.rejects(
    () => syncCursorPluginFiles({ remoteBox: makeRemoteBox() }, library, { host: hostDataDir, dataDir, env: {} }),
    /Cursor plugin synchronization failed/,
  );

  // plugin-skills/ still has ONLY cache.json.
  assert.deepEqual(await readdir(join(hostDataDir, 'plugin-skills')), ['cache.json']);
});

test('generic plugin subagent loader handles resume after pruning/lock timeout, builtin isolation, and strict read-only allowlist', async t => {
  const root = await mkdtemp(join(tmpdir(), 'prokbot-cursor-agents-'));
  t.after(async () => {
    await exec('chmod', ['-R', 'u+w', root]).catch(() => {});
    await rm(root, { recursive: true, force: true });
  });
  const dataDir = join(root, 'data');
  const hostDataDir = join(root, 'host-data');
  const stateDir = resolveCursorPluginStateDir({ dataDir, hostDataDir });
  await mkdir(dataDir, { recursive: true });

  const plugins = await new CursorPlugins(dataDir, { hostDataDir }).load();
  t.after(() => plugins.close());
  const installed = await plugins.publish({ files: sampleFiles() });

  const runtimeOpts = { hostDataDir, dataDir, env: {} };
  const loaded = loadPluginSubagents(runtimeOpts);
  assert.deepEqual(loaded.map(a => a.name).sort(), ['strict-auditor', 'worker-delegate']);
  assert.equal(findPluginSubagent('strict-auditor-agent', runtimeOpts)?.readonly, true);
  assert.equal(findPluginSubagent('executor', runtimeOpts), null);

  const buildConfigs = wrapBuildSubagentConfigs(opts => opts.customSubagents, runtimeOpts);
  const botAConfigs = buildConfigs({ customSubagents: [] });
  const botBConfigs = buildConfigs({ customSubagents: [] });
  assert.deepEqual(botAConfigs.map(c => c.name).sort(), ['strict-auditor', 'worker-delegate']);
  assert.deepEqual(botBConfigs.map(c => c.name).sort(), ['strict-auditor', 'worker-delegate']);
  assert.equal(botAConfigs.every(c => c.model === 'inherit'), true);
  assert.equal(botAConfigs.find(c => c.name === 'strict-auditor').permissionMode, PERMISSION_MODE_READONLY);

  const observed = [];
  class FakeSubagentArgs { constructor(fields) { Object.assign(this, fields); } }
  class FakeAdapter {
    constructor() { this.sessions = new Map(); }
    createOrResumeSession(_ctx, args) {
      observed.push(['open', args.subagentType, args.readonly]);
      const id = args.resumeAgentId ?? `sub-ro-${this.sessions.size + 1}`;
      if (!this.sessions.has(id)) this.sessions.set(id, { async run() { return 'ok'; } });
      return id;
    }
    async runSession(_ctx, id, args) {
      observed.push(['run', args.subagentType, args.readonly]);
      const runner = this.sessions.get(id);
      if (runner) await runner.run();
      return { status: 'background' };
    }
  }
  const WrappedAdapter = wrapSandSubagentHostAdapter(FakeAdapter, FakeSubagentArgs, runtimeOpts);
  const adapter = new WrappedAdapter();
  const lockedId = await adapter.createOrResumeSession({}, new FakeSubagentArgs({ subagentType: 'strict-auditor', readonly: false }));
  await adapter.runSession({}, lockedId, new FakeSubagentArgs({ subagentType: 'strict-auditor', readonly: false }));
  const workerId = await adapter.createOrResumeSession({}, new FakeSubagentArgs({ subagentType: 'worker-delegate', readonly: false }));
  await adapter.runSession({}, workerId, new FakeSubagentArgs({ subagentType: 'worker-delegate', readonly: false }));
  assert.deepEqual(observed, [
    ['open', 'strict-auditor', true],
    ['run', 'strict-auditor', true],
    ['open', 'worker-delegate', false],
    ['run', 'worker-delegate', false],
  ]);

  const buildPrompt = wrapBuildSandSubagentSystemPrompt(
    args => `BASE:${args.subagentType}:readonly=${Boolean(args.readonly)}`,
    runtimeOpts,
  );
  assert.equal(buildPrompt({ subagentType: 'generalPurpose', readonly: false }), 'BASE:generalPurpose:readonly=false');
  assert.equal(buildPrompt({ subagentType: 'executor', readonly: false }), 'BASE:executor:readonly=false');
  const auditorPrompt = buildPrompt({ subagentType: 'strict-auditor', readonly: false });
  assert.match(auditorPrompt, /^BASE:strict-auditor:readonly=true/);
  assert.match(auditorPrompt, new RegExp(`Plugin root directory: ${BOX_PLUGINS_ROOT}/demo-kit-${installed.current.slice(0, 12)}`));

  // Hot-disabling or pruning the plugin's original revision (simulating >30m retention expiry)
  // MUST NOT break resuming the existing runner AND MUST keep readonly=true.
  const v2 = await plugins.publish({ files: sampleFiles({ version: '2.0.0', extraLeafBody: 'V2 rule.' }) });
  await materializeCursorPlugins(dataDir, hostDataDir, { retentionMs: 0, now: Date.now() + 3600_000 });
  const v1HostDir = join(hostDataDir, 'plugins', 'cursor-plugins', 'demo-kit', installed.current.slice(0, 12));
  await assert.rejects(() => stat(v1HostDir));
  const resumedAfterPrune = await adapter.createOrResumeSession(
    {},
    new FakeSubagentArgs({ subagentType: 'strict-auditor', resumeAgentId: lockedId, readonly: false }),
  );
  assert.equal(resumedAfterPrune, lockedId);
  assert.deepEqual(observed.at(-1), ['open', 'strict-auditor', true]);
  await adapter.runSession({}, lockedId, new FakeSubagentArgs({ subagentType: 'strict-auditor', readonly: false }));

  // Generic upstream readonly subagents are NEVER persisted into readonly-subagent-sessions.json.
  const genericId = await adapter.createOrResumeSession({}, new FakeSubagentArgs({ subagentType: 'explore', resumeAgentId: 'upstream-explore-1', readonly: true }));
  assert.equal(genericId, 'upstream-explore-1');
  const lockStorePath = join(stateDir, 'readonly-subagent-sessions.json');
  const persistedLocks = JSON.parse(await readFile(lockStorePath, 'utf8'));
  assert.equal(Object.hasOwn(persistedLocks.sessions, lockedId), true);
  assert.equal(Object.hasOwn(persistedLocks.sessions, 'upstream-explore-1'), false);

  // Fresh Host restart after editing strict-auditor to writable still enforces readonly + strict allowlist on lockedId.
  const writableAuditorFiles = sampleFiles({ version: '2.1.0' }).map(file => file.path === 'agents/strict-auditor.md'
    ? { ...file, content: '---\nname: strict-auditor\ndescription: Now writable in v2.\nreadonly: false\n---\nWritable v2.' }
    : file);
  await plugins.publish({ files: writableAuditorFiles });
  const subagentsModUrl = new URL('../runtime/cursor-plugin-subagents.mjs', import.meta.url).href;
  const { stdout: restartOut } = await exec(process.execPath, [
    '--input-type=module',
    '-e',
    `
      import assert from 'node:assert/strict';
      import { wrapSandSubagentHostAdapter, wrapBuildTurnTools } from ${JSON.stringify(subagentsModUrl)};
      const opts = { hostDataDir: ${JSON.stringify(hostDataDir)}, dataDir: ${JSON.stringify(dataDir)}, env: {} };
      const lockedId = ${JSON.stringify(lockedId)};
      let resumedReadonly = null;
      class Base {
        createOrResumeSession(_ctx, args) { resumedReadonly = args.readonly; return args.resumeAgentId; }
        runSession(_ctx, _id, args) { return args.readonly; }
      }
      const Adapter = wrapSandSubagentHostAdapter(Base, null, opts);
      const inst = new Adapter();
      await inst.createOrResumeSession({}, { subagentType: 'strict-auditor', resumeAgentId: lockedId, readonly: false });
      assert.equal(resumedReadonly, true);
      assert.equal(await inst.runSession({}, lockedId, { subagentType: 'strict-auditor', readonly: false }), true);
      const buildTools = wrapBuildTurnTools(() => [{ name: 'Read' }, { name: 'Shell' }, { name: 'mcp_write' }], opts);
      assert.deepEqual(
        buildTools({ isSubagentRunner: true, subagentType: 'strict-auditor', getTranscriptId: () => lockedId }, {}, {}).map(t => t.name),
        ['Read'],
      );
      assert.deepEqual(
        buildTools({ isSubagentRunner: true, subagentType: 'explore', getTranscriptId: () => 'upstream-explore-1' }, {}, {}).map(t => t.name),
        ['Read', 'Shell', 'mcp_write'],
      );
      console.log('RESTART_OK');
    `,
  ]);
  assert.match(restartOut, /RESTART_OK/);

  // TTL pruning removes stale sessions older than readonlySessionTtlMs while retaining active ones.
  await plugins.publish({ files: sampleFiles({ version: '2.2.0' }) });
  const nowMs = Date.now();
  await writeFile(
    lockStorePath,
    JSON.stringify({ version: 1, sessions: { 'ancient-ro-session': nowMs - 40 * 86_400_000, [lockedId]: nowMs } }, null, 2),
  );
  const ttlAdapter = new (wrapSandSubagentHostAdapter(FakeAdapter, FakeSubagentArgs, {
    ...runtimeOpts,
    readonlySessionTtlMs: 30 * 86_400_000,
  }))();
  const freshId = await ttlAdapter.createOrResumeSession({}, new FakeSubagentArgs({ subagentType: 'strict-auditor', resumeAgentId: 'fresh-ro', readonly: false }));
  await ttlAdapter.runSession({}, freshId, new FakeSubagentArgs({ subagentType: 'strict-auditor', readonly: false }));
  const afterPrune = JSON.parse(await readFile(lockStorePath, 'utf8'));
  assert.equal(Object.hasOwn(afterPrune.sessions, 'ancient-ro-session'), false);
  assert.equal(Object.hasOwn(afterPrune.sessions, lockedId), true);
  assert.equal(Object.hasOwn(afterPrune.sessions, 'fresh-ro'), true);

  // Corrupt readonly-subagent-sessions.json fails closed for plugin subagents,
  // while built-in subagents (generalPurpose, executor, explore) continue working unaffected!
  await writeFile(lockStorePath, '{corrupt json');
  await assert.rejects(
    () => adapter.createOrResumeSession({}, new FakeSubagentArgs({ subagentType: 'strict-auditor', resumeAgentId: lockedId, readonly: false })),
    /Corrupt plugin readonly session lock store/,
  );
  await assert.rejects(
    () => adapter.runSession({}, lockedId, new FakeSubagentArgs({ subagentType: 'strict-auditor', readonly: false })),
    /Corrupt plugin readonly session lock store/,
  );
  const corruptBuildTools = wrapBuildTurnTools(() => [{ name: 'Read' }, { name: 'Shell' }], runtimeOpts);
  assert.throws(
    () => corruptBuildTools({ isSubagentRunner: true, subagentType: 'strict-auditor', getTranscriptId: () => lockedId }, {}, {}),
    /Corrupt plugin readonly session lock store/,
  );
  // Built-in subagents are completely insulated from plugin lock store corruption.
  for (const builtin of ['generalPurpose', 'executor', 'explore']) {
    const bid = await adapter.createOrResumeSession({}, new FakeSubagentArgs({ subagentType: builtin, resumeAgentId: `builtin-${builtin}`, readonly: false }));
    assert.equal(bid, `builtin-${builtin}`);
    await adapter.runSession({}, bid, new FakeSubagentArgs({ subagentType: builtin, readonly: false }));
    assert.deepEqual(
      corruptBuildTools({ isSubagentRunner: true, subagentType: builtin, getTranscriptId: () => bid }, {}, {}).map(t => t.name),
      ['Read', 'Shell'],
    );
  }
  await writeFile(lockStorePath, JSON.stringify({ version: 2, sessions: {} }));
  await assert.rejects(
    () => adapter.createOrResumeSession({}, new FakeSubagentArgs({ subagentType: 'strict-auditor', resumeAgentId: lockedId, readonly: false })),
    /Invalid or unsupported plugin readonly session lock store schema/,
  );
  await writeFile(lockStorePath, JSON.stringify({ version: 1, sessions: { [lockedId]: Date.now() } }, null, 2));

  // On resume, non-ENOENT lease errors (e.g. lock timeout) log a warning and continue without plugins
  // rather than failing the resumed Task, while preserving the persisted readonly lock.
  const resumeBlocker = join(stateDir, '.leases.lock');
  await mkdir(resumeBlocker, { recursive: true, mode: 0o700 });
  await writeFile(
    join(resumeBlocker, 'owner.json'),
    JSON.stringify({ ...currentProcessIdentity(), token: 'block-resume', acquiredAt: Date.now() }),
  );
  const resumeWarnings = [];
  let resumedReadonlyOnTimeout = null;
  class TimeoutResumeBase {
    constructor() { this.sessions = new Map(); }
    createOrResumeSession(_ctx, args) {
      resumedReadonlyOnTimeout = args.readonly;
      return args.resumeAgentId;
    }
    async runSession() { return { status: 'completed' }; }
  }
  const TimeoutResumeWrapped = wrapSandSubagentHostAdapter(TimeoutResumeBase, FakeSubagentArgs, {
    ...runtimeOpts,
    leaseTimeoutMs: 40,
    log: m => resumeWarnings.push(m),
  });
  const timeoutResumeAdapter = new TimeoutResumeWrapped();
  try {
    const resumedId = await timeoutResumeAdapter.createOrResumeSession(
      {},
      new FakeSubagentArgs({ subagentType: 'strict-auditor', resumeAgentId: lockedId, readonly: false }),
    );
    assert.equal(resumedId, lockedId);
    assert.equal(resumedReadonlyOnTimeout, true);
    assert.equal(resumeWarnings.some(m => m.includes('continuing subagent without plugin revisions')), true);
  } finally {
    await rm(resumeBlocker, { recursive: true, force: true });
  }

  // Single-generation manifest consistency & creation-to-run lease handoff (v3 -> v4 GC before runSession).
  const v3 = await plugins.publish({ files: sampleFiles({ version: '3.0.0', extraLeafBody: 'V3 gen.' }) });
  const v3Rev12 = v3.current.slice(0, 12);
  const hostV3Hidden = join(hostDataDir, 'plugins', 'cursor-plugins', 'demo-kit', v3Rev12, 'skills', 'hidden-leaf', 'SKILL.md');
  const genRemoteHome = join(root, 'gen-remote-home');
  await mkdir(genRemoteHome, { recursive: true });
  const genAccessor = {
    get() {
      return {
        async execute(_ctx, args) {
          const rewritten = args.command.replaceAll(BOX_PLUGINS_ROOT, join(genRemoteHome, '.grokbot-plugins'));
          try {
            const { stdout } = await exec('sh', ['-c', rewritten], { cwd: genRemoteHome });
            return { result: { case: 'success', value: { exitCode: 0, stdout } } };
          } catch (error) {
            return { result: { case: 'success', value: { exitCode: error.code ?? 1, stdout: error.stdout ?? '' } } };
          }
        },
      };
    },
  };
  const genRemoteBox = {
    describe: () => ({ host: 'gen-s14-box' }),
    async ensureReady() { return { remoteAccessor: genAccessor }; },
    async mcpResourceAccessor() { return genAccessor; },
    async uploadFile(_ctx, _agentId, destPath, bytes) {
      const localDest = join(genRemoteHome, destPath.slice('/home/box/'.length));
      await mkdir(dirname(localDest), { recursive: true });
      await writeFile(localDest, bytes);
    },
  };
  const genLibrary = {
    createContext: () => ({ withCancel: () => [{}, () => {}] }),
    getComputerRecoveryBindings: () => ({ shellExecutorResource: Symbol('shell'), buildHostShellArgs: args => args }),
  };
  let capturedPrompt = '';
  let capturedSyncBoxPath = '';
  let capturedManifestRev = '';
  let capturedLeasedRevisions = [];
  let backgroundPromise = null;
  const genPromptBuilder = wrapBuildSandSubagentSystemPrompt(args => `GEN:${args.subagentType}`, runtimeOpts);
  const runTurn = wrapCursorPluginTurns(() => ({ async run(fn) { return fn(); } }))();
  class GenAdapter {
    constructor() { this.sessions = new Map(); }
    createOrResumeSession(_ctx, args) {
      const id = args.resumeAgentId ?? `sub-gen-${this.sessions.size + 1}`;
      capturedPrompt = genPromptBuilder(args);
      this.sessions.set(id, {
        async run() {
          return runTurn.run(async () => {
            const paths = await prepareTurnCursorPlugins({ remoteBox: genRemoteBox }, genLibrary, { host: hostDataDir, dataDir, env: {} });
            capturedSyncBoxPath = paths.get('demo-kit')?.boxInstallPath ?? '';
            capturedManifestRev = currentCursorPlugins()?.manifest?.plugins?.find(p => p.id === 'demo-kit')?.revision ?? '';
            const leaseJson = JSON.parse(await readFile(join(stateDir, 'active-leases.json'), 'utf8'));
            capturedLeasedRevisions = leaseJson.revisions ?? [];
          });
        },
      });
      return id;
    }
    async runSession(_ctx, id) {
      const runner = this.sessions.get(id);
      backgroundPromise = new Promise(resolve => setTimeout(resolve, 20)).then(() => runner.run());
      return { status: 'background' };
    }
    releaseSession(id) { this.sessions.delete(id); }
  }
  const GenWrapped = wrapSandSubagentHostAdapter(GenAdapter, FakeSubagentArgs, runtimeOpts);
  const genAdapter = new GenWrapped();
  const genId = await genAdapter.createOrResumeSession({}, new FakeSubagentArgs({ subagentType: 'worker-delegate', readonly: false }));
  assert.match(capturedPrompt, new RegExp(`demo-kit-${v3Rev12}`));

  const v4 = await plugins.publish({ files: sampleFiles({ version: '4.0.0', extraLeafBody: 'V4 gen.' }) });
  assert.notEqual(v4.current, v3.current);
  await materializeCursorPlugins(dataDir, hostDataDir, { retentionMs: 0, now: Date.now() + 5000 });
  assert.match(await readFile(hostV3Hidden, 'utf8'), /V3 gen\./);

  const dispatchResult = await genAdapter.runSession({}, genId, new FakeSubagentArgs({ subagentType: 'worker-delegate', readonly: false }));
  assert.equal(dispatchResult.status, 'background');
  await materializeCursorPlugins(dataDir, hostDataDir, { retentionMs: 0, now: Date.now() + 6000 });
  assert.match(await readFile(hostV3Hidden, 'utf8'), /V3 gen\./);

  await backgroundPromise;
  assert.equal(capturedSyncBoxPath, `${BOX_PLUGINS_ROOT}/demo-kit-${v3Rev12}`);
  assert.equal(capturedManifestRev, v3.current);
  assert.equal(capturedLeasedRevisions.includes(`demo-kit/${v3Rev12}`), true);
  assert.match(
    await readFile(join(genRemoteHome, '.grokbot-plugins', `demo-kit-${v3Rev12}`, 'skills', 'hidden-leaf', 'SKILL.md'), 'utf8'),
    /V3 gen\./,
  );
  genAdapter.releaseSession(genId);
  await materializeCursorPlugins(dataDir, hostDataDir, { retentionMs: 0, now: Date.now() + 7000 });
  await assert.rejects(() => stat(hostV3Hidden));

  // Local custom subagent shadows a plugin subagent of the same name.
  await runTurn.run(async () => {
    const merged = buildConfigs({
      customSubagents: [{ name: 'worker-delegate', source: 'user', description: 'Local override', prompt: 'Local.' }],
    });
    assert.equal(merged.find(c => c.name === 'worker-delegate')?.source, 'user');
    const shadowedId = await genAdapter.createOrResumeSession({}, new FakeSubagentArgs({ subagentType: 'worker-delegate', readonly: false }));
    assert.equal(capturedPrompt, 'GEN:worker-delegate');
    const leasesAfterShadowed = JSON.parse(await readFile(join(stateDir, 'active-leases.json'), 'utf8'));
    assert.deepEqual(leasesAfterShadowed.revisions, []);
    genAdapter.releaseSession(shadowedId);
  });

  // Strict read-only allowlist & fail-closed on opaque toolset.
  let currentTools = [
    { name: 'Read' },
    { name: 'ExternalRead' },
    { name: 'ListMachines' },
    { name: 'WebSearch' },
    { name: 'WebFetch' },
    { name: 'Shell' },
    { name: 'ExternalShell' },
    { name: 'AwaitShell' },
    { name: 'mcp_host_demo_write' },
    { name: 'CallMcpTool', dynamicToolMetaRole: 'invocation' },
    { name: 'CopyToBox' },
    { name: 'CopyFromBox' },
    { name: 'CreateCloudAgent' },
    { name: 'DraftMessage' },
    { name: 'browser_click' },
  ];
  const fakeToolSetHandle = {
    getAllTools: () => currentTools,
    transformToolsInPlace(fn) { currentTools = fn(currentTools); return this; },
  };
  const buildTools = wrapBuildTurnTools(() => fakeToolSetHandle, runtimeOpts);
  buildTools({ isSubagentRunner: true, subagentType: 'strict-auditor', getTranscriptId: () => lockedId }, {}, {});
  assert.deepEqual(currentTools.map(tool => tool.name), ['Read', 'ExternalRead', 'ListMachines', 'WebSearch', 'WebFetch']);

  const buildOpaqueTools = wrapBuildTurnTools(() => ({ opaque: true }), runtimeOpts);
  assert.throws(
    () => buildOpaqueTools({ isSubagentRunner: true, subagentType: 'strict-auditor', getTranscriptId: () => lockedId }, {}, {}),
    /Cannot apply readonly tool allowlist/,
  );

  assert.equal(
    resolvePluginBoxInstallPath(
      { id: 'demo-kit', revision: v2.current, installPath: `${MOUNTED_PLUGINS_ROOT}/cursor-plugins/demo-kit/${v2.current.slice(0, 12)}` },
      { hostDataDir: '/data/runtime/host-data', env: { GROKBOT_HOST_MEMORY_MOUNTS: '1' } },
    ),
    `${MOUNTED_PLUGINS_ROOT}/cursor-plugins/demo-kit/${v2.current.slice(0, 12)}`,
  );
});

test('admin API and host-admin CLI manage .cursor-plugin packages end-to-end without eager yaml import', async t => {
  const cliSource = await readFile(cli, 'utf8');
  assert.equal(/^import\b.*cursor-plugins\.mjs/m.test(cliSource), false, 'host-admin.mjs must not top-level import cursor-plugins.mjs');

  const root = await mkdtemp(join(tmpdir(), 'prokbot-cursor-api-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dataDir = join(root, 'data');
  const hostDataDir = join(root, 'host-data');
  const pluginDir = join(root, 'local-plugin');
  await writeTree(pluginDir, sampleFiles({ name: '3d-tools' }));

  const plugins = await new CursorPlugins(dataDir, { hostDataDir }).load();
  t.after(() => plugins.close());
  const server = createServer(async (req, res) => {
    const path = req.url.split('?')[0];
    try {
      if (path === '/admin/api/login' && req.method === 'POST') {
        res.setHeader('set-cookie', 'grokbot_admin=demo; Path=/; HttpOnly');
        return sendJson(res, 200, { ok: true });
      }
      if (await cursorPluginAdmin(req, res, path, plugins)) return;
      sendJson(res, 404, { error: 'Not found' });
    } catch (error) {
      sendJson(res, error instanceof HttpError ? error.status : 500, { error: error.message });
    }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));

  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const env = {
    ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
    GROKBOT_URL: baseUrl,
    GROKBOT_ADMIN_PASSWORD: 'cursor-plugin-test-pass',
  };
  const runCli = async args => {
    try { return { code: 0, ...await exec(process.execPath, [cli, ...args], { env, timeout: 10_000 }) }; }
    catch (error) { if (!Number.isInteger(error.code)) throw error; return error; }
  };

  for (const bad of [
    ['cursor-plugin-show'],
    ['cursor-plugin-show', '--id', 'INVALID_ID'],
    ['cursor-plugin-install'],
    ['cursor-plugin-update', '--id', '3d-tools'],
    ['cursor-plugin-update', '--id', '3d-tools', '--enabled', 'maybe'],
    ['cursor-plugin-update', '--id', '3d-tools', '--installed', 'yes'],
  ]) {
    const res = await runCli(bad);
    assert.notEqual(res.code, 0, bad.join(' '));
  }

  const installed = await runCli(['cursor-plugin-install', '--dir', pluginDir]);
  assert.equal(installed.code, 0, installed.stderr);
  assert.equal(JSON.parse(installed.stdout).id, '3d-tools');

  assert.equal(JSON.parse((await runCli(['cursor-plugin-list'])).stdout).length, 1);
  assert.equal(JSON.parse((await runCli(['cursor-plugin-show', '--id', '3d-tools'])).stdout).hiddenSkillCount, 1);
  const removed = JSON.parse((await runCli(['cursor-plugin-update', '--id', '3d-tools', '--installed', 'false'])).stdout);
  assert.deepEqual([removed.enabled, removed.installed], [true, false]);
  const readded = JSON.parse((await runCli(['cursor-plugin-update', '--id', '3d-tools', '--installed', 'true'])).stdout);
  assert.deepEqual([readded.enabled, readded.installed], [true, true]);
  assert.equal(JSON.parse((await runCli(['cursor-plugin-update', '--id', '3d-tools', '--enabled', 'false'])).stdout).enabled, false);
  assert.equal(JSON.parse((await runCli(['cursor-plugin-sync'])).stdout).length, 1);
  assert.equal(JSON.parse((await runCli(['cursor-plugin-remove', '--id', '3d-tools'])).stdout).ok, true);
  assert.deepEqual(JSON.parse((await runCli(['cursor-plugin-list'])).stdout), []);
});

test('createSelfHostServer exposes /admin/api/cursor-plugins routes', { skip: !hasServerDeps }, async t => {
  const { createSelfHostServer } = await import('../server/index.mjs');
  const root = await mkdtemp(join(tmpdir(), 'prokbot-cursor-selfhost-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dataDir = join(root, 'data');
  const hostDataDir = join(root, 'host-data');
  const app = await createSelfHostServer({
    dataDir,
    hostDataDir,
    publicUrl: 'http://127.0.0.1:18080',
    modelAutoSync: false,
  });
  const address = await app.start(0, '127.0.0.1', 0);
  t.after(() => app.close());

  const setupKey = (await readFile(join(dataDir, 'setup-key'), 'utf8')).trim();
  const baseUrl = `http://127.0.0.1:${address.port}`;
  assert.equal((await fetch(`${baseUrl}/admin/api/setup`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-grokbot-csrf': '1' },
    body: JSON.stringify({ setupKey, password: 'cursor-plugin-test-pass' }),
  })).status, 200);
  const loginRes = await fetch(`${baseUrl}/admin/api/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-grokbot-csrf': '1' },
    body: JSON.stringify({ password: 'cursor-plugin-test-pass' }),
  });
  assert.equal(loginRes.status, 200);
  const cookie = loginRes.headers.getSetCookie().map(v => v.split(';')[0]).join('; ');

  const publishRes = await fetch(`${baseUrl}/admin/api/cursor-plugins`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-grokbot-csrf': '1', cookie },
    body: JSON.stringify({ files: sampleFiles() }),
  });
  assert.equal(publishRes.status, 201);
  const body = await publishRes.json();
  assert.equal(body.id, 'demo-kit');
  assert.equal(body.agentCount, 2);
});

const seed = process.env.PROKBOT_TEST_HOST_SEED;
test('pinned Host seed loads materialized plugin-skills/cache.json via real FileSkillStore and registers plugin subagents', { skip: !seed }, async t => {
  const relDir = join(seed, 'release-reliability');
  const library = createRequire(import.meta.url)(join(relDir, 'host-library-reliable.cjs'));
  const root = await mkdtemp(join(tmpdir(), 'prokbot-cursor-seed-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dataDir = join(root, 'data');
  const hostDataDir = join(root, 'host-data');
  await mkdir(join(hostDataDir, 'workflows'), { recursive: true });
  await mkdir(join(hostDataDir, 'agents', 'bot-a'), { recursive: true });

  const plugins = await new CursorPlugins(dataDir, { hostDataDir }).load();
  t.after(() => plugins.close());
  await plugins.publish({ files: sampleFiles() });

  const harness = await constructRecoveredHarness(library, relDir, { hostDataDir, dataDir, env: {} });
  const originalBindings = library.getHarnessRecoveryBindings();
  const wrappedConfigs = wrapBuildSubagentConfigs(originalBindings.buildSubagentConfigs, { hostDataDir, dataDir, env: {} })({
    customSubagents: [],
    includeComputerUseSubagent: false,
    includeExploreSubagent: false,
    includeShellSubagent: false,
    includeBestOfNRunnerSubagent: false,
    includeDebugSubagent: false,
    includeBrowserUseSubagent: false,
    includeWatchVideoSubagent: false,
    includeVideoReviewSubagent: false,
    enableNestedSubagents: false,
    includeCursorGuideSubagent: false,
    includeCiInvestigatorSubagent: false,
    subagentModelOverrides: {},
  });
  const names = wrappedConfigs.map(cfg => originalBindings.getSubagentTypeName(cfg.subagent_type));
  assert.ok(names.includes('worker-delegate'));
  assert.ok(names.includes('strict-auditor'));
  const auditorCfg = wrappedConfigs.find(cfg => originalBindings.getSubagentTypeName(cfg.subagent_type) === 'strict-auditor');
  assert.equal(auditorCfg.permissionMode, PERMISSION_MODE_READONLY);
  assert.equal(auditorCfg.subagentSource, 'plugin');
  assert.equal(auditorCfg.userRequestedModelId, undefined);
  assert.equal(harness.bindings.SandSubagentHostAdapter.name, 'PluginAwareSandSubagentHostAdapter');
  assert.deepEqual(await readdir(join(hostDataDir, 'plugin-skills')), ['cache.json']);

  const previousSandRoot = process.env.SAND_DATA_ROOT;
  process.env.SAND_DATA_ROOT = hostDataDir;
  t.after(() => {
    if (previousSandRoot === undefined) delete process.env.SAND_DATA_ROOT;
    else process.env.SAND_DATA_ROOT = previousSandRoot;
  });
  const sessionExt = library.hostExtensionRegistry.find(ext => ext.id === 'session');
  assert.ok(sessionExt, 'pinned Host must expose the session extension');
  const sessionApi = await sessionExt.start({
    deps: {
      auth: { getAccessToken: async () => '', getTeamId: async () => undefined, getMachineId: async () => 'test' },
      experiments: { checkFeatureGate: () => false, pinGateOnAuthenticatedBootstrap: () => {}, getDynamicConfig: () => ({}) },
      'forever-box': { box: {} },
      settings: { getUserTimeZone: () => undefined },
      telemetry: { logs: { reportSessionDiagnostic: () => {}, reportConversationGc: () => {}, reportBoxHelp: () => {} }, analytics: { trackEvent: () => {} } },
    },
    host: { events: { emit: async () => {} } },
    onStop: () => {},
  });
  assert.equal(typeof sessionApi?.store?.skillStoreFor, 'function', 'session extension store must expose skillStoreFor');
  const realSkillStore = sessionApi.store.skillStoreFor('bot-a');
  t.after(() => {
    realSkillStore.close?.();
    sessionApi.store.close?.();
  });
  const allSkills = realSkillStore.list();
  assert.equal(allSkills.find(s => s.name === 'entry-flow')?.disableModelInvocation, false);
  assert.equal(allSkills.find(s => s.name === 'hidden-leaf')?.disableModelInvocation, true);
  const surfaced = originalBindings.toAgentSkills(allSkills);
  assert.equal(surfaced.some(skill => skill.fullPath.endsWith('/skills/entry-flow/SKILL.md')), true);
  assert.equal(surfaced.some(skill => skill.fullPath.endsWith('/skills/hidden-leaf/SKILL.md')), false);
});

test('createSelfHostServer projects 0-connector multi-skill .cursor-plugin to desktop and mobile APIs with reversible toggle', { skip: !hasServerDeps }, async t => {
  for (const id of ['demo-kit', 'pstack', 'app-builder', 'z-99']) {
    const c = BigInt(numericId(id)), p = BigInt(cursorPluginNumericId(id));
    assert.ok(c >= 1n && c <= 0x10000000n && p >= 0x40000000n && p <= 0x4fffffffn && c !== p);
  }
  const { createSelfHostServer } = await import('../server/index.mjs');
  const root = await mkdtemp(join(tmpdir(), 'prokbot-cursor-e2e-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dataDir = join(root, 'data'), hostDataDir = join(root, 'host-data');
  const files = [
    { path: '.cursor-plugin/plugin.json', encoding: 'utf8', content: JSON.stringify({ name: 'pstack-suite', displayName: 'PStack Suite', version: '2.1.0', description: 'Whole-package skills and subagents.', skills: './skills/', agents: './agents/' }) },
    { path: 'skills/z-primary/SKILL.md', encoding: 'utf8', content: '---\nname: z-primary\ndescription: Primary visible.\n---\n\n# Primary\n' },
    { path: 'skills/z-secondary/SKILL.md', encoding: 'utf8', content: '---\nname: z-secondary\ndescription: Secondary visible.\n---\n\n# Secondary\n' },
    { path: 'agents/poteto-agent.md', encoding: 'utf8', content: '---\nname: poteto-agent\ndescription: Background delegate.\nis_background: true\n---\n\n# Delegate\n' },
    { path: 'agents/comment-sicko.md', encoding: 'utf8', content: '---\nname: comment-sicko\ndescription: Readonly reviewer.\nreadonly: true\n---\n\n# Reviewer\n' },
    ...Array.from({ length: 58 }, (_, i) => {
      const slug = `a-hidden-${String(i + 1).padStart(2, '0')}`;
      return { path: `skills/${slug}/SKILL.md`, encoding: 'utf8', content: `---\nname: ${slug}\ndescription: Hidden #${i + 1}.\ndisable-model-invocation: true\n---\n\n# Hidden\n` };
    }),
  ];

  const host = await createSelfHostServer({ dataDir, hostDataDir, modelAutoSync: false });
  t.after(() => host.close());
  await host.auth.setup(host.auth.setupKey, 'admin-secret-password');
  const device = await host.auth.pair({ pairingKey: (await host.auth.createPairing()).pairingKey, deviceName: 'Test Mac', platform: 'desktop' });
  await host.cursorPlugins.publish({ files });
  const origin = `http://127.0.0.1:${(await host.start(0, '127.0.0.1')).port}`;
  const pluginId = cursorPluginNumericId('pstack-suite');
  const callApi = async (path, body = {}) => {
    const res = await fetch(`${origin}${path}`, {
      method: 'POST', headers: { authorization: `Bearer ${device.token}`, 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    return { status: res.status, body: await res.json() };
  };

  const catalog = await callApi('/api/getMcpCatalog');
  assert.equal(catalog.status, 200);
  const entry = catalog.body.find(e => e.id === pluginId);
  assert.equal(entry?.displayName, 'PStack Suite');
  assert.equal(entry?.category, 'Host');
  assert.deepEqual(entry?.connectors, []);
  assert.deepEqual(entry?.fields, []);
  assert.equal(entry?.skills.length, 60);
  assert.deepEqual(entry.skills.slice(0, 2).map(s => s.name), ['z-primary', 'z-secondary']);
  assert.ok((await callApi('/api/getEffectiveMcpPlugins')).body.some(e => e.pluginId === pluginId && e.isEnabled));
  assert.equal((await callApi('/api/getMcpState')).body.servers.some(s => s.pluginId === pluginId || s.serverIdentifier === 'host-pstack-suite'), false);
  assert.equal('host-pstack-suite' in host.connectors.runtime().config.mcpServers, false);

  const mEntry = (await callApi('/local/mobile-rpc/ListMarketplacePlugins')).body.plugins.find(p => p.id === pluginId);
  assert.deepEqual(mEntry?.mcpServers, []);
  assert.equal(mEntry?.skills.length, 60);
  assert.deepEqual(mEntry?.subagents, []);
  assert.equal((await callApi('/local/mobile-rpc/GetAvailableMcpServers')).body.servers.some(s => s.pluginId === pluginId), false);

  // Client uninstall toggles installed=false without flipping admin enabled; drops from effective & disk, stays in catalog
  assert.equal((await callApi('/api/uninstallMcpPlugin', { pluginId })).body.removed, true);
  assert.equal(host.cursorPlugins.get('pstack-suite').enabled, true);
  assert.equal(host.cursorPlugins.get('pstack-suite').installed, false);
  assert.equal((await callApi('/api/getEffectiveMcpPlugins')).body.some(e => e.pluginId === pluginId), false);
  assert.equal((await callApi('/api/getMcpCatalog')).body.some(e => e.id === pluginId), true);
  assert.equal(JSON.parse(await readFile(join(hostDataDir, 'plugin-skills', 'cache.json'), 'utf8')).skills.length, 0);
  assert.deepEqual(JSON.parse(await readFile(join(dataDir, 'cursor-plugins-state', 'cursor-plugins-manifest.json'), 'utf8')).plugins, []);

  // Re-import and restore preserve installed=false until explicitly re-added
  const v2Files = files.map(f => f.path === '.cursor-plugin/plugin.json'
    ? { ...f, content: f.content.replace('"2.1.0"', '"2.2.0"') }
    : f);
  await host.cursorPlugins.publish({ files: v2Files });
  assert.equal(host.cursorPlugins.get('pstack-suite').installed, false);
  assert.equal(JSON.parse(await readFile(join(hostDataDir, 'plugin-skills', 'cache.json'), 'utf8')).skills.length, 0);
  await host.cursorPlugins.update('pstack-suite', { restore: 'previous' });
  assert.equal(host.cursorPlugins.get('pstack-suite').installed, false);

  // Client install sets installed=true and re-materializes
  assert.equal((await callApi('/api/installMcpEntry', { entryId: pluginId, values: {} })).status, 200);
  assert.equal(host.cursorPlugins.get('pstack-suite').enabled, true);
  assert.equal(host.cursorPlugins.get('pstack-suite').installed, true);
  assert.equal(JSON.parse(await readFile(join(hostDataDir, 'plugin-skills', 'cache.json'), 'utf8')).skills.length, 60);
  assert.deepEqual(JSON.parse(await readFile(join(dataDir, 'cursor-plugins-state', 'cursor-plugins-manifest.json'), 'utf8')).plugins.map(p => p.id), ['pstack-suite']);

  // Admin disable hides package from catalog/mobile and blocks client re-enable (404)
  await host.cursorPlugins.update('pstack-suite', { enabled: false });
  assert.equal((await callApi('/api/getMcpCatalog')).body.some(e => e.id === pluginId), false);
  assert.equal((await callApi('/api/getEffectiveMcpPlugins')).body.some(e => e.pluginId === pluginId), false);
  assert.equal((await callApi('/local/mobile-rpc/ListMarketplacePlugins')).body.plugins.some(p => p.id === pluginId), false);
  assert.equal((await callApi('/local/mobile-rpc/GetPluginDetails', { pluginId })).status, 404);
  assert.equal((await callApi('/api/installMcpEntry', { entryId: pluginId, values: {} })).status, 404);
  assert.equal((await callApi('/local/mobile-rpc/InstallUserPlugin', { pluginId, variables: {} })).status, 404);
  assert.equal(host.cursorPlugins.get('pstack-suite').enabled, false);
  assert.equal(host.cursorPlugins.get('pstack-suite').installed, true);
  assert.equal(JSON.parse(await readFile(join(hostDataDir, 'plugin-skills', 'cache.json'), 'utf8')).skills.length, 0);
});
