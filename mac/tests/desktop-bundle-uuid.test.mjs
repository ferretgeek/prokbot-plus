import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { patchBundleExecutableUuid } from '../patchers/desktop/bundle-uuid.mjs';

function image(cpu = 0x100000c) {
  const b = Buffer.alloc(96, 0x42);
  for (const [o, v] of [[0, 0xfeedfacf], [4, cpu], [16, 2], [20, 32], [32, 0x1b], [36, 24], [56, 2], [60, 8]]) {
    b.writeUInt32LE(v, o);
  }
  Buffer.from('4c4c44b855553144a1253279409bdc1e', 'hex').copy(b, 40);
  return b;
}

test('variant UUIDs are reproducible, distinct per bundle, and reject malformed Mach-O untouched', async t => {
  const root = await mkdtemp(join(tmpdir(), 'prokbot-uuid-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const orig = image();
  const uuids = [];
  for (const [i, bundle] of ['dev.grokbot.local', 'dev.grokbot.local', 'dev.grokbot.local.helper'].entries()) {
    const f = join(root, `s-${i}`);
    await writeFile(f, orig);
    const [rec] = await patchBundleExecutableUuid(f, bundle);
    uuids.push(rec.after);
    assert.notEqual(rec.before, rec.after);
    const actual = await readFile(f);
    orig.subarray(40, 56).copy(actual, 40);
    assert.deepEqual(actual, orig);
  }
  assert.ok(uuids[0] === uuids[1] && uuids[0] !== uuids[2]);

  const bad = Buffer.alloc(4);
  await writeFile(join(root, 'bad'), bad);
  await assert.rejects(patchBundleExecutableUuid(join(root, 'bad'), 'dev.grokbot.local'), /Mach-O/);
  assert.deepEqual(await readFile(join(root, 'bad')), bad);
});

test('real macOS executable remains runnable after UUID replacement and re-signing', { skip: process.platform !== 'darwin' }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'prokbot-uuid-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const f = join(root, 'true');
  await cp('/usr/bin/true', f);
  const recs = await patchBundleExecutableUuid(f, 'dev.grokbot.uuid-test');
  execFileSync('codesign', ['--force', '--sign', '-', f], { stdio: 'pipe' });
  execFileSync('codesign', ['--verify', '--strict', f], { stdio: 'pipe' });
  const out = execFileSync('dwarfdump', ['--uuid', f], { encoding: 'utf8' });
  for (const { before, after } of recs) assert.ok(out.includes(after) && !out.includes(before));
  execFileSync(f);
});
