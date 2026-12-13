import assert from 'node:assert/strict';
import test from 'node:test';
import { syncRenamedDirectory } from '../server/storage.mjs';

const handle = sync => ({ sync, closed: false, async close() { this.closed = true; } });

test('syncRenamedDirectory ignores EPERM only on Windows and keeps other sync errors fatal', async () => {
  const winDir = handle(async () => { throw Object.assign(new Error('unsupported'), { code: 'EPERM' }); });
  await syncRenamedDirectory('fixture', { platform: 'win32', openFile: async () => winDir });
  assert.equal(winDir.closed, true);

  for (const [platform, code] of [['linux', 'EPERM'], ['win32', 'EIO']]) {
    const error = Object.assign(new Error('sync failure'), { code });
    const dir = handle(async () => { throw error; });
    await assert.rejects(syncRenamedDirectory('fixture', { platform, openFile: async () => dir }), error);
    assert.equal(dir.closed, true);
  }
});
