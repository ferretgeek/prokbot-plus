import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import test from 'node:test';
import { setTestEnv, startServer, tempDir } from './fixtures.mjs';
import { startLocalHostMcp } from '../runtime/host-mcp.mjs';
import { withMcpBotAccessRunner } from '../runtime/mcp-bot-access.mjs';

const [restricted, open] = ['host-private', 'host-public'];
const tools = [restricted, open].map(id => ({
  name: `${id}-echo`, toolName: 'echo', providerIdentifier: id, inputSchema: { type: 'object' },
}));
const ids = rows => rows.map(r => r.providerIdentifier ?? r.serverIdentifier);

async function fixture(t, library, { localShadow = false } = {}) {
  const stops = [];
  const dir = await tempDir(t, 'prokbot-mcp-access-', async () => { for (const stop of stops) await stop(); });
  const [tokenFile, token] = [join(dir, 'token'), 't'.repeat(40)];
  await writeFile(tokenFile, token);
  if (localShadow) await writeFile(join(dir, 'mcp.json'), JSON.stringify({ mcpServers: { [restricted]: { command: 'echo' } } }));
  const [policy, calls] = [{ [restricted]: ['dev'] }, []];
  let offline = false;
  const servers = tools.map(({ providerIdentifier: id }, i) => ({
    id: String(i + 1), pluginId: String(i + 1), name: id, serverIdentifier: id,
    config: { type: 'http', url: `https://${id}.example.test/` },
    accounts: [{ accountKey: 'default', serverIdentifier: id, hasToken: true }],
  }));
  const { origin } = await startServer(t, async (req, res) => {
    let raw = '';
    for await (const c of req) raw += c;
    const args = JSON.parse(raw);
    assert.equal(req.headers.authorization, `Bearer ${token}`);
    const active = servers.filter(s => !localShadow || s.name !== restricted);
    const denied = servers.filter(s => policy[s.name] && !policy[s.name].includes(args.agentId));
    const routes = {
      '/runtime': () => ({
        revision: 1, display: { servers: active },
        config: { mcpServers: Object.fromEntries(active.map(s => [s.name, s.config])) },
      }),
      '/bot-access': () => {
        if (offline) res.statusCode = 503;
        return {
          servers: denied.filter(s => !localShadow || s.name !== restricted).map(s => s.name),
          plugins: denied.map(s => s.pluginId), inactive: localShadow ? [restricted] : [],
        };
      },
      '/list-tools': () => servers.map((s, i) => ({ serverIdentifier: s.name, status: 'connected', tools: [tools[i]] })),
      '/instructions': () => Object.fromEntries(servers.map(s => [s.name, `Use ${s.name}`])),
      '/effective': () => [],
      '/catalog': () => servers.map(s => ({ id: s.id, name: s.name, displayName: s.name, connectors: [{ name: s.name }] })),
      '/call': () => { calls.push(args); return { content: [{ type: 'text', text: 'OK' }] }; },
    };
    res.end(JSON.stringify(routes[req.url] ? routes[req.url]() : (res.statusCode = 404, {})));
  });
  setTestEnv(t, {
    GROKBOT_CONNECTORS_URL: origin, GROKBOT_STATE_DIR: dir,
    GROKBOT_INTERNAL_HOST_TOKEN_FILE: tokenFile, GROKBOT_NATIVE_DESKTOP_URL: '',
  });
  const api = await startLocalHostMcp(
    { deps: { 'forever-box': { box: {} } }, host: { log() {} }, onStop: fn => stops.push(fn) },
    { ...library, createBoxSandMcpExec: () => ({ listTools: async () => [], loadServers: async () => {} }) },
  );
  return { api, policy, calls, offline() { offline = true; } };
}

class State {
  constructor(servers) { this.servers = servers; }
  toJson() { return { success: { servers: this.servers } }; }
  static fromJson(json) { return new State(json.success.servers ?? []); }
}
const portable = {
  McpResult: { fromJson: v => v },
  createHostMcp(deps) {
    const providers = [...tools, { providerIdentifier: 'local-stdio' }];
    return {
      mcp: {
        getTools: async () => providers, getCustomInstructions: async () => new Map(),
        createStateExecutor: () => ({
          execute: async () => new State(ids(providers).map(serverIdentifier => ({ serverIdentifier }))),
        }),
        createExecutor: (_i, _s, audit) => ({
          execute: (ctx, c) => deps.backendMcpExec.executeTool(ctx, {
            serverIdentifier: c.providerIdentifier, toolName: c.toolName, args: {}, agentId: audit?.agentId,
          }),
        }),
      },
      management: { restart() {} }, plugins: { listServers: async () => deps.accountDisplayConfigProvider() }, dispose() {},
    };
  },
};
class Runner { constructor({ mcp }) { this.mcp = mcp; } }
const invoke = (mcp, bot, id = restricted, ctx = {}) =>
  mcp.createExecutor(undefined, undefined, bot ? { agentId: bot } : undefined)
    .execute(ctx, { providerIdentifier: id, name: `${id}-echo`, toolName: 'echo', args: {} });

