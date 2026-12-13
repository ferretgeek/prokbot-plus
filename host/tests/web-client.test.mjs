import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { crc32, deflateRawSync } from 'node:zlib';
import { startServer, tempDir } from './fixtures.mjs';
import { Auth } from '../server/auth.mjs';
import { BUNDLE_SCHEMA, WebClient, bundlePath, readBundleZip, verifyBundle } from '../server/web-client.mjs';

const REQUIRED = [
  'renderer/index.html', 'client/boot-data.js', 'client/compat.js', 'client/bridge.js', 'client/native.js',
  'client/web-shell.js', 'client/official-preload.js', 'client/vnc-bridge.js', 'client/vnc-preload.js', 'client/icon.png',
];
const sha = bytes => createHash('sha256').update(bytes).digest('hex');

function zip(entries) {
  const parts = [], central = [];
  let offset = 0;
  for (const [name, data, deflate = false] of entries) {
    const n = Buffer.from(name), body = deflate ? deflateRawSync(data) : data, c = crc32(data), m = deflate ? 8 : 0;
    const local = Buffer.alloc(30), entry = Buffer.alloc(46);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(m, 8);
    local.writeUInt32LE(c, 14); local.writeUInt32LE(body.length, 18); local.writeUInt32LE(data.length, 22); local.writeUInt16LE(n.length, 26);
    entry.writeUInt32LE(0x02014b50, 0); entry.writeUInt16LE(20, 4); entry.writeUInt16LE(20, 6); entry.writeUInt16LE(m, 10);
    entry.writeUInt32LE(c, 16); entry.writeUInt32LE(body.length, 20); entry.writeUInt32LE(data.length, 24);
    entry.writeUInt16LE(n.length, 28); entry.writeUInt32LE(offset, 42);
    parts.push(local, n, body); central.push(entry, n);
    offset += 30 + n.length + body.length;
  }
  const dir = Buffer.concat(central), end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(dir.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, dir, end]);
}

function bundle(version = '1.1.0', mutate, keepOriginalManifest = false) {
  const files = new Map(REQUIRED.map(name => [name, Buffer.from(`/* ${name} */`)]));
  files.set('renderer/index.html', Buffer.from(`<!doctype html><title>Demo ${version}</title>`));
  files.set('renderer/assets/index-demo.js', Buffer.from('console.log("demo");\n'.repeat(200)));
  const index = map => Object.fromEntries([...map].map(([n, b]) => [n, { bytes: b.length, sha256: sha(b) }]));
  const baseFiles = index(files);
  if (mutate) mutate(files);
  const manifest = { schema: BUNDLE_SCHEMA, rendererVersion: version, recommended: true, builtAt: '2026-01-01T00:00:00.000Z', files: keepOriginalManifest ? baseFiles : index(files) };
  return zip([['web-bundle.json', Buffer.from(JSON.stringify(manifest))], ...[...files].map(([n, b]) => [n, b, b.length > 512])]);
}

test('bundle paths, ZIP verification, cookie flags, and ticket expiry enforce safety', async t => {
  assert.equal(bundlePath('renderer/index.html'), 'renderer/index.html');
  for (const bad of ['web-bundle.json', '../renderer/x', 'renderer/../client/x', 'renderer\\x', 'other/x', 'client/%2e%2e/x', 7]) assert.equal(bundlePath(bad), null);
  const bytes = bundle(), corrupt = Buffer.from(bytes);
  assert.equal(verifyBundle(readBundleZip(bytes)).rendererVersion, '1.1.0');
  corrupt[bytes.indexOf('/* client/bridge.js */') + 3] ^= 1;
  for (const [fn, re] of [
    [() => readBundleZip(corrupt), /校验失败/],
    [() => readBundleZip(zip([['web-bundle.json', Buffer.from('{}')], ['../evil.js', Buffer.from('x')]])), /路径无效/],
    [() => readBundleZip(zip([['web-bundle.json', Buffer.from('{}')], ['client/a.js', Buffer.from('1')], ['client/a.js', Buffer.from('2')]])), /路径重复/],
    [() => verifyBundle(readBundleZip(bundle('1.1.0', m => m.set('client/bridge.js', Buffer.from('x')), true))), /与清单不一致/],
    [() => verifyBundle(readBundleZip(bundle('1.1.0', m => m.delete('client/web-shell.js')))), /缺少 client\/web-shell\.js/],
  ]) assert.throws(fn, re);

  const dir = await tempDir(t, 'grokbot-web-test-');
  const web = await new WebClient(dir, { auth: await new Auth(dir).load() }).load();
  await assert.rejects(web.setEnabled(true), /请先上传/);
  await assert.rejects(web.install(bundle('x')), /版本无效/);
  assert.equal(existsSync(join(dir, 'web-client')), false);
  assert.equal((await web.install(bytes)).installed, true);
  assert.match(web.sessionCookie('tok', 'https://host.example'), /HttpOnly; SameSite=Strict; Max-Age=\d+; Secure$/);
  assert.doesNotMatch(web.sessionCookie('tok', 'http://192.0.2.1'), /Secure/);

  t.mock.timers.enable({ apis: ['Date'] });
  const late = web.issueTicket('Admin browser');
  t.mock.timers.tick(2 * 60_000);
  assert.throws(() => web.redeemTicket(late), /登录链接已失效/);
  assert.equal((await web.remove()).installed, false);
});

