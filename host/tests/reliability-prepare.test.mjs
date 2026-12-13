import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { appendFile, copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, posix } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { tempDir } from './fixtures.mjs';

const host = fileURLToPath(new URL('..', import.meta.url));
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

test('runtime modules pinned by the reliability manifest recipe match host/runtime', async () => {
  const recipe = JSON.parse(gunzipSync(await readFile(join(host, 'recipes/host/release-reliability__manifest.json.gbp.gz'))));
  const added = Buffer.concat(recipe.ops.filter(op => op[0] === 'add').map(op => Buffer.from(op[1], 'base64'))).toString();
  const pins = new Map([...added.matchAll(/"name": "runtime\/([^"]+)",\s*"sha256": "([0-9a-f]{64})"/g)].map(m => [m[1], m[2]]));
  assert.ok(pins.size > 0, 'no runtime pins found');
  const hint = 'regenerate host/recipes/host/release-reliability__manifest.json.gbp.gz (docs/ARCHITECTURE.md)';
  for (const [name, expected] of pins) {
    const bytes = await readFile(join(host, 'runtime', name));
    assert.equal(sha256(bytes), expected, `host/runtime/${name} changed: ${hint}`);
    for (const match of bytes.toString().matchAll(/["'](\.{1,2}\/[^"'\n]+\.mjs)["']/g)) {
      const imported = posix.join(posix.dirname(name), match[1]);
      assert.ok(pins.has(imported), `host/runtime/${name} now imports ${imported}: ${hint}`);
    }
  }
});

test('startup refuses edited runtime dependencies, edited prepared cache, and digest mismatch', async t => {
  const root = await tempDir(t, 'reliability-prepare-');
  const runtime = join(root, 'runtime'), seed = join(root, 'seed/release-reliability'), state = join(root, 'state');
  for (const dir of [join(runtime, 'reliability'), join(runtime, 'sub'), seed, state]) await mkdir(dir, { recursive: true });
  for (const name of ['prepare.mjs', 'seed-manifest.mjs']) {
    await copyFile(join(host, 'runtime/reliability', name), join(runtime, 'reliability', name));
  }
  for (const [file, body] of [
    [join(runtime, 'dep.mjs'), "export { leaf } from './sub/leaf.mjs';\n"],
    [join(runtime, 'sub/leaf.mjs'), 'export const leaf = 1;\n'], [join(runtime, 'unused.mjs'), 'export const unused = 1;\n'],
    [join(seed, 'host-library-reliable.cjs'), 'module.exports = {};\n'], [join(seed, 'data.json'), '{}\n'],
    [join(seed, 'module.mjs'), 'import { leaf } from "file:///opt/grokbot/runtime/dep.mjs";\nexport default leaf;\n'],
  ]) await writeFile(file, body);

  const { writeSeedManifest } = await import(pathToFileURL(join(runtime, 'reliability/seed-manifest.mjs')).href);
  const { prepareHostReliability } = await import(pathToFileURL(join(runtime, 'reliability/prepare.mjs')).href);
  const manifest = await writeSeedManifest(seed, runtime, { name: 'fixture' });
  const prepared = await prepareHostReliability(state);
  await prepareHostReliability(state);
  assert.deepEqual([manifest.runtimeFiles.map(f => f.name), manifest.status.digest, prepared.directory, prepared.libraryPath], [
    ['runtime/dep.mjs', 'runtime/sub/leaf.mjs'], manifest.digest,
    join(state, 'reliable-core', manifest.digest.slice(0, 20)), join(state, 'host-library-reliable.cjs'),
  ]);

  const cached = join(prepared.directory, 'data.json');
  await appendFile(cached, ' ');
  await assert.rejects(prepareHostReliability(state), /Prepared runtime cache edited: data\.json/);
  await writeFile(cached, '{}\n');
  await appendFile(join(runtime, 'sub/leaf.mjs'), '// edited\n');
  await assert.rejects(prepareHostReliability(state), /dependency integrity failure: runtime\/sub\/leaf\.mjs/);
  await writeFile(join(runtime, 'sub/leaf.mjs'), 'export const leaf = 1;\n');
  await writeFile(join(seed, 'manifest.json'), JSON.stringify({ ...manifest, digest: '0'.repeat(64) }));
  await assert.rejects(prepareHostReliability(state), /identity mismatch/);
});
