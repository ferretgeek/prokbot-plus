import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { BRIDGE_TAGS, stageAndroidArchive, verifyStagedRenderer } from '../patchers/patch.mjs';

const asar = createRequire(new URL('../../mac/patchers/desktop/package.json', import.meta.url))('@electron/asar');
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const html = '<meta http-equiv="Content-Security-Policy" content="frame-src sand-html-preview: sand-canvas: sand-mcp-app:;">'
  + '<script type="module" crossorigin src="./assets/index-f.js"></script>';
const index = 'dist/renderer/index.html';
const renderer = 'assets/index-f.js';

async function fixture(t, { rendererText = 'entry()', preloadPin = 'fixture-preload', recipeHash, recipeTarget = index, newFile = false } = {}) {
  const root = await mkdtemp(path.join(tmpdir(), 'grokbot-android-verify-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const input = path.join(root, 'source');
  const archive = path.join(root, 'fixture.asar');
  const recipes = path.join(root, 'recipes');
  for (const [name, content] of Object.entries({
    [index]: 'orig', [`dist/renderer/${renderer}`]: rendererText, 'dist/renderer/assets/unused.bin': 'unrelated',
    'dist/electron-preload/preload.cjs': 'fixture-preload', 'dist/electron-preload/preload-vnc.cjs': 'fixture-vnc',
  })) {
    await mkdir(path.dirname(path.join(input, name)), { recursive: true });
    await writeFile(path.join(input, name), content);
  }
  await asar.createPackage(input, archive);
  const bytes = Buffer.from(html);
  const recipe = gzipSync(JSON.stringify({
    schema: 'grokbot-bytepatch/v1', sourceBytes: 4, sourceSha256: sha('orig'),
    targetBytes: bytes.length, targetSha256: recipeHash ?? sha(bytes), ops: [['add', bytes.toString('base64')]],
  }));
  await mkdir(recipes);
  await writeFile(path.join(recipes, 'one.gz'), recipe);
  await writeFile(path.join(recipes, 'manifest.json'), JSON.stringify({
    schema: 'grokbot-desktop-recipes/v1',
    files: [{ source: index, path: recipeTarget, newFile, recipe: 'one.gz', sha256: sha(recipe) }],
  }));
  return {
    archive, recipes, scratch: path.join(root, 'scratch'),
    build: { rendererIndexSha256: sha(bytes), preloadSha256: sha(preloadPin), vncPreloadSha256: sha('fixture-vnc') },
    patches: [{ file: renderer, sha256: sha(rendererText), edits: [['entry()', 'checked()']] }],
  };
}

test('staging replays selected ASAR members in verify-only, extracts all for build, and fails closed on drift', async t => {
  const stage = (f, verifyOnly = true) => stageAndroidArchive(asar, f.archive, f.scratch, f.recipes, verifyOnly, f.patches);
  const replay = f => verifyStagedRenderer(path.join(f.scratch, 'dist'), f.build, f.patches);
  const f = await fixture(t);
  const unused = 'dist/renderer/assets/unused.bin';
  assert.equal(await stage(f), 1);
  assert.deepEqual(await replay(f), { preload: 'fixture-preload', vncPreload: 'fixture-vnc' });
  const checked = await readFile(path.join(f.scratch, index), 'utf8');
  assert.ok(checked.includes(BRIDGE_TAGS) && checked.includes('sand-mcp-app: http://127.0.0.1:*;'));
  assert.equal(await readFile(path.join(f.scratch, 'dist/renderer', renderer), 'utf8'), 'checked()');
  await assert.rejects(readFile(path.join(f.scratch, unused)), { code: 'ENOENT' });

  const forBuild = { ...f, scratch: `${f.scratch}-build` };
  await stage(forBuild, false);
  await replay(forBuild);
  assert.equal(await readFile(path.join(forBuild.scratch, unused), 'utf8'), 'unrelated');

  await assert.rejects(stage(await fixture(t, { recipeHash: sha('wrong') })), /Patch output fingerprint mismatch/);
  await assert.rejects(stage(await fixture(t, { recipeTarget: unused, newFile: true })), /destination already exists/);
  for (const [variant, reason] of [[{ preloadPin: 'wrong' }, /preload\.cjs/], [{ rendererText: 'entry() + entry()' }, /锚点不唯一/]]) {
    const v = await fixture(t, variant);
    await stage(v);
    await assert.rejects(replay(v), reason);
  }
});
