import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { extractDebPayload, listArEntries } from '../patchers/desktop/deb.mjs';
import {
  apparmorProfile, desktopEntry, installScript, launcherScript, setupAppArmorScript, uninstallScript,
} from '../patchers/desktop/launcher.mjs';
import { connectWindowChrome, windowChrome } from '../../mac/clients/desktop/platform.mjs';
import { credentialUnavailableText, ensureCredentialEncryption } from '../../mac/clients/desktop/connection.mjs';
import { spawnSoundPlayer } from '../../mac/clients/desktop/sounds.mjs';
import { setLocaleSource } from '../../mac/clients/desktop/i18n.mjs';

const sha = bytes => createHash('sha256').update(bytes).digest('hex');

test('deb ar parser, Linux chrome/keyring/sound fallbacks, desktop entry, and install/uninstall safety', async t => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'grokbot-linux-test-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const payload = Buffer.from('synthetic-data-tar-xz-bytes');
  const arPart = (name, data) => {
    const buf = Buffer.from(data);
    const hdr = Buffer.alloc(60, 0x20);
    hdr.write(`${name.padEnd(16)}0           0     0     100644  ${String(buf.length).padEnd(10)}\`\n`, 'ascii');
    return Buffer.concat([hdr, buf, ...(buf.length % 2 ? [Buffer.from('\n')] : [])]);
  };
  const debBytes = Buffer.concat([Buffer.from('!<arch>\n'), arPart('debian-binary/', '2.0\n'), arPart('data.tar.xz/', payload)]);
  const debFile = path.join(root, 'fixture.deb');
  const out = path.join(root, 'data.tar.xz');
  await writeFile(debFile, debBytes);
  assert.deepEqual([...(await listArEntries(debFile)).keys()], ['debian-binary', 'data.tar.xz']);
  const sup = {
    version: '1.2.3', architecture: 'x64',
    archive: { bytes: debBytes.length, sha256: sha(debBytes) },
    payload: { name: 'data.tar.xz', bytes: payload.length, sha256: sha(payload) },
  };
  await extractDebPayload(debFile, out, sup);
  assert.deepEqual(await readFile(out), payload);

  const tampered = Buffer.from(debBytes);
  tampered[tampered.length - 2] ^= 1;
  await writeFile(debFile, tampered);
  await assert.rejects(extractDebPayload(debFile, out, sup), /摘要不匹配/);
  await writeFile(debFile, debBytes);
  await assert.rejects(extractDebPayload(debFile, out, { ...sup, payload: { ...sup.payload, sha256: '0'.repeat(64) } }), /数据归档摘要不匹配/);
  await writeFile(path.join(root, 'bad.deb'), 'not-an-ar');
  await assert.rejects(listArEntries(path.join(root, 'bad.deb')), /ar/);

  assert.deepEqual([windowChrome('#111111', 'linux').frame, connectWindowChrome('linux').frame], [false, true]);
  setLocaleSource(() => 'en');
  assert.match(credentialUnavailableText('linux'), /GNOME Keyring|KWallet/);
  let plain = false;
  assert.equal(ensureCredentialEncryption({ isEncryptionAvailable: () => plain, getSelectedStorageBackend: () => 'basic_text', setUsePlainTextEncryption: v => { plain = v; } }, 'linux'), true);
  assert.equal(ensureCredentialEncryption({ isEncryptionAvailable: () => false, getSelectedStorageBackend: () => 'unknown', setUsePlainTextEncryption: () => assert.fail('opted in') }, 'linux'), false);

  const tried = [];
  spawnSoundPlayer('/tmp/ping.wav', {
    platform: 'linux',
    spawnImpl: cmd => {
      tried.push(cmd);
      const child = Object.assign(new EventEmitter(), { kill() {} });
      if (cmd !== 'aplay') queueMicrotask(() => child.emit('error', Object.assign(new Error('missing'), { code: 'ENOENT' })));
      return child;
    },
  });
  await new Promise(r => setTimeout(r, 20));
  assert.deepEqual(tried, ['pw-play', 'paplay', 'aplay']);

  assert.ok(desktopEntry('/home/user/my apps/grokbot-local').includes('Exec="/home/user/my apps/grokbot-local" %U'));
  assert.ok(!desktopEntry('/a/b').includes('x-scheme-handler/grokbot;') && apparmorProfile('/a/grok-bot').includes('userns,'));
  if (process.platform === 'win32') return;
  for (const s of [launcherScript(), installScript(), uninstallScript(), setupAppArmorScript()]) {
    assert.equal(spawnSync('sh', ['-n'], { input: s, encoding: 'utf8' }).status, 0);
  }

  const source = path.join(root, 'grokbot-local');
  const bin = path.join(root, 'bin');
  await mkdir(path.join(source, 'resources'), { recursive: true });
  for (const [name, body, mode] of [
    ['grok-bot', '#!/bin/sh\n', 0o755], ['grokbot-local', launcherScript(), 0o755], ['install.sh', installScript(), 0o755],
    ['uninstall.sh', uninstallScript(), 0o755], ['setup-apparmor.sh', setupAppArmorScript(), 0o755],
    ['resources/app.asar', '', 0o644], ['resources/grokbot-local.patch.json', '{}', 0o644], ['resources/grokbot-tailcat', '', 0o755],
  ]) await writeFile(path.join(source, name), body, { mode });
  const env = { ...process.env, HOME: path.join(root, 'home'), XDG_DATA_HOME: '' };
  const run = (s, ...args) => spawnSync('sh', [path.join(source, s), ...args], { env, encoding: 'utf8' });
  const foreign = path.join(root, 'documents');
  await mkdir(foreign);
  await writeFile(path.join(foreign, 'keep.txt'), 'keep');
  const badInstall = run('install.sh', '--dir', foreign, '--bin-dir', bin);
  assert.notEqual(badInstall.status, 0);
  assert.match(badInstall.stderr, /Refusing to replace/);
  const badUninstall = run('uninstall.sh', '--dir', foreign, '--bin-dir', bin);
  assert.notEqual(badUninstall.status, 0);
  assert.match(badUninstall.stderr, /Refusing to remove/);
  assert.equal(await readFile(path.join(foreign, 'keep.txt'), 'utf8'), 'keep');
  const target = path.join(root, 'my apps', 'grokbot-local');
  assert.equal(run('install.sh', '--dir', target, '--bin-dir', bin).status, 0);
  assert.ok((await readFile(path.join(root, 'home/.local/share/applications/grokbot-local.desktop'), 'utf8')).includes(`Exec="${target}/grokbot-local" %U`));
  assert.equal(run('uninstall.sh', '--dir', target, '--bin-dir', bin).status, 0);
  await assert.rejects(stat(target), { code: 'ENOENT' });
});
