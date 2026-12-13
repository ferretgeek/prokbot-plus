import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import vm from 'node:vm';
import { androidRenderers, preloadEdges, preloadMethods, wrapPreload, wrapVncPreload } from '../patchers/patch.mjs';
import { applyPinnedRendererPatch, patchRendererFile, rendererPatches, RENDERER_PATCHES } from '../patchers/renderer-patches.mjs';

const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const client = new URL('../client/', import.meta.url);
const desktop = new URL('../../mac/clients/desktop/', import.meta.url);

test('Android renderer patches fail closed and bridge/VNC IPC contracts hold', { timeout: 5000 }, async t => {
  const supported = JSON.parse(await readFile(new URL('../patchers/supported.json', import.meta.url), 'utf8'));
  const builds = androidRenderers(supported);
  assert.deepEqual([builds.map(b => b.desktopVersion), Object.keys(RENDERER_PATCHES).sort()], [['1.1.0', '0.71.2'], ['0.71.2', '1.1.0']]);
  for (const build of builds) {
    assert.equal(patchRendererFile('assets/unrelated.js', Buffer.from('x'), build.desktopVersion), null);
    for (const p of rendererPatches(build.desktopVersion)) {
      assert.throws(() => patchRendererFile(p.file, Buffer.from('wrong'), build.desktopVersion), /不一致/);
    }
  }
  assert.throws(() => patchRendererFile('assets/unrelated.js', Buffer.from('x'), '0.70.0'), /没有 Windows 0\.70\.0/);

  const mkPatch = (s, edits) => ({ file: 'fixture.js', sha256: sha(s), edits });
  const src = Buffer.from('first :: last');
  const edits = [['first', 'last'], ['last', 'longer tail']];
  for (const order of [edits, edits.toReversed()]) {
    assert.equal(applyPinnedRendererPatch(mkPatch(src, order), src).toString(), 'last :: longer tail');
  }
  for (const [text, badEdits, err] of [['first', [['first', 'new'], ['new', 'final']], /#2/], ['aaa', [['aa', 'x']], /#1/], ['abc', [['ab', 'x'], ['bc', 'y']], /#2/]]) {
    assert.throws(() => applyPinnedRendererPatch(mkPatch(Buffer.from(text), badEdits), Buffer.from(text)), err);
  }

  const preload = `const { ipcRenderer: ipc, contextBridge: world } = require('electron');
    const t = () => ({ noArgs: null, args: () => null }); const d = { getThemeState:t().noArgs, setThemePreference:t().args() };
    world.exposeInMainWorld('desktop', { snapshot: () => ipc.sendSync('sand:boot-snapshot-sync'),
      probe: m => ipc.invoke('dune-rpc:main:probe', m), call: (m, a) => ipc.invoke('dune-rpc:main:m:' + m, a) });
    const edge = n => ({ probe: m => ipc.invoke('dune-rpc:' + n + ':probe', m), call: (m, a) => ipc.invoke('dune-rpc:' + n + ':m:' + m, a) });
    world.exposeInMainWorld('spotlight', edge("spotlight",{methods:{closeSpotlight:t().noArgs}}));`;
  assert.deepEqual([preloadMethods(preload), preloadEdges(preload)], [['getThemeState', 'setThemePreference'], { spotlight: ['closeSpotlight'] }]);

  const dir = await mkdtemp(join(tmpdir(), 'prokbot-renderer-contract-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await cp(client, dir, { recursive: true });
  await mkdir(join(dir, 'desktop'));
  await writeFile(join(dir, 'package.json'), '{"type":"module"}');
  for (const n of ['i18n.mjs', 'connectors.mjs', 'external-url.mjs', 'dictation.mjs']) await cp(new URL(n, desktop), join(dir, 'desktop', n));
  await writeFile(join(dir, 'official-preload.js'), wrapPreload(preload));

  const events = new EventTarget();
  const window = {};
  const globals = {
    window, __grokbotAndroidBoot: { settings: { theme: 'dark' }, systemLocale: 'en' }, grokbotActivityTime: undefined,
    CSS: { supports: () => true }, Node: { ELEMENT_NODE: 1 }, HTMLElement: class {},
    document: { documentElement: { nodeType: 1, classList: { add() {}, toggle() {} }, querySelectorAll: () => [] } },
    addEventListener: events.addEventListener.bind(events), MutationObserver: class { observe() {} disconnect() {} },
    matchMedia: () => ({ matches: false, addEventListener() {} }), requestAnimationFrame: () => 0,
  };
  for (const [k, value] of Object.entries(globals)) {
    const old = Object.getOwnPropertyDescriptor(globalThis, k);
    Object.defineProperty(globalThis, k, { value, writable: true, configurable: true });
    t.after(() => { if (old) Object.defineProperty(globalThis, k, old); else delete globalThis[k]; });
  }
  t.after(() => events.dispatchEvent(new Event('pagehide')));
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.mock.method(globalThis, 'fetch', async (url, { signal }) => url === '/events'
    ? new Promise((_, rej) => signal.addEventListener('abort', () => rej(signal.reason), { once: true }))
    : url === '/local/device' ? new Response(null, { status: 204 }) : Response.json({ displayName: 'Fixture', enabled: false }));

  await import(pathToFileURL(join(dir, 'bridge.js')).href);
  const api = window.desktop;
  assert.deepEqual([window.localBot.platform, api.snapshot().mainEdge, api.snapshot().theme.resolved], ['android', 'served', 'dark']);
  assert.deepEqual([await api.probe('getThemeState'), await api.probe('x'), await api.call('getLocalToolPermission')],
    [{ ok: true, value: true }, { ok: true, value: false }, { ok: true, value: 'never' }]);
  assert.equal((await api.call('setThemePreference', { preference: 'bad' })).failure.code, 'edge/handler-failed');
  assert.equal((await window.spotlight.call('closeSpotlight')).failure.code, 'edge/unknown-method');

  const origin = 'https://workspace.test';
  const msgs = [];
  const styles = [];
  let receive;
  const parent = { postMessage: (v, target) => msgs.push({ target, ...structuredClone(v) }) };
  const doc = Object.assign(new EventTarget(), { readyState: 'loading', createElement: tag => ({ tag }), head: { append: el => styles.push(el) } });
  const ctx = vm.createContext({
    window: { parent, __grokbotAppOrigin: origin, addEventListener: (e, fn) => { if (e === 'message') receive = fn; } },
    document: doc,
  });
  vm.runInContext(await readFile(new URL('vnc-bridge.js', client), 'utf8'), ctx);
  vm.runInContext(wrapVncPreload("const { ipcRenderer, webFrame } = require('electron'); webFrame.insertCSS('#b{}');"
    + "ipcRenderer.once('m', (_e, w) => ipcRenderer.sendToHost('s', w, process.type));"), ctx);
  doc.dispatchEvent(new Event('DOMContentLoaded'));
  for (const [src2, o] of [[{}, origin], [parent, 'https://other.test'], [parent, origin], [parent, origin]]) {
    receive({ source: src2, origin: o, data: { grokbotWebview: 1, type: 'send', channel: 'm', args: [320] } });
  }
  assert.deepEqual([styles, msgs], [[{ tag: 'style', textContent: '#b{}' }], [
    { target: origin, grokbotWebview: 1, type: 'ready' },
    { target: origin, grokbotWebview: 1, type: 'ipc', channel: 's', args: [320, 'renderer'] },
  ]]);
});
