import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { Skills, materializeSkills } from '../server/skills.mjs';
import { validatePlugin, bundledSkills } from '../server/plugin-package.mjs';
import { Plugins } from '../server/plugins.mjs';
import { Sharing, localExportSkill } from '../server/sharing.mjs';
import { provisionTeachSkill } from '../runtime/host-teach.mjs';
import { readJson, tempDir, textFile, hasMcp as dependencies } from './fixtures.mjs';

const teachName = { en: 'Learn from demonstration', 'zh-CN': '从演示中学习' };
const teachDesc = { en: 'Turn a recorded task into a reusable skill.', 'zh-CN': '将录制的操作整理为可复用的技能。' };
const teachSkill = md => ({ id: 'learn-from-demonstration', name: teachName.en, description: teachDesc.en, files: [textFile('SKILL.md', md)], requiresTools: [] });
const sampleApp = {
  schemaVersion: 1, kind: 'grokbot-app', id: 'demo-vault', version: '1.0.0',
  name: { en: 'Demo Vault', 'zh-CN': '演示密码库' }, description: { en: 'Vault.', 'zh-CN': '密码库。' },
  runtime: { kind: 'skills-only' },
  skills: [{ id: 'safe-login', path: 'skills/safe-login/SKILL.md', requiresTools: [],
    name: { en: 'Demo Vault Safe Login', 'zh-CN': '演示密码库安全登录' }, description: { en: 'Sign in safely.', 'zh-CN': '安全登录。' } }],
  files: [textFile('skills/safe-login/SKILL.md', '# Safe Login\n')],
};
const assertVaultCopy = s => assert.deepEqual([s.localizedName, s.localizedDescription], [
  { en: 'Demo Vault Safe Login', 'zh-CN': '演示密码库安全登录' }, { en: 'Sign in safely.', 'zh-CN': '安全登录。' },
]);

test('Plugins sync propagates and backfills localized bundled skills without altering revisions', { skip: !dependencies && 'run npm ci --prefix host/server' }, async t => {
  const { Connectors } = await import('../server/connectors.mjs');
  const dataDir = await tempDir(t), hostDataDir = join(dataDir, 'host-data');
  const load = async () => {
    const skills = await new Skills(dataDir, { hostDataDir }).load();
    const connectors = await new Connectors(dataDir).load();
    t.after(() => connectors.close());
    return { skills, plugins: await new Plugins(dataDir, { connectors, skills }).load() };
  };
  const { skills, plugins } = await load();
  await plugins.publish(sampleApp);
  const bundled = skills.list().find(i => i.source === 'plugin:demo-vault');
  assertVaultCopy(bundled);

  const catalogPath = join(dataDir, 'skill-catalog.json'), legacy = await readJson(catalogPath);
  for (const item of legacy.skills) for (const v of [item, ...item.versions]) { delete v.localizedName; delete v.localizedDescription; }
  await writeFile(catalogPath, JSON.stringify(legacy));

  const { skills: reloaded } = await load();
  assert.equal(reloaded.get(bundled.id).current, bundled.current);
  assertVaultCopy(reloaded.get(bundled.id));
  await reloaded.setSourceEnabled('plugin:demo-vault', true);
  const entry = (await materializeSkills(dataDir, hostDataDir)).skills.find(i => i.id === bundled.id);
  assert.deepEqual([entry.name, entry.revision], ['Demo Vault Safe Login', bundled.current]);
});

test('bundledSkills, built-in backfill, edits, validation, dangling versions, and i18n fallback', async t => {
  assertVaultCopy(bundledSkills(validatePlugin(sampleApp), false)[0]);
  const dataDir = await tempDir(t), hostDataDir = join(dataDir, 'host-data');
  const skills = await new Skills(dataDir, { hostDataDir }).load();

  const teachBase = await skills.publish({ ...teachSkill('# Custom\n'), enabled: false });
  const { id, description, files } = localExportSkill;
  for (const name of [localExportSkill.name, 'My Custom Export']) await skills.publish({ id, name, description, files, enabled: true, requiresTools: [] });
  const seedBuiltins = async () => { await provisionTeachSkill(skills); await new Sharing(dataDir, { skills }).load(); };
  await seedBuiltins();

  const teach = skills.get('learn-from-demonstration'), exp = skills.get('export-bot-template');
  assert.deepEqual([teach.enabled, teach.current, teach.localizedName], [false, teachBase.current, teachName]);
  assert.deepEqual([exp.name, exp.localizedName], ['My Custom Export', undefined]);
  const revBefore = skills.store.value.revision;
  await seedBuiltins();
  assert.equal(skills.store.value.revision, revBefore);
  assert.deepEqual((await skills.update(id, { restore: 'baseline' })).localizedName, { en: 'Export Bot template', 'zh-CN': '导出 Bot 模板' });

  const edit = teachSkill('# Updated\n');
  assert.deepEqual((await skills.publish(edit)).localizedName, teachName);
  assert.equal((await skills.publish({ ...edit, name: 'Custom Demo' })).localizedName, undefined);
  assert.deepEqual((await skills.update('learn-from-demonstration', { restore: 'previous' })).localizedName, teachName);
  for (const invalid of ['string', { 'zh-CN': '   ' }, { en: 'x'.repeat(101) }]) {
    await assert.rejects(skills.publish({ id: 'bad', name: 'B', description: 'B', localizedName: invalid, files: [textFile('SKILL.md', '# B\n')] }), e => e.status === 400);
  }

  await skills.store.mutate(s => { const item = s.skills.find(e => e.id === id); item.name = item.versions.find(v => v.id === item.current).name = 'Renamed'; });
  assert.equal(skills.list().find(e => e.id === id).localizedName, undefined);
  await skills.store.mutate(s => { s.skills.find(e => e.id === id).current = 'missing'; });
  await skills.seed(localExportSkill);

  for (const key of ['navigator', 'document']) {
    const orig = Object.getOwnPropertyDescriptor(globalThis, key);
    t.after(() => (orig ? Object.defineProperty(globalThis, key, orig) : delete globalThis[key]));
  }
  Object.defineProperty(globalThis, 'document', { value: { documentElement: { lang: '' } }, configurable: true });
  for (const [language, locale] of [['zh-CN', 'zh-CN'], ['en-US', 'en']]) {
    Object.defineProperty(globalThis, 'navigator', { value: { languages: [language], language }, configurable: true });
    const i18n = await import(`../server/public/i18n.js?test=${locale}`);
    assert.deepEqual([i18n.locale, i18n.localizedText(teachName, teachName.en)], [locale, teachName[locale]]);
    if (locale === 'en') assert.equal(i18n.localizedText({ 'zh-CN': '仅中文' }, 'Fallback'), 'Fallback');
  }
});
