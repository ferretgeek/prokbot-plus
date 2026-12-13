import test from 'node:test';
import assert from 'node:assert/strict';
import { open, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const linuxRoot = fileURLToPath(new URL('../', import.meta.url));
const repoRoot = path.resolve(linuxRoot, '..');

test('Linux builds have pinned .deb metadata and right-arch ELF Tailcats', async () => {
  for (const b of [
    { arch: 'x64', inputs: 'patchers/desktop', tailcat: 'host/bin/grokbot-tailcat', machine: 0x3e, suffix: '_amd64.deb' },
    { arch: 'arm64', inputs: 'patchers/desktop/arm64', tailcat: 'host/bin/linux-arm64/grokbot-tailcat', machine: 0xb7, suffix: '_arm64.deb' },
  ]) {
    const sup = JSON.parse(await readFile(path.join(linuxRoot, b.inputs, 'supported.json'), 'utf8'));
    assert.ok(sup.architecture === b.arch && sup.archive.url.endsWith(b.suffix), b.arch);
    for (const v of [sup.exeSha256, sup.asarSha256, sup.preloadSha256, sup.archive.sha256, sup.payload.sha256]) {
      assert.match(v, /^[0-9a-f]{64}$/, b.arch);
    }
    const h = await open(path.join(repoRoot, b.tailcat), 'r');
    const hdr = Buffer.alloc(20);
    try { await h.read(hdr, 0, 20, 0); } finally { await h.close(); }
    assert.deepEqual([hdr.subarray(0, 4).toString('hex'), hdr[4], hdr[5], hdr.readUInt16LE(18)], ['7f454c46', 2, 1, b.machine], b.tailcat);
  }
});
