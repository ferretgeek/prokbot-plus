import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile, readdir } from 'node:fs/promises';
import { gunzipSync } from 'node:zlib';
import { applyByteRecipe } from '../../mac/patchers/desktop/release-recipes.mjs';
import { buildRecipe } from '../tools/desktop-recipes/build.mjs';
import { PLATFORM_CHUNKS, SPEC, buildSpec } from '../tools/desktop-recipes/spec.mjs';

const desktop = new URL('../patchers/desktop/', import.meta.url);
const extensions = new URL('../tools/desktop-recipes/extensions/', import.meta.url);
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const manifest = JSON.parse(await readFile(new URL('recipes/manifest.json', desktop), 'utf8'));
const committed = await Promise.all(manifest.files.map(async entry => {
  const bytes = await readFile(new URL(`recipes/${entry.recipe}`, desktop));
  return { entry, bytes, recipe: JSON.parse(gunzipSync(bytes)) };
}));
const addedBytes = recipe => Buffer.concat(recipe.ops.filter(op => op[0] === 'add').map(op => Buffer.from(op[1], 'base64')));

test('the committed Windows recipes are the spec entries in path order', async () => {
  const sorted = [...SPEC].sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  assert.equal(manifest.schema, 'grokbot-desktop-recipes/v1');
  assert.deepEqual(manifest.files.map(entry => [entry.path, entry.source]), sorted.map(entry => [entry.path, entry.source]));
  for (const [index, { entry, bytes, recipe }] of committed.entries()) {
    assert.equal(entry.recipe, `${String(index).padStart(3, '0')}.gbp.gz`);
    assert.equal(entry.newFile, entry.source !== entry.path, entry.path);
    assert.equal(sha(bytes), entry.sha256, entry.recipe);
    assert.equal(recipe.schema, 'grokbot-bytepatch/v1');
    assert.equal(recipe.targetBytes, entry.targetBytes, entry.recipe);
    assert.equal(addedBytes(recipe).length, entry.addedBytes, entry.recipe);
    if (entry.source === null) assert.equal(recipe.sourceSha256, sha(Buffer.alloc(0)));
  }
  const names = (await readdir(new URL('recipes/', desktop))).sort();
  assert.deepEqual(names, [...manifest.files.map(entry => entry.recipe), 'manifest.json'].sort());
});

