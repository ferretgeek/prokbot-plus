import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { startLocalHostMcp } from '../runtime/host-mcp.mjs';
import { withMcpBotAccessRunner } from '../runtime/mcp-bot-access.mjs';

const restricted = 'host-private', open = 'host-public';
const tools = [restricted, open].map(id => ({ name: `${id}-echo`, toolName: 'echo', providerIdentifier: id, inputSchema: { type: 'object' } }));
const ids = rows => rows.map(row => row.providerIdentifier ?? row.serverIdentifier);

// Only the internal connector service and Box are stand-ins in the seed run.
// The MCP manager, discovery, state protocol, executor and Runner come from the pinned Host.
async function fixture(t, library, { localShadow = false } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'prokbot-mcp-access-'));
  const tokenFile = join(dir, 'token');
  const token = 't'.repeat(40);
  await writeFile(tokenFile, token);
  if (localShadow) await writeFile(join(dir, 'mcp.json'), JSON.stringify({ mcpServers: { [restricted]: { command: 'echo' } } }));
  const policy = { [restricted]: ['dev'] }, calls = [];
  let policyOffline = false;
  const servers = tools.map(({ providerIdentifier: id }, i) => ({ id: String(i + 1), pluginId: String(i + 1), name: id,
    serverIdentifier: id, config: { type: 'http', url: `https://${id}.example.test/` },
    accounts: [{ accountKey: 'default', serverIdentifier: id, hasToken: true }] }));
  const service = http.createServer(async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += chunk;
    const args = JSON.parse(raw);
    assert.equal(req.headers.authorization, `Bearer ${token}`);
    let value;
    switch (req.url) {
      case '/runtime': {
        const active = servers.filter(s => !localShadow || s.name !== restricted);
        value = { revision: 1, config: { mcpServers: Object.fromEntries(active.map(s => [s.name, s.config])) }, display: { servers: active } };
        break;
      }
      case '/bot-access': {
        const denied = servers.filter(s => policy[s.name] && !policy[s.name].includes(args.agentId));
        value = { servers: denied.filter(s => !localShadow || s.name !== restricted).map(s => s.name),
          plugins: denied.map(s => s.pluginId), inactive: localShadow ? [restricted] : [] };
        if (policyOffline) res.statusCode = 503;
        break;
      }
      case '/list-tools': value = servers.map((s, i) => ({ serverIdentifier: s.name, status: 'connected', tools: [tools[i]] })); break;
      case '/instructions': value = Object.fromEntries(servers.map(s => [s.name, `Use ${s.name}`])); break;
      case '/effective': value = []; break;
      case '/catalog': value = servers.map(s => ({ id: s.id, name: s.name, displayName: s.name, connectors: [{ name: s.name }] })); break;
      case '/call': calls.push(args); value = { content: [{ type: 'text', text: 'OK' }] }; break;
      default: res.statusCode = 404; value = {};
    }
    res.end(JSON.stringify(value));
  });
  await new Promise(resolve => service.listen(0, '127.0.0.1', resolve));
  const env = { GROKBOT_CONNECTORS_URL: `http://127.0.0.1:${service.address().port}`, GROKBOT_STATE_DIR: dir,
    GROKBOT_INTERNAL_HOST_TOKEN_FILE: tokenFile, GROKBOT_NATIVE_DESKTOP_URL: '' };
  const previous = Object.fromEntries(Object.keys(env).map(k => [k, process.env[k]]));
  Object.assign(process.env, env);
  const stops = [];
  t.after(async () => {
    for (const stop of stops) await stop();
    await new Promise(resolve => service.close(resolve));
    for (const [k,v] of Object.entries(previous)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
    await rm(dir, { recursive: true, force: true });
  });
  const api = await startLocalHostMcp({ deps: { 'forever-box': { box: {} } }, host: { log() {} }, onStop: fn => stops.push(fn) },
    { ...library, createBoxSandMcpExec: () => ({ listTools: async () => [], loadServers: async () => {} }) });
  return { api, policy, calls, offline() { policyOffline = true; } };
}

const result = { fromJson: value => value };
class State {
  constructor(servers) { this.servers = servers; }
  toJson() { return { success: { servers: this.servers } }; }
  static fromJson(json) { return new State(json.success.servers ?? []); }
}
const portable = {
  McpResult: result,
  createHostMcp(deps) {
    const providers = [...tools, { providerIdentifier: 'local-stdio' }];
    return { mcp: {
      getTools: async () => providers, getCustomInstructions: async () => new Map(),
      createStateExecutor: () => ({ execute: async () => new State(ids(providers).map(serverIdentifier => ({ serverIdentifier }))) }),
      createExecutor: (_image, _spill, audit) => ({ execute: (ctx, call) => deps.backendMcpExec.executeTool(ctx,
        { serverIdentifier: call.providerIdentifier, toolName: call.toolName, args: {}, agentId: audit?.agentId }) }),
    }, management: { restart() {} }, plugins: { listServers: async () => deps.accountDisplayConfigProvider() }, dispose() {} };
  },
};

