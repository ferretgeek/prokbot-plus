import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { httpClient, readJson, setTestEnv, startAdminHost, tempDir, textFile } from './fixtures.mjs';
import {
  currentProcessIdentity, CursorPlugins, materializeCursorPlugins, normalizeSubagentKey,
  parseFrontmatter, PERMISSION_MODE_DEFAULT, PERMISSION_MODE_READONLY,
  readCursorPluginDirectory, resolveCursorPluginStateDir, validateCursorPluginPackage,
  withCursorPluginLeaseLock,
} from '../server/cursor-plugins.mjs';
import { cursorPluginNumericId, numericId } from '../server/connectors-store.mjs';
import {
  acquireHostLeases, BOX_PLUGINS_ROOT, currentCursorPlugins, MOUNTED_PLUGINS_ROOT,
  pluginsMountedOnBox, prepareTurnCursorPlugins, resolvePluginBoxInstallPath,
  syncCursorPluginFiles, wrapCursorPluginTurns,
} from '../runtime/cursor-plugin-files.mjs';
import {
  findPluginSubagent, loadPluginSubagents, wrapBuildSandSubagentSystemPrompt,
  wrapBuildSubagentConfigs, wrapBuildTurnTools, wrapSandSubagentHostAdapter,
} from '../runtime/cursor-plugin-subagents.mjs';
import { withSkillDependencies } from '../runtime/host-skills.mjs';
import { constructRecoveredHarness } from '../runtime/recovered-harness.mjs';

const exec = promisify(execFile);
const hasServerDeps = existsSync(fileURLToPath(new URL('../server/node_modules/', import.meta.url)));
const chmod = (...args) => exec('chmod', args);
const runTurnShell = () => wrapCursorPluginTurns(() => ({ run: async fn => fn() }))();

async function pluginDirs(t, prefix, sealed = false) {
  const unseal = sealed ? r => chmod('-R', 'u+w', r).catch(() => {}) : undefined;
  const root = await tempDir(t, `prokbot-cursor-${prefix}-`, unseal);
  const [dataDir, hostDataDir] = [join(root, 'data'), join(root, 'host-data')];
  const loadPlugins = async () => {
    const p = await new CursorPlugins(dataDir, { hostDataDir }).load();
    t.after(() => p.close());
    return p;
  };
  return { root, dataDir, hostDataDir, stateDir: resolveCursorPluginStateDir({ dataDir, hostDataDir }), loadPlugins };
}

const sampleFiles = ({ name = 'demo-kit', version = '1.0.0', leaf = 'Use concise rules.' } = {}) => [
  textFile('.cursor-plugin/plugin.json', JSON.stringify({
    name, displayName: 'Demo Kit', version, description: 'Test', skills: './skills/', agents: './agents/',
  })),
  textFile('skills/entry-flow/SKILL.md', '---\nname: entry-flow\ndescription: Primary.\n---\n# Entry'),
  textFile('skills/hidden-leaf/SKILL.md', `---\nname: hidden-leaf\ndescription: H\ndisable-model-invocation: true\n---\n${leaf}`),
  textFile('agents/worker-delegate.md', '---\nname: worker-delegate\ndescription: D\nis_background: true\nmodel: fast\n---\n# W'),
  textFile('agents/strict-auditor.md', '---\nname: strict-auditor\ndescription: A\nreadonly: true # 审查\ntools: Read\n---\n# A'),
];

async function writeLock(dir, token, processInstanceId, age = 60_000) {
  const id = processInstanceId ? { pid: process.pid, processInstanceId } : currentProcessIdentity();
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await writeFile(join(dir, 'owner.json'), JSON.stringify({ ...id, token, acquiredAt: Date.now() - age }));
}

function localBox(home, { commands, uploaded } = {}) {
  const execute = async (_c, { command }) => {
    commands?.push(command);
    const cmd = command.replaceAll(BOX_PLUGINS_ROOT, join(home, '.grokbot-plugins'));
    const value = await exec('sh', ['-c', cmd], { cwd: home })
      .then(({ stdout }) => ({ exitCode: 0, stdout }), e => ({ exitCode: e.code ?? 1, stdout: e.stdout ?? '' }));
    return { result: { case: 'success', value } };
  };
  const remoteAccessor = { get: () => ({ execute }) };
  return {
    ensureReady: async () => ({ remoteAccessor }), mcpResourceAccessor: async () => remoteAccessor,
    async uploadFile(_c, _id, destPath, bytes) {
      uploaded?.push(destPath);
      const dest = join(home, destPath.slice('/home/box/'.length));
      await mkdir(dirname(dest), { recursive: true });
      await writeFile(dest, bytes);
    },
  };
}

