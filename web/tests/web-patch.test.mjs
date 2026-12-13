import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { BUNDLE_SCHEMA, WEB_TAGS, bundleFiles, bundleZip, webIndexHtml } from '../patchers/patch.mjs';
import { hostOrigin, uploadBundle } from '../patchers/upload.mjs';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const page = '<!doctype html><html><head><meta http-equiv="Content-Security-Policy" '
  + "content=\"default-src 'self'; connect-src 'self' ws: sand-media:; frame-src sand-html-preview: sand-canvas: sand-mcp-app:;\" />"
  + '<script type="module" crossorigin src="./assets/index-Demo.js"></script></head><body></body></html>';

test('webIndexHtml, bundleZip manifest/Host acceptance, and upload confirmation/logout flow', async t => {
  const html = webIndexHtml(page);
  assert.ok(html.indexOf(WEB_TAGS) < html.indexOf('<script type="module" crossorigin src="./assets/index-'));
  assert.match(html, /frame-src sand-html-preview: sand-canvas: sand-mcp-app: 'self';/);
  assert.match(html, /connect-src 'self' ws: wss: sand-media:/);
  for (const bad of [page.replace('type="module" crossorigin src="./assets/index-', 'src="./other-'), page + page]) {
    assert.throws(() => webIndexHtml(bad), /版本不一致/);
  }

  const dist = await mkdtemp(path.join(tmpdir(), 'grokbot-web-dist-'));
  t.after(() => rm(dist, { recursive: true, force: true }));
  await mkdir(path.join(dist, 'renderer/assets'), { recursive: true });
  await writeFile(path.join(dist, 'renderer/index.html'), html);
  await writeFile(path.join(dist, 'renderer/assets/index-Demo.js'), 'export {};\n');

  const build = { rendererVersion: '1.1.0', recommended: true, sourceAsarSha256: 'a'.repeat(64), builtAt: '2026-01-01T00:00:00.000Z' };
  const files = await bundleFiles({ dist, preload: 'module.exports = {};', vncPreload: 'module.exports = {};', icon: Buffer.from('i'), build });
  assert.ok(files.has('client/bridge.js') && files.has('client/html-preview.js') && !files.has('client/connect.html'));
  assert.deepEqual(files.get('client/native.js'), await readFile(path.join(repo, 'web/client/native.js')));

  const { zip, manifest } = bundleZip(files, build);
  assert.deepEqual([manifest.schema, zip.subarray(30, 45).toString()], [BUNDLE_SCHEMA, 'web-bundle.json']);
  for (const [name, bytes] of files) assert.deepEqual(manifest.files[name], { bytes: bytes.length, sha256: sha(bytes) });
  if (existsSync(path.join(repo, 'host/server/web-client.mjs'))) {
    const { readBundleZip, verifyBundle, BUNDLE_SCHEMA: hostSchema } = await import('../../host/server/web-client.mjs');
    assert.deepEqual([hostSchema, verifyBundle(readBundleZip(zip)).rendererVersion], [BUNDLE_SCHEMA, '1.1.0']);
  }

  assert.equal(hostOrigin('https://host.example:8443/admin?view=web-client'), 'https://host.example:8443');
  assert.throws(() => hostOrigin('ftp://host.example'), /http/);
  assert.throws(() => hostOrigin('https://user:secret@host.example'), /用户名和密码/);

  const calls = [];
  let invalidReply;
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    calls.push([req.method, req.url, req.headers['x-grokbot-csrf'], req.headers.cookie ?? null]);
    const reply = (s, v, h = {}) => { res.writeHead(s, { 'content-type': 'application/json', ...h }); res.end(JSON.stringify(v)); };
    if (req.url === '/admin/api/login') {
      return JSON.parse(Buffer.concat(chunks)).password === 'demo'
        ? reply(200, { ok: true }, { 'set-cookie': 'grokbot_admin=session; Path=/; HttpOnly' })
        : reply(401, { error: '管理员密码不正确' });
    }
    if (req.method === invalidReply?.method) return reply(200, invalidReply.body);
    reply(200, req.url === '/admin/api/web-client' ? { installed: true, enabled: req.method === 'PATCH' } : { ok: true });
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  t.after(() => new Promise(r => server.close(r)));
  const address = `http://127.0.0.1:${server.address().port}`;
  assert.deepEqual(await uploadBundle(address, Buffer.from('zip'), 'demo'), { installed: true, enabled: true });
  assert.deepEqual(calls, [
    ['POST', '/admin/api/login', '1', null], ['PUT', '/admin/api/web-client', '1', 'grokbot_admin=session'],
    ['PATCH', '/admin/api/web-client', '1', 'grokbot_admin=session'], ['POST', '/admin/api/logout', '1', 'grokbot_admin=session'],
  ]);
  await assert.rejects(uploadBundle(address, Buffer.from('zip'), 'wrong'), /管理员密码不正确/);
  for (const [method, body] of [['PUT', null], ['PUT', { installed: false, enabled: true }], ['PATCH', { installed: true, enabled: false }]]) {
    invalidReply = { method, body };
    calls.length = 0;
    await assert.rejects(uploadBundle(address, Buffer.from('zip'), 'demo'), new RegExp(method));
    assert.deepEqual([calls.at(-1)[1], calls.length], ['/admin/api/logout', method === 'PUT' ? 3 : 4]);
  }
});

const sources = [process.env.PROKBOT_WEB_TEST_SOURCE ?? process.env.PROKBOT_ANDROID_TEST_SOURCE, process.env.PROKBOT_WEB_TEST_FALLBACK_SOURCE].filter(Boolean);
test('pinned installers verify as web client sources', { skip: !sources.length && 'set PROKBOT_WEB_TEST_SOURCE to a pinned local installer' }, async () => {
  for (const source of sources) {
    const { stdout } = await promisify(execFile)(process.execPath, [path.join(repo, 'web/patchers/patch.mjs'), '--source', source, '--verify-only'],
      { cwd: repo, timeout: 10 * 60_000, maxBuffer: 16 * 1024 * 1024 });
    const result = JSON.parse(stdout.trim().split('\n').pop());
    assert.ok(result.verified === true && /^\d+\.\d+\.\d+$/.test(result.rendererVersion));
  }
});
