import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import * as connection from '../clients/desktop/connection.mjs';
import { setLocaleSource } from '../clients/desktop/i18n.mjs';

setLocaleSource(() => 'en');
const server = 'https://fixture.invalid';
const deviceId = 'fixture-device';
const token = 'fixture-only-token'.repeat(2);
const record = { server, deviceId, token };
const key = 'ABC234';
const reply = (extra = {}) => Response.json({ deviceId, token, gatewayUrl: server, ...extra }, { status: 201 });

test('pairing normalization, origin/device verification, transport restore, and credentialStore', async t => {
  const requests = [];
  const fetcher = async (url, options) => (requests.push({ url, options }), reply());
  assert.deepEqual(await connection.pair(server, '\uff41\uff42\uff43-\uff12\uff13\uff14', fetcher), record);
  assert.deepEqual([requests[0].url, requests[0].options.redirect, JSON.parse(requests[0].options.body).pairingKey],
    [`${server}/connect/pair`, 'error', key]);
  for (const bad of ['', 'ABC/23']) await assert.rejects(connection.pair(server, bad, fetcher));
  assert.equal(requests.length, 1);

  await assert.rejects(connection.pair(server, key, async () => new Response('expired', { status: 401 })), /expired/i);
  await assert.rejects(connection.pair(server, key, async () => reply({ deviceId: ' ' })), /invalid device credentials/i);
  const other = { gatewayUrl: 'https://other-fixture.invalid' };
  await assert.rejects(connection.pair(server, key, async () => reply(other)), /different server address/i);
  assert.deepEqual(await connection.pair(server, key, async () => reply(other), { tunneled: true }), record);

  const link = `tc${'a'.repeat(32)}`;
  const tunnel = { ...record, tailcat: true, address: `tailcat://connect/${link}?port=8000` };
  for (const [saved, addr, isTunnel, ok] of [
    [record, `${server.toUpperCase()}:443/`, false, true], [record, `${server}:8443`, false, false],
    [tunnel, link, true, true], [tunnel, `tailcat://connect/${link}?port=8001`, true, false],
  ]) assert.equal(connection.savedConnectionMatches(saved, addr, isTunnel), ok, addr);

  const verify = res => connection.verifyDevice(server, record, async (url, opts) => {
    assert.deepEqual([url, opts.headers.authorization, opts.redirect], [`${server}/connect/status`, `Bearer ${token}`, 'error']);
    return res;
  });
  await verify(Response.json({ deviceId }));
  for (const bad of [Response.json({ deviceId: 'other' }), new Response(null, { status: 401 })]) {
    await assert.rejects(verify(bad), /verify this device/i);
  }

  const saved = { ...record, server: '', address: 'synthetic-tunnel', tailcat: true, networkIdentity: 'id' };
  const down = await connection.restoreConnection({ load: async () => saved }, 'helper', async () => { throw new Error('offline'); });
  const up = await connection.restoreConnection({ load: async () => saved }, 'helper', async () => ({ server, close() {} }));
  assert.deepEqual([down.config, down.transport, up.config.server, up.connectionError], [saved, null, server, '']);
  assert.match(down.connectionError, /reconnect/i);

  const profile = await mkdtemp(path.join(tmpdir(), 'prokbot-pair-'));
  t.after(() => rm(profile, { recursive: true, force: true }));
  let available = true;
  const storage = { isEncryptionAvailable: () => available, encryptString: s => Buffer.from(s), decryptString: b => b.toString() };
  const store = connection.credentialStore(profile, storage);
  await Promise.all([0, 1, 2, 3].map(i => store.save({ ...record, deviceId: `f-${i}` })));
  assert.equal((await store.load()).deviceId, 'f-3');
  await Promise.all([store.save(record), store.clear()]);
  assert.deepEqual([await store.load(), await readdir(profile)], [null, []]);
  await store.save(record);
  available = false;
  await assert.rejects(store.save({ ...record, deviceId: 'other' }));
  available = true;
  const file = path.join(profile, 'connection.json');
  await writeFile(file, JSON.stringify({ ...JSON.parse(await readFile(file, 'utf8')), encryptedToken: '' }));
  await assert.rejects(store.load(), /device credentials/i);
});