test('YAML frontmatter, permission validation, reserved subagents, agents=".", symlinks', async t => {
  const p = parseFrontmatter(
    '---\nname: "quoted"\ndescription: >\n  Line 1\n  line 2\n'
    + 'disable-model-invocation: true # ok\nreadonly: true # 审查\ntools: [Read, WebSearch]\n---\nBody.',
  );
  assert.deepEqual(
    [p.data.name, p.data.description, p.data['disable-model-invocation'], p.data.readonly, p.data.tools, p.body],
    ['quoted', 'Line 1 line 2\n', true, true, ['Read', 'WebSearch'], 'Body.'],
  );
  const uni = parseFrontmatter('---\nname: h\ndescription: "a\u2028---"\ndisable-model-invocation: true\n---\nBody.');
  assert.deepEqual([uni.data['disable-model-invocation'], uni.body], [true, 'Body.']);
  const pkg = validateCursorPluginPackage({ files: sampleFiles() });
  assert.deepEqual([
    pkg.id, pkg.skills.map(s => [s.name, s.disableModelInvocation]),
    validateCursorPluginPackage({ files: sampleFiles({ name: '3d-tools' }) }).id,
  ], ['demo-kit', [['entry-flow', false], ['hidden-leaf', true]], '3d-tools']);
  const dotPkg = validateCursorPluginPackage({
    files: [
      textFile('.cursor-plugin/plugin.json', '{"name":"dot-kit","version":"1.0.0","skills":"./skills/","agents":"."}'),
      textFile('README.md', '# Dot'), textFile('skills/s/SKILL.md', '---\nname: s\ndescription: S\n---\nB'),
      textFile('skills/s/references/guide.md', '---\nname: guide\ndescription: Ref\n---\nNot agent'),
      textFile('agents/real-agent.md', '---\nname: real-agent\ndescription: Real\n---\nWork'),
    ],
  });
  assert.deepEqual(dotPkg.agents.map(a => a.name), ['real-agent']);
  const [worker, auditor] = ['worker-delegate', 'strict-auditor'].map(n => pkg.agents.find(a => a.name === n));
  assert.deepEqual([worker.isBackground, worker.readonly, worker.permissionMode], [true, false, PERMISSION_MODE_DEFAULT]);
  assert.deepEqual([auditor.readonly, auditor.permissionMode], [true, PERMISSION_MODE_READONLY]);
  const withReplaced = (path, content) => sampleFiles().map(f => (f.path === path ? { ...f, content } : f));
  const [ap, lp] = ['agents/strict-auditor.md', 'skills/hidden-leaf/SKILL.md'];
  const dup = [
    ...sampleFiles(),
    textFile('agents/strict-auditor-agent.md', '---\nname: strict-auditor-agent\ndescription: d\n---\nD'),
  ];
  for (const [files, err] of [
    [withReplaced(ap, '---\nname: b\nreadonly: "true"\n---\nB'), /Invalid|Unsupported|Conflicting/],
    [withReplaced(ap, '---\nname: b\npermissionMode: admin\n---\nB'), /Invalid|Unsupported|Conflicting/],
    [withReplaced(ap, '---\nname: b\npermissionMode: readonly\nreadonly: false\n---\nB'), /Invalid|Unsupported|Conflicting/],
    [withReplaced(ap, '---\nname: b\nreadonly: true\n\nNo fence.'), /Unterminated YAML frontmatter/],
    [withReplaced(lp, '---\nname: h\ndisable-model-invocation: true\n...\nB'), /Unterminated YAML frontmatter/],
    [withReplaced(lp, '---\nname: h\n---key: val\ndisable-model-invocation: true\n---\nB'), /Ambiguous frontmatter/],
    [dup, /Duplicate plugin subagent name/],
    [sampleFiles().filter(f => f.path !== '.cursor-plugin/plugin.json'), /Missing/],
    [[textFile('.cursor-plugin/plugin.json', '{"name":"empty","version":"1.0.0"}')], /at least one/],
    ...['general-purpose-agent', 'executor', 'executor-agent', 'coordinator-agent', 'worker-agent'].map(name => [
      withReplaced('agents/worker-delegate.md', `---\nname: ${name}\ndescription: b\n---\nB`), /conflicts with built-in subagent/,
    ]),
  ]) assert.throws(() => validateCursorPluginPackage({ files }), err);
  for (const [a, b] of [
    ['auditor-agent', 'auditor'], ['general-purpose-agent', 'generalPurpose'], ['media-review', 'videoReview'],
  ]) assert.equal(normalizeSubagentKey(a), normalizeSubagentKey(b));
  const dir = await tempDir(t, 'prokbot-cursor-dir-');
  for (const f of [...sampleFiles(), textFile('.git/HEAD', 'ref\n'), textFile('node_modules/x/i.js', '')]) {
    await mkdir(dirname(join(dir, f.path)), { recursive: true });
    await writeFile(join(dir, f.path), f.content);
  }
  const loaded = await readCursorPluginDirectory(dir);
  assert.equal(loaded.files.some(f => f.path.startsWith('.git/') || f.path.startsWith('node_modules/')), false);
  await symlink('/etc/hosts', join(dir, 'skills', 'escape-link'));
  await assert.rejects(() => readCursorPluginDirectory(dir), /symbolic links/);
});

