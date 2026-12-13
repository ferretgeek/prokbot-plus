import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile, readdir } from 'node:fs/promises';
import { gunzipSync } from 'node:zlib';
import { applyByteRecipe } from '../../mac/patchers/desktop/release-recipes.mjs';
import { buildRecipe } from '../tools/desktop-recipes/build.mjs';
import { SPEC } from '../tools/desktop-recipes/spec.mjs';

const desktop = new URL('../patchers/desktop/', import.meta.url);
const extensions = new URL('../tools/desktop-recipes/extensions/', import.meta.url);
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const addedBytes = r => Buffer.concat(r.ops.filter(op => op[0] === 'add').map(op => Buffer.from(op[1], 'base64')));

async function loadRecipes(dir) {
  const manifest = JSON.parse(await readFile(new URL('recipes/manifest.json', dir), 'utf8'));
  const items = await Promise.all(manifest.files.map(async entry => {
    const bytes = await readFile(new URL(`recipes/${entry.recipe}`, dir));
    return { entry, bytes, recipe: JSON.parse(gunzipSync(bytes)) };
  }));
  return { manifest, items };
}

test('committed recipes match spec order, digests, extensions across platforms, and buildRecipe contracts', async () => {
  const { manifest, items: committed } = await loadRecipes(desktop);
  const sorted = [...SPEC].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  assert.equal(manifest.schema, 'grokbot-desktop-recipes/v1');
  assert.deepEqual(manifest.files.map(e => [e.path, e.source]), sorted.map(e => [e.path, e.source]));
  for (const [i, { entry, bytes, recipe }] of committed.entries()) {
    assert.deepEqual([entry.recipe, entry.newFile, sha(bytes), recipe.schema, recipe.targetBytes, addedBytes(recipe).length],
      [`${String(i).padStart(3, '0')}.gbp.gz`, entry.source !== entry.path, entry.sha256, 'grokbot-bytepatch/v1', entry.targetBytes, entry.addedBytes], entry.path);
  }
  assert.deepEqual((await readdir(new URL('recipes/', desktop))).sort(), [...manifest.files.map(e => e.recipe), 'manifest.json'].sort());

  const dirs = [
    ['mac-arm64', '../../mac/patchers/desktop/'], ['mac-x64', '../../mac/patchers/desktop/x64/'],
    ['linux-x64', '../../linux/patchers/desktop/'], ['linux-arm64', '../../linux/patchers/desktop/arm64/'],
  ].map(([l, rel]) => [l, new URL(rel, import.meta.url)]).filter(([, d]) => existsSync(new URL('recipes/manifest.json', d)));
  const targets = [
    { label: 'windows', list: committed },
    ...await Promise.all(dirs.map(async ([label, d]) => ({ label, list: (await loadRecipes(d)).items }))),
  ];
  for (const name of await readdir(extensions)) {
    const src = await readFile(new URL(name, extensions));
    for (const { label, list } of targets) {
      assert.equal(list.filter(({ recipe }) => addedBytes(recipe).includes(src)).length, 1, `${name} (${label})`);
    }
  }

  const source = Buffer.from('let a=1;function f(){return old(x)}export{f};');
  const { recipe, target, added } = buildRecipe({
    path: 'fixture.js',
    edits: [{ replace: 'return old(x)', text: 'return new(x)' }, { prepend: 'P;' }, { append: ';Z' }, { insertAfter: 'let a=1;', text: '/*i*/' }],
  }, source);
  assert.deepEqual([target.toString(), added, applyByteRecipe(source, recipe)], ['P;let a=1;/*i*/function f(){return new(x)}export{f};;Z', 12, target]);
  const bad = Buffer.from('abcd abcd efgh');
  for (const [edits, err] of [[[{ replace: 'abcd', text: '' }], /not unique/], [[{ insertBefore: 'zzz', text: '' }], /not found/], [[{ replace: 'efg', text: '1' }, { replace: 'fgh', text: '2' }], /overlapping/]]) {
    assert.throws(() => buildRecipe({ path: 'x', edits }, bad), err);
  }
});
