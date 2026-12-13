import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createLocalExec, mergeSandMachines } from '../clients/desktop/local-exec.mjs';

const require = createRequire(import.meta.url);

test('mergeSandMachines maps schema; createLocalExec enforces local-only mutations and fallback', async t => {
  const merged = mergeSandMachines({
    currentMachine: { machineId: 'mac-self', label: 'Studio-Mac', platform: 'darwin', connected: false, localToolPermission: 'always' },
    remotePayload: { available: true, computers: [
      { id: 'mac-self', label: 'old', connected: true, platform: 'darwin' },
      { id: 'win-office', label: 'Office-PC', connected: true, platform: 'win32' },
    ] },
  });
  assert.deepEqual(merged.machines.map(m => [m.machineId, m.label, m.isCurrent, m.isOnline, m.localToolPermission]), [
    ['mac-self', 'Studio-Mac', true, true, 'always'], ['win-office', 'Office-PC', false, true, 'ask'],
  ]);

  const tmp = await mkdtemp(path.join(os.tmpdir(), 'local-exec-machines-'));
  const payload = path.join(tmp, 'payload');
  const profile = path.join(tmp, 'profile');
  const daemonPath = path.join(payload, 'local-exec-daemon/main.cjs');
  await mkdir(path.dirname(daemonPath), { recursive: true });
  await writeFile(daemonPath, `const events = [];
    class Provider { constructor(o) { this.o = o; this.providerId = null; } async streamRequests() {}
      start() { this.providerId = 'p-' + this.o.computerLabel; events.push({ kind: 'start', label: this.o.computerLabel }); }
      close() { this.providerId = null; events.push({ kind: 'close', label: this.o.computerLabel }); } }
    module.exports = { events, Provider, ComputerUse: class {}, findComputerHelper: () => null,
      decideLocalUse: () => ({ allow: true }), isLocalUseBlocked: () => false, retireApproval: async () => {}, parseApproval: v => v };`);
  t.mock.method(globalThis, 'fetch', async () => new Response('', { headers: { 'content-type': 'text/event-stream' } }));
  const commands = [];
  let failRemote = false;
  const exec = await createLocalExec({
    payload, profile, config: { deviceId: 'dev1', server: 'https://fixture.invalid', token: 'tok' },
    command: async (method, args) => (commands.push({ method, args }), {}),
    request: async () => {
      if (failRemote) throw Object.assign(new Error('403'), { httpStatus: 403 });
      return { available: true, computers: [{ id: 'win-peer', label: 'Peer-PC', connected: true, platform: 'win32' }] };
    },
    window: { isDestroyed: () => false },
  });
  t.after(async () => { exec.close(); await rm(tmp, { recursive: true, force: true }); });
  const events = require(daemonPath).events;

  const init = await exec.handlers.getSandMachines();
  const selfId = init.machines[0].machineId;
  assert.deepEqual([init.machines.length, init.machines[0].isCurrent, init.machines[1].machineId], [2, true, 'win-peer']);
  assert.equal((await exec.handlers.updateSandMachineLabel({ machineId: selfId, label: '  My\r\nMacBook\tPro  ' })).label, 'My MacBook Pro');
  assert.equal(JSON.parse(await readFile(path.join(profile, 'local-exec/settings.json'), 'utf8')).label, 'My MacBook Pro');
  assert.ok(events.some(e => e.kind === 'close') && events.some(e => e.kind === 'start' && e.label === 'My MacBook Pro'));
  for (const label of ['', 'x'.repeat(101)]) {
    await assert.rejects(() => exec.handlers.updateSandMachineLabel({ machineId: selfId, label }), /无效的电脑名称|Invalid computer name/);
  }
  await assert.rejects(() => exec.handlers.updateSandMachineLabel({ machineId: 'win-peer', label: 'Other' }), /修改名称|Rename that/);
  await assert.rejects(() => exec.handlers.setLocalToolPermission({ permission: 'never', machineId: 'win-peer' }), /修改权限|Change that/);
  assert.equal(commands.some(c => c.args?.localToolPermissionMachineId === 'win-peer'), false);
  assert.equal(await exec.handlers.setLocalToolPermission({ permission: 'never', machineId: selfId }), 'never');
  await assert.rejects(() => exec.handlers.removeSandMachine(), /sand-machine\/removal-refused: not_removable/);

  failRemote = true;
  const fb = await exec.handlers.getSandMachines();
  assert.deepEqual([fb.currentMachineRemoved, fb.machines.length, fb.machines[0].isCurrent], [false, 1, true]);
});
