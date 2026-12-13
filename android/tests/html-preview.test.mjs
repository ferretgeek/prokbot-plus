import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { androidIndexHtml } from '../patchers/patch.mjs';

const client = new URL('../client/', import.meta.url);
const desktop = new URL('../../mac/clients/desktop/', import.meta.url);
const stageDir = await mkdtemp(join(tmpdir(), 'prokbot-html-preview-'));
await mkdir(join(stageDir, 'desktop'));
await writeFile(join(stageDir, 'package.json'), '{"type":"module"}');
await copyFile(new URL('html-preview.js', client), join(stageDir, 'html-preview.js'));
await copyFile(new URL('i18n.mjs', desktop), join(stageDir, 'desktop/i18n.mjs'));
const preview = await import(pathToFileURL(join(stageDir, 'html-preview.js')).href);
test.after(() => rm(stageDir, { recursive: true, force: true }));
const attachmentSrc = p => `sand-html-preview://attachment/${encodeURIComponent(p)}`;

test('URL contract, UTF-8/UTF-16 decoding, fail-closed parser, and notice escaping', t => {
  assert.deepEqual(preview.parseHtmlPreviewUrl('SAND-HTML-PREVIEW://ATTACHMENT/%2Ftmp%2Fdemo.HTM?q=1#h'), { ok: true, path: '/tmp/demo.HTM' });
  assert.deepEqual(preview.parseHtmlPreviewUrl(attachmentSrc('file:///tmp/示例.html')), { ok: true, path: 'file:///tmp/示例.html' });
  for (const bad of ['https://attachment/a.html', 'sand-html-preview://other/a.html', attachmentSrc('a.txt'), attachmentSrc('a\0.html')]) {
    assert.deepEqual(preview.parseHtmlPreviewUrl(bad), { ok: false }, bad);
  }
  const text = '<p>例😀</p>';
  const le = Buffer.from(text, 'utf16le');
  for (const enc of [
    Buffer.from(text), Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(text)]),
    Buffer.concat([Buffer.from([0xff, 0xfe]), le]), Buffer.concat([Buffer.from([0xfe, 0xff]), Buffer.from(le).swap16()]),
  ]) assert.equal(preview.decodeHtmlBytes(enc), text);

  const old = Object.getOwnPropertyDescriptor(globalThis, 'DOMParser');
  Object.defineProperty(globalThis, 'DOMParser', { value: undefined, writable: true, configurable: true });
  t.after(() => { if (old) Object.defineProperty(globalThis, 'DOMParser', old); else delete globalThis.DOMParser; });
  const failClosed = preview.sanitizeStaticPreviewHtml('<script>untrusted</script>');
  assert.match(failClosed, /Could not load.*Source or Download/);
  assert.doesNotMatch(failClosed, /untrusted/);
  assert.match(preview.buildNoticeHtml(`&<>"'`), /&amp;&lt;&gt;&quot;&#39;/);
});

