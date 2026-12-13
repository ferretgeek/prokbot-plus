import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { withInstallerDiagnostic } from '../patchers/desktop/input-diagnostic.mjs';
import { selectWindowsRelease, windowsInputs, windowsReleaseFor, windowsReleases } from '../patchers/desktop/inputs.mjs';

const repo = new URL('../../', import.meta.url);
const pin = data => ({ bytes: data.length, sha256: createHash('sha256').update(data).digest('hex') });
const VERSIONS = [
  '1.11.1', '1.11.0', '1.10.2', '1.10.1', '1.10.0', '1.9.0',
  '1.7.0', '1.6.0', '1.4.0', '1.3.0', '1.2.3', '1.1.0', '0.71.2',
];

test('Windows release ordering, hash selection, committed pins, and bilingual unknown-installer diagnostics', async t => {
  const root = await fs.mkdtemp(path.join(await fs.realpath(tmpdir()), 'grokbot-diag-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const bytes = { '2.0.0': Buffer.from('recommended'), '1.0.0': Buffer.from('older') };
  const asar = { '2.0.0': Buffer.from('asar 2'), '1.0.0': Buffer.from('asar 1') };
  const rel = v => ({ version: v, architecture: 'x64', archive: pin(bytes[v]), payload: pin(Buffer.from(`p ${v}`)), asarSha256: pin(asar[v]).sha256 });
  await fs.writeFile(path.join(root, 'supported.json'), JSON.stringify(rel('2.0.0')));
  await fs.mkdir(path.join(root, '1.0.0'));
  await fs.writeFile(path.join(root, '1.0.0', 'supported.json'), JSON.stringify(rel('1.0.0')));

  const synthetic = await windowsReleases(root);
  assert.deepEqual(synthetic.map(r => r.supported.version), ['2.0.0', '1.0.0']);
  await assert.rejects(windowsInputs('../2.0.0', root), /Invalid Windows version/);

  const oldExe = path.join(root, 'older.exe');
  const install = path.join(root, 'installed');
  await fs.writeFile(oldExe, bytes['1.0.0']);
  await fs.mkdir(path.join(install, 'resources'), { recursive: true });
  await fs.writeFile(path.join(install, 'resources/app.asar'), asar['1.0.0']);
  const vOf = async s => (await windowsReleaseFor(s, synthetic)).supported.version;
  assert.deepEqual([await vOf(undefined), await vOf(oldExe), await vOf(install)], ['2.0.0', '1.0.0', '1.0.0']);
  await fs.writeFile(path.join(root, '1.0.0', 'supported.json'), JSON.stringify({ version: '1.5.0' }));
  await assert.rejects(windowsReleases(root), /are for 1\.5\.0, not 1\.0\.0/);

  const releases = await windowsReleases();
  assert.deepEqual(releases.map(r => r.supported.version), VERSIONS);
  const digests = releases.flatMap(r => [r.supported.archive.sha256, r.supported.payload.sha256, r.supported.asarSha256]);
  assert.equal(new Set(digests).size, digests.length);
  assert.equal((await selectWindowsRelease({})).supported.version, VERSIONS[0]);
  await assert.rejects(selectWindowsRelease({ version: '0.70.0' }), /不支持 Grok Bot 0\.70\.0/);

  const openMock = t.mock.method(fs, 'open');
  const readMock = t.mock.method(fs, 'readFile');
  syncBuiltinESMExports();
  t.after(() => { openMock.mock.restore(); readMock.mock.restore(); syncBuiltinESMExports(); });
  const cause = new Error('官方安装包摘要不匹配。');
  await assert.rejects(
    withInstallerDiagnostic(Promise.reject(cause), 'C:\\Downloads\\Setup.EXE', releases[0].supported, VERSIONS),
    err => err.cause === cause && /未进入配对/.test(err.message) && /Pairing did not run\./.test(err.message),
  );
  assert.deepEqual([openMock.mock.callCount(), readMock.mock.callCount()], [0, 0]);
});

test('Windows CLI explains unknown installer and leaves output untouched', { skip: process.platform !== 'win32' }, async t => {
  const root = await fs.mkdtemp(path.join(await fs.realpath(tmpdir()), 'grokbot-diag-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const output = path.join(root, 'output');
  const source = path.join(root, `Grok_Bot_${VERSIONS[0]}_Setup.exe`);
  const keep = `GrokBotLocal-${VERSIONS[0]}-x64.patch.json`;
  await fs.mkdir(output);
  await fs.writeFile(path.join(output, keep), 'previous build');
  await fs.writeFile(source, Buffer.alloc(4096, 'x'));
  const patcher = fileURLToPath(new URL('windows/patchers/desktop/patch.mjs', repo));
  await assert.rejects(
    promisify(execFile)(process.execPath, [patcher, '--source', source, '--output', output], { cwd: root, windowsHide: true }),
    err => err.code === 1 && err.stdout === '' && /Pairing did not run\./.test(err.stderr),
  );
  assert.equal(await fs.readFile(path.join(output, keep), 'utf8'), 'previous build');
});
