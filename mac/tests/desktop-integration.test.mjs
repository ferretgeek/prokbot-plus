import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import * as desktop from '../clients/desktop/platform.mjs';

test('Start Menu shortcut safety and Windows side-by-side / isolated profile integration gates', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'prokbot-integration-'));
  t.after(() => rm(dir, { force: true, recursive: true }));
  const link = path.join(dir, 'Microsoft', 'Windows', 'Start Menu', 'Programs', desktop.SHORTCUT_NAME);
  await mkdir(path.dirname(link), { recursive: true });
  const exe = path.join(dir, 'client.exe');
  const app = { getPath: () => dir };

  await writeFile(link, 'foreign');
  let writes = 0;
  const badShell = { readShortcutLink: () => ({ target: path.join(dir, 'other.exe') }), writeShortcutLink: () => (++writes, true) };
  assert.deepEqual([desktop.ensureStartMenuShortcut({ app, shell: badShell, execPath: exe }), writes], [false, 0]);

  await rm(link);
  const calls = [];
  const shell = {
    readShortcutLink: () => ({ target: exe, args: '--existing' }),
    writeShortcutLink: (...args) => { calls.push(args); if (args[1] === 'create') writeFileSync(args[0], 'link'); return true; },
  };
  assert.equal(desktop.ensureStartMenuShortcut({ app, shell, execPath: exe }), true);
  await writeFile(link, 'existing');
  assert.equal(desktop.ensureStartMenuShortcut({ app, shell, execPath: exe }), true);
  assert.deepEqual([calls[0][1], calls[1]], ['create', [link, 'update', { appUserModelId: desktop.APP_USER_MODEL_ID }]]);

  await rm(link);
  const raceShell = { writeShortcutLink(stage) { writeFileSync(stage, 'candidate'); writeFileSync(link, 'user'); return true; } };
  assert.deepEqual([desktop.ensureStartMenuShortcut({ app, shell: raceShell, execPath: exe }), readFileSync(link, 'utf8')], [false, 'user']);

  const permit = o => desktop.canRegisterDesktopIntegration({ execPath: exe, platform: 'win32', isolatedProfile: false, ...o });
  assert.deepEqual([await permit({ isolatedProfile: true }), await permit({})], [false, true]);
  const file = path.join(dir, '.grokbot-installation.json');
  const receipt = { format: 1, appId: desktop.APP_USER_MODEL_ID, directory: dir };
  for (const [content, exp] of [[JSON.stringify({ ...receipt, sideBySideOf: path.join(dir, 'old') }), false], ['invalid', false], [JSON.stringify(receipt), true]]) {
    await writeFile(file, content);
    assert.equal(await permit({}), exp);
  }
});