test('every extension source is carried verbatim by a recipe', async () => {
  const names = await readdir(extensions);
  assert.ok(names.length > 0);
  const targets = [
    { label: 'windows', list: committed },
    ...await Promise.all([
      ['mac-arm64', new URL('../../mac/patchers/desktop/', import.meta.url)],
      ['mac-x64', new URL('../../mac/patchers/desktop/x64/', import.meta.url)],
      ['linux-x64', new URL('../../linux/patchers/desktop/', import.meta.url)],
      ['linux-arm64', new URL('../../linux/patchers/desktop/arm64/', import.meta.url)],
    // The Windows, Android and web packages ship without linux/.
    ].filter(([, dir]) => existsSync(new URL('recipes/manifest.json', dir))).map(async ([label, dir]) => {
      const m = JSON.parse(await readFile(new URL('recipes/manifest.json', dir), 'utf8'));
      const list = await Promise.all(m.files.map(async entry => ({
        entry, recipe: JSON.parse(gunzipSync(await readFile(new URL(`recipes/${entry.recipe}`, dir)))),
      })));
      return { label, list };
    })),
  ];
  for (const name of names) {
    const source = await readFile(new URL(name, extensions));
    for (const { label, list } of targets) {
      const carriers = list.filter(({ recipe }) => addedBytes(recipe).includes(source));
      assert.equal(carriers.length, 1, `${name} is not in exactly one ${label} recipe; rerun windows/tools/desktop-recipes/build.mjs --target ${label}`);
    }
  }
  // 1.12.1 and later keep one settings layout: Updates is a section of General, the Bot's computer
  // a section of Settings > Bot, the account card its own page.
  const localVersion = await readFile(new URL('local-version.js', extensions), 'utf8');
  assert.doesNotMatch(localVersion, /GrokSettingsSection/, 'the local version renders inside the official Updates section of General');
  for (const target of Object.keys(PLATFORM_CHUNKS)) {
    const spec = buildSpec(target), chunks = PLATFORM_CHUNKS[target];
    const general = spec.find(entry => entry.path.endsWith(chunks.generalPane));
    assert.ok(general?.edits.some(edit => edit.text?.includes('anchorId:`grok-bot-updates`') && edit.text.includes('(GrokLocalVersion,{})')),
      `${target}: the Updates section of General must show the local version instead of the updater`);
    const botView = spec.find(entry => entry.path.endsWith(chunks.botView));
    assert.ok(botView?.edits.some(edit => edit.text?.includes('anchorId:`bot-computer`') && edit.text.includes('(GrokRemoteDesktop,{})')),
      `${target}: Settings > Bot must keep the official bot-computer section and open the Host page from it`);
    const connectedAppsSpec = spec.find(entry => entry.path.endsWith(chunks.connectedApps));
    assert.ok(connectedAppsSpec?.edits.some(edit => edit.insertBefore?.includes('platform===`darwin`') && edit.text === 'return null;'),
      `${target}: Connected Apps must hide the unimplemented This Mac device-tool section`);
    assert.ok(connectedAppsSpec?.edits.some(edit => /^var [\w$]+=\[`messages`,`mail`/.test(edit.replace ?? '') && /^var [\w$]+=\[\]$/.test(edit.text ?? '')),
      `${target}: Connected Apps must omit unserved local device tools`);
    // The account card offers the Host connection instead of adding a cloud account.
    const accountSpec = spec.find(entry => entry.path.endsWith(chunks.accountView));
    assert.ok(accountSpec?.edits.some(edit => edit.text?.startsWith('(E=(0,Z.jsxs)(`span`,') && edit.text.includes('(GrokHostConnection,{})')),
      `${target}: account card must offer the Host connection`);
    assert.ok(accountSpec?.edits.some(edit => edit.replace?.includes('id:`MPPZ54`') && edit.text === '(N=null,'),
      `${target}: account card must not offer adding a cloud account`);
    assert.ok(accountSpec?.edits.some(edit => /^\(o=\(0,Z\.jsx\)\([\w$]+,\{\}\),t\[2\]=o\)$/.test(edit.replace ?? '') && edit.text === '(o=null,t[2]=o)'),
      `${target}: the Account page must not show the cloud Team Bot accounts`);
    // No cloud usage or Vault pages, and calls follow the local realtime voice gate. 1.13.1 and
    // later split the app and platform modules into four parts each.
    const app = spec.find(entry => entry.path.endsWith(chunks.eagerApp3));
    assert.ok(app?.edits.some(edit => edit.text === 'case`usage`:case`vault`:return!1;'), `${target}: Usage and Vault settings must stay hidden`);
    // 1.16.0 moves the Bot settings card to part 3; the Bot's voice settings stay in part 2.
    assert.ok(app?.edits.some(edit => edit.text?.includes('(GrokLocalSettings,{agent:n})')), `${target}: the Bot card must keep the Host settings`);
    assert.ok(spec.find(entry => entry.path.endsWith(chunks.eagerApp2))?.edits.some(edit => edit.insertAfter?.startsWith('function ') && edit.text === 'return null;'),
      `${target}: the Bot must not offer voice settings`);
    const platformSpec = spec.find(entry => entry.path.endsWith(chunks.eagerPlatform0));
    assert.ok(platformSpec?.edits.some(edit => edit.text?.includes('(t!==`voiceCalls`||grokVoice)')), `${target}: the voiceCalls capability must follow sand_voice_call`);
    // Imports by exported name must come from the part of the build's shared module that exports
    // them. 1.13.1 and later minify the five renderers alike. Since 1.15.0 the button lives in
    // part 2 with the toggle and dialog; the type styles stay in part 1 (1.16.0 renames all four).
    const imports = spec.flatMap(entry => entry.edits.map(edit => edit.prepend ?? '')).join('\n');
    for (const [name, chunk] of [['Ds as GrokButton', chunks.eagerPlatform2], ['km as GrokType', chunks.eagerPlatform1],
      ['$r as GrokToggle', chunks.eagerPlatform2], ['jo as GrokDialog', chunks.eagerPlatform2]])
      assert.ok(imports.split('\n').some(line => line.includes(name) && line.endsWith(`from './${chunk}';`)), `${target}: ${name} from ${chunk}`);
  }
});

test('a replacement copies the original bytes it shares at either end', () => {
  const source = Buffer.from('let a=1;function f(){return old(x)}export{f};');
  const { recipe, target, added } = buildRecipe({ path: 'fixture.js', edits: [
    { replace: 'return old(x)', text: 'return new(x)' }, { prepend: 'P;' }, { append: ';Z' },
    { insertAfter: 'let a=1;', text: '/*i*/' }] }, source);
  assert.equal(target.toString(), 'P;let a=1;/*i*/function f(){return new(x)}export{f};;Z');
  assert.equal(added, 'P;'.length + '/*i*/'.length + 'new'.length + ';Z'.length);
  assert.deepEqual(applyByteRecipe(source, recipe), target);
  assert.equal(recipe.sourceSha256, sha(source));
  assert.equal(recipe.targetSha256, sha(target));
});

test('a missing or repeated anchor and overlapping edits are refused', () => {
  const source = Buffer.from('abcd abcd efgh');
  assert.throws(() => buildRecipe({ path: 'x', edits: [{ replace: 'abcd', text: '' }] }, source), /not unique/);
  assert.throws(() => buildRecipe({ path: 'x', edits: [{ insertBefore: 'zzz', text: '' }] }, source), /not found/);
  assert.throws(() => buildRecipe({ path: 'x', edits: [{ replace: 'efg', text: '1' }, { replace: 'fgh', text: '2' }] }, source),
    /overlapping/);
});
