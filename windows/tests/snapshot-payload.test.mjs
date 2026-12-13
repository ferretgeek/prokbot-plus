import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { carveSevenZip } from '../patchers/desktop/original.mjs';
import { snapshotPayload } from '../patchers/desktop/snapshot-payload.mjs';

const pin = bytes => ({ bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') });

test('snapshotPayload extracts verified installer/standalone payloads, guards EEXIST, and cleans failed runs', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'grokbot-payload-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const header = Buffer.alloc(32);
  const body = Buffer.alloc(65536 + 17, 'z');
  Buffer.from('377abcaf271c', 'hex').copy(header);
  header.writeBigUInt64LE(BigInt(body.length), 20);
  const payload = Buffer.concat([header, body]);
  const prefix = Buffer.alloc(2 * 65536 - 3);
  header.copy(prefix, 4096);
  const wrapper = Buffer.concat([prefix, payload, Buffer.from('fixture trailer')]);
  const exe = path.join(root, 'fixture.exe');
  const raw = path.join(root, 'fixture.7z');
  const scratch = path.join(root, 'scratch');
  const supported = { archive: pin(wrapper), payload: pin(payload) };
  await mkdir(scratch);
  await writeFile(exe, wrapper);
  await writeFile(raw, payload);

  for (const source of [exe, raw]) {
    const dest = await snapshotPayload(source, scratch, supported);
    assert.deepEqual([dest, await readFile(dest)], [path.join(scratch, 'payload.7z'), payload]);
    await writeFile(dest, 'existing');
    await assert.rejects(snapshotPayload(source, scratch, supported), { code: 'EEXIST' });
    await rm(dest);
  }
  const legacy = path.join(scratch, 'custom.7z');
  assert.equal(await carveSevenZip(exe, legacy, supported.payload), legacy);
  await rm(legacy);

  const sentinel = path.join(scratch, 'unrelated.txt');
  await writeFile(sentinel, 'keep');
  const rejectsCleanly = async (src, pins, reason) => {
    await assert.rejects(snapshotPayload(src, scratch, pins), reason);
    assert.deepEqual([await readdir(scratch), await readFile(sentinel, 'utf8')], [['unrelated.txt'], 'keep']);
  };
  const wrong = Buffer.from(wrapper);
  wrong[wrong.length - 1] ^= 1;
  await writeFile(exe, wrong);
  await rejectsCleanly(exe, supported, /安装包摘要不匹配/);
  await writeFile(exe, wrapper);
  const bad = { ...supported, payload: { ...supported.payload, sha256: pin(Buffer.from('wrong')).sha256 } };
  await rejectsCleanly(exe, bad, /没有找到受支持/);
  await rejectsCleanly(raw, bad, /程序包摘要不匹配/);
  await rejectsCleanly(exe, { payload: supported.payload }, /缺少官方安装包/);
});
