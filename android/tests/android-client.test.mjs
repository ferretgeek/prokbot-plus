import test from 'node:test';
import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import { cp, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createEntry, createSigningIdentity, entryBytes, readZip, signApk, verifyApk, writeZip } from '../patchers/apk.mjs';
import { loadSigningIdentity } from '../patchers/patch.mjs';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const root = await mkdtemp(path.join(os.tmpdir(), 'grokbot-android-client-'));
await cp(path.join(repo, 'android/client'), root, { recursive: true });
for (const name of ['i18n.mjs', 'external-url.mjs', 'connectors.mjs', 'dictation.mjs']) {
  await cp(path.join(repo, 'mac/clients/desktop', name), path.join(root, 'desktop', name));
}
const load = name => import(pathToFileURL(path.join(root, name)).href);
const client = { services: await load('services.js'), webview: await load('webview.js'), gateway: await load('gateway.js') };
test.after(() => rm(root, { recursive: true, force: true }));

test('attachment safety, atomic settings, gateway errors, APK signing, and VNC tickets', async t => {
  const alerts = [];
  const oldAlert = globalThis.alert;
  globalThis.alert = msg => alerts.push(msg);
  t.after(() => { if (oldAlert === undefined) delete globalThis.alert; else globalThis.alert = oldAlert; });

  const calls = [];
  let cancel = false;
  const mock = t.mock.method(globalThis, 'fetch', async (url, init) => {
    if (!url.endsWith('/log')) calls.push([url, init.headers?.['content-type'] === 'application/json' ? JSON.parse(init.body) : null]);
    if (url.endsWith('save-begin')) return Response.json(cancel ? { cancelled: true } : { id: 'demo' });
    return Response.json({ ok: true });
  });
  let cmdImpl = async (_m, { length, offset }) =>
    (!length ? { totalSize: 2, bytesBase64: '' } : offset ? Promise.reject(new Error('drop')) : { totalSize: 2, bytesBase64: 'YQ==' });
  const prog = [];
  const att = client.services.createAttachments({
    staging: client.services.createStaging(), command: (...a) => cmdImpl(...a), onProgress: ({ fraction }) => prog.push(fraction),
  });

  assert.equal(await att.downloadAttachment({ path: '/demo/file' }), false);
  assert.equal(alerts.length, 1);
  assert.deepEqual(calls.map(([u, b]) => [u, u.endsWith('save-end') ? b.ok : null]),
    [['/__native/save-begin', null], ['/__native/save-chunk?id=demo', null], ['/__native/save-end', false]]);

  cmdImpl = async () => assert.fail('unexpected host read');
  const { path: staged } = await att.stageAttachmentBytes({ filename: 'demo.txt', bytes: new Uint8Array([65, 66]) });
  const { path: stagedHtml } = await att.stageAttachmentBytes({ filename: 'demo.htm', bytes: Buffer.from('<h1>Local</h1>') });
  assert.deepEqual([
    (await att.readAttachmentText({ path: `file://${staged}` })).text,
    Buffer.from((await att.readAttachmentBytes({ path: stagedHtml })).bytes).toString('utf8'),
    await att.downloadAttachment({ path: `file://${staged}` }),
  ], ['AB', '<h1>Local</h1>', true]);
  await att.discardStagedAttachment({ path: stagedHtml });
  assert.equal(await att.readAttachmentBytes({ path: stagedHtml }), null);
  cancel = true;
  calls.length = 0;
  assert.deepEqual([await att.downloadAttachment({ path: `file://${staged}` }), calls.map(([u]) => u)], [false, ['/__native/save-begin']]);

  const started = Promise.withResolvers();
  const reply = Promise.withResolvers();
  let upMode = 'reject';
  cmdImpl = async (_m, _a, sig) => (upMode === 'hold' ? (started.resolve(sig), reply.promise)
    : upMode === 'timeout' ? (sig.throwIfAborted(), {}) : upMode === 'ok' ? { committedPath: '/demo/note.txt' } : {});
  const commit = s => att.commitStagedAttachments({ agentId: 'demo', filenames: ['note.txt'], paths: [s], progressKey: 'demo' });
  await assert.rejects(commit(staged));
  assert.ok(!prog.includes(1));
  upMode = 'ok';
  assert.deepEqual([await commit(`file://${staged}`), prog.at(-1)], [['/demo/note.txt'], 1]);
  upMode = 'hold';
  const { path: p2 } = await att.stageAttachmentBytes({ filename: 'big.bin', bytes: new Uint8Array(4 * 1024 * 1024 + 1) });
  const pending = commit(p2);
  const sig = await started.promise;
  await att.discardStagedAttachment({ path: `file://${p2}` });
  reply.resolve({});
  await assert.rejects(pending, { name: 'AbortError' });
  assert.deepEqual([sig.aborted, await att.readAttachmentBytes({ path: p2 })], [true, null]);
  upMode = 'timeout';
  t.mock.method(AbortSignal, 'timeout', () => AbortSignal.abort(new DOMException('Chunk deadline', 'TimeoutError')));
  const { path: p3 } = await att.stageAttachmentBytes({ filename: 'slow.txt', bytes: Uint8Array.of(1) });
  await assert.rejects(commit(p3), { name: 'TimeoutError' });

  const key = 'grokbot-android:notification-preferences';
  const orig = { sound: 'ping-1-open-blip', playSound: true };
  const persistence = client.services.createPersistence({ [key]: orig });
  const services = client.services.createServices({ gateway: {}, settings: {}, persistence, profile: { handlers: {} } });
  mock.mock.mockImplementation(async () => Response.json({ ok: false, error: 'Could not save' }));
  await assert.rejects(services.call('setDesktopNotificationPreferences', { preferences: { sound: 'ping-2-tick', playSound: false } }), /Could not save/);
  assert.deepEqual(persistence.readClientPersistence({ key }), orig);

  const gw = client.gateway.createGateway();
  t.after(() => gw.close());
  mock.mock.mockImplementation(async () => new Response('x', { status: 502 }));
  await assert.rejects(gw.command('listAgents'), e => e.httpStatus === 502);
  const oldAny = AbortSignal.any;
  AbortSignal.any = undefined;
  t.after(() => { AbortSignal.any = oldAny; });
  mock.mock.mockImplementation(async () => Response.json({}));
  const aCtrl = new AbortController();
  await gw.command('listAgents', {}, aCtrl.signal);
  assert.equal(getEventListeners(aCtrl.signal, 'abort').length, 0);

  const id = createSigningIdentity();
  const unsigned = writeZip([
    createEntry('AndroidManifest.xml', Buffer.from('manifest '.repeat(50))),
    createEntry('resources.arsc', Buffer.from('table'), { store: true }),
    createEntry('lib/x86_64/libdemo.so', Buffer.alloc(100, 7), { store: true }),
  ]);
  const entries = readZip(unsigned).entries;
  assert.deepEqual([entries.find(e => e.name === 'resources.arsc').dataStart % 4,
    entries.find(e => e.name.endsWith('.so')).dataStart % 16384, entryBytes(entries[0]).toString()], [0, 0, 'manifest '.repeat(50)]);
  const apk = signApk(unsigned, id);
  assert.match(verifyApk(apk).subject, /Grok Bot Local/);
  assert.throws(() => signApk(apk, id), /already signed/);
  const tampered = Buffer.from(apk);
  tampered[readZip(apk).entries.find(e => e.name === 'resources.arsc').dataStart] ^= 1;
  assert.throws(() => verifyApk(tampered), /do not match/);

  const keyFile = path.join(root, 'nested', 'android-signing.json');
  const created = await loadSigningIdentity(keyFile);
  const loaded = await loadSigningIdentity(keyFile);
  assert.deepEqual([created.created, loaded.created, loaded.certificate.equals(created.certificate)], [true, false, true]);
  if (process.platform !== 'win32') assert.equal((await stat(keyFile)).mode & 0o777, 0o600);
  await writeFile(keyFile, JSON.stringify({ schema: 'other' }));
  await assert.rejects(loadSigningIdentity(keyFile), /签名文件格式不正确/);

  assert.deepEqual([client.services.remoteAttachmentPath('file:///home/bot/%E5%9B%BE.png'),
    client.services.remoteAttachmentPath('file://other-host/etc/passwd')], ['/home/bot/图.png', null]);
  const opts = { hostOrigin: 'http://host.test:18080', vncOrigin: 'http://127.0.0.1:39720', base: 'http://127.0.0.1:39710/' };
  const mapped = new URL(client.webview.mapDesktopSource('http://host.test:18080/vnc/fork/vnc.html?encrypt=1', opts));
  assert.deepEqual([mapped.origin, mapped.pathname, mapped.searchParams.get('encrypt'),
    client.webview.mapDesktopSource('http://elsewhere.test/vnc/desktop/vnc.html', opts)], [opts.vncOrigin, '/vnc/fork/vnc.html', '0', null]);
  const fresh = new URL(client.webview.withDesktopTicket(
    'http://127.0.0.1:39720/vnc/fork/vnc.html?path=%2Fvnc%2Ffork%2Fwebsockify%3Fticket%3Dold&ticket=old', 'new',
  ));
  assert.deepEqual([fresh.searchParams.get('ticket'), fresh.searchParams.get('path')], ['new', '/vnc/fork/websockify?ticket=new']);
  mock.mock.mockImplementation(async () => Response.json({ state: 'running', vncUrl: 'http://host.test/vnc/fork/vnc.html?ticket=new', windows: [] }));
  await gw.command('getForeverBoxStatus', { id: 'bot-1' });
  assert.deepEqual([await gw.desktopTicket('fork'), await gw.desktopTicket('desktop')], ['new', null]);
});