test('materializeCursorPlugins isolates plugin-skills/, caps versions, recovers locks', async t => {
  const { root, dataDir, hostDataDir, stateDir, loadPlugins } = await pluginDirs(t, 'mat');
  await mkdir(dataDir, { recursive: true });
  const lockDir = join(stateDir, '.leases.lock');
  await writeLock(lockDir, 'crashed-token', 'previous-container-boot');
  const cacheJson = () => readJson(hostDataDir, 'plugin-skills', 'cache.json');
  const plugins = await loadPlugins();
  const v1 = await plugins.publish({ files: sampleFiles({ version: '1.0.0', leaf: 'V1 rule.' }) });
  assert.deepEqual(
    [v1.visibleSkillCount, v1.hiddenSkillCount, await readdir(join(hostDataDir, 'plugin-skills'))], [1, 1, ['cache.json']],
  );
  const [entryRec, hiddenRec] = (c => ['entry-flow', 'hidden-leaf'].map(
    n => c.skills.find(s => s.pluginId === 'demo-kit' && s.name === n),
  ))(await cacheJson());
  assert.equal(resolve(dirname(entryRec.filePath), '../hidden-leaf/SKILL.md'), hiddenRec.filePath);
  assert.match(await readFile(hiddenRec.filePath, 'utf8'), /V1 rule\./);
  assert.equal((await stat(entryRec.filePath)).mode & 0o777, 0o444);
  const v2 = await plugins.publish({ files: sampleFiles({ version: '2.0.0', leaf: 'V2 rule.' }) });
  assert.match(await readFile(entryRec.filePath, 'utf8'), /Entry/);
  const v3 = await plugins.publish({ files: sampleFiles({ version: '3.0.0', leaf: 'V3 rule.' }) });
  const stored = (await readJson(dataDir, 'cursor-plugins.json')).plugins.find(p => p.id === 'demo-kit');
  assert.deepEqual(stored.versions.map(v => v.id).sort(), [v2.current, v3.current].sort());
  const setLeases = revisions =>
    writeFile(join(stateDir, 'active-leases.json'), JSON.stringify({ ...currentProcessIdentity(), revisions }));
  await setLeases([`demo-kit/${v1.current.slice(0, 12)}`]);
  await materializeCursorPlugins(dataDir, hostDataDir, { retentionMs: 1000, now: Date.now() + 5000 });
  assert.match(await readFile(entryRec.filePath, 'utf8'), /Entry/);
  await setLeases([]);
  await materializeCursorPlugins(dataDir, hostDataDir, { retentionMs: 1000, now: Date.now() + 10000 });
  await assert.rejects(() => stat(entryRec.filePath));
  const rolledBack = await plugins.update('demo-kit', { restore: 'previous' });
  assert.deepEqual([rolledBack.current, rolledBack.installed], [v2.current, true]);
  await plugins.update('demo-kit', { enabled: false });
  assert.deepEqual([
    (await cacheJson()).skills.some(s => s.pluginId === 'demo-kit'), await readdir(join(hostDataDir, 'plugin-skills')),
  ], [false, ['cache.json']]);
  await writeLock(lockDir, 'live-holder');
  await assert.rejects(() => withCursorPluginLeaseLock(stateDir, async () => {}, { timeoutMs: 80 }), /Timed out/);
  await rm(lockDir, { recursive: true, force: true });
  await writeLock(lockDir, 'stale-race', 'dead-boot-2');
  let [active, maxConc] = [0, 0];
  await Promise.all([1, 2, 3].map(() => withCursorPluginLeaseLock(stateDir, async () => {
    maxConc = Math.max(maxConc, ++active); await new Promise(r => setTimeout(r, 20)); active--;
  })));
  assert.equal(maxConc, 1);
  const [brokenHost, warnings] = [join(root, 'broken-host'), []];
  await writeFile(brokenHost, 'not-a-dir');
  const res = await new CursorPlugins(join(root, 'data2'), { hostDataDir: brokenHost, log: m => warnings.push(m) }).load();
  t.after(() => res.close());
  assert.equal(warnings.some(m => m.includes('initial materialization failed')), true);
});