test('Runner filters discovery, state and instructions; executors cannot exceed Bot access', async t => {
  const { api, policy, calls, offline } = await fixture(t, portable);
  const Scoped = withMcpBotAccessRunner(Runner);
  const [dev, other] = ['dev', 'other'].map(id => new Scoped({ mcp: api.mcp, getAgentId: () => id }).mcp);
  assert.deepEqual(ids((await api.plugins.listServers()).servers), [restricted, open]);
  for (const [mcp, visible] of [[dev, true], [other, false]]) {
    const expected = [...(visible ? [restricted] : []), open, 'local-stdio'];
    assert.deepEqual(ids(await mcp.getTools()), expected);
    assert.deepEqual(ids((await mcp.createStateExecutor().execute()).servers), expected);
    assert.deepEqual([...(await mcp.getCustomInstructions()).keys()], expected.filter(id => id !== 'local-stdio'));
  }
  await invoke(dev, 'dev');
  assert.deepEqual(calls.map(c => c.agentId), ['dev']);
  for (const [mcp, bot] of [[other, 'dev'], [api.mcp, 'other'], [api.mcp, undefined]]) {
    assert.ok((await invoke(mcp, bot)).permissionDenied);
  }
  policy[restricted] = [];
  assert.ok((await invoke(dev, 'dev')).permissionDenied);
  assert.equal((await dev.getCustomInstructions()).has(restricted), false);
  offline();
  assert.deepEqual(ids(await dev.getTools()), ['local-stdio']);
  assert.ok((await invoke(dev, 'dev', open)).permissionDenied);
  assert.equal(calls.length, 1);
});

test('a disabled remote with the same identifier does not hide the active local stdio provider', async t => {
  const { api } = await fixture(t, portable, { localShadow: true });
  const mcp = new (withMcpBotAccessRunner(Runner))({ mcp: api.mcp, getAgentId: () => 'other' }).mcp;
  assert.ok(ids(await mcp.getTools()).includes(restricted));
});

const seed = process.env.PROKBOT_TEST_HOST_SEED;
test('pinned Host passes Bot identity and inherits filtered MCP view in automation subagent', { skip: !seed }, async t => {
  const rel = join(seed, 'release-reliability');
  const comp = await readFile(join(rel, 'host-execution-host-runner-composition.mjs'), 'utf8');
  assert.match(comp, /mcp:\s*mcp\.mcp\b/);
  assert.match(comp, /getAgentId:\s*\(\)\s*=>\s*session\.id\b/);
  const library = createRequire(import.meta.url)(join(rel, 'host-library-reliable.cjs'));
  const { api, policy, calls } = await fixture(t, library);
  const parent = new (withMcpBotAccessRunner(library.SandAgentRunner))({
    mcp: api.mcp, mcpManagement: api.management, getAgentId: () => 'dev', box: {}, transport: {}, gates: {},
  });
  const ctx = library.createContext();
  let children = 0;
  t.mock.method(library.SandAgentRunner.prototype, 'run', async function () {
    assert.equal(this.getConversationId(), 'dev');
    const allowed = ++children === 1;
    const state = (await this.mcp.createStateExecutor().execute(ctx, {})).toJson();
    assert.deepEqual([
      ids(await this.mcp.getTools(ctx)).includes(restricted), ids(state.success.servers).includes(restricted),
      (await this.mcp.getCustomInstructions(ctx)).has(restricted),
      ids(await this.mcpManagement.listInstalled()).includes(restricted),
      (await this.mcpManagement.listPlugins()).some(p => p.name === restricted),
      Boolean(await this.mcpManagement.getPlugin('1')),
    ], Array(6).fill(allowed));
    if (!allowed) {
      await assert.rejects(this.mcpManagement.setInstructions({ serverId: '1', instructions: 'no' }), /access denied/);
    }
    const res = await invoke(this.mcp, this.getConversationId(), restricted, ctx);
    assert.equal(res.result.case, allowed ? 'success' : 'permissionDenied');
    return {};
  });
  for (const subagentAgentId of ['child1', 'child2']) {
    await parent.runAutomationAsSubagent({ subagentAgentId, prompt: 'fixture', automationId: 'routine', automationName: 'R' });
    policy[restricted] = [];
  }
  assert.deepEqual(
    [children, ids(await api.management.listInstalled()).includes(restricted), calls.map(c => c.agentId)], [2, true, ['dev']],
  );
});
