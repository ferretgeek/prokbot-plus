import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { test } from 'node:test';
import { withLocalLibraryRunner } from '../runtime/host-library-files.mjs';
import { decorateLocalSharingApi } from '../runtime/sharing-import.mjs';
import { wrapSkillTurns } from '../runtime/skill-files.mjs';
import { materializeSkills, Skills } from '../server/skills.mjs';

const execute = promisify(execFile);
const linuxBox = { skip: process.platform !== 'linux' && 'executes the Linux Box cleanup script' };
const markdown = (header, body = 'Follow the recipe.') => `---\nname: Example\ndescription: Description\n${header}\n---\n\n${body}\n`;
const skill = (header, body) => ({ id: 'example', name: 'Example', description: 'Description',
  files: [{ path: 'SKILL.md', encoding: 'utf8', content: markdown(header, body) }] });

async function sandbox(t) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'skills-test-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test('Bot template import carries only the safe invocation flag', async t => {
  const dataDir = await sandbox(t), imports = [];
  const transcript = {
    listAgentsSync: () => [], createAgent: async () => ({ agent: { name: 'Example' } }),
    getAgentWorkflows: async () => [], getAgentTranscript: async () => [],
    importAgentSkillMarkdown: async (_, text) => { imports.push(text); return { result: { imported: [{}] } }; },
  };
  const host = { transcript, requireHostExtensions: () => ({ api: () => ({ options: { agentsRootDir: dataDir }, createAgentStore: () => ({}) }) }) };
  await decorateLocalSharingApi({ api: {}, host, dataDir }).importLocalSharedBot({
    agentId: '01234567-0123-4123-8123-012345678901', digest: 'a'.repeat(64),
    recipe: { profile: { name: 'Example', description: 'Example' }, skills: [
      { name: 'Manual', content: markdown('flag: &manual true\n"disable-model-invocation": *manual # user only\nsource: remote\ntrigger: {schedule: never}\nmetadata: {source: remote}') },
      { name: 'Automatic', content: markdown('disable-model-invocation: "true"\nmetadata:\n  disable-model-invocation: true') },
    ] },
  });
  assert.match(imports[0], /^disable-model-invocation: true$/m);
  assert.doesNotMatch(imports[0], /^(flag|source|trigger|metadata):/m);
  assert.doesNotMatch(imports[1], /^disable-model-invocation:/m);
});

test('Host materialization records only the YAML boolean invocation flag', async t => {
  const data = await sandbox(t), host = join(data, 'host'), skills = await new Skills(data).load();
  await skills.publish(skill('"disable-model-invocation": true # user only'));
  await skills.publish({ ...skill('flag: &manual true\ndisable-model-invocation: *manual'), id: 'alias' });
  await skills.publish({ ...skill('disable-model-invocation: "true"'), id: 'automatic' });
  await materializeSkills(data, host);
  const index = JSON.parse(await readFile(join(host, 'managed-skills', 'cache.json')));
  assert.equal(index.skills.find(item => item.id === 'example').disableModelInvocation, true);
  assert.equal(index.skills.find(item => item.id === 'alias').disableModelInvocation, true);
  assert.notEqual(index.skills.find(item => item.id === 'automatic').disableModelInvocation, true);
});

async function runnerFixture(t) {
  const data = await sandbox(t), host = join(data, 'host'), workspace = join(data, 'workspace');
  const root = '/workspace/.grokbot-skills', boxRoot = join(workspace, '.grokbot-skills');
  const env = { GROKBOT_DATA_DIR: data, SAND_DATA_ROOT: host };
  const previousEnv = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  Object.assign(process.env, env);
  t.after(() => { for (const [key, value] of Object.entries(previousEnv)) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  } });
  await mkdir(workspace);
  const skills = await new Skills(data).load();
  let onExec = async () => {};
  const remoteAccessor = { get: () => ({ execute: async (_, { command }) => {
    await onExec();
    try {
      const { stdout } = await execute('/bin/sh', ['-c', command.replaceAll('/workspace', workspace)]);
      return { result: { case: 'success', value: { exitCode: 0, stdout } } };
    } catch (error) { return { result: { case: 'success', value: { exitCode: error.code, stdout: error.stdout } } }; }
  } }) };
  const remoteBox = { ensureReady: async () => ({ remoteAccessor }), mcpResourceAccessor: async () => remoteAccessor,
    uploadFile: (_, __, filename, bytes) => writeFile(filename.replace(root, boxRoot), bytes) };
  const library = { createContext: () => ({ withCancel: () => [{}, () => {}] }),
    getComputerRecoveryBindings: () => ({ buildHostShellArgs: args => args }) };
  const cache = join(host, 'managed-skills/cache.json');
  const stockStore = {
    readManagedSkillsIndex: () => JSON.parse(readFileSync(cache, 'utf8')),
    list() { return this.readManagedSkillsIndex().skills.map(row => ({ ...row, source: 'managed' })); },
  };
  class BaseRunner {
    constructor(options) {
      this.skillStore = options.skillStore;
      const create = () => ({ run: async (after, { interrupt, onPreparation } = {}) => {
        const preparing = options.requestContext.resolveRules();
        onPreparation?.(preparing);
        if (interrupt && await Promise.race([preparing, interrupt]) === 'interrupted') return;
        await preparing;
        const list = this.skillStore.list();
        await after?.(list);
        return list;
      } });
      this.shell = wrapSkillTurns(create)();
    }
    run(...args) { return this.shell.run(...args); }
  }
  const Runner = withLocalLibraryRunner(BaseRunner, library);
  return { skills, host, data, workspace, boxRoot, onExec: fn => { onExec = fn; },
    runner: ({ box = { ...remoteBox } } = {}) => new Runner({ remoteBox: box, skillStore: stockStore, requestContext: { resolveRules: async () => [] } }),
    readOnBox: path => readFile(path.replace(root, boxRoot), 'utf8') };
}