test('Box sync caches revisions, repairs tampers, degrades gracefully, and honors O_NOFOLLOW', async t => {
  const { root, dataDir, hostDataDir, stateDir, loadPlugins } = await pluginDirs(t, 'box', true);
  const remoteHome = join(root, 'remote-box-home');
  await Promise.all([mkdir(dataDir, { recursive: true }), mkdir(remoteHome, { recursive: true })]);
  assert.deepEqual([
    pluginsMountedOnBox(MOUNTED_PLUGINS_ROOT, { GROKBOT_HOST_MEMORY_MOUNTS: '1' }),
    pluginsMountedOnBox(MOUNTED_PLUGINS_ROOT, { GROKBOT_HOST_MEMORY_MOUNTS: '1', GROKBOT_EXECUTION_URL: 'https://r.invalid' }),
  ], [true, false]);
  const plugins = await loadPlugins();
  const v1 = await plugins.publish({ files: sampleFiles({ name: '3d-tools', version: '1.0.0', leaf: 'V1 leaf.' }) });
  const [uploaded, commands] = [[], []];
  const makeBox = () => localBox(remoteHome, { commands, uploaded });
  const remoteBox = makeBox();
  const boxLib = {
    createContext: () => ({ withCancel: () => [{}, () => {}] }),
    getComputerRecoveryBindings: () => ({ shellExecutorResource: Symbol('s'), buildHostShellArgs: a => a }),
  };
  const [options, ready, turn1Done, runShell] = [
    { host: hostDataDir, dataDir, env: {} }, Promise.withResolvers(), Promise.withResolvers(), runTurnShell(),
  ];
  const prepare = () => prepareTurnCursorPlugins({ remoteBox }, boxLib, options);
  const v1Prefix = `3d-tools-${v1.current.slice(0, 12)}`;
  const syncedV1 = join(remoteHome, '.grokbot-plugins', v1Prefix);
  const [leafDir, leafFile] = [join(syncedV1, 'skills', 'hidden-leaf'), join(syncedV1, 'skills', 'hidden-leaf', 'SKILL.md')];
  const turn1 = runShell.run(async () => {
    await prepare();
    ready.resolve();
    assert.deepEqual([(await stat(leafDir)).mode & 0o777, (await stat(leafFile)).mode & 0o777], [0o555, 0o444]);
    assert.match(await readFile(leafFile, 'utf8'), /V1 leaf\./);
    await turn1Done.promise;
    assert.equal((await prepare()).get('3d-tools').boxInstallPath, `${BOX_PLUGINS_ROOT}/${v1Prefix}`);
  });
  await ready.promise;
  const [cmds0, ups0] = [commands.length, uploaded.length];
  await runShell.run(async () =>
    assert.equal((await prepare()).get('3d-tools').boxInstallPath, `${BOX_PLUGINS_ROOT}/${v1Prefix}`));
  assert.deepEqual([commands.length, uploaded.length], [cmds0 + 1, ups0]);
  await chmod('u+w', leafDir, leafFile);
  await writeFile(leafFile, 'TAMPERED\n');
  await Promise.all([chmod('444', leafFile), chmod('555', leafDir)]);
  await runShell.run(prepare);
  assert.match(await readFile(leafFile, 'utf8'), /V1 leaf\./);
  assert.equal((await stat(leafFile)).mode & 0o777, 0o444);
  const v2 = await plugins.publish({ files: sampleFiles({ name: '3d-tools', version: '2.0.0', leaf: 'V2 leaf.' }) });
  const v2Prefix = `3d-tools-${v2.current.slice(0, 12)}`;
  await runShell.run(async () => {
    const t2 = await prepare();
    assert.equal(t2.get('3d-tools').boxInstallPath, `${BOX_PLUGINS_ROOT}/${v2Prefix}`);
    assert.match(await readFile(leafFile, 'utf8'), /V1 leaf\./);
    const e = {
      id: 'plugin-3d-tools-entry-flow', source: 'plugin', pluginId: '3d-tools',
      filePath: join(t2.get('3d-tools').hostInstallPath, 'skills', 'entry-flow', 'SKILL.md'),
    };
    const deps = { data: dataDir, host: hostDataDir };
    const wrapped = withSkillDependencies({ list: () => [{ ...e }], get: () => ({ ...e }) }, deps);
    assert.equal(wrapped.list()[0].filePath, `${BOX_PLUGINS_ROOT}/${v2Prefix}/skills/entry-flow/SKILL.md`);
  });
  turn1Done.resolve();
  await turn1;
  await materializeCursorPlugins(dataDir, hostDataDir, { retentionMs: 0, now: Date.now() + 2000 });
  await runShell.run(prepare);
  await assert.rejects(() => stat(syncedV1));
  await assert.rejects(
    () => acquireHostLeases(hostDataDir, [`3d-tools/${v1.current.slice(0, 12)}`], { stateDir }), /ENOENT|unavailable/,
  );
  const [degWarn, badBox] = [[], { async ensureReady() { throw new Error('box unreachable'); } }];
  await runShell.run(async () => {
    const paths = await prepareTurnCursorPlugins({ remoteBox: badBox }, boxLib, { ...options, log: m => degWarn.push(m) });
    assert.deepEqual([paths.size, currentCursorPlugins().index.skills], [0, []]);
  });
  assert.deepEqual([
    degWarn.some(m => m.includes('skipping plugin skills for this turn')),
    (await readJson(stateDir, 'active-leases.json')).revisions,
  ], [true, []]);
  const v2Dir = join(remoteHome, '.grokbot-plugins', v2Prefix);
  await chmod('-R', 'u+w', v2Dir);
  await rm(join(v2Dir, 'skills', 'entry-flow'), { recursive: true, force: true });
  await symlink('/etc', join(v2Dir, 'skills', 'entry-flow'));
  await assert.rejects(() => syncCursorPluginFiles({ remoteBox: makeBox() }, boxLib, options), /synchronization failed/);
});

