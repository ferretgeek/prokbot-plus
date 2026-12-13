import assert from 'node:assert/strict';
import { mkdir, realpath, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { tempDir } from './fixtures.mjs';
import { agentsMountedOnBox, syncTurnAttachments } from '../runtime/host-attachments.mjs';

const AGENT = 'aba7fe88-9c09-476b-a88e-4369163afb7d';
const posixOnly = { skip: process.platform === 'win32' && 'POSIX Host paths' };
const library = { createContext: () => ({ withCancel: () => [{}, () => {}] }) };
const recordingBox = () => {
  const uploads = [];
  return { uploads, remoteBox: { uploadFile: async (_c, agentId, path, bytes) => { uploads.push({ agentId, path, bytes: bytes.length }); } } };
};

test('agentsMountedOnBox recognizes only the read-only Host memory mount path', () => {
  for (const [path, env, expected] of [
    ['/data/runtime/host-data/agents', { GROKBOT_HOST_MEMORY_MOUNTS: '1' }, true],
    ['/data/runtime/host-data/agents', {}, false],
    ['/data/runtime/host-data/agents', { GROKBOT_HOST_MEMORY_MOUNTS: '0' }, false],
    ['/srv/other/agents', { GROKBOT_HOST_MEMORY_MOUNTS: '1' }, false],
  ]) assert.equal(agentsMountedOnBox(path, env), expected);
});

test('syncTurnAttachments copies unmounted attachments once and skips mounted paths', posixOnly, async t => {
  const root = await realpath(await tempDir(t, 'host-attachments-')), dir = join(root, 'agents', AGENT, 'attachments');
  await mkdir(dir, { recursive: true });
  const file = join(dir, 'notes.txt');
  await writeFile(file, 'hello');
  for (const env of [{}, { GROKBOT_HOST_MEMORY_MOUNTS: '1' }]) {
    const { uploads, remoteBox } = recordingBox();
    await syncTurnAttachments({ remoteBox, getAgentId: () => AGENT }, { attachedFilePaths: [file, file] }, library, root, env);
    assert.deepEqual(uploads, [{ agentId: AGENT, path: file, bytes: 5 }]);
  }
  const { uploads, remoteBox } = recordingBox(), mounted = `/data/runtime/host-data/agents/${AGENT}/attachments/notes.txt`;
  await syncTurnAttachments({ remoteBox, getAgentId: () => AGENT }, { attachedFilePaths: [mounted], selectedImages: [{ path: mounted }] },
    library, '/data/runtime/host-data', { GROKBOT_HOST_MEMORY_MOUNTS: '1' });
  assert.deepEqual(uploads, []);
});
