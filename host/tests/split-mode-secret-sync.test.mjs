import assert from 'node:assert/strict';
import test from 'node:test';
import { executionGatewayBaseUrl, installRemoteBoxAdapter } from '../runtime/remote-box.mjs';
import { wrapSharedDesktopApplyEnvironment } from '../runtime/recovered-computer.mjs';
import { rewriteSplitModeSecretSyncSource } from '../runtime/reliability/prepare.mjs';
import { FORK_EXEC_PORT_BASE, FORK_PROXY_PORT, resolveForkExecRoute } from '../deploy/execution-gateway.mjs';

test('executionGatewayBaseUrl maps primary, window, and fork ports onto the gateway', () => {
  const env = { GROKBOT_EXECUTION_URL: 'https://gateway.example:18443/' };
  assert.equal(executionGatewayBaseUrl({ host: 'box', port: 1337 }, env), 'https://gateway.example:18443/exec');
  assert.equal(executionGatewayBaseUrl({ host: 'box', port: 1339 }, env), 'https://gateway.example:18443/windows');
  assert.equal(executionGatewayBaseUrl({ host: 'box', port: 14002 }, env), 'https://gateway.example:18443/exec-fork/2');
  assert.equal(executionGatewayBaseUrl({ host: 'box', port: 14017 }, env), 'https://gateway.example:18443/exec-fork/17');
});

test('executionGatewayBaseUrl keeps direct daemon URLs when no execution URL is set', () => {
  assert.equal(executionGatewayBaseUrl({ host: 'box', port: 14002 }, {}), 'http://box:14002');
});

test('fork-proxy route uses local fork ports on the box and the sidecar from Host', () => {
  const local = resolveForkExecRoute('/exec-fork/14/agent.v1.ControlService/ExportFile', {
    boxHost: '127.0.0.1', boxToken: 'box-token', token: 'node-token',
  });
  assert.equal(local.target.origin, `http://127.0.0.1:${FORK_EXEC_PORT_BASE + 14}`);
  assert.equal(local.path, '/agent.v1.ControlService/ExportFile');
  assert.equal(local.token, 'box-token');

  const remote = resolveForkExecRoute('/exec-fork/14/agent.v1.ControlService/ExportFile', {
    boxHost: 'box', boxToken: 'box-token', token: 'node-token',
  });
  assert.equal(remote.target.origin, `http://box:${FORK_PROXY_PORT}`);
  assert.equal(remote.path, '/exec-fork/14/agent.v1.ControlService/ExportFile');
  assert.equal(remote.token, 'node-token');
});

test('fork-proxy route rejects traversal and out-of-range window indexes', () => {
  const opts = { boxHost: 'box', boxToken: 'box-token', token: 'node-token' };
  assert.equal(resolveForkExecRoute('/exec-fork/9999/exec', opts), null);
  assert.equal(resolveForkExecRoute('/exec-fork/14/../exec', opts), null);
  assert.equal(resolveForkExecRoute('/exec/agent.v1.ControlService/ExportFile', opts), null);
});

test('recovered-library rewrite maps fork ports and queues overlapping secret applies', () => {
  const source = `const transport = {
    baseUrl: process.env.GROKBOT_EXECUTION_URL
      ? process.env.GROKBOT_EXECUTION_URL + (endpoint.port === 1339 ? '/windows' : '/exec')
      : \`http://\${endpoint.host}:\${endpoint.port}\`,
  };
  async runApplyLoop(ctx) {
    if (this.isApplying || this.isStopped) return;
    this.isApplying = true;
    try {
      let attempt2 = 0;
      while (this.appliedGeneration < this.desiredGeneration && !this.isStopped) {
        const generation = this.desiredGeneration;
        try {
          await this.applyToBox(ctx, { env: {}, replace: true });
        } catch (error64) {}
      }
    } finally {
      this.isApplying = false;
      this.notifyApplied();
    }
  }
  notifyApplied() { this.applied = true; }
`;
  const first = rewriteSplitModeSecretSyncSource(source);
  assert.deepEqual(first.statuses, { transport: 'patched', applyLoop: 'patched' });
  assert.match(first.source, /\/exec-fork\/' \+ \(endpoint\.port - 14000\)/);
  assert.match(first.source, /this\.needsReapply = true/);
  assert.match(first.source, /void this\.runApplyLoop\(ctx\)/);
  const second = rewriteSplitModeSecretSyncSource(first.source);
  assert.deepEqual(second.statuses, { transport: 'already-patched', applyLoop: 'already-patched' });
  assert.equal(second.source, first.source);
});

test('recovered-library rewrite leaves fixture stubs unchanged', () => {
  const source = 'module.exports = {};\n';
  const result = rewriteSplitModeSecretSyncSource(source);
  assert.deepEqual(result.statuses, { transport: 'skipped', applyLoop: 'skipped' });
  assert.equal(result.source, source);
});

test('remote adapter discovers live fork windows and mentions the execution URL', async () => {
  class LoopbackSandBox {
    constructor(options) { Object.assign(this, options); }
    async pingBoxClassified(_ctx, endpoint) {
      const index = endpoint.port - 14000;
      return { outcome: index === 2 || index === 5 ? 'ok' : 'unreachable' };
    }
  }
  const bindings = { LoopbackSandBox, buildHostShellArgs: () => ({}) };
  const original = { shellExecutorResource: {}, BoxFileUnreadableError: class extends Error {} };
  const env = { GROKBOT_BOX_HOST: 'box', GROKBOT_EXECUTION_URL: 'https://gateway.example:18443' };
  const deployment = installRemoteBoxAdapter(bindings, original, env);
  assert.equal(deployment.mode, 'remote-exec');
  assert.match(bindings.formatSandBoxStartupSummary(), /via https:\/\/gateway\.example:18443/);
  const box = bindings.createSandBox({});
  assert.deepEqual(await box.listBoundForkWindows(), [2, 5]);
  const other = new LoopbackSandBox({ host: 'box', authToken: 'local' });
  assert.deepEqual(await other.listBoundForkWindows(), [2, 5]);
});

test('SharedDesktopSandBox.applyEnvironment fans out to live fork windows', async () => {
  const calls = [];
  class SharedDesktopSandBox {
    constructor(inner) { this.inner = inner; }
    async applyEnvironment(ctx, update) { calls.push(['primary', ctx, update]); }
  }
  const bindings = { SharedDesktopSandBox };
  assert.equal(wrapSharedDesktopApplyEnvironment(bindings), true);
  assert.equal(wrapSharedDesktopApplyEnvironment(bindings), false);
  const box = new SharedDesktopSandBox({
    async applyEnvironmentToLiveForkWindows(ctx, update) { calls.push(['forks', ctx, update]); },
  });
  await box.applyEnvironment('ctx', { env: { SAMPLE: '1' }, replace: true });
  assert.deepEqual(calls, [
    ['primary', 'ctx', { env: { SAMPLE: '1' }, replace: true }],
    ['forks', 'ctx', { env: { SAMPLE: '1' }, replace: true }],
  ]);
});