test('plugin subagent loader enforces readonly locks across prune/restart, corruption, allowlist', async t => {
  const { dataDir, hostDataDir, stateDir, loadPlugins } = await pluginDirs(t, 'agents', true);
  await mkdir(dataDir, { recursive: true });
  const plugins = await loadPlugins();
  const v1 = await plugins.publish({ files: sampleFiles() });
  const opts = { hostDataDir, dataDir, env: {} };
  assert.deepEqual(loadPluginSubagents(opts).map(a => a.name).sort(), ['strict-auditor', 'worker-delegate']);
  assert.deepEqual(
    [findPluginSubagent('strict-auditor-agent', opts)?.readonly, findPluginSubagent('executor', opts)], [true, null],
  );
  const buildConfigs = wrapBuildSubagentConfigs(o => o.customSubagents, opts);
  const configs = buildConfigs({ customSubagents: [] });
  assert.deepEqual(configs.map(c => c.name).sort(), ['strict-auditor', 'worker-delegate']);
  assert.deepEqual(
    [configs.every(c => c.model === 'inherit'), configs.find(c => c.name === 'strict-auditor').permissionMode],
    [true, PERMISSION_MODE_READONLY],
  );
  class FakeArgs { constructor(fields) { Object.assign(this, fields); } }
  const wArgs = (subagentType, resumeAgentId, readonly = false) =>
    new FakeArgs({ subagentType, readonly, ...(resumeAgentId !== undefined ? { resumeAgentId } : {}) });
  const open = (inst, type, id, ro) => inst.createOrResumeSession({}, wArgs(type, id, ro));
  const makeWrapped = (hooks = {}, wrapFn = wrapSandSubagentHostAdapter) => {
    class Base {
      seq = 0;
      createOrResumeSession(_c, a) { const id = a.resumeAgentId ?? `sub-${++this.seq}`; hooks.onOpen?.(a, id); return id; }
      async runSession(_c, id, a) { hooks.onRun?.(a, id); return { status: 'background' }; }
      releaseSession() {}
    }
    return new (wrapFn(Base, FakeArgs, opts))();
  };
  const observed = [];
  const adapter = makeWrapped({
    onOpen: a => observed.push(['open', a.subagentType, a.readonly]),
    onRun: a => observed.push(['run', a.subagentType, a.readonly]),
  });
  const lockedId = await open(adapter, 'strict-auditor');
  await adapter.runSession({}, lockedId, wArgs('strict-auditor'));
  await adapter.runSession({}, await open(adapter, 'worker-delegate'), wArgs('worker-delegate'));
  assert.deepEqual(observed, [
    ['open', 'strict-auditor', true], ['run', 'strict-auditor', true],
    ['open', 'worker-delegate', false], ['run', 'worker-delegate', false],
  ]);
  const buildPrompt = wrapBuildSandSubagentSystemPrompt(a => `BASE:${a.subagentType}:readonly=${Boolean(a.readonly)}`, opts);
  assert.equal(buildPrompt({ subagentType: 'generalPurpose', readonly: false }), 'BASE:generalPurpose:readonly=false');
  assert.match(
    buildPrompt({ subagentType: 'strict-auditor', readonly: false }),
    new RegExp(`^BASE:strict-auditor:readonly=true[\\s\\S]*${BOX_PLUGINS_ROOT}/demo-kit-${v1.current.slice(0, 12)}`),
  );
  const v2 = await plugins.publish({ files: sampleFiles({ version: '2.0.0', leaf: 'V2.' }) });
  await materializeCursorPlugins(dataDir, hostDataDir, { retentionMs: 0, now: Date.now() + 3600_000 });
  assert.equal(await open(adapter, 'strict-auditor', lockedId), lockedId);
  assert.deepEqual(observed.at(-1), ['open', 'strict-auditor', true]);
  await open(adapter, 'explore', 'up-exp', true);
  const lockPath = join(stateDir, 'readonly-subagent-sessions.json');
  const writeLocks = val => writeFile(lockPath, typeof val === 'string' ? val : JSON.stringify(val));
  const persisted = (await readJson(lockPath)).sessions;
  assert.deepEqual([Object.hasOwn(persisted, lockedId), Object.hasOwn(persisted, 'up-exp')], [true, false]);
  // Fresh module load (restart) after editing auditor writable still enforces readonly + allowlist on lockedId.
  await plugins.publish({
    files: sampleFiles({ version: '2.1.0' }).map(f => (f.path === 'agents/strict-auditor.md'
      ? { ...f, content: '---\nname: strict-auditor\ndescription: W\nreadonly: false\n---\nW' } : f)),
  });
  const freshMod = await import('../runtime/cursor-plugin-subagents.mjs?fresh=1');
  let roChecks = 0;
  const checkRo = a => { roChecks++; assert.equal(a.readonly, true); };
  const freshInst = makeWrapped({ onOpen: checkRo, onRun: checkRo }, freshMod.wrapSandSubagentHostAdapter);
  await open(freshInst, 'strict-auditor', lockedId);
  await freshInst.runSession({}, lockedId, wArgs('strict-auditor'));
  assert.equal(roChecks, 2);
  const runCtx = (subagentType, id) => ({ isSubagentRunner: true, subagentType, getTranscriptId: () => id });
  const freshTools = freshMod.wrapBuildTurnTools(() => [{ name: 'Read' }, { name: 'Shell' }, { name: 'mcp_write' }], opts);
  assert.deepEqual(freshTools(runCtx('strict-auditor', lockedId), {}, {}).map(t => t.name), ['Read']);
  assert.deepEqual(freshTools(runCtx('explore', 'up-exp'), {}, {}).map(t => t.name), ['Read', 'Shell', 'mcp_write']);
  // Corrupt/unsupported lock store fail-closed with builtin insulation.
  await writeLocks('{corrupt');
  await assert.rejects(() => open(adapter, 'strict-auditor', lockedId), /Corrupt plugin readonly/);
  const corruptTools = wrapBuildTurnTools(() => [{ name: 'Read' }, { name: 'Shell' }], opts);
  assert.throws(() => corruptTools(runCtx('strict-auditor', lockedId), {}, {}), /Corrupt plugin readonly/);
  for (const b of ['generalPurpose', 'executor', 'explore']) {
    const bid = await open(adapter, b, `b-${b}`);
    assert.deepEqual(corruptTools(runCtx(b, bid), {}, {}).map(t => t.name), ['Read', 'Shell']);
  }
  await writeLocks({ version: 2, sessions: {} });
  await assert.rejects(() => open(adapter, 'strict-auditor', lockedId), /unsupported plugin readonly/);
  await writeLocks({ version: 1, sessions: { [lockedId]: Date.now() } });
  // Local custom subagent shadows plugin subagent without acquiring new plugin leases.
  const leasesBefore = (await readJson(stateDir, 'active-leases.json')).revisions;
  await runTurnShell().run(async () => {
    const customSubagents = [{ name: 'worker-delegate', source: 'user', description: 'L', prompt: 'L' }];
    assert.equal(buildConfigs({ customSubagents }).find(c => c.name === 'worker-delegate')?.source, 'user');
    adapter.releaseSession(await open(adapter, 'worker-delegate'));
    assert.deepEqual((await readJson(stateDir, 'active-leases.json')).revisions, leasesBefore);
  });
  // Strict read-only allowlist, opaque toolset fail-closed, and mounted Box path.
  let tools = [
    'Read', 'ExternalRead', 'ListMachines', 'WebSearch', 'WebFetch', 'Shell', 'ExternalShell',
    'AwaitShell', 'mcp_write', 'CopyToBox', 'CopyFromBox', 'CreateCloudAgent', 'DraftMessage', 'browser_click',
  ].map(name => ({ name })).concat({ name: 'CallMcpTool', dynamicToolMetaRole: 'invocation' });
  const handle = { getAllTools: () => tools, transformToolsInPlace(fn) { tools = fn(tools); return this; } };
  wrapBuildTurnTools(() => handle, opts)(runCtx('strict-auditor', lockedId), {}, {});
  assert.deepEqual(tools.map(t => t.name), ['Read', 'ExternalRead', 'ListMachines', 'WebSearch', 'WebFetch']);
  assert.throws(
    () => wrapBuildTurnTools(() => ({ opaque: true }), opts)(runCtx('strict-auditor', lockedId), {}, {}), /Cannot apply readonly/,
  );
  const mounted = `${MOUNTED_PLUGINS_ROOT}/cursor-plugins/demo-kit/${v2.current.slice(0, 12)}`;
  assert.equal(resolvePluginBoxInstallPath({ id: 'demo-kit', revision: v2.current, installPath: mounted }, {
    hostDataDir: '/data/runtime/host-data', env: { GROKBOT_HOST_MEMORY_MOUNTS: '1' },
  }), mounted);
});

