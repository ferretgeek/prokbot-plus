import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { unpackOriginal } from '../patchers/desktop/original.mjs';
import { checkOutputLocation, publishBuild, writeNewFile, writeSetup } from '../patchers/desktop/output.mjs';

const sha = data => createHash('sha256').update(data).digest('hex');

test('setup assembly, failed extraction, atomic publish rollback, output guards, and CLI safety', async t => {
  const root = await mkdtemp(path.join(await realpath(os.tmpdir()), 'grokbot-patch-io-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const out = path.join(root, 'setup.exe');
  const stub = path.join(root, 'stub');
  const archive = path.join(root, 'arch');
  await writeFile(stub, 'stub');
  await assert.rejects(writeNewFile(out, async f => { await f.writeFile('p'); throw new Error('drop'); }), /drop/);
  await assert.rejects(writeSetup(stub, archive, out, 3), { code: 'ENOENT' });
  await writeFile(archive, 'zip');
  await assert.rejects(writeSetup(stub, archive, out, 4), /Incomplete/);
  await writeSetup(stub, archive, out, 3);
  const data = await readFile(out);
  assert.deepEqual([data.subarray(0, -32).toString(), data.readBigUInt64LE(data.length - 32),
    data.readBigUInt64LE(data.length - 24), data.subarray(-16).toString()], ['stubzip', 4n, 3n, 'GROKBOT-SETUP-V1']);
  await assert.rejects(writeSetup(stub, archive, out, 3), { code: 'EEXIST' });

  const broken = path.join(root, 'broken.7z');
  const scratch = path.join(root, 'scratch');
  await mkdir(path.join(scratch, 'original'), { recursive: true });
  await writeFile(path.join(scratch, 'original', 'note'), 'personal');
  const badBytes = Buffer.from('not an archive');
  await writeFile(broken, badBytes);
  await assert.rejects(unpackOriginal(broken, scratch, { payload: { bytes: badBytes.length, sha256: sha(badBytes) } }), /无法解压/);
  assert.equal(await readFile(path.join(scratch, 'original', 'note'), 'utf8'), 'personal');

  const stage = path.join(root, 'stage');
  const app = path.join(root, 'app');
  const build = path.join(stage, 'portable');
  await mkdir(build, { recursive: true });
  await mkdir(app);
  await writeFile(path.join(app, 'personal'), 'keep');
  await writeFile(path.join(build, 'app'), 'new');
  const zip = path.join(root, 'out.zip');
  const report = path.join(root, 'report');
  const files = [zip, report].map(d => ({ destination: d, source: path.join(stage, path.basename(d)), sha256: sha('artifact') }));
  for (const { source } of files) await writeFile(source, 'artifact');
  await writeFile(report, 'preexisting');
  await assert.rejects(publishBuild(build, app, files), { code: 'EEXIST' });
  await assert.rejects(readFile(zip), { code: 'ENOENT' });
  await rm(report);
  await assert.rejects(publishBuild(build, app, files));
  assert.equal(await readFile(path.join(app, 'personal'), 'utf8'), 'keep');
  await publishBuild(build, path.join(root, 'fresh'), files);
  assert.deepEqual([await readFile(path.join(root, 'fresh', 'app'), 'utf8'), await readFile(zip, 'utf8')], ['new', 'artifact']);

  const src = path.join(root, 'input');
  const alias = path.join(root, 'alias');
  await mkdir(src);
  const exe = path.join(src, 'Grok Bot.exe');
  await writeFile(exe, 'synthetic exe');
  await symlink(src, alias, process.platform === 'win32' ? 'junction' : 'dir');
  for (const o of [src, path.join(alias, 'new')]) await assert.rejects(checkOutputLocation(src, o, []), /source/);
  await assert.rejects(checkOutputLocation(src, root, [alias]), /source/);
  await checkOutputLocation(src, path.join(root, 'out'), [path.join(root, 'out', 'app')]);

  const cli = fileURLToPath(new URL('../patchers/desktop/patch.mjs', import.meta.url));
  await assert.rejects(
    promisify(execFile)(process.execPath, [cli, '--source', exe, '--output', path.join(src, 'output'), '--verify-only'], { windowsHide: true }),
    e => e.code === 1 && /摘要不匹配/.test(e.stderr),
  );
  assert.equal(await readFile(exe, 'utf8'), 'synthetic exe');
});