const dependencies = existsSync(new URL('../server/node_modules/ws/package.json', import.meta.url));
test('Host routes enforce listener separation, origin/CSRF safety, pairing, VNC bridge, and tickets', {
  skip: !dependencies && 'run npm ci --prefix host/server',
}, async t => {
  const { createSelfHostServer } = await import('../server/index.mjs');
  const dir = await tempDir(t, 'grokbot-web-routes-');
  const { origin: coreUrl } = await startServer(t, (req, res) => {
    if (req.url === '/vnc.html') { res.writeHead(200, { 'content-type': 'text/html' }); return res.end('<html><head><title>noVNC</title></head></html>'); }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(req.url === '/api/listAgents' ? [{ id: 'demo', name: 'Demo Bot' }] : null));
  });
  await assert.rejects(createSelfHostServer({ dataDir: dir, publicUrl: 'https://bot.example', webPublicUrl: 'https://bot.example/' }), /GROKBOT_WEB_PUBLIC_URL must differ/);
  const host = await createSelfHostServer({ dataDir: dir, hostUrl: coreUrl, vncUrl: coreUrl, forkVncUrl: coreUrl, internalToken: 'a'.repeat(40), modelAutoSync: false });
  await host.start(0, '127.0.0.1', 0);
  t.after(() => host.close());

  const origin = `http://127.0.0.1:${host.server.address().port}`, webOrigin = `http://127.0.0.1:${host.webServer.address().port}`;
  const req = base => (path, { cookie, headers, ...opts } = {}) => fetch(base + path, { redirect: 'manual', ...opts, headers: { ...(cookie ? { cookie } : {}), ...headers } });
  const call = req(origin), web = req(webOrigin), json = { 'content-type': 'application/json', 'x-grokbot-web': '1' }, csrf = { 'content-type': 'application/json', 'x-grokbot-csrf': '1' };

  const admin = `grokbot_admin=${await host.auth.setup(host.auth.setupKey, 'demo-admin-password')}`, zipHdr = { 'content-type': 'application/zip', 'x-grokbot-csrf': '1' };
  assert.equal((await call('/admin/api/web-client', { method: 'PUT', body: bundle(), headers: zipHdr })).status, 401);
  assert.equal((await call('/admin/api/web-client', { method: 'PUT', body: bundle(), cookie: admin, headers: zipHdr })).status, 200);

  // Listener separation, CSRF/CORS isolation, and signed-out protection.
  assert.equal((await call('/web/?agent=demo')).headers.get('location'), `${webOrigin}/web/?agent=demo`);
  assert.equal((await web('/admin')).headers.get('location'), `${origin}/admin`);
  for (const [fn, path, opts] of [
    [call, '/web/api/session'], [call, '/web/api/pair', { method: 'POST', headers: json, body: '{}' }],
    [web, '/admin/api/session', { cookie: admin }], [web, '/connect/pair', { method: 'POST', headers: json, body: '{}' }],
  ]) assert.equal((await fn(path, opts)).status, 404, path);

  const preflight = await call('/admin/api/model', { method: 'OPTIONS', headers: { origin: webOrigin, 'access-control-request-method': 'PUT' } });
  const badWrite = await call('/admin/api/model', { method: 'PUT', cookie: admin, headers: { ...csrf, origin: webOrigin }, body: '{}' });
  assert.deepEqual([badWrite.status, preflight.status, [...preflight.headers.keys()].filter(k => k.startsWith('access-control-'))], [403, 403, []]);
  assert.equal((await web('/web/?agent=demo')).headers.get('location'), '/web/login?agent=demo');
  assert.equal((await web('/web/renderer/assets/index-demo.js')).status, 401);
  assert.match((await web('/web/login')).headers.get('content-security-policy'), /frame-ancestors 'none'/);

  // Pairing checks, gzip/ETag serving, and strict web-vs-app token isolation.
  const { pairingKey } = await host.auth.createPairing();
  const pair = (body, headers = json) => web('/web/api/pair', { method: 'POST', headers, body: JSON.stringify(body) });
  assert.deepEqual([
    (await pair({ pairingKey, deviceName: 'Web' }, { 'content-type': 'application/json' })).status,
    (await pair({ pairingKey, deviceName: 'Web' }, { ...json, origin })).status,
    (await pair({ pairingKey: 'ZZZZ99', deviceName: 'Web' })).status,
  ], [403, 403, 401]);
  const signedIn = await pair({ pairingKey, deviceName: 'Web' }), setCookie = signedIn.headers.get('set-cookie');
  assert.equal(signedIn.status, 201);
  assert.match(setCookie, /^grokbot_web=[A-Za-z0-9_-]+; Path=\/; HttpOnly; SameSite=Strict; Max-Age=\d+$/);
  const browser = setCookie.split(';')[0], deviceId = (await signedIn.json()).deviceId;

  const asset = await web('/web/renderer/assets/index-demo.js', { cookie: browser }), page = await web('/web/renderer/index.html', { cookie: browser });
  assert.deepEqual([asset.status, asset.headers.get('content-encoding'), asset.headers.get('cross-origin-resource-policy')], [200, 'gzip', 'same-origin']);
  assert.equal((await web('/web/renderer/index.html', { cookie: browser, headers: { 'if-none-match': page.headers.get('etag') } })).status, 304);

  const agents = (headers, to = web, cookie = browser) => to('/api/listAgents', { method: 'POST', cookie, headers, body: '{}' });
  assert.deepEqual(await (await agents(json)).json(), [{ id: 'demo', name: 'Demo Bot' }]);
  const desktop = await host.auth.pair({ pairingKey: (await host.auth.createPairing()).pairingKey, deviceName: 'Mac', platform: 'desktop' });
  const bearer = tok => ({ 'content-type': 'application/json', authorization: `Bearer ${tok}` });
  assert.deepEqual([
    (await agents({ 'content-type': 'application/json' })).status, (await agents({ ...json, origin })).status,
    (await agents(json, call)).status, (await agents(json, web, `grokbot_web=${desktop.token}`)).status,
    (await agents(bearer(desktop.token), call, null)).status, (await agents(bearer(desktop.token), web, null)).status,
    (await agents(bearer(browser.split('=')[1]), call, null)).status,
  ], [403, 403, 401, 401, 200, 401, 401]);

  // noVNC bridge on web listener only; desktop gets unmodified noVNC and anonymous reads fail closed.
  const vncTicket = host.tickets.issue(deviceId, 'desktop'), desktopTicket = host.tickets.issue(desktop.deviceId, 'desktop');
  assert.deepEqual([
    (await call(`/vnc/desktop/vnc.html?ticket=${vncTicket}`)).status,
    (await web(`/vnc/desktop/vnc.html?ticket=${desktopTicket}`)).status,
    (await web('/vnc/desktop/__grokbot-vnc-bridge.js')).status,
  ], [401, 401, 401]);
  const vnc = await web(`/vnc/desktop/vnc.html?ticket=${vncTicket}`);
  assert.match(await vnc.text(), /<head><script src="\/vnc\/desktop\/__grokbot-vnc-bridge\.js"><\/script>/);
  const bridge = await web('/vnc/desktop/__grokbot-vnc-bridge.js', { cookie: vnc.headers.get('set-cookie').split(';')[0] });
  assert.match(await bridge.text(), new RegExp(`^window\\.__grokbotAppOrigin = "${webOrigin.replace(/\./g, '\\.')}";`));
  assert.doesNotMatch(await (await call(`/vnc/desktop/vnc.html?ticket=${desktopTicket}`)).text(), /__grokbot-vnc/);

  // One-time admin ticket, logout revocation, and disabled fail-closed state.
  const open = () => call('/admin/api/web-client/open', { method: 'POST', cookie: admin, headers: csrf, body: '{"deviceName":"Admin"}' });
  const opened = await open(), adminTicket = new URLSearchParams((await opened.json()).url.split('#')[1]).get('ticket');
  const redeem = (val, headers = json) => web('/web/api/ticket', { method: 'POST', headers, body: JSON.stringify({ ticket: val }) });
  assert.deepEqual([opened.status, opened.headers.get('set-cookie'), (await redeem(adminTicket, { ...json, origin })).status], [201, null, 403]);
  const exchanged = await redeem(adminTicket), adminBrowser = exchanged.headers.get('set-cookie').split(';')[0];
  assert.deepEqual([exchanged.status, (await redeem(adminTicket)).status], [201, 401]);

  assert.equal((await web('/web/api/logout', { method: 'POST', cookie: browser, headers: json, body: '{}' })).status, 200);
  assert.equal((await agents(json)).status, 401);
  await host.webClient.setEnabled(false);
  assert.deepEqual([
    (await web('/web/renderer/index.html', { cookie: adminBrowser })).headers.get('location'),
    (await agents(json, web, adminBrowser)).status, (await open()).status,
  ], ['/web/login', 403, 409]);
});