test('createSelfHostServer exposes /admin/api/cursor-plugins and projection', { skip: !hasServerDeps }, async t => {
  for (const id of ['demo-kit', 'pstack', 'app-builder', 'z-99']) {
    const [c, p] = [BigInt(numericId(id)), BigInt(cursorPluginNumericId(id))];
    assert.ok(c >= 1n && c <= 0x10000000n && p >= 0x40000000n && p <= 0x4fffffffn && c !== p);
  }
  const { dataDir, hostDataDir } = await pluginDirs(t, 'e2e');
  const { host, origin, api } = await startAdminHost(t, { dataDir, hostDataDir, publicUrl: 'http://127.0.0.1:18080' });
  const files = [
    ...sampleFiles({ name: 'pstack-suite', version: '2.1.0' }),
    textFile('skills/z-secondary/SKILL.md', '---\nname: z-secondary\ndescription: S\n---\n# S'),
    ...Array.from({ length: 57 }, (_, i) => {
      const s = `a-hidden-${String(i + 1).padStart(2, '0')}`;
      return textFile(`skills/${s}/SKILL.md`, `---\nname: ${s}\ndescription: H\ndisable-model-invocation: true\n---\n# H`);
    }),
  ];
  const created = await (await api('POST', '/admin/api/cursor-plugins', { files }, 201)).json();
  assert.deepEqual([created.id, created.agentCount], ['pstack-suite', 2]);
  const { pairingKey } = await host.auth.createPairing();
  const device = await host.auth.pair({ pairingKey, deviceName: 'Mac', platform: 'desktop' });
  const pluginId = cursorPluginNumericId('pstack-suite');
  const client = httpClient(origin, { authorization: `Bearer ${device.token}` });
  const post = (path, body = {}) => client('POST', path, body).then(r => r.json());
  const getP = () => host.cursorPlugins.get('pstack-suite');
  const cachedCount = async () => (await readJson(hostDataDir, 'plugin-skills', 'cache.json')).skills.length;
  const entry = (await post('/api/getMcpCatalog')).find(e => e.id === pluginId);
  assert.deepEqual(
    [entry?.displayName, entry?.category, entry?.connectors, entry?.fields, entry?.skills.length],
    ['Demo Kit', 'Host', [], [], 60],
  );
  assert.deepEqual(entry.skills.slice(0, 2).map(s => s.name), ['entry-flow', 'z-secondary']);
  assert.deepEqual([
    (await post('/api/getEffectiveMcpPlugins')).some(e => e.pluginId === pluginId && e.isEnabled),
    (await post('/api/getMcpState')).servers.some(s => s.pluginId === pluginId),
    'host-pstack-suite' in host.connectors.runtime().config.mcpServers,
  ], [true, false, false]);
  const mEntry = (await post('/local/mobile-rpc/ListMarketplacePlugins')).plugins.find(p => p.id === pluginId);
  assert.deepEqual([mEntry?.mcpServers, mEntry?.skills.length, mEntry?.subagents], [[], 60, []]);
  assert.equal((await post('/local/mobile-rpc/GetAvailableMcpServers')).servers.some(s => s.pluginId === pluginId), false);
  assert.equal((await post('/api/uninstallMcpPlugin', { pluginId })).removed, true);
  assert.deepEqual([getP().enabled, getP().installed, await cachedCount()], [true, false, 0]);
  await host.cursorPlugins.publish({
    files: files.map(f => (f.path === '.cursor-plugin/plugin.json' ? { ...f, content: f.content.replace('2.1.0', '2.2.0') } : f)),
  });
  await host.cursorPlugins.update('pstack-suite', { restore: 'previous' });
  assert.deepEqual([getP().installed, await cachedCount()], [false, 0]);
  assert.equal((await client('POST', '/api/installMcpEntry', { entryId: pluginId, values: {} })).status, 200);
  assert.deepEqual([getP().enabled, getP().installed, await cachedCount()], [true, true, 60]);
  await host.cursorPlugins.update('pstack-suite', { enabled: false });
  assert.deepEqual([
    (await post('/api/getMcpCatalog')).some(e => e.id === pluginId),
    (await post('/local/mobile-rpc/ListMarketplacePlugins')).plugins.some(p => p.id === pluginId),
  ], [false, false]);
  for (const [path, body] of [
    ['/local/mobile-rpc/GetPluginDetails', { pluginId }], ['/api/installMcpEntry', { entryId: pluginId, values: {} }],
    ['/local/mobile-rpc/InstallUserPlugin', { pluginId, variables: {} }],
  ]) assert.equal((await client('POST', path, body)).status, 404, path);
  assert.deepEqual([getP().enabled, getP().installed, await cachedCount()], [false, true, 0]);
});