const hasFirefox = spawnSync('firefox', ['--version'], { stdio: 'ignore' }).status === 0;
test('real Firefox isolates sanitized srcdoc with zero leaks, handles races/errors, and keeps fragment links', {
  skip: !hasFirefox && 'firefox binary not available', timeout: 20000,
}, async t => {
  const [htmlPreviewSrc, i18nSrc] = await Promise.all([
    readFile(new URL('html-preview.js', client), 'utf8'),
    readFile(new URL('i18n.mjs', desktop), 'utf8'),
  ]);
  const webPatcherUrl = new URL('../../web/patchers/patch.mjs', import.meta.url);
  const webPatcher = await import(webPatcherUrl).catch(e => (
    e?.code === 'ERR_MODULE_NOT_FOUND' && String(e.message).includes('web/patchers/patch.mjs') ? null : Promise.reject(e)
  ));
  const indexHtml = webPatcher?.webIndexHtml ?? androidIndexHtml;
  const leaks = [];
  const reported = Promise.withResolvers();
  let indexHits = 0;
  let report = null;
  let origin = '';
  const rawHtml = [
    '<!doctype html><html><head><meta http-equiv="refresh" content="0;url=__O__/leak/refresh">',
    '<link rel="stylesheet" href="__O__/leak/style.css">',
    '<style>@import url("__O__/leak/import.css");body{background:url("__O__/leak/bg.png")}</style></head><body>',
    '<h1>Static Report</h1><svg><defs><rect id="box" width="10" height="10"></rect></defs>',
    '<use href="#box"></use><set attributeName="href" to="__O__/leak/svg"></set></svg>',
    '<img id="ok-img" src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7">',
    '<img id="bad-img" src="__O__/leak/img.png" onerror="fetch(\'__O__/leak/onerror\')">',
    '<a id="toc" href="#sec2" target="_top">Jump</a><div id="sec2">Target</div>',
    '<a id="ext" href="__O__/leak/nav" target="_top">Ext</a><a id="deep" href="grokbot-local://agent/demo">Deep</a>',
    '<iframe src="__O__/leak/nested"></iframe><script>fetch("__O__/leak/script");</script></body></html>',
  ].join('');
  const harness = `import { installHtmlPreviewFrames } from '/html-preview.js';
    const rawHtml = ${JSON.stringify(rawHtml)}.replaceAll('__O__', location.origin);
    const enc = s => ({ kind: 'bytes', bytes: new TextEncoder().encode(s) });
    const pending = new Map();
    const dispose = installHtmlPreviewFrames({
      readAttachmentBytes: async ({ path }) => path === '/exports/report.html' ? enc(rawHtml)
        : (path === 'one.html' || path === 'two.htm') ? new Promise(r => pending.set(path, r))
        : path === 'throw.html' ? Promise.reject(new Error('private reason')) : null,
    });
    const mk = p => { const el = document.createElement('iframe'); el.setAttribute('sandbox', 'allow-scripts');
      el.setAttribute('src', 'sand-html-preview://attachment/' + encodeURIComponent(p)); document.body.append(el); return el; };
    const f = mk('/exports/report.html'), race = mk('one.html'), errThrow = mk('throw.html');
    setTimeout(() => { race.setAttribute('src', 'sand-html-preview://attachment/two.htm');
      setTimeout(() => { pending.get('two.htm')?.(enc('<p>New</p>')); pending.get('one.html')?.(enc('<p>Stale</p>')); }, 50); }, 50);
    f.addEventListener('load', () => { if (!f.srcdoc) return; setTimeout(() => {
      let opaqueBlocked = false; try { opaqueBlocked = f.contentDocument === null; } catch { opaqueBlocked = true; }
      const p = document.createElement('iframe'); p.srcdoc = f.srcdoc;
      p.addEventListener('load', () => {
        const d = p.contentDocument, a = (s, k) => d.querySelector(s)?.getAttribute(k) ?? null;
        const n = s => d.querySelectorAll(s).length, okImg = d.querySelector('#ok-img');
        d.querySelector('#toc').click();
        setTimeout(() => { dispose(); fetch('/report', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({
          sandbox: f.getAttribute('sandbox'), referrerpolicy: f.getAttribute('referrerpolicy'), src: f.getAttribute('src'),
          opaqueBlocked, h1: d.querySelector('h1')?.textContent ?? null, okImgSrc: a('#ok-img', 'src'),
          okImgLoaded: Boolean(okImg?.complete && okImg?.naturalWidth === 1), badImgSrc: a('#bad-img', 'src'),
          badImgOnError: a('#bad-img', 'onerror'), tocHref: a('#toc', 'href'), tocTarget: a('#toc', 'target'),
          afterClickUrl: p.contentWindow.location.href, extHref: a('#ext', 'href'), deepHref: a('#deep', 'href'),
          svgUseHref: a('use', 'href'), scripts: n('script'), nestedIframes: n('iframe'), links: n('link'), sets: n('set'),
          refreshMeta: n('meta[http-equiv="refresh" i]'), cspMeta: a('meta[http-equiv="Content-Security-Policy"]', 'content'),
          raceDoc: race.srcdoc, throwDoc: errThrow.srcdoc,
        }) }); }, 300);
      }, { once: true }); document.body.append(p);
    }, 300); });`;
  const base = '<!doctype html><html><head><meta http-equiv="Content-Security-Policy" '
    + "content=\"default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; "
    + "connect-src 'self' ws: sand-media:; frame-src sand-html-preview: sand-canvas: sand-mcp-app: sand-visualization:;\">"
    + '<script type="module" crossorigin src="./assets/index-fixture.js"></script></head><body></body></html>';
  assert.match(androidIndexHtml(base), /frame-src sand-html-preview:/);
  const patchedIndex = indexHtml(base)
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/g, '').replace(/<link\b[^>]*>/g, '')
    .replace('</head>', '<script type="module" src="/harness.js"></script></head>');
  const routes = { '/html-preview.js': htmlPreviewSrc, '/desktop/i18n.mjs': i18nSrc, '/harness.js': harness };
  const send = (res, type, body) => { res.writeHead(200, { 'content-type': `${type}; charset=utf-8` }); res.end(body); };
  const server = createServer(async (req, res) => {
    const { pathname } = new URL(req.url, origin || 'http://127.0.0.1');
    if (pathname.startsWith('/leak/')) { leaks.push(pathname); return send(res, 'text/plain', 'leaked'); }
    if (pathname === '/index.html') { indexHits++; return send(res, 'text/html', patchedIndex); }
    if (routes[pathname]) return send(res, 'text/javascript', routes[pathname]);
    if (pathname === '/report' && req.method === 'POST') {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      report = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      res.writeHead(200).end('ok');
      return reported.resolve();
    }
    res.writeHead(404).end();
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  origin = `http://127.0.0.1:${server.address().port}`;
  const profile = await mkdtemp(join(tmpdir(), 'grokbot-ff-html-preview-'));
  const ff = spawn('firefox', ['--headless', '--no-remote', '--profile', profile, `${origin}/index.html`], { stdio: 'ignore' });
  t.after(async () => { ff.kill('SIGKILL'); await once(ff, 'exit').catch(() => {}); await new Promise(r => server.close(r)); await rm(profile, { recursive: true, force: true }); });
  await Promise.race([reported.promise, new Promise((_, rej) => setTimeout(() => rej(new Error('Firefox timed out')), 15000))]);

  assert.deepEqual([leaks, indexHits], [[], 1]);
  const { okImgSrc, cspMeta, raceDoc, throwDoc, ...rest } = report;
  assert.match(okImgSrc, /^data:image\/gif;base64,/);
  assert.match(cspMeta, /script-src 'none'/);
  assert.match(raceDoc, /New/);
  assert.match(throwDoc, /Could not load.*Source or Download/);
  assert.doesNotMatch(throwDoc, /private reason/);
  assert.deepEqual(rest, {
    sandbox: '', referrerpolicy: 'no-referrer', src: null, opaqueBlocked: true, h1: 'Static Report',
    okImgLoaded: true, badImgSrc: null, badImgOnError: null, tocHref: 'about:srcdoc#sec2', tocTarget: null,
    afterClickUrl: 'about:srcdoc#sec2', extHref: null, deepHref: null, svgUseHref: '#box',
    scripts: 0, nestedIframes: 0, links: 0, sets: 0, refreshMeta: 0,
  });
});
