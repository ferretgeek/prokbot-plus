import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

const source = await readFile(new URL('../client/compat.js', import.meta.url), 'utf8');
const REMOVE = `
  for (const n of ['at','findLast','findLastIndex','toReversed','toSorted','toSpliced','with']) delete Array.prototype[n];
  delete String.prototype.at; delete Object.hasOwn; delete Promise.withResolvers; delete Promise.try;
  delete Error.isError; delete globalThis.structuredClone;`;

function runCompat({ userAgent = 'Mozilla/5.0 (Linux; Android 12) Chrome/95.0.4638.74 Mobile', boot, old = false, preamble = '' } = {}) {
  const ctx = vm.createContext({
    NodeURL: URL, getRandomValues: a => crypto.getRandomValues(a),
    navigator: { userAgent, language: 'en-US' }, ...(old ? {} : { URL, crypto, structuredClone }),
  });
  if (old) {
    vm.runInContext(REMOVE + `
      globalThis.URL = function URL(u, b) { return arguments.length > 1 ? new NodeURL(u, b) : new NodeURL(u); };
      globalThis.crypto = new (class { getRandomValues(a) { return getRandomValues(a); } })();`, ctx);
  } else {
    vm.runInContext('Promise.try ??= () => {}; Error.isError ??= () => {};', ctx);
  }
  if (boot) ctx.__grokbotAndroidBoot = boot;
  vm.runInContext(preamble + source, ctx, { filename: 'compat.js' });
  return ctx;
}

test('compat polyfills old WebViews, Safari ResizeObserver, keeps modern APIs, and explains errors', async () => {
  const ctx = runCompat({ old: true });
  const run = code => vm.runInContext(code, ctx);
  assert.equal(run('JSON.stringify([[1,2,3].at(-1),[3,1,2].toSorted(),Object.hasOwn({a:1},"a"),URL.canParse("https://a.example/")])'),
    '[3,[1,2,3],true,true]');
  assert.match(run('crypto.randomUUID()'), /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.equal(run('const s={n:1},v={s,a:s};v.self=v;const c=structuredClone(v); c!==v&&c.self===c&&c.s===c.a'), true);
  assert.throws(() => run('structuredClone({ f() {} })'), /could not be cloned/);

  const safari = runCompat({
    userAgent: 'Mozilla/5.0 (iPhone) Version/26.0 Safari/605.1.15',
    preamble: `globalThis.ResizeObserverEntry=class{constructor(w,h){this.contentBoxSize=[{inlineSize:w,blockSize:h}];}};
      globalThis.ResizeObserver=class{observe(_t,o){if(o&&!['content-box','border-box'].includes(o.box))throw new TypeError();this.box=o?.box;}};
      globalThis.devicePixelRatio=3;`,
  });
  assert.equal(vm.runInContext('const o=new ResizeObserver(); o.observe({},{box:"device-pixel-content-box"}); o.box', safari), 'content-box');
  assert.equal(vm.runInContext('JSON.stringify(new ResizeObserverEntry(100.4,50).devicePixelContentBoxSize)', safari), '[{"inlineSize":301,"blockSize":150}]');
  assert.equal(vm.runInContext('__grokbotCompat.added.length', runCompat({ userAgent: 'Chrome/134.0.0.0' })), 0);

  const tooOld = runCompat({
    old: true, userAgent: 'Mozilla/5.0 (Linux; Android 11) Chrome/83.0.4103.106 Mobile',
    boot: { locale: 'zh-CN', appVersion: '1.1.0', sdk: 30 },
  }).__grokbotCompat;
  assert.match(tooOld.explanation()[0], /Chromium 83，太旧.*WebView 89/);
});
