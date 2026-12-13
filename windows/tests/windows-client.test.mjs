import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { inflateRawSync } from 'node:zlib';
import { align, mapRange } from '../tools/byte-align.mjs';
import { replaceAsarIntegrity } from '../patchers/desktop/pe.mjs';
import { writeZip } from '../patchers/desktop/zip.mjs';
import { titleBarOverlay, windowChrome } from '../../mac/clients/desktop/platform.mjs';
import { findCodex, windowsNativeCodex } from '../../mac/clients/desktop/codex-process.mjs';
import { loadLocalExecDaemon } from '../../mac/clients/desktop/local-exec.mjs';

const pad = t => `${'/* shared prefix anchor */'.repeat(3)}${t}${'/* shared suffix anchor */'.repeat(3)}`;

test('ZIP safety/round-trip, byte-align, PE ASAR integrity, chrome, Codex paths, and UTF-8 daemon', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'grokbot-win-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const keep = path.join(root, 'keep.zip');
  const partial = path.join(root, 'partial.zip');
  await writeFile(keep, 'keep');
  await assert.rejects(writeZip(path.join(root, 'absent'), keep, { prefix: 't' }), { code: 'EEXIST' });
  await assert.rejects(writeZip(path.join(root, 'absent'), partial, { prefix: 't' }), { code: 'ENOENT' });
  await assert.rejects(readFile(partial), { code: 'ENOENT' });

  const source = path.join(root, 'app');
  const archive = path.join(root, 'out.zip');
  await mkdir(path.join(source, 'resources', '中文'), { recursive: true });
  await writeFile(path.join(source, 'resources', '中文', 'note.txt'), 'hello');
  assert.equal((await writeZip(source, archive, { prefix: 'Grok Bot Local', comment: '0.71.2' })).entries, 1);
  const bytes = await readFile(archive);
  const end = bytes.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  assert.equal(bytes.toString('utf8', end + 22), '0.71.2');
  const at = bytes.readUInt32LE(end + 16);
  const loc = bytes.readUInt32LE(at + 42);
  const start = loc + 30 + bytes.readUInt16LE(loc + 26) + bytes.readUInt16LE(loc + 28);
  const body = bytes.subarray(start, start + bytes.readUInt32LE(at + 20));
  const content = bytes.readUInt16LE(at + 10) === 8 ? inflateRawSync(body) : body;
  assert.equal(bytes.toString('utf8', at + 46, at + 46 + bytes.readUInt16LE(at + 28)), 'Grok Bot Local/resources/中文/note.txt');
  assert.equal(content.toString(), 'hello');

  const mac = Buffer.from(pad('modules=[{get Code(){return Re}},{get i18n(){return lt}},de,gwe];'));
  const win = Buffer.from(pad('modules=[de,gwe,{get i18n(){return lt}},{get Code(){return Re}}];'));
  const [[off, len], ...rest] = mapRange(0, mac.length, align(mac, win), { a: mac.length, b: win.length });
  assert.deepEqual([rest, win.subarray(off, off + len).toString()], [[], win.toString()]);
  const idA = Buffer.from(pad('buildId:"ffcda8af-8cbf-49a2-b000-103a5e37f6c9"'));
  const idB = Buffer.from(pad('buildId:"41293fa0-ee0c-4047-9034-d6ce50700913"'));
  assert.throws(() => mapRange(0, idA.indexOf('ffcda8af') + 4, align(idA, idB), { a: idA.length, b: idB.length }), /platform/);

  const orig = 'a'.repeat(64);
  const repl = 'b'.repeat(64);
  const exe = Buffer.from(`MZ....[{"file":"resources\\\\app.asar","alg":"SHA256","value":"${orig}"}]....`, 'latin1');
  assert.ok(replaceAsarIntegrity(exe, orig, repl).toString('latin1').includes(repl));
  assert.throws(() => replaceAsarIntegrity(exe, 'c'.repeat(64), repl), /does not match/);

  assert.deepEqual([titleBarOverlay('#111111'), titleBarOverlay('#ffffff'), titleBarOverlay('#111111', true).height, windowChrome('#111111', 'win32').frame],
    [{ color: '#111111', symbolColor: '#FFFFFF', height: 51 }, { color: '#ffffff', symbolColor: '#000000', height: 51 }, 43, false]);
  assert.ok(windowsNativeCodex('C:\\npm', 'x64')[0].endsWith('x86_64-pc-windows-msvc\\bin\\codex.exe'));
  assert.ok(windowsNativeCodex('C:\\npm', 'arm64')[0].endsWith('aarch64-pc-windows-msvc\\bin\\codex.exe'));

  const daemon = path.join(root, 'main.cjs');
  await writeFile(daemon, `class e3 { constructor(e,r,n,i,s,o,a) { this.utf8 = o; this.keep = a; } }
function iZe(t) { let i = {}, s = !0; return new e3(i,t,t,void 0,void 0,void 0,s); }
module.exports = { make: iZe };`);
  assert.deepEqual([loadLocalExecDaemon(daemon, 'win32').make('w').utf8, loadLocalExecDaemon(daemon, 'darwin').make('m').utf8], [true, undefined]);
});

test('the npm Codex launcher resolves to its native Windows binary', { skip: process.platform !== 'win32' }, async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'grokbot-codex-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const native = windowsNativeCodex(root)[0];
  await mkdir(path.dirname(native), { recursive: true });
  await writeFile(native, '');
  await writeFile(path.join(root, 'codex.cmd'), '@echo off');
  assert.equal(await findCodex({ platform: 'win32', env: { PATH: root } }), native);
});
