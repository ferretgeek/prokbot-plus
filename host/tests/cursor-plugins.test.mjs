import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import {
  CursorPlugins,
  materializeCursorPlugins,
  normalizeSubagentKey,
  parseCursorPluginSourceDirs,
  parseFrontmatter,
  PERMISSION_MODE_DEFAULT,
  PERMISSION_MODE_READONLY,
  readCursorPluginDirectory,
  validateCursorPluginPackage,
  withCursorPluginLeaseLock,
} from '../server/cursor-plugins.mjs';
import { cursorPluginAdmin } from '../server/cursor-plugins-api.mjs';
import { HttpError, sendJson } from '../server/security.mjs';
import {
  acquireHostLeases,
  BOX_PLUGINS_ROOT,
  currentCursorPlugins,
  MOUNTED_PLUGINS_ROOT,
  pluginsMountedOnBox,
  prepareTurnCursorPlugins,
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
const releaseDir = fileURLToPath(new URL('../release/', import.meta.url));
const hostRootDir = fileURLToPath(new URL('../', import.meta.url));
const hasServerDeps = existsSync(fileURLToPath(new URL('../server/node_modules/', import.meta.url)));

function sampleFiles({ version = '1.0.0', extraLeafBody = 'Use concise rules.' } = {}) {
  return [
    {
      path: '.cursor-plugin/plugin.json',
      encoding: 'utf8',
      content: JSON.stringify({
        name: 'demo-kit',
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

test('YAML frontmatter, permission validation, official subagent normalization, and symlink guards fail closed', async t => {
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
  // Closing with `...`, opening with `---foo`, or inner lines starting with `---` (which gray-matter splits early) are rejected.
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
  // Unicode line separators (\u2028 / \u2029) are NOT ASCII newlines; `---` after \u2028 must not prematurely close frontmatter.
  const unicodeSep = parseFrontmatter(
    '---\nname: hidden-leaf\ndescription: "before\u2028---"\ndisable-model-invocation: true\n---\nBody.',
  );
  assert.equal(unicodeSep.data['disable-model-invocation'], true);
  assert.equal(unicodeSep.body, 'Body.');

  // Upstream subagent normalization treats auditor-agent and auditor as identical, and catches general-purpose-agent.
  assert.equal(normalizeSubagentKey('auditor-agent'), normalizeSubagentKey('auditor'));
  assert.equal(normalizeSubagentKey('general-purpose-agent'), normalizeSubagentKey('generalPurpose'));
  assert.equal(normalizeSubagentKey('media-review'), normalizeSubagentKey('videoReview'));

  const suffixDuplicate = [
    ...sampleFiles(),
    { path: 'agents/strict-auditor-agent.md', encoding: 'utf8', content: '---\nname: strict-auditor-agent\ndescription: dup\n---\nDup.' },
  ];
  assert.throws(() => validateCursorPluginPackage({ files: suffixDuplicate }), /Duplicate plugin subagent name/);

  const reservedSuffix = sampleFiles().map(file => file.path === 'agents/worker-delegate.md'
    ? { ...file, content: '---\nname: general-purpose-agent\ndescription: bad\n---\nBody' }
    : file);
  assert.throws(() => validateCursorPluginPackage({ files: reservedSuffix }), /conflicts with built-in subagent/);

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

test('materializeCursorPlugins preserves directory tree, retains retired Host revisions through grace window, and supports directory sync + rollback', async t => {
  const root = await mkdtemp(join(tmpdir(), 'prokbot-cursor-mat-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dataDir = join(root, 'data');
  const hostDataDir = join(root, 'host-data');
  const mountedRoot = join(root, 'mounted');
  const mountedPlugin = join(mountedRoot, 'mounted-kit');
  await mkdir(dataDir, { recursive: true });

  await writeTree(mountedPlugin, [
    {
      path: '.cursor-plugin/plugin.json',
      encoding: 'utf8',
      content: JSON.stringify({ name: 'mounted-kit', version: '0.2.0', skills: './skills/', agents: './agents/' }),
    },
    {
      path: 'skills/mount-skill/SKILL.md',
      encoding: 'utf8',
      content: '---\nname: mount-skill\ndescription: From mounted dir\n---\nMounted instructions.',
    },
    {
      path: 'agents/mount-helper.md',
      encoding: 'utf8',
      content: '---\nname: mount-helper\ndescription: Mounted helper\nreadonly: true\n---\nInspect mounted repo.',
    },
  ]);

  const plugins = await new CursorPlugins(dataDir, { hostDataDir, sourceDirs: [mountedRoot], pollIntervalMs: 0 }).load();
  t.after(() => plugins.close());
  assert.equal(plugins.list().length, 1);
  assert.equal(plugins.list()[0].source, 'directory');

  const v1 = await plugins.publish({ files: sampleFiles({ version: '1.0.0', extraLeafBody: 'Version 1 rule.' }) });
  assert.equal(v1.visibleSkillCount, 1);
  assert.equal(v1.hiddenSkillCount, 1);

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

  // Active runtime lease protects retired Host revisions even past retentionMs.
  const revKey = `demo-kit/${v1.current.slice(0, 12)}`;
  await writeFile(
    join(hostDataDir, 'plugin-skills', 'active-leases.json'),
    JSON.stringify({ pid: process.pid, revisions: [revKey] }),
  );
  await materializeCursorPlugins(dataDir, hostDataDir, {
    sourceDirs: [mountedRoot],
    retentionMs: 1000,
    now: Date.now() + 5000,
  });
  assert.match(await readFile(entryRecord.filePath, 'utf8'), /Entry Flow/);

  // Once the lease is released and the retention window expires, retired v1 is reclaimed while v2 stays intact.
  await writeFile(
    join(hostDataDir, 'plugin-skills', 'active-leases.json'),
    JSON.stringify({ pid: process.pid, revisions: [] }),
  );
  await materializeCursorPlugins(dataDir, hostDataDir, {
    sourceDirs: [mountedRoot],
    retentionMs: 1000,
    now: Date.now() + 10000,
  });
  await assert.rejects(() => stat(entryRecord.filePath));

  // Rollback re-materializes v1 cleanly.
  const rolledBack = await plugins.update('demo-kit', { restore: 'previous' });
  assert.equal(rolledBack.current, v1.current);
  assert.match(await readFile(entryRecord.filePath, 'utf8'), /Entry Flow/);

  // Disable hides demo-kit from caches while mounted-kit stays active.
  await plugins.update('demo-kit', { enabled: false });
  const cacheAfterDisable = JSON.parse(await readFile(join(hostDataDir, 'plugin-skills', 'cache.json'), 'utf8'));
  assert.equal(cacheAfterDisable.skills.some(skill => skill.pluginId === 'demo-kit'), false);
  assert.equal(cacheAfterDisable.skills.some(skill => skill.pluginId === 'mounted-kit'), true);

  const warnings = [];
  const parsedDirs = parseCursorPluginSourceDirs(
    { GROKBOT_CURSOR_PLUGINS_DIRS: `${mountedRoot}:relative/path:/bad/../path:${mountedRoot}` },
    { log: msg => warnings.push(msg) },
  );
  assert.deepEqual(parsedDirs, [resolve(mountedRoot)]);
  assert.equal(warnings.length, 2);
});

test('Box sync uses uploaded manifests, O_NOFOLLOW dir FDs, 0555/0444 sealing, and defers cleanup while turns or subagents run', async t => {
  const root = await mkdtemp(join(tmpdir(), 'prokbot-cursor-box-'));
  t.after(async () => {
    // Restore writable permissions on sealed test dirs before rm.
    await exec('chmod', ['-R', 'u+w', root]).catch(() => {});
    await rm(root, { recursive: true, force: true });
  });
  const dataDir = join(root, 'data');
  const hostDataDir = join(root, 'host-data');
  const remoteHome = join(root, 'remote-box-home');
  await mkdir(dataDir, { recursive: true });
  await mkdir(remoteHome, { recursive: true });

  assert.equal(pluginsMountedOnBox(MOUNTED_PLUGINS_ROOT, { GROKBOT_HOST_MEMORY_MOUNTS: '1' }), true);
  assert.equal(pluginsMountedOnBox(MOUNTED_PLUGINS_ROOT, { GROKBOT_HOST_MEMORY_MOUNTS: '1', GROKBOT_EXECUTION_URL: 'https://remote.example.invalid' }), false);

  const plugins = await new CursorPlugins(dataDir, { hostDataDir, sourceDirs: [], pollIntervalMs: 0 }).load();
  t.after(() => plugins.close());
  const v1 = await plugins.publish({ files: sampleFiles({ version: '1.0.0', extraLeafBody: 'V1 box leaf.' }) });

  const uploaded = [];
  const commands = [];
  const mapPath = boxPath => {
    assert.ok(boxPath.startsWith('/home/box/'));
    return join(remoteHome, boxPath.slice('/home/box/'.length));
  };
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
  const remoteBox = {
    async ensureReady() { return { remoteAccessor }; },
    async mcpResourceAccessor() { return remoteAccessor; },
    async uploadFile(_ctx, _agentId, destPath, bytes) {
      uploaded.push(destPath);
      const localDest = mapPath(destPath);
      await mkdir(dirname(localDest), { recursive: true });
      await writeFile(localDest, bytes);
    },
  };
  const library = {
    createContext: () => ({ withCancel: () => [{}, () => {}] }),
    getComputerRecoveryBindings: () => ({ shellExecutorResource: Symbol('shell'), buildHostShellArgs: args => args }),
  };

  // Run a parent turn and keep it open while v2 is published and a second turn runs.
  let releaseTurn1;
  const turn1Done = new Promise(resolve => { releaseTurn1 = resolve; });
  const runShell = wrapCursorPluginTurns(() => ({
    async run(fn) { return fn(); },
  }))();

  const v1Prefix = `demo-kit-${v1.current.slice(0, 12)}`;
  const syncedV1Dir = join(remoteHome, '.grokbot-plugins', v1Prefix);
  const syncedV1Hidden = join(syncedV1Dir, 'skills', 'hidden-leaf', 'SKILL.md');

  let turn1Paths;
  const turn1Promise = runShell.run(async () => {
    turn1Paths = await prepareTurnCursorPlugins({ remoteBox }, library, { host: hostDataDir, env: {} });
    // Verify uploaded manifest was used (file SHA list never sent on argv) and directories/files are sealed 0555/0444.
    assert.ok(uploaded.some(p => p.includes('/.manifest-')));
    assert.equal(commands.some(cmd => cmd.includes('skills/hidden-leaf/SKILL.md') && cmd.includes('checkFromManifest')), false);
    assert.equal((await stat(syncedV1Hidden)).mode & 0o777, 0o444);
    assert.equal((await stat(join(syncedV1Dir, 'skills', 'hidden-leaf'))).mode & 0o777, 0o555);
    assert.match(await readFile(syncedV1Hidden, 'utf8'), /V1 box leaf\./);
    await turn1Done;
    // Repeated prepareTurnCursorPlugins within the same turn keeps turn1's pinned v1 snapshot (never overwritten by v2).
    const repeated = await prepareTurnCursorPlugins({ remoteBox }, library, { host: hostDataDir, env: {} });
    assert.equal(repeated.get('demo-kit').boxInstallPath, `${BOX_PLUGINS_ROOT}/${v1Prefix}`);
  });

  // Wait until turn1 finished its sync.
  while (!turn1Paths) await new Promise(r => setTimeout(r, 10));

  // Publish v2 while turn 1 is still active. Because remote turn 1 also holds a Host lease in active-leases.json,
  // Host GC with retentionMs=0 MUST retain Host's v1 files until turn 1 ends (so FileSkillStore keeps reading them).
  const v2 = await plugins.publish({ files: sampleFiles({ version: '2.0.0', extraLeafBody: 'V2 box leaf.' }) });
  const v2Prefix = `demo-kit-${v2.current.slice(0, 12)}`;
  const hostV1Hidden = join(hostDataDir, 'plugins', 'cursor-plugins', 'demo-kit', v1.current.slice(0, 12), 'skills', 'hidden-leaf', 'SKILL.md');
  await materializeCursorPlugins(dataDir, hostDataDir, { sourceDirs: [], retentionMs: 0, now: Date.now() + 1000 });
  assert.match(await readFile(hostV1Hidden, 'utf8'), /V1 box leaf\./);

  // Concurrent turn 2 syncs v2 and MUST NOT delete v1 while turn 1 is still active.
  await runShell.run(async () => {
    const turn2Paths = await prepareTurnCursorPlugins({ remoteBox }, library, { host: hostDataDir, env: {} });
    assert.equal(turn2Paths.get('demo-kit').boxInstallPath, `${BOX_PLUGINS_ROOT}/${v2Prefix}`);
    assert.match(await readFile(syncedV1Hidden, 'utf8'), /V1 box leaf\./);
    // Verify withSkillDependencies uses turn2's pinned snapshot and rewrites to /home/box/.grokbot-plugins.
    const hostEntryV2 = join(turn2Paths.get('demo-kit').hostInstallPath, 'skills', 'entry-flow', 'SKILL.md');
    const store = withSkillDependencies({
      list: () => [{ id: 'plugin-demo-kit-entry-flow', source: 'plugin', pluginId: 'demo-kit', filePath: hostEntryV2 }],
      get: () => ({ id: 'plugin-demo-kit-entry-flow', source: 'plugin', pluginId: 'demo-kit', filePath: hostEntryV2 }),
    }, { data: dataDir, host: hostDataDir });
    assert.equal(store.list()[0].filePath, `${BOX_PLUGINS_ROOT}/${v2Prefix}/skills/entry-flow/SKILL.md`);
  });

  // End turn 1, let Host prune its local v1 copy (proving per-Box box-published.json still drives remote cleanup),
  // then run a sole turn 3 — retired v1 is reclaimed on Box via uploaded .retire- manifest.
  releaseTurn1();
  await turn1Promise;
  await materializeCursorPlugins(dataDir, hostDataDir, { sourceDirs: [], retentionMs: 0, now: Date.now() + 2000 });
  await assert.rejects(() => stat(hostV1Hidden));
  await runShell.run(async () => {
    await prepareTurnCursorPlugins({ remoteBox }, library, { host: hostDataDir, env: {} });
  });
  assert.ok(uploaded.some(p => p.includes('/.retire-')));
  await assert.rejects(() => stat(syncedV1Dir));

  // If a previous sync was interrupted after writing the last file and before sealing,
  // the next sync must still seal the 0755 directory back to 0555 even when zero files are missing.
  const v2RemoteDir = join(remoteHome, '.grokbot-plugins', v2Prefix);
  await exec('chmod', ['-R', 'u+w', v2RemoteDir]);
  assert.equal((await stat(join(v2RemoteDir, 'skills', 'hidden-leaf'))).mode & 0o777, 0o755);
  const uploadsBeforeReseal = uploaded.length;
  await syncCursorPluginFiles({ remoteBox }, library, { host: hostDataDir, env: {} });
  assert.equal(uploaded.slice(uploadsBeforeReseal).some(p => p.includes('/.upload-')), false);
  assert.equal((await stat(join(v2RemoteDir, 'skills', 'hidden-leaf'))).mode & 0o777, 0o555);
  assert.equal((await stat(join(v2RemoteDir, 'skills', 'hidden-leaf', 'SKILL.md'))).mode & 0o777, 0o444);

  // Acquiring a lease for an already-pruned Host revision fails closed under the shared lease lock.
  await assert.rejects(
    () => acquireHostLeases(hostDataDir, [`demo-kit/${v1.current.slice(0, 12)}`]),
    /ENOENT|unavailable/,
  );

  // A lock owned by a live PID is NEVER stolen solely because acquiredAt is old (S6).
  const liveLockDir = join(hostDataDir, 'plugin-skills', '.leases.lock');
  await mkdir(liveLockDir, { recursive: true, mode: 0o700 });
  await writeFile(
    join(liveLockDir, 'owner.json'),
    JSON.stringify({ pid: process.pid, token: 'live-holder', acquiredAt: Date.now() - 60_000 }),
  );
  await assert.rejects(
    () => withCursorPluginLeaseLock(hostDataDir, async () => {}, { timeoutMs: 80 }),
    /Timed out waiting for cursor plugin lease lock/,
  );
  assert.equal(JSON.parse(await readFile(join(liveLockDir, 'owner.json'), 'utf8')).token, 'live-holder');
  await rm(liveLockDir, { recursive: true, force: true });

  // If writing active-leases.json fails, prepareTurnCursorPlugins fails closed and publishes no turn snapshot.
  const leasePath = join(hostDataDir, 'plugin-skills', 'active-leases.json');
  await rm(leasePath, { recursive: true, force: true });
  await mkdir(leasePath);
  await runShell.run(async () => {
    await assert.rejects(() => prepareTurnCursorPlugins({ remoteBox }, library, { host: hostDataDir, env: {} }));
    assert.equal(currentCursorPlugins(), undefined);
  });
  await rm(leasePath, { recursive: true, force: true });

  // Verify O_NOFOLLOW rejects a symlink placed inside .grokbot-plugins.
  const targetParent = join(remoteHome, '.grokbot-plugins', v2Prefix, 'skills');
  await exec('chmod', ['-R', 'u+w', join(remoteHome, '.grokbot-plugins', v2Prefix)]);
  await rm(join(targetParent, 'entry-flow'), { recursive: true, force: true });
  await symlink('/etc', join(targetParent, 'entry-flow'));
  await assert.rejects(
    () => syncCursorPluginFiles({ remoteBox }, library, { host: hostDataDir, env: {} }),
    /Cursor plugin synchronization failed/,
  );
});

test('generic plugin subagent loader registers agents for all Bots and enforces strict read-only tool allowlist', async t => {
  const root = await mkdtemp(join(tmpdir(), 'prokbot-cursor-agents-'));
  t.after(async () => {
    await exec('chmod', ['-R', 'u+w', root]).catch(() => {});
    await rm(root, { recursive: true, force: true });
  });
  const dataDir = join(root, 'data');
  const hostDataDir = join(root, 'host-data');
  await mkdir(dataDir, { recursive: true });

  const plugins = await new CursorPlugins(dataDir, { hostDataDir, sourceDirs: [], pollIntervalMs: 0 }).load();
  t.after(() => plugins.close());
  const installed = await plugins.publish({ files: sampleFiles() });

  const envRemote = {};
  const loaded = loadPluginSubagents({ hostDataDir, env: envRemote });
  assert.deepEqual(loaded.map(a => a.name).sort(), ['strict-auditor', 'worker-delegate']);
  // Official normalization matches strict-auditor-agent -> strict-auditor.
  assert.equal(findPluginSubagent('strict-auditor-agent', { hostDataDir, env: envRemote })?.readonly, true);

  const buildConfigs = wrapBuildSubagentConfigs(opts => opts.customSubagents, { hostDataDir, env: envRemote });
  const botAConfigs = buildConfigs({ customSubagents: [] });
  const botBConfigs = buildConfigs({ customSubagents: [] });
  assert.deepEqual(botAConfigs.map(c => c.name).sort(), ['strict-auditor', 'worker-delegate']);
  assert.deepEqual(botBConfigs.map(c => c.name).sort(), ['strict-auditor', 'worker-delegate']);
  assert.equal(botAConfigs.every(c => c.model === 'inherit'), true);
  assert.equal(botAConfigs.find(c => c.name === 'strict-auditor').permissionMode, PERMISSION_MODE_READONLY);

  const observed = [];
  class FakeSubagentArgs { constructor(fields) { Object.assign(this, fields); } }
  class FakeAdapter {
    createOrResumeSession(_ctx, args) {
      observed.push(['open', args.subagentType, args.readonly]);
      return args.resumeAgentId ?? 'sub-ro-1';
    }
    runSession(_ctx, _id, args) { observed.push(['run', args.subagentType, args.readonly]); return { status: 'background' }; }
  }
  const WrappedAdapter = wrapSandSubagentHostAdapter(FakeAdapter, FakeSubagentArgs, { hostDataDir, env: envRemote });
  const adapter = new WrappedAdapter();
  const lockedId = await adapter.createOrResumeSession({}, new FakeSubagentArgs({ subagentType: 'strict-auditor', readonly: false }));
  await adapter.runSession({}, lockedId, new FakeSubagentArgs({ subagentType: 'strict-auditor', readonly: false }));
  await adapter.createOrResumeSession({}, new FakeSubagentArgs({ subagentType: 'worker-delegate', readonly: false }));
  assert.deepEqual(observed, [
    ['open', 'strict-auditor', true],
    ['run', 'strict-auditor', true],
    ['open', 'worker-delegate', false],
  ]);

  const buildPrompt = wrapBuildSandSubagentSystemPrompt(
    args => `BASE:${args.subagentType}:readonly=${Boolean(args.readonly)}`,
    { hostDataDir, env: envRemote },
  );
  assert.equal(buildPrompt({ subagentType: 'generalPurpose', readonly: false }), 'BASE:generalPurpose:readonly=false');
  const auditorPrompt = buildPrompt({ subagentType: 'strict-auditor', readonly: false });
  assert.match(auditorPrompt, /^BASE:strict-auditor:readonly=true/);
  assert.match(auditorPrompt, new RegExp(`Plugin root directory: ${BOX_PLUGINS_ROOT}/demo-kit-${installed.current.slice(0, 12)}`));

  // Hot-disabling or editing the plugin to writable MUST NOT widen sub-ro-1 even across a Host restart.
  await plugins.update('demo-kit', { enabled: false });
  await adapter.createOrResumeSession({}, new FakeSubagentArgs({ subagentType: 'strict-auditor', resumeAgentId: lockedId, readonly: false }));
  assert.deepEqual(observed.at(-1), ['open', 'strict-auditor', true]);

  // Verify generic upstream readonly subagents are NEVER upgraded into a persisted plugin allowlist lock.
  const genericId = await adapter.createOrResumeSession({}, new FakeSubagentArgs({ subagentType: 'explore', resumeAgentId: 'upstream-explore-1', readonly: true }));
  assert.equal(genericId, 'upstream-explore-1');
  const persistedLocks = JSON.parse(await readFile(join(hostDataDir, 'plugin-skills', 'readonly-subagent-sessions.json'), 'utf8'));
  assert.equal(persistedLocks.sessions.includes(lockedId), true);
  assert.equal(persistedLocks.sessions.includes('upstream-explore-1'), false);

  // Simulate a fresh Host restart in a new Node process after changing strict-auditor to writable:
  // resuming lockedId must still force readonly=true and keep the strict read-only tool allowlist.
  const writableAuditorFiles = sampleFiles({ version: '2.0.0' }).map(file => file.path === 'agents/strict-auditor.md'
    ? { ...file, content: '---\nname: strict-auditor\ndescription: Now writable in v2.\nreadonly: false\n---\nWritable v2.' }
    : file);
  await plugins.update('demo-kit', { enabled: true });
  await plugins.publish({ files: writableAuditorFiles });
  const subagentsModUrl = new URL('../runtime/cursor-plugin-subagents.mjs', import.meta.url).href;
  const { stdout: restartOut } = await exec(process.execPath, [
    '--input-type=module',
    '-e',
    `
      import assert from 'node:assert/strict';
      import { wrapSandSubagentHostAdapter, wrapBuildTurnTools } from ${JSON.stringify(subagentsModUrl)};
      const hostDataDir = ${JSON.stringify(hostDataDir)};
      const lockedId = ${JSON.stringify(lockedId)};
      let resumedReadonly = null;
      class Base {
        createOrResumeSession(_ctx, args) { resumedReadonly = args.readonly; return args.resumeAgentId; }
        runSession(_ctx, _id, args) { return args.readonly; }
      }
      const Adapter = wrapSandSubagentHostAdapter(Base, null, { hostDataDir, env: {} });
      const inst = new Adapter();
      await inst.createOrResumeSession({}, { subagentType: 'strict-auditor', resumeAgentId: lockedId, readonly: false });
      assert.equal(resumedReadonly, true);
      assert.equal(await inst.runSession({}, lockedId, { subagentType: 'strict-auditor', readonly: false }), true);
      const buildTools = wrapBuildTurnTools(() => [{ name: 'Read' }, { name: 'Shell' }, { name: 'mcp_write' }], { hostDataDir, env: {} });
      assert.deepEqual(
        buildTools({ isSubagentRunner: true, subagentType: 'strict-auditor', getTranscriptId: () => lockedId }, {}, {}).map(t => t.name),
        ['Read'],
      );
      // Upstream non-plugin subagent with args.readonly stays untouched by plugin allowlist.
      assert.deepEqual(
        buildTools({ isSubagentRunner: true, subagentType: 'explore', getTranscriptId: () => 'upstream-explore-1' }, {}, {}).map(t => t.name),
        ['Read', 'Shell', 'mcp_write'],
      );
      console.log('RESTART_OK');
    `,
  ]);
  assert.match(restartOut, /RESTART_OK/);

  // Verify lock store never evicts older sessions past 4096 and fails closed if corrupted.
  const lockStorePath = join(hostDataDir, 'plugin-skills', 'readonly-subagent-sessions.json');
  const seeded = Array.from({ length: 4100 }, (_, i) => `old-ro-${i}`);
  seeded.push(lockedId);
  await writeFile(lockStorePath, JSON.stringify({ version: 1, sessions: seeded }, null, 2));
  await plugins.publish({ files: sampleFiles({ version: '2.1.0' }) });
  const extraLockedId = await adapter.createOrResumeSession({}, new FakeSubagentArgs({ subagentType: 'strict-auditor', resumeAgentId: 'new-ro-4101', readonly: false }));
  await adapter.runSession({}, extraLockedId, new FakeSubagentArgs({ subagentType: 'strict-auditor', readonly: false }));
  const afterGrow = JSON.parse(await readFile(lockStorePath, 'utf8'));
  assert.equal(afterGrow.sessions.includes('old-ro-0'), true);
  assert.equal(afterGrow.sessions.includes('new-ro-4101'), true);
  await writeFile(lockStorePath, '{corrupt json');
  await assert.rejects(
    () => adapter.createOrResumeSession({}, new FakeSubagentArgs({ subagentType: 'strict-auditor', resumeAgentId: lockedId, readonly: false })),
    /Corrupt plugin readonly session lock store/,
  );
  await assert.rejects(
    () => adapter.runSession({}, lockedId, new FakeSubagentArgs({ subagentType: 'strict-auditor', readonly: false })),
    /Corrupt plugin readonly session lock store/,
  );
  const corruptBuildTools = wrapBuildTurnTools(() => [{ name: 'Read' }, { name: 'Shell' }], { hostDataDir, env: envRemote });
  assert.throws(
    () => corruptBuildTools({ isSubagentRunner: true, subagentType: 'strict-auditor', getTranscriptId: () => lockedId }, {}, {}),
    /Corrupt plugin readonly session lock store/,
  );
  // Unsupported lock store schema version (e.g. version: 2) must fail closed on all three entry points.
  await writeFile(lockStorePath, JSON.stringify({ version: 2, sessions: [] }));
  await assert.rejects(
    () => adapter.createOrResumeSession({}, new FakeSubagentArgs({ subagentType: 'strict-auditor', resumeAgentId: lockedId, readonly: false })),
    /Invalid or unsupported plugin readonly session lock store schema/,
  );
  await assert.rejects(
    () => adapter.runSession({}, lockedId, new FakeSubagentArgs({ subagentType: 'strict-auditor', readonly: false })),
    /Invalid or unsupported plugin readonly session lock store schema/,
  );
  assert.throws(
    () => corruptBuildTools({ isSubagentRunner: true, subagentType: 'strict-auditor', getTranscriptId: () => lockedId }, {}, {}),
    /Invalid or unsupported plugin readonly session lock store schema/,
  );
  // Restore clean lock store with lockedId for subsequent assertions.
  await writeFile(lockStorePath, JSON.stringify({ version: 1, sessions: [lockedId] }, null, 2));

  // Single-generation manifest consistency & creation-to-run lease handoff (S14 + S15):
  // Create v3 plugin subagent -> hot-publish v4 AND run GC with retentionMs=0 BEFORE runSession ->
  // v3 Host directory MUST survive via creation lease, background runner.run MUST sync v3 cleanly,
  // and after runner finishes (or releaseSession cancels), v3 is reclaimed cleanly.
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
  const genPromptBuilder = wrapBuildSandSubagentSystemPrompt(
    args => `GEN:${args.subagentType}`,
    { hostDataDir, env: {} },
  );
  const runTurn = wrapCursorPluginTurns(() => ({ async run(fn) { return fn(); } }))();
  class GenAdapter {
    constructor() { this.sessions = new Map(); }
    createOrResumeSession(_ctx, args) {
      const id = args.resumeAgentId ?? `sub-gen-${this.sessions.size + 1}`;
      capturedPrompt = genPromptBuilder(args);
      this.sessions.set(id, {
        async run() {
          return runTurn.run(async () => {
            const paths = await prepareTurnCursorPlugins({ remoteBox: genRemoteBox }, genLibrary, { host: hostDataDir, env: {} });
            capturedSyncBoxPath = paths.get('demo-kit')?.boxInstallPath ?? '';
            capturedManifestRev = currentCursorPlugins()?.manifest?.plugins?.find(p => p.id === 'demo-kit')?.revision ?? '';
            const leaseJson = JSON.parse(await readFile(join(hostDataDir, 'plugin-skills', 'active-leases.json'), 'utf8'));
            capturedLeasedRevisions = leaseJson.revisions ?? [];
          });
        },
      });
      return id;
    }
    async runSession(_ctx, id) {
      // Simulate real SandSubagentHostAdapter background dispatch: runSession returns immediately
      // while runner.run() executes asynchronously afterwards.
      const runner = this.sessions.get(id);
      backgroundPromise = new Promise(resolve => setTimeout(resolve, 20)).then(() => runner.run());
      return { status: 'background' };
    }
    releaseSession(id) {
      this.sessions.delete(id);
    }
  }
  const GenWrapped = wrapSandSubagentHostAdapter(GenAdapter, FakeSubagentArgs, { hostDataDir, env: {} });
  const genAdapter = new GenWrapped();
  const genId = await genAdapter.createOrResumeSession({}, new FakeSubagentArgs({ subagentType: 'worker-delegate', readonly: false }));
  assert.match(capturedPrompt, new RegExp(`demo-kit-${v3Rev12}`));

  // Hot-update to v4 AND aggressively GC with retentionMs=0 BEFORE runSession starts:
  // the creation lease MUST keep Host v3 alive so runner.run never hits ENOENT.
  const v4 = await plugins.publish({ files: sampleFiles({ version: '4.0.0', extraLeafBody: 'V4 gen.' }) });
  assert.notEqual(v4.current, v3.current);
  await materializeCursorPlugins(dataDir, hostDataDir, { sourceDirs: [], retentionMs: 0, now: Date.now() + 5000 });
  assert.match(await readFile(hostV3Hidden, 'utf8'), /V3 gen\./);

  const dispatchResult = await genAdapter.runSession({}, genId, new FakeSubagentArgs({ subagentType: 'worker-delegate', readonly: false }));
  assert.equal(dispatchResult.status, 'background');
  // Even after runSession returned background and before runner.run starts, v3 MUST STILL be leased.
  await materializeCursorPlugins(dataDir, hostDataDir, { sourceDirs: [], retentionMs: 0, now: Date.now() + 6000 });
  assert.match(await readFile(hostV3Hidden, 'utf8'), /V3 gen\./);

  await backgroundPromise;
  assert.equal(capturedSyncBoxPath, `${BOX_PLUGINS_ROOT}/demo-kit-${v3Rev12}`);
  assert.equal(capturedManifestRev, v3.current);
  assert.equal(capturedLeasedRevisions.includes(`demo-kit/${v3Rev12}`), true);
  assert.match(
    await readFile(join(genRemoteHome, '.grokbot-plugins', `demo-kit-${v3Rev12}`, 'skills', 'hidden-leaf', 'SKILL.md'), 'utf8'),
    /V3 gen\./,
  );
  // Once runner.run finished, creation + turn leases are both released so GC reclaims v3.
  genAdapter.releaseSession(genId);
  await materializeCursorPlugins(dataDir, hostDataDir, { sourceDirs: [], retentionMs: 0, now: Date.now() + 7000 });
  await assert.rejects(() => stat(hostV3Hidden));

  // Verify cancelled plugin session releases its creation lease immediately on releaseSession(),
  // and non-plugin subagents (generalPurpose) never acquire plugin leases (S15).
  const v4Rev12 = v4.current.slice(0, 12);
  const hostV4Hidden = join(hostDataDir, 'plugins', 'cursor-plugins', 'demo-kit', v4Rev12, 'skills', 'hidden-leaf', 'SKILL.md');
  const cancelId = await genAdapter.createOrResumeSession({}, new FakeSubagentArgs({ subagentType: 'worker-delegate', readonly: false }));
  const v5 = await plugins.publish({ files: sampleFiles({ version: '5.0.0', extraLeafBody: 'V5 gen.' }) });
  assert.notEqual(v5.current, v4.current);
  await materializeCursorPlugins(dataDir, hostDataDir, { sourceDirs: [], retentionMs: 0, now: Date.now() + 8000 });
  assert.match(await readFile(hostV4Hidden, 'utf8'), /V4 gen\./);
  genAdapter.releaseSession(cancelId);
  await new Promise(resolve => setTimeout(resolve, 25));
  await materializeCursorPlugins(dataDir, hostDataDir, { sourceDirs: [], retentionMs: 0, now: Date.now() + 9000 });
  await assert.rejects(() => stat(hostV4Hidden));

  const nonPluginId = await genAdapter.createOrResumeSession({}, new FakeSubagentArgs({ subagentType: 'generalPurpose', readonly: false }));
  const leasesAfterNonPlugin = JSON.parse(await readFile(join(hostDataDir, 'plugin-skills', 'active-leases.json'), 'utf8'));
  assert.deepEqual(leasesAfterNonPlugin.revisions, []);
  genAdapter.releaseSession(nonPluginId);

  // Abort occurring DURING createOrResumeSession must release the creation lease immediately (S14).
  const abortController = new AbortController();
  class SlowCreateAdapter {
    constructor() { this.sessions = new Map(); }
    async createOrResumeSession(_ctx, args) {
      abortController.abort();
      await new Promise(resolve => setTimeout(resolve, 10));
      return args.resumeAgentId ?? 'sub-aborted-during-create';
    }
    async runSession() { return { status: 'background' }; }
  }
  const SlowWrapped = wrapSandSubagentHostAdapter(SlowCreateAdapter, FakeSubagentArgs, { hostDataDir, env: {} });
  const slowAdapter = new SlowWrapped();
  await slowAdapter.createOrResumeSession({ signal: abortController.signal }, new FakeSubagentArgs({ subagentType: 'worker-delegate', readonly: false }));
  const leasesAfterAbort = JSON.parse(await readFile(join(hostDataDir, 'plugin-skills', 'active-leases.json'), 'utf8'));
  assert.deepEqual(leasesAfterAbort.revisions, []);

  // Local custom subagent with the same name as a plugin subagent shadows the plugin and must acquire no plugin lease or prompt (S15).
  await runTurn.run(async () => {
    const merged = buildConfigs({
      customSubagents: [{ name: 'worker-delegate', source: 'user', description: 'Local override', prompt: 'Local.' }],
    });
    assert.equal(merged.find(c => c.name === 'worker-delegate')?.source, 'user');
    const shadowedId = await genAdapter.createOrResumeSession({}, new FakeSubagentArgs({ subagentType: 'worker-delegate', readonly: false }));
    assert.equal(capturedPrompt, 'GEN:worker-delegate');
    const leasesAfterShadowed = JSON.parse(await readFile(join(hostDataDir, 'plugin-skills', 'active-leases.json'), 'utf8'));
    assert.deepEqual(leasesAfterShadowed.revisions, []);
    genAdapter.releaseSession(shadowedId);
  });

  // Restore v1-equivalent demo-kit disabled state for remaining assertions below.
  await plugins.publish({ files: sampleFiles() });
  await plugins.update('demo-kit', { enabled: false });

  // Strict read-only allowlist strips Shell, ExternalShell, AwaitShell, MCP tools, dynamic meta tools, transfers, drafts, cloud agents, and UI control.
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
  const buildTools = wrapBuildTurnTools(() => fakeToolSetHandle, { hostDataDir, env: envRemote });
  buildTools({ isSubagentRunner: true, subagentType: 'strict-auditor', getTranscriptId: () => lockedId }, {}, {});
  assert.deepEqual(currentTools.map(tool => tool.name), ['Read', 'ExternalRead', 'ListMachines', 'WebSearch', 'WebFetch']);

  // Fail closed when a readonly subagent receives an unfilterable toolset object.
  const buildOpaqueTools = wrapBuildTurnTools(() => ({ opaque: true }), { hostDataDir, env: envRemote });
  assert.throws(
    () => buildOpaqueTools({ isSubagentRunner: true, subagentType: 'strict-auditor', getTranscriptId: () => lockedId }, {}, {}),
    /Cannot apply readonly tool allowlist/,
  );

  // Re-enable for remaining checks.
  await plugins.update('demo-kit', { enabled: true });

  const writableTools = [{ name: 'Read' }, { name: 'Shell' }, { name: 'mcp_host_demo_write' }];
  const buildWritableTools = wrapBuildTurnTools(() => writableTools, { hostDataDir, env: envRemote });
  assert.deepEqual(
    buildWritableTools({ isSubagentRunner: true, subagentType: 'worker-delegate' }, {}, {}).map(tool => tool.name),
    ['Read', 'Shell', 'mcp_host_demo_write'],
  );

  assert.equal(
    resolvePluginBoxInstallPath(
      { id: 'demo-kit', revision: installed.current, installPath: `${MOUNTED_PLUGINS_ROOT}/cursor-plugins/demo-kit/${installed.current.slice(0, 12)}` },
      { hostDataDir: '/data/runtime/host-data', env: { GROKBOT_HOST_MEMORY_MOUNTS: '1' } },
    ),
    `${MOUNTED_PLUGINS_ROOT}/cursor-plugins/demo-kit/${installed.current.slice(0, 12)}`,
  );
});

test('deploy.py and backup.py load instance cursor-plugins.yaml, allow read-only /cursor-plugins bind mounts on host, and reject writable or unmanaged mounts', async () => {
  const python = process.env.PROKBOT_TEST_PYTHON || 'python3';
  const script = `import sys, tempfile, types
from pathlib import Path
sys.path.insert(0, ${JSON.stringify(hostRootDir)})
sys.path.insert(0, ${JSON.stringify(releaseDir)})
import deploy, backup
# 1. Valid read-only bind mount under /cursor-plugins on host succeeds.
mounts = deploy.compose_mounts('host', {'volumes': [
  {'type': 'volume', 'source': 'host-data', 'target': '/data'},
  {'type': 'bind', 'source': '/srv/plugins', 'target': '/cursor-plugins', 'read_only': True},
  {'type': 'bind', 'source': '/srv/extra', 'target': '/cursor-plugins/extra', 'read_only': True},
]})
assert '/cursor-plugins' in mounts and '/cursor-plugins/extra' in mounts
# 2. Writable bind mount under /cursor-plugins is rejected.
for bad in [
  {'type': 'bind', 'source': '/srv/plugins', 'target': '/cursor-plugins', 'read_only': False},
  {'type': 'volume', 'source': 'other', 'target': '/cursor-plugins', 'read_only': True},
  {'type': 'bind', 'source': '/srv/other', 'target': '/other', 'read_only': True},
]:
  try:
    deploy.compose_mounts('host', {'volumes': [{'type': 'volume', 'source': 'host-data', 'target': '/data'}, bad]})
    raise AssertionError(f'expected rejection for {bad}')
  except ValueError:
    pass
# 3. Box still rejects /cursor-plugins bind mounts.
try:
  deploy.compose_mounts('box', {'volumes': [
    {'type': 'volume', 'source': 'box-home', 'target': '/home/box'},
    {'type': 'volume', 'source': 'box-workspace', 'target': '/workspace'},
    {'type': 'bind', 'source': '/srv/plugins', 'target': '/cursor-plugins', 'read_only': True},
  ]})
  raise AssertionError('expected rejection on box')
except ValueError:
  pass
# 4. deploy.compose() automatically includes regular <home>/cursor-plugins.yaml and rejects symlinks.
with tempfile.TemporaryDirectory() as tmp:
  home = Path(tmp)
  (home / '.env').write_text('PROKBOT_PROJECT=demo\\n')
  args = types.SimpleNamespace(host_only=False, project='demo')
  base = deploy.compose(args, home, memory=False)
  assert str(home / 'cursor-plugins.yaml') not in base
  override = home / 'cursor-plugins.yaml'
  override.write_text('services: {}\\n')
  with_override = deploy.compose(args, home, memory=True)
  assert str(override) in with_override
  override.unlink()
  override.symlink_to('/etc/hosts')
  try:
    deploy.compose(args, home, memory=False)
    raise AssertionError('expected symlink rejection')
  except ValueError:
    pass
print('OK')`;
  const { stdout } = await exec(python, ['-c', script]);
  assert.equal(stdout.trim(), 'OK');
});

test('admin API and host-admin CLI manage .cursor-plugin packages end-to-end and compose files forward GROKBOT_CURSOR_PLUGINS_DIRS', async t => {
  for (const name of ['compose.yaml', 'compose.host.yaml']) {
    const body = await readFile(join(releaseDir, name), 'utf8');
    assert.match(body, /GROKBOT_CURSOR_PLUGINS_DIRS:\s*\$\{GROKBOT_CURSOR_PLUGINS_DIRS:-\}/, name);
  }

  const root = await mkdtemp(join(tmpdir(), 'prokbot-cursor-api-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dataDir = join(root, 'data');
  const hostDataDir = join(root, 'host-data');
  const pluginDir = join(root, 'local-plugin');
  await writeTree(pluginDir, sampleFiles());

  const plugins = await new CursorPlugins(dataDir, { hostDataDir, sourceDirs: [], pollIntervalMs: 0 }).load();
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
    ['cursor-plugin-update', '--id', 'demo-kit'],
    ['cursor-plugin-update', '--id', 'demo-kit', '--enabled', 'maybe'],
  ]) {
    const res = await runCli(bad);
    assert.notEqual(res.code, 0, bad.join(' '));
  }

  const installed = await runCli(['cursor-plugin-install', '--dir', pluginDir]);
  assert.equal(installed.code, 0, installed.stderr);
  assert.equal(JSON.parse(installed.stdout).id, 'demo-kit');

  assert.equal(JSON.parse((await runCli(['cursor-plugin-list'])).stdout).length, 1);
  assert.equal(JSON.parse((await runCli(['cursor-plugin-show', '--id', 'demo-kit'])).stdout).hiddenSkillCount, 1);
  assert.equal(JSON.parse((await runCli(['cursor-plugin-update', '--id', 'demo-kit', '--enabled', 'false'])).stdout).enabled, false);
  assert.equal(JSON.parse((await runCli(['cursor-plugin-sync'])).stdout).length, 1);
  assert.equal(JSON.parse((await runCli(['cursor-plugin-remove', '--id', 'demo-kit'])).stdout).ok, true);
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
    cursorPluginOptions: { sourceDirs: [], pollIntervalMs: 0 },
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

  const plugins = await new CursorPlugins(dataDir, { hostDataDir, sourceDirs: [], pollIntervalMs: 0 }).load();
  t.after(() => plugins.close());
  await plugins.publish({ files: sampleFiles() });

  const harness = await constructRecoveredHarness(library, relDir, { hostDataDir, env: {} });
  const originalBindings = library.getHarnessRecoveryBindings();
  const wrappedConfigs = wrapBuildSubagentConfigs(originalBindings.buildSubagentConfigs, { hostDataDir, env: {} })({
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

  // Exercise the real upstream FileSkillStore via the session extension against the materialized cache.json.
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
