import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createAttachmentUploads } from '../clients/desktop/attachment-uploads.mjs';
import { createAttachmentHandlers } from '../clients/desktop/attachments.mjs';
import { setLocaleSource } from '../clients/desktop/i18n.mjs';

setLocaleSource(() => 'en');
const chunk = 4 * 1024 * 1024;

test('draft staging, preview cap, deadlines, coalescing, discard, folder download, and rollback', async t => {
  const profile = await mkdtemp(path.join(tmpdir(), 'prokbot-attachment-'));
  t.after(() => rm(profile, { recursive: true, force: true }));
  let commandImpl = () => { throw new Error('Unexpected Host request'); };
  const progress = [];
  const errors = [];
  const destination = path.join(profile, 'saved.txt');
  const folder = path.join(profile, 'chosen');
  const command = (...args) => commandImpl(...args);
  const uploads = createAttachmentUploads({ profile, command, onProgress: v => progress.push(v.fraction) });
  const handlers = {
    ...uploads.handlers,
    ...createAttachmentHandlers({
      ...uploads, command,
      chooseDestination: async () => destination,
      chooseFolder: async () => folder,
      showDownloadError: async () => errors.push('download'),
    }),
  };

  const bytes = Buffer.from('draft, not yet uploaded');
  const staged = await handlers.stageAttachmentBytes({ filename: 'notes.txt', bytes });
  const stagedUrl = pathToFileURL(staged.path).href;
  assert.equal((await handlers.readAttachmentText({ path: stagedUrl })).text, bytes.toString());
  assert.deepEqual(await handlers.readAttachmentBytes({ path: staged.path, maxBytes: 1 }), { kind: 'too-large', size: bytes.length });
  assert.equal(await handlers.downloadAttachment({ path: stagedUrl, suggestedName: 'notes.txt' }), true);
  await handlers.discardStagedAttachment({ path: staged.path });
  assert.deepEqual([errors, await readdir(path.join(profile, 'attachment-staging'))], [[], []]);
  assert.deepEqual([
    await handlers.stageAttachmentBytes({ filename: 'e.txt', bytes: Buffer.alloc(0) }),
    await handlers.stageAttachmentBytes({ filename: 'e.txt', bytes: Buffer.alloc(25 * 1024 * 1024 + 1) }),
  ], [{ ok: false, reason: 'empty' }, { ok: false, reason: 'too-large' }]);

  const payload = Buffer.alloc(chunk + 23, 65);
  const received = [];
  let ack = false;
  commandImpl = async (_m, args) => {
    const part = Buffer.from(args.bytesBase64, 'base64');
    received.push({ id: args.uploadId, offset: args.offset });
    assert.deepEqual(part, payload.subarray(args.offset, args.offset + part.length));
    return ack && args.offset + part.length === args.totalSize ? { committedPath: '/fixture/final' } : {};
  };
  const s2 = await handlers.stageAttachmentBytes({ filename: 'retry.bin', bytes: payload });
  const sparse = Array(2);
  sparse[0] = s2.path;
  await assert.rejects(handlers.commitStagedAttachments({ agentId: 'a', paths: sparse, filenames: ['r', 'r'] }), /Invalid attachment/);
  const commit = p => handlers.commitStagedAttachments({ agentId: 'a', paths: [p], filenames: ['retry.bin'], progressKey: 'p' });
  await assert.rejects(commit(s2.path));
  assert.ok(progress.every(x => x < 1));
  ack = true;
  const [c1, c2] = await Promise.all([commit(pathToFileURL(s2.path).href), commit(s2.path)]);
  assert.deepEqual([c1, c2, progress.at(-1), received.map(r => r.offset)], [['/fixture/final'], ['/fixture/final'], 1, [0, chunk, 0, chunk]]);
  assert.notEqual(received[0].id, received[2].id);

  let heldSig;
  const started = Promise.withResolvers();
  const reply = Promise.withResolvers();
  commandImpl = (_m, _a, sig) => {
    heldSig = sig;
    started.resolve();
    sig.addEventListener('abort', () => reply.reject(sig.reason), { once: true });
    return reply.promise;
  };
  const s3 = await handlers.stageAttachmentBytes({ filename: 'd.txt', bytes: Buffer.from('d') });
  const outcome = handlers.commitStagedAttachments({ agentId: 'a', paths: [s3.path], filenames: ['d.txt'] }).then(() => 'ok', () => 'cancelled');
  await started.promise;
  await handlers.discardStagedAttachment({ path: pathToFileURL(s3.path).href });
  reply.resolve({ committedPath: '/stale' });
  assert.deepEqual([await outcome, heldSig.aborted], ['cancelled', true]);

  t.mock.method(AbortSignal, 'timeout', () => AbortSignal.abort(new DOMException('Chunk deadline', 'AbortError')));
  commandImpl = async (_m, _a, sig) => { sig.throwIfAborted(); return {}; };
  const sDead = await handlers.stageAttachmentBytes({ filename: 'slow.mp4', bytes: Buffer.from('x') });
  await assert.rejects(handlers.commitStagedAttachments({ agentId: 'b', paths: [sDead.path], filenames: ['slow.mp4'] }), { name: 'AbortError' });

  const files = { '/data/a/report.txt': Buffer.from('first'), '/data/b/CON.txt': Buffer.from('res') };
  commandImpl = async (_m, { path: s, offset, length }) => {
    const b = files[s];
    return b ? { totalSize: b.length, resolvedName: path.posix.basename(s), bytesBase64: b.subarray(offset, offset + length).toString('base64') } : null;
  };
  await mkdir(folder);
  await writeFile(path.join(folder, 'report.txt'), 'kept');
  assert.equal(await handlers.downloadAttachments({ downloads: [{ path: 'file:///data/a/report.txt' }, { path: '/data/b/CON.txt' }] }), true);
  assert.deepEqual([await readFile(path.join(folder, 'report (2).txt'), 'utf8'), await readFile(path.join(folder, 'CON_.txt'), 'utf8')], ['first', 'res']);

  commandImpl = async (_m, { offset, length }) => (offset === chunk
    ? Promise.reject(new Error('interrupted'))
    : { totalSize: chunk + 1, bytesBase64: length ? Buffer.alloc(chunk, 49).toString('base64') : '' });
  await writeFile(destination, 'previous');
  assert.equal(await handlers.downloadAttachment({ path: 'file:///fixture/report.txt' }), false);
  assert.equal(await readFile(destination, 'utf8'), 'previous');
});
