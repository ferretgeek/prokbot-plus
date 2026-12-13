import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { mkdir, readFile, realpath, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { setTestEnv, tempDir, textFile } from './fixtures.mjs';
import { withLocalLibraryRunner } from '../runtime/host-library-files.mjs';
import { decorateLocalSharingApi } from '../runtime/sharing-import.mjs';
import { wrapSkillTurns } from '../runtime/skill-files.mjs';
import { materializeSkills, Skills } from '../server/skills.mjs';

const execute = promisify(execFile);
const linuxBox = { skip: process.platform !== 'linux' && 'executes the Linux Box cleanup script' };
const md = (header, body = 'Follow the recipe.') => `---\nname: Example\ndescription: Desc\n${header}\n---\n\n${body}\n`;
const skill = (header, body) => ({ id: 'example', name: 'Example', description: 'Desc', files: [textFile('SKILL.md', md(header, body))] });
const sandbox = t => tempDir(t, 'skills-test-').then(realpath);

test('template import and Host materialization preserve only boolean disable-model-invocation', async t => {
  const dataDir = await sandbox(t), imports = [];
  const host = {
    transcript: {
      listAgentsSync: () => [], createAgent: async () => ({ agent: { name: 'Ex' } }),
      getAgentWorkflows: async () => [], getAgentTranscript: async () => [],
      importAgentSkillMarkdown: async (_, text) => { imports.push(text); return { result: { imported: [{}] } }; },
    },
    requireHostExtensions: () => ({ api: () => ({ options: { agentsRootDir: dataDir }, createAgentStore: () => ({}) }) }),
  };
  await decorateLocalSharingApi({ api: {}, host, dataDir }).importLocalSharedBot({
    agentId: '01234567-0123-4123-8123-012345678901', digest: 'a'.repeat(64),
    recipe: {
      profile: { name: 'Ex', description: 'Ex' },
      skills: [
        { name: 'M', content: md('flag: &m true\n"disable-model-invocation": *m\nsource: remote\ntrigger: {schedule: never}') },
        { name: 'A', content: md('disable-model-invocation: "true"') },
      ],
    },
  });
  assert.ok(/^disable-model-invocation: true$/m.test(imports[0]) && !/^(flag|source|trigger):/m.test(imports[0]));
  assert.doesNotMatch(imports[1], /^disable-model-invocation:/m);

  const hostDir = join(dataDir, 'host'), skills = await new Skills(dataDir).load();
  await skills.publish(skill('"disable-model-invocation": true'));
  await skills.publish({ ...skill('flag: &m true\ndisable-model-invocation: *m'), id: 'alias' });
  await skills.publish({ ...skill('disable-model-invocation: "true"'), id: 'auto' });
  await materializeSkills(dataDir, hostDir);
  const index = JSON.parse(await readFile(join(hostDir, 'managed-skills', 'cache.json')));
  assert.deepEqual(['example', 'alias', 'auto'].map(id => index.skills.find(s => s.id === id).disableModelInvocation === true), [true, true, false]);
});

test('Box sync pins mid-turn publishes, defers reclamation safely, preserves symlinks, and guards interrupts', linuxBox, async t => {
  const data = await sandbox(t), host = join(data, 'host'), workspace = join(data, 'workspace');
  const root = '/workspace/.grokbot-skills', boxRoot = join(workspace, '.grokbot-skills');
  setTestEnv(t, { GROKBOT_DATA_DIR: data, SAND_DATA_ROOT: host });
  await mkdir(workspace);
  const skills = await new Skills(data).load();
  let onExec = async () => {};
  const accessor = { get: () => ({ execute: async (_, { command }) => {
    await onExec();
    try { return { result: { case: 'success', value: { exitCode: 0, stdout: (await execute('/bin/sh', ['-c', command.replaceAll('/workspace', workspace)])).stdout } } }; }
    catch (err) { return { result: { case: 'success', value: { exitCode: err.code, stdout: err.stdout } } }; }
  } }) };
  const remoteBox = {
    ensureReady: async () => ({ remoteAccessor: accessor }), mcpResourceAccessor: async () => accessor,
    uploadFile: (_, __, filename, bytes) => writeFile(filename.replace(root, boxRoot), bytes),
  };
  const cache = join(host, 'managed-skills/cache.json');
  const stockStore = { readManagedSkillsIndex: () => JSON.parse(readFileSync(cache, 'utf8')), list() { return this.readManagedSkillsIndex().skills.map(r => ({ ...r, source: 'managed' })); } };
  class BaseRunner {
    constructor(opts) {
      this.skillStore = opts.skillStore;
      this.shell = wrapSkillTurns(() => ({ run: async (after, { interrupt, onPreparation } = {}) => {
        const prep = opts.requestContext.resolveRules();
        onPreparation?.(prep);
        if (interrupt && await Promise.race([prep, interrupt]) === 'interrupted') return;
        await prep;
        const list = this.skillStore.list();
        await after?.(list);
        return list;
      } }))();
    }
    run(...args) { return this.shell.run(...args); }
  }
  const lib = { createContext: () => ({ withCancel: () => [{}, () => {}] }), getComputerRecoveryBindings: () => ({ buildHostShellArgs: a => a }) };
  const Runner = withLocalLibraryRunner(BaseRunner, lib);
  const makeRunner = (box = { ...remoteBox }) => new Runner({ remoteBox: box, skillStore: stockStore, requestContext: { resolveRules: async () => [] } });
  const readOnBox = p => readFile(p.replace(root, boxRoot), 'utf8');

  await skills.publish(skill('disable-model-invocation: false', 'Version one'));
  await materializeSkills(data, host);
  assert.deepEqual(await makeRunner(null).run(), []);

  onExec = async () => { onExec = async () => {}; await skills.publish(skill('disable-model-invocation: true', 'Version two')); await materializeSkills(data, host); };
  const [first] = await makeRunner().run();
  assert.match(await readOnBox(first.filePath), /Version one/);
  const [second] = await makeRunner().run();
  assert.deepEqual([/Version two/.test(second.body), second.disableModelInvocation], [true, true]);

  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  const active = makeRunner().run(async list => { entered.resolve(list); await release.promise; });
  try {
    const retired = (await Promise.race([entered.promise, active]))[0].filePath;
    const outside = join(workspace, 'untouched'), unrelated = join(boxRoot, 'unrelated-111111111111');
    await mkdir(outside); await writeFile(join(outside, 'SKILL.md'), 'Keep me');
    await symlink(outside, join(boxRoot, 'linked-111111111111'));
    await symlink(outside, join(boxRoot, retired.split('/').at(-2), 'outside'));
    await mkdir(unrelated); await writeFile(join(unrelated, 'SKILL.md'), 'Unrelated');

    await skills.update('example', { enabled: false });
    await materializeSkills(data, host);
    const syncing = Promise.withResolvers(), resume = Promise.withResolvers(), interrupt = Promise.withResolvers();
    onExec = async () => { syncing.resolve(); await resume.promise; };
    let prep;
    const timedOut = makeRunner().run(undefined, { interrupt: interrupt.promise, onPreparation: w => { prep = w; } });
    try { await Promise.race([syncing.promise, timedOut]); interrupt.resolve('interrupted'); await timedOut; } finally { resume.resolve(); }
    await prep;
    onExec = async () => {};
    assert.match(await readOnBox(retired), /Version two/);
    release.resolve(); await active;

    assert.deepEqual(await makeRunner().run(), []);
    await assert.rejects(readOnBox(retired), { code: 'ENOENT' });
    assert.equal(await readFile(join(outside, 'SKILL.md'), 'utf8'), 'Keep me');
    assert.equal(await readFile(join(unrelated, 'SKILL.md'), 'utf8'), 'Unrelated');
  } finally { release.resolve(); await active; }
});
