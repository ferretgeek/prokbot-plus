import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { createEntry, readZip } from '../patchers/apk.mjs';
import { readPinnedShell } from '../patchers/patch.mjs';
import { checkVersionAdvance, readShellManifest, verifyClientVersions, verifyShellVersion } from '../patchers/shell-version.mjs';
import { windowsInputs } from '../../windows/patchers/desktop/inputs.mjs';

const repo = new URL('../../', import.meta.url);
const text = name => readFile(new URL(name, repo), 'utf8');
const build = JSON.parse(await text('android/patchers/supported.json'));
const { versionName, versionCode } = build.shell;
const apk = fileURLToPath(new URL(build.shell.path, repo));

test('shell metadata, bundled APK, manifest verification, and versionCode monotonicity', async () => {
  const gradle = await text('android/shell/app/build.gradle.kts');
  assert.deepEqual([...gradle.matchAll(/^\s*versionName\s*=\s*"([^"]+)"\s*$/gm)].map(m => m[1]), [versionName]);
  assert.deepEqual([...gradle.matchAll(/^\s*versionCode\s*=\s*(\d+)\s*$/gm)].map(m => Number(m[1])), [versionCode]);
  assert.equal((await windowsInputs(build.desktopVersion)).supported.version, build.desktopVersion);
  assert.deepEqual((await readPinnedShell(apk, build.shell)).manifest, { packageName: 'dev.grokbot.local', versionName, versionCode });

  const bytes = await readFile(apk);
  const entries = readZip(bytes).entries;
  const actual = readShellManifest(entries);
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const manifest = entries.find(e => e.name === 'AndroidManifest.xml');
  await assert.rejects(readPinnedShell(apk, { ...actual, sha256: '0'.repeat(64) }), /SHA-256|摘要不匹配/);
  await assert.rejects(readPinnedShell(apk, { ...actual, sha256, versionCode: actual.versionCode + 1 }), /version mismatch/);
  assert.throws(() => verifyShellVersion(entries, { ...actual, versionName: `${actual.versionName}.stale` }), /version mismatch/);
  assert.throws(() => readShellManifest([]), /exactly one manifest/);
  assert.throws(() => readShellManifest([createEntry(manifest.name, '<manifest/>')]), /Invalid AndroidManifest/);

  const pin = { shell: actual, desktopVersion: 'fixture.renderer' };
  const record = v => createEntry('assets/web/client/build.json', JSON.stringify(v));
  assert.deepEqual(verifyClientVersions([...entries, record({ shell: { versionName, versionCode }, rendererVersion: pin.desktopVersion })], pin), actual);
  assert.throws(() => verifyClientVersions([...entries, record({ shell: { versionName, versionCode }, rendererVersion: versionName })], pin), /mismatch/);

  const old = { versionName: '0.71.2', versionCode: 7102 };
  assert.doesNotThrow(() => checkVersionAdvance(old, { versionName, versionCode }));
  assert.throws(() => checkVersionAdvance(build.shell, old), /versionCode must increase/);
  assert.throws(() => checkVersionAdvance(build.shell, { versionName: `${versionName}.next`, versionCode }), /must increase/);
});
