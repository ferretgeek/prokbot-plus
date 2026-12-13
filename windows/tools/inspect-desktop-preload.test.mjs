import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const tool = fileURLToPath(new URL('./inspect-desktop-preload.mjs', import.meta.url));

function runInspect(t, bytes, expected) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'desktop-preload-fixture-'));
  const file = path.join(dir, 'fixture.cjs');
  writeFileSync(file, bytes);
  t.after(() => { unlinkSync(file); rmdirSync(dir); });
  return spawnSync(process.execPath, ['--expose-internals', tool, file, expected], { encoding: 'utf8', timeout: 5000 });
}

test('preload inspector validates full digest and UTF-8 JS, and parses syntax without executing it', t => {
  const invalid = Buffer.from('not valid source {');
  const utf8 = Buffer.from([0xff]);
  for (const [bytes, sha, pattern] of [
    [invalid, 'a1', /expected SHA-256/],
    [invalid, digest(Buffer.from('other')), /mismatch/],
    [invalid, digest(invalid), /unexpected token/i],
    [utf8, digest(utf8), /utf-8/i],
  ]) {
    const res = runInspect(t, bytes, sha);
    assert.deepEqual([res.status, res.stdout], [1, '']);
    assert.match(res.stderr, pattern);
  }

  const bytes = Buffer.from([
    "throw new Error('fixture must not execute');",
    "port.sendSync('sand:boot-snapshot-sync'); port.send('sand:coordinator-port-request');",
    "port.invoke(prefix + 'dune-rpc:main:probe'); // port.on('sand:coordinator-port', cb);",
    "const frames = [{ kind: 'lifecycle', phase: 'hello', protocolVersion: 8 }, { kind: 'lifecycle', phase: 'ready', protocolVersion: cfg }];",
  ].join('\n'));
  const cli = runInspect(t, bytes, digest(bytes).toUpperCase());
  assert.equal(cli.status, 0, cli.stderr);
  const res = JSON.parse(cli.stdout);
  assert.deepEqual(res.channels['sand:boot-snapshot-sync'].observedMembers, ['sendSync']);
  assert.deepEqual(res.channels['sand:coordinator-port-request'].observedMembers, ['send']);
  assert.deepEqual(res.channels['sand:coordinator-port'].observedMembers, []);
  assert.deepEqual(Object.fromEntries(res.lifecycle.map(p => [p.phase, p.literalVersion])), { hello: 8, ready: null });
  assert.deepEqual([res.literalProtocolVersions, res.legacyMethodCount, res.nativeVerified, res.sha256], [[8], 0, false, digest(bytes)]);
});