const seed = process.env.PROKBOT_TEST_HOST_SEED;
test('pinned Host seed loads materialized cache.json and registers plugin subagents', { skip: !seed }, async t => {
  const relDir = join(seed, 'release-reliability');
  const library = createRequire(import.meta.url)(join(relDir, 'host-library-reliable.cjs'));
  const { dataDir, hostDataDir, loadPlugins } = await pluginDirs(t, 'seed');
  await Promise.all(['workflows', join('agents', 'bot-a')].map(p => mkdir(join(hostDataDir, p), { recursive: true })));
  await (await loadPlugins()).publish({ files: sampleFiles() });
  const harness = await constructRecoveredHarness(library, relDir, { hostDataDir, dataDir, env: {} });
  const orig = library.getHarnessRecoveryBindings();
  const flags = Object.fromEntries([
    'includeComputerUseSubagent', 'includeExploreSubagent', 'includeShellSubagent', 'includeBestOfNRunnerSubagent',
    'includeDebugSubagent', 'includeBrowserUseSubagent', 'includeWatchVideoSubagent', 'includeVideoReviewSubagent',
    'enableNestedSubagents', 'includeCursorGuideSubagent', 'includeCiInvestigatorSubagent',
  ].map(k => [k, false]));
  const wrapped = wrapBuildSubagentConfigs(orig.buildSubagentConfigs, { hostDataDir, dataDir, env: {} })({
    customSubagents: [], ...flags, subagentModelOverrides: {},
  });
  const aud = wrapped.find(cfg => orig.getSubagentTypeName(cfg.subagent_type) === 'strict-auditor');
  assert.ok(wrapped.some(cfg => orig.getSubagentTypeName(cfg.subagent_type) === 'worker-delegate') && aud);
  assert.deepEqual(
    [aud.permissionMode, aud.subagentSource, aud.userRequestedModelId, harness.bindings.SandSubagentHostAdapter.name],
    [PERMISSION_MODE_READONLY, 'plugin', undefined, 'PluginAwareSandSubagentHostAdapter'],
  );
  setTestEnv(t, { SAND_DATA_ROOT: hostDataDir });
  const noop = () => {};
  const sessionApi = await library.hostExtensionRegistry.find(e => e.id === 'session').start({
    deps: {
      auth: { getAccessToken: async () => '', getTeamId: async () => undefined, getMachineId: async () => 'test' },
      experiments: { checkFeatureGate: () => false, pinGateOnAuthenticatedBootstrap: noop, getDynamicConfig: () => ({}) },
      'forever-box': { box: {} }, settings: { getUserTimeZone: () => undefined },
      telemetry: {
        logs: { reportSessionDiagnostic: noop, reportConversationGc: noop, reportBoxHelp: noop }, analytics: { trackEvent: noop },
      },
    },
    host: { events: { emit: async () => {} } }, onStop: noop,
  });
  const store = sessionApi.store.skillStoreFor('bot-a');
  t.after(() => { store.close?.(); sessionApi.store.close?.(); });
  const [all, surfaced] = [store.list(), orig.toAgentSkills(store.list())];
  assert.deepEqual(['entry-flow', 'hidden-leaf'].map(n => all.find(s => s.name === n)?.disableModelInvocation), [false, true]);
  assert.deepEqual(
    ['/skills/entry-flow/SKILL.md', '/skills/hidden-leaf/SKILL.md'].map(p => surfaced.some(s => s.fullPath.endsWith(p))),
    [true, false],
  );
});
