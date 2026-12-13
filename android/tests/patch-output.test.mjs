import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { checkBuildOutput, writeBuildOutput } from '../patchers/output.mjs';
import { windowsInputs } from '../../windows/patchers/desktop/inputs.mjs';

const script = fileURLToPath(new URL('../patchers/patch.mjs', import.meta.url));
const run = (...args) => promisify(execFile)(process.execPath, [script, ...args], { windowsHide: true });

test('CLI guards, atomic rollback, and output overlap checks protect existing files', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'grokbot-patch-output-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const input = path.join(root, 'fixture.exe');
  const output = path.join(root, 'output');
  const shell = path.join(root, 'unreviewed.apk');
  await mkdir(output);
  await writeFile(path.join(output, 'keep'), 'original');
  await writeFile(input, 'not an installer');
  await writeFile(shell, 'unreviewed');
  await assert.rejects(run('--source', input, '--output', output, '--force'), e => e.code === 1 && /摘要不匹配/.test(e.stderr));
  await assert.rejects(run('--verify-only', '--shell', shell, '--source', input, '--output', output),
    e => e.code === 1 && /外壳 APK 摘要不匹配/.test(e.stderr) && !e.stdout.includes('"verified"'));
  assert.equal(await readFile(path.join(output, 'keep'), 'utf8'), 'original');

  const apk = path.join(root, 'fixture.apk');
  const report = path.join(root, 'report.json');
  const entries = [{ target: apk, bytes: 'new APK' }, { target: report, bytes: 'new report' }];
  await mkdir(report);
  await assert.rejects(writeBuildOutput(root, entries, false), /输出已存在/);
  await writeFile(apk, 'previous APK');
  await assert.rejects(writeBuildOutput(root, entries, true), /不是普通文件/);
  assert.equal(await readFile(apk, 'utf8'), 'previous APK');
  const manifest = path.join(root, 'fixture.json');
  await writeBuildOutput(root, [entries[0], { ...entries[1], target: manifest }], true);
  assert.deepEqual([await readFile(apk, 'utf8'), await readFile(manifest, 'utf8')], ['new APK', 'new report']);

  const src = path.join(root, 'original');
  const key = path.join(root, 'signing.json');
  await mkdir(src);
  await checkBuildOutput({ source: src, shell, key, targets: [path.join(root, 'new', 'output.apk')], force: true });
  for (const target of [key, shell, path.join(src, 'new', 'output.apk')]) {
    await assert.rejects(checkBuildOutput({ source: src, shell, key, targets: [target], force: true }), /重叠/);
  }
});

const source = process.env.PROKBOT_ANDROID_TEST_SOURCE;
test('verify-only writes nothing; blocked manifest cannot replace prior APK under --force',
  { skip: !source && 'set PROKBOT_ANDROID_TEST_SOURCE to a pinned local installer' }, async t => {
    const root = await mkdtemp(path.join(tmpdir(), 'grokbot-patch-output-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const output = path.join(root, 'output');
    const args = ['--source', source, '--output', output, '--signing-key', path.join(root, 'key.json')];
    const { verified, shell, rendererVersion } = JSON.parse((await run(...args, '--verify-only')).stdout);
    const android = JSON.parse(await readFile(new URL('../patchers/supported.json', import.meta.url), 'utf8'));
    assert.deepEqual([verified, rendererVersion, await readdir(root)], [true, android.desktopVersion, []]);
    const base = `GrokBotLocal-${shell.versionName}-android`;
    const apk = path.join(output, `${base}.apk`);
    await mkdir(path.join(output, `${base}.patch.json`), { recursive: true });
    await writeFile(apk, 'previous build');
    await assert.rejects(run(...args, '--force'), { code: 1 });
    assert.equal(await readFile(apk, 'utf8'), 'previous build');
  });
