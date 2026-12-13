import assert from 'node:assert/strict';
import { open, readFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const mac = fileURLToPath(new URL('../', import.meta.url));
const builds = [
  { arch: 'arm64', inputs: 'patchers/desktop', tailcat: 'dist/network/grokbot-tailcat', cpu: 0x0100000c, feed: 'darwin-arm64' },
  { arch: 'x64', inputs: 'patchers/desktop/x64', tailcat: 'dist/network/x64/grokbot-tailcat', cpu: 0x01000007, feed: 'darwin-x64' },
];

test('Mac builds have pinned inputs, right-arch Mach-O Tailcats, and arm64 codesign pagesize', async () => {
  for (const b of builds) {
    const sup = JSON.parse(await readFile(path.join(mac, b.inputs, 'supported.json'), 'utf8'));
    assert.ok(sup.architecture === b.arch && sup.archive.url.includes(`/${b.feed}/${sup.version}/`), b.arch);
    for (const k of ['asarSha256', 'frameworkSha256', 'preloadSha256']) assert.match(sup[k], /^[0-9a-f]{64}$/);
    const h = await open(path.join(mac, b.tailcat), 'r');
    const hdr = Buffer.alloc(8);
    try { await h.read(hdr, 0, 8, 0); } finally { await h.close(); }
    assert.deepEqual([hdr.readUInt32LE(0), hdr.readUInt32LE(4)], [0xfeedfacf, b.cpu], b.tailcat);
  }
  const patcher = await readFile(path.join(mac, 'patchers/desktop/patch.mjs'), 'utf8');
  assert.match(patcher, /const signPageSize = arch === 'arm64' \? \['--pagesize', '16384'\] : \[\];/);
  assert.equal((patcher.match(/run\('codesign',[^\n]+\.\.\.signPageSize/g) ?? []).length, 2);
});