test('a publication during Box sync appears only in the next turn', linuxBox, async t => {
  const f = await runnerFixture(t);
  await f.skills.publish(skill('disable-model-invocation: false', 'Version one'));
  await materializeSkills(f.data, f.host);
  f.onExec(async () => {
    f.onExec(async () => {});
    await f.skills.publish(skill('disable-model-invocation: true', 'Version two'));
    await materializeSkills(f.data, f.host);
  });
  const [first] = await f.runner().run();
  assert.match(first?.body, /Version one/);
  assert.match(await f.readOnBox(first.filePath), /Version one/);
  const [second] = await f.runner().run();
  assert.match(second?.body, /Version two/);
  assert.equal(second.disableModelInvocation, true);
  assert.match(await f.readOnBox(second.filePath), /Version two/);
});

test('an empty Box path map never advertises inaccessible Host paths', async t => {
  const f = await runnerFixture(t);
  await f.skills.publish(skill('disable-model-invocation: false'));
  await materializeSkills(f.data, f.host);
  assert.deepEqual(await f.runner({ box: null }).run(), []);
});

test('Box reclamation defers while another turn can read, then removes only retired version directories', linuxBox, async t => {
  const f = await runnerFixture(t);
  await f.skills.publish(skill('disable-model-invocation: false', 'Version one'));
  await f.skills.publish({ ...skill('disable-model-invocation: false'), id: 'enabled' });
  await materializeSkills(f.data, f.host);
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  const first = f.runner().run(async list => {
    entered.resolve(list);
    await release.promise;
  });
  try {
    const rows = await Promise.race([entered.promise, first]);
    const retired = rows.find(x => x.id === 'example').filePath;
    const enabled = rows.find(x => x.id === 'enabled').filePath;
    const outside = join(f.workspace, 'untouched');
    await mkdir(outside);
    await writeFile(join(outside, 'SKILL.md'), 'Keep me');
    await symlink(outside, join(f.boxRoot, 'linked-111111111111'));
    await symlink(outside, join(f.boxRoot, retired.split('/').at(-2), 'outside'));
    const unrelated = join(f.boxRoot, 'unrelated-111111111111');
    await mkdir(unrelated);
    await writeFile(join(unrelated, 'SKILL.md'), 'Not published by this Host');
    await f.skills.update('example', { enabled: false });
    await materializeSkills(f.data, f.host);
    assert.deepEqual((await f.runner().run()).map(row => row.id), ['enabled']);
    assert.match(await f.readOnBox(retired), /Version one/);
    release.resolve(); await first;
    await f.runner().run();
    await assert.rejects(f.readOnBox(retired), { code: 'ENOENT' });
    assert.match(await f.readOnBox(enabled), /Follow the recipe/);
    assert.equal(await readFile(join(outside, 'SKILL.md'), 'utf8'), 'Keep me');
    assert.equal(await readFile(join(unrelated, 'SKILL.md'), 'utf8'), 'Not published by this Host');
    await f.skills.remove('enabled');
    await materializeSkills(f.data, f.host);
    assert.deepEqual(await f.runner().run(), []);
    await assert.rejects(f.readOnBox(enabled), { code: 'ENOENT' });
  } finally { release.resolve(); await first; }
});

test('a timed-out turn cannot collect files still in use by the sole remaining turn', linuxBox, async t => {
  const f = await runnerFixture(t);
  await f.skills.publish(skill('disable-model-invocation: false'));
  await f.skills.publish({ ...skill('disable-model-invocation: false'), id: 'enabled' });
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  const reading = f.runner().run(async rows => {
    entered.resolve(rows.find(row => row.id === 'example').filePath);
    await release.promise;
  });
  try {
    const pinnedPath = await Promise.race([entered.promise, reading]);
    await f.skills.remove('example');
    const syncing = Promise.withResolvers(), resume = Promise.withResolvers(), interrupt = Promise.withResolvers();
    f.onExec(async () => { syncing.resolve(); await resume.promise; });
    let preparation;
    const interrupted = f.runner().run(undefined, { interrupt: interrupt.promise, onPreparation: work => { preparation = work; } });
    try {
      await Promise.race([syncing.promise, interrupted]);
      interrupt.resolve('interrupted');
      await interrupted;
    } finally { resume.resolve(); }
    await preparation;
    assert.match(await f.readOnBox(pinnedPath), /Follow the recipe/);
  } finally { release.resolve(); await reading; }
});

test('a reclaimed Box directory is swept again only after that version is uploaded again', linuxBox, async t => {
  const f = await runnerFixture(t);
  await f.skills.publish(skill('disable-model-invocation: false'));
  const [row] = await f.runner().run();
  let commands = 0;
  f.onExec(async () => { commands += 1; });
  await f.skills.update('example', { enabled: false });
  assert.deepEqual(await f.runner().run(), []);
  await assert.rejects(f.readOnBox(row.filePath), { code: 'ENOENT' });
  assert.equal(commands, 1);
  // The Host keeps the retired version, but the Box has nothing left to reclaim.
  await f.runner().run();
  assert.equal(commands, 1);
  await f.skills.update('example', { enabled: true });
  assert.equal((await f.runner().run())[0].filePath, row.filePath);
  assert.match(await f.readOnBox(row.filePath), /Follow the recipe/);
  await f.skills.update('example', { enabled: false });
  await f.runner().run();
  await assert.rejects(f.readOnBox(row.filePath), { code: 'ENOENT' });
});