class Runner {
  constructor({ mcp }) { this.mcp = mcp; }
}
const invoke = (mcp, bot, id = restricted, ctx = {}) => mcp.createExecutor(undefined, undefined, bot ? { agentId: bot } : undefined)
  .execute(ctx, { providerIdentifier: id, name: `${id}-echo`, toolName: 'echo', args: {} });

test('Runner filters discovery, state and instructions; direct and inherited executors cannot exceed Bot access', async t => {
  const { api, policy, calls, offline } = await fixture(t, portable);
  const Scoped = withMcpBotAccessRunner(Runner);
  const dev = new Scoped({ mcp: api.mcp, getAgentId: () => 'dev' }).mcp;
  const other = new Scoped({ mcp: api.mcp, getAgentId: () => 'other' }).mcp;
  assert.deepEqual(ids((await api.plugins.listServers()).servers), [restricted, open]);
  for (const [mcp, visible] of [[dev, true], [other, false]]) {
    const expected = [...(visible ? [restricted] : []), open, 'local-stdio'];
    assert.deepEqual(ids(await mcp.getTools()), expected);
    assert.deepEqual(ids((await mcp.createStateExecutor().execute()).servers), expected);
    assert.deepEqual([...(await mcp.getCustomInstructions()).keys()], expected.filter(id => id !== 'local-stdio'));
  }
  await invoke(dev, 'dev');
  assert.deepEqual(calls.map(c => c.agentId), ['dev']);
  for (const [mcp, bot] of [[other, 'dev'], [api.mcp, 'other'], [api.mcp, undefined]])
    assert.ok((await invoke(mcp, bot)).permissionDenied);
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
  const Scoped = withMcpBotAccessRunner(Runner);
  const mcp = new Scoped({ mcp: api.mcp, getAgentId: () => 'other' }).mcp;
  assert.ok(ids(await mcp.getTools()).includes(restricted));
});

const seed = process.env.PROKBOT_TEST_HOST_SEED;
test('pinned Host passes the Bot identity and inherits the filtered MCP view in an automation subagent', { skip: !seed }, async t => {
  const rel = join(seed, 'release-reliability');
  const composition = await readFile(join(rel, 'host-execution-host-runner-composition.mjs'), 'utf8');
  assert.match(composition, /mcp:\s*mcp\.mcp\b/);
  assert.match(composition, /getAgentId:\s*\(\)\s*=>\s*session\.id\b/);
  const library = createRequire(import.meta.url)(join(rel, 'host-library-reliable.cjs'));
  const { api, policy, calls } = await fixture(t, library);
  const Scoped = withMcpBotAccessRunner(library.SandAgentRunner);
  const parent = new Scoped({ mcp: api.mcp, mcpManagement: api.management, getAgentId: () => 'dev', box: {}, transport: {}, gates: {} });
  const ctx = library.createContext();
  let children = 0;
  t.mock.method(library.SandAgentRunner.prototype, 'run', async function () {
    assert.equal(this.getConversationId(), 'dev');
    const allowed = ++children === 1;
    assert.equal(ids(await this.mcp.getTools(ctx)).includes(restricted), allowed);
    const state = (await this.mcp.createStateExecutor().execute(ctx, {})).toJson();
    assert.equal(ids(state.success.servers).includes(restricted), allowed);
    assert.equal((await this.mcp.getCustomInstructions(ctx)).has(restricted), allowed);
    const management = this.mcpManagement;
    assert.equal(ids(await management.listInstalled()).includes(restricted), allowed);
    assert.equal((await management.listPlugins()).some(p => p.name === restricted), allowed);
    assert.equal(Boolean(await management.getPlugin('1')), allowed);
    if (!allowed) await assert.rejects(management.setInstructions({ serverId: '1', instructions: 'no' }), /access denied/);
    assert.equal((await invoke(this.mcp, this.getConversationId(), restricted, ctx)).result.case, allowed ? 'success' : 'permissionDenied');
    return {};
  });
  for (const subagentAgentId of ['child1', 'child2']) {
    await parent.runAutomationAsSubagent({ subagentAgentId, prompt: 'fixture', automationId: 'routine', automationName: 'Routine' });
    policy[restricted] = [];
  }
  assert.equal(children, 2);
  assert.ok(ids(await api.management.listInstalled()).includes(restricted));
  assert.deepEqual(calls.map(c => c.agentId), ['dev']);
});
