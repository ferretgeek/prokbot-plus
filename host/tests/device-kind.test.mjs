import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { Auth } from '../server/auth.mjs';
import { DesktopCapabilities } from '../server/desktop-capabilities.mjs';
import { PushService } from '../server/push-service.mjs';
import { observeHostComputers } from '../runtime/host-computers.mjs';

const memory = store => { store.value = structuredClone(store.initial); store.mutate = async fn => fn(store.value); };

test('Android pairings do not gain desktop execution rights and Linux desktop clients are recognized', async () => {
  const auth = new Auth('.'), push = new PushService('.', auth);
  memory(auth.store); memory(push.store);
  for (const [kind, platform, label] of [
    ['android', 'android', 'android'], ['windows', 'desktop', 'windows'], ['linux', 'desktop', 'linux'], [undefined, 'desktop', 'desktop'],
  ]) {
    const { pairingKey } = await auth.createPairing();
    const { token, deviceId } = await auth.pair({ platform: 'desktop', deviceName: 'demo', clientKind: kind, pairingKey });
    assert.equal(auth.authenticate(token).platform, platform);
    await push.register(deviceId, { kind: 'desktop', clientKind: kind });
    assert.equal(push.get(deviceId).kind, label);
  }

  const seen = [], computers = [{ id: 'mac-a', label: 'M', connected: true }, { id: 'win-b', label: 'W', connected: true }, { id: 'linux-c', label: 'L', connected: true }];
  observeHostComputers({ userComputers: { list: () => computers }, registerProvider: () => () => {}, submitResponses: () => ({}) },
    { send: v => seen.push(v), intervalMs: 60_000 }).close();
  assert.deepEqual(seen[0].computers.map(c => [c.id, c.platform]), [['mac-a', 'darwin'], ['win-b', 'win32'], ['linux-c', 'linux']]);

  const caps = new DesktopCapabilities({ authenticate: () => ({ id: 'dev-linux', platform: 'desktop' }), internalToken: 'secret' });
  const writes = [], res = Object.assign(new EventEmitter(), { destroyed: false, writeHead() {}, write(c) { writes.push(c); }, destroy() { this.destroyed = true; this.emit('close'); } });
  await caps.route({ method: 'GET', url: '/desktop-capabilities/requests?platform=linux', headers: {} }, res, '/desktop-capabilities/requests');
  assert.equal(JSON.parse(writes[0].replace(/^data:\s*/, '')).machineId, 'linux-dev-linux');
  caps.close();
});
