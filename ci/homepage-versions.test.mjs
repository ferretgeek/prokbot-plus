import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { readVersions, render } from './homepage-versions.mjs';

const middle = '<!-- client-badges:end -->\r\n<p>unrelated edit</p>\r\n<!-- client-versions:start -->';
const fixture = `<p>before</p>\n<!-- client-badges:start -->\n${middle}\n<!-- client-versions:end -->\n<p>after</p>\n`;
const winRow = page => page.split('\n').find(l => l.startsWith('| Windows x64 |'));

async function fixtureData() {
  const d = await readVersions();
  d.win = { ...d.win, version: '1.1.0', archive: { ...d.win.archive, sha256: 'a'.repeat(64) } };
  d.winFallback = [{ ...d.win, version: '0.71.2', archive: { ...d.win.archive, sha256: 'b'.repeat(64) } }];
  d.snap = { ...d.snap, windows: { ...d.snap.windows, version: '1.1.0', observedArchiveSha256: 'a'.repeat(64) } };
  return d;
}

test('version matrix renders badges, fallbacks, fail-closed markers, and matches READMEs', async () => {
  const data = await fixtureData();
  for (const [lang, alt] of [['zh', 'Windows 官方 1.1.0 x64'], ['en', 'Windows official 1.1.0 x64']]) {
    const page = render(fixture, lang, data);
    assert.ok(page.includes(`alt="${alt}"`), lang);
    assert.doesNotMatch(winRow(page), /此补丁不支持|not supported by this patch/);
  }
  data.snap.windows = { ...data.snap.windows, version: '0.71.2', observedArchiveSha256: 'b'.repeat(64) };
  assert.doesNotMatch(winRow(render(fixture, 'en', data)), /not supported/);

  for (const change of [{ version: '99.2.1' }, { observedArchiveSha256: '0'.repeat(64) }, { observedArchiveSha256: undefined }]) {
    const base = await fixtureData();
    base.snap.windows = { ...base.snap.windows, ...change };
    assert.match(winRow(render(fixture, 'zh', base)), /此补丁不支持/);
    assert.match(winRow(render(fixture, 'en', base)), /not supported by this patch/);
  }

  const once = render(fixture, 'en', data);
  assert.ok(once.includes(middle));
  assert.equal(render(once, 'en', data), once);

  const real = await readVersions();
  for (const bad of [fixture.replace('<!-- client-badges:start -->', ''), fixture + fixture]) {
    assert.throws(() => render(bad, 'zh', real), /missing or duplicate/);
  }
  for (const [file, lang] of [['README.md', 'zh'], ['README.en.md', 'en']]) {
    const current = await readFile(new URL(`../${file}`, import.meta.url), 'utf8');
    assert.equal(render(current, lang, real), current, `${file}: run node ci/homepage-versions.mjs --write`);
  }
});
