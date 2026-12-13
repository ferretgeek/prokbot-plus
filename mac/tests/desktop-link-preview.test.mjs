import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import { createLinkPreview } from '../clients/desktop/link-preview.mjs';
import { fetchPreview, previewAddresses, requestPreview } from '../clients/desktop/link-preview-fetch.mjs';

const lookupImpl = async () => [{ address: '93.184.215.14', family: 4 }];
const html = (body, extra = {}) => new Response(body, { headers: { 'content-type': 'text/html; charset=utf-8', ...extra } });

test('link preview caches metadata, coalesces requests, blocks SSRF/gated/oversized, and pins DNS', async t => {
  const profile = await mkdtemp(path.join(tmpdir(), 'grokbot-lp-'));
  t.after(() => rm(profile, { recursive: true, force: true }));
  const seen = [];
  const preview = createLinkPreview({
    profile, lookupImpl,
    fetchImpl: async input => {
      const p = new URL(input).pathname;
      seen.push(p);
      if (p === '/cover.png') return new Response(Buffer.from([137, 80, 78, 71]), { headers: { 'content-type': 'image/png' } });
      if (p === '/favicon.ico') return new Response(Buffer.from([0, 0, 1, 0]), { headers: { 'content-type': 'image/x-icon' } });
      if (p === '/redir') return new Response(null, { status: 302, headers: { location: 'http://127.0.0.1/admin' } });
      if (p === '/private') return new Response('forbidden', { status: 403, headers: { 'content-type': 'text/html' } });
      if (p === '/big') return html('x', { 'content-length': String(2 * 1024 * 1024) });
      if (p === '/gated') return html('<title>Just a moment...</title>');
      if (p === '/co') { await new Promise(r => setTimeout(r, 5)); return html('<title>HTTP</title>'); }
      return html('<meta property="og:title" content="Preview &amp; more"><meta property="og:image" content="/cover.png"><link rel="icon" href="/favicon.ico">');
    },
  });
  assert.deepEqual([await preview.getMetadata({ url: 'https://preview.test/a', beforeHover: true }), seen.length], [null, 0]);
  const v = await preview.getMetadata({ url: 'https://preview.test/a', image: 'card' });
  const cached = await preview.getMetadata({ url: 'https://preview.test/a', beforeHover: true });
  assert.deepEqual([v.title, v.hostname, cached.title, seen.length], ['Preview & more', 'preview.test', 'Preview & more', 3]);
  assert.ok(/^data:image\/png;base64,/.test(v.imageDataUrl) && /^data:image\/x-icon;base64,/.test(v.faviconDataUrl));

  seen.length = 0;
  assert.ok((await Promise.all(Array.from({ length: 5 }, () => preview.getMetadata({ url: 'http://public.test/co' })))).every(x => x.title === 'HTTP'));
  assert.deepEqual(seen, ['/co', '/favicon.ico']);

  for (const u of ['https://[::ffff:127.0.0.1]/', 'http://127.0.0.1/', 'https://[64:ff9b::7f00:1]/']) {
    await assert.rejects(previewAddresses(new URL(u), lookupImpl));
  }
  await assert.rejects(previewAddresses(new URL('https://public.test/'), async () => [{ address: '192.168.1.1', family: 4 }]));

  seen.length = 0;
  for (const url of ['https://public.test/redir', 'https://public.test/private', 'http://127.0.0.1/admin',
    'file:///etc/passwd', 'https://public.test/big', 'https://public.test/gated']) {
    assert.equal(await preview.getMetadata({ url }), null, url);
  }
  assert.equal(seen.length, 4);

  const addresses = [{ address: '93.184.215.14', family: 4 }];
  let lookups = 0;
  const res = await requestPreview(new URL('https://public.test/page'), { signal: AbortSignal.timeout(1000), headers: {} },
    addresses, (target, opts, respond) => {
      assert.equal(target.hostname, 'public.test');
      opts.lookup('public.test', { all: true }, (err, vals) => { assert.deepEqual([err, vals], [null, addresses]); lookups++; });
      const req = new EventEmitter();
      req.end = () => respond(Object.assign(Readable.from([Buffer.from('<title>Pinned</title>')]), { statusCode: 200, headers: { 'content-type': 'text/html' } }));
      return req;
    });
  assert.deepEqual([await res.text(), lookups], ['<title>Pinned</title>', 1]);
  const ctrl = new AbortController();
  const pending = fetchPreview(new URL('https://unresolved.test/'), { signal: ctrl.signal }, () => new Promise(() => {}));
  ctrl.abort(new Error('Preview deadline exceeded'));
  await assert.rejects(pending, /deadline exceeded/);
});
