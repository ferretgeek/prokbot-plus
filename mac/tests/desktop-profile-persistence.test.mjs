import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, rename, rm, rmdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createLocalServices } from '../clients/desktop/local-services.mjs';

test('damaged profile is backed up, unreadable fails closed, failed save stays invisible, and about reports appVersion', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'plus-profile-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const mk = async name => {
    const profile = path.join(root, name);
    await mkdir(profile);
    return { profile, file: path.join(profile, 'local-client-persistence.json') };
  };
  t.mock.method(console, 'warn', () => {});
  const f1 = await mk('damaged');
  await writeFile(f1.file, '{"saved":');
  const first = await createLocalServices(f1.profile, {}, {});
  assert.equal(await first('readClientPersistence', { key: 'saved' }), null);
  await first('writeClientPersistence', { key: 'new', value: '1' });
  const kept = (await readdir(f1.profile)).filter(n => n.startsWith('local-client-persistence.json.damaged-'));
  assert.deepEqual([kept.length, await readFile(path.join(f1.profile, kept[0]), 'utf8'), JSON.parse(await readFile(f1.file, 'utf8'))],
    [1, '{"saved":', { new: '1' }]);

  const f2 = await mk('unreadable');
  await mkdir(f2.file);
  const bad = await createLocalServices(f2.profile, {}, {});
  await assert.rejects(bad('writeClientPersistence', { key: 'new', value: '1' }), /profile|设置/i);
  await assert.rejects(bad('readClientPersistence', { key: 'new' }), /profile|设置/i);

  const f3 = await mk('atomic');
  await writeFile(f3.file, JSON.stringify({ kept: 'old' }));
  const call = await createLocalServices(f3.profile, {}, {});
  assert.equal(await call('readClientPersistence', { key: 'kept' }), 'old');
  const saved = path.join(f3.profile, 'saved');
  await rename(f3.file, saved);
  await mkdir(f3.file);
  await assert.rejects(call('writeClientPersistence', { key: 'phantom', value: 'never' }));
  assert.equal(await call('readClientPersistence', { key: 'phantom' }), null);
  await rmdir(f3.file);
  await rename(saved, f3.file);
  await Promise.all([0, 1, 2, 3].map(i => call('writeClientPersistence', { key: `slot${i}`, value: i })));
  const reopened = await createLocalServices(f3.profile, {}, { appVersion: '9.4.2' });
  assert.deepEqual(await reopened('readManyClientPersistence', { include: [''] }), { kept: 'old', slot0: 0, slot1: 1, slot2: 2, slot3: 3 });
  assert.equal((await reopened('getUpdateStatus')).currentVersion, '9.4.2');
});
