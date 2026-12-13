import assert from 'node:assert/strict';
import { join } from 'node:path';
import test from 'node:test';
import { hasMcp as dependencies, httpClient, startAdminHost, startServer, tempDir, textFile } from './fixtures.mjs';

const imp = p => (dependencies ? import(p) : {});
const { ConnectorMcp, isStaleSessionError } = await imp('../server/connectors-mcp.mjs');
const { Connectors } = await imp('../server/connectors.mjs');
const { cursorPluginNumericId, numericId } = await imp('../server/connectors-store.mjs');
const { CursorPlugins } = await imp('../server/cursor-plugins.mjs');
const { Applications, BUILDER_ID } = await imp('../server/applications.mjs');
const { Plugins } = await imp('../server/plugins.mjs');
const { Skills } = await imp('../server/skills.mjs');
const { HttpError } = await imp('../server/security.mjs');
const sdkBase = '../server/node_modules/@modelcontextprotocol/sdk/dist/esm';
const { StreamableHTTPError } = await imp(`${sdkBase}/client/streamableHttp.js`);
const { SseError } = await imp(`${sdkBase}/client/sse.js`);
const { ErrorCode, McpError } = await imp(`${sdkBase}/types.js`);

const GENERIC_ERR = 'MCP 调用失败或超时。远程操作可能已经执行，请先核查结果，不要自动重试。';
const readBody = async req => { let s = ''; for await (const c of req) s += c; return s; };
const testConnector = (...rows) => new ConnectorMcp({
  find: id => rows.find(r => r.id === id || (r.numericId && r.numericId === id)) ?? null,
  update: async (_r, fn) => fn(),
}, { headers: async () => ({}) });
const toolRow = (id, tool = 'echo', extra = {}) => ({
  id, enabled: true, installed: true, url: 'http://127.0.0.1:9/mcp', transport: 'http',
  disabledTools: [], tools: [{ name: tool, inputSchema: { type: 'object' } }], ...extra,
});
const stdioRow = id => toolRow(id, 'run', { url: `http://app.invalid/${id}`, pluginId: id, pluginRuntime: 'node-stdio' });
const assertOnce = (events, ...names) => names.forEach(n => assert.equal(events.filter(e => e === n).length, 1, n));

async function failedCall(connector, id, tool, thrown) {
  await connector.close(id);
  connector.sessions.set(id, Promise.resolve({ async callTool() { throw thrown; }, async close() {} }));
  const res = await connector.call(id, tool, {});
  assert.equal(res.isError, true);
  return res.content[0].text;
}

async function startStreamableFixture(t, extraRow = {}) {
  const fx = { activeSid: null, seq: 0, mode: 'ok', writes: 0, page2Fail: false, events: [] };
  const slow = Promise.withResolvers();
  let releaseSlow;
  const echoTool = { name: 'echo', inputSchema: { type: 'object' } };
  const schemaTool = {
    name: 'mutate_with_schema', inputSchema: { type: 'object' },
    outputSchema: { type: 'object', properties: { orderId: { type: 'number' } }, required: ['orderId'] },
  };
  const { origin } = await startServer(t, async (req, res) => {
    const [raw, sid] = [await readBody(req), req.headers['mcp-session-id']];
    if (req.method === 'GET' || req.method === 'DELETE') return res.writeHead(req.method === 'GET' ? 405 : 200).end();
    const { method, id, params } = JSON.parse(raw);
    fx.events.push(`${method}:${sid ?? '-'}`);
    if (method === 'initialize') res.setHeader('mcp-session-id', fx.activeSid = `S${++fx.seq}`);
    else if (sid !== fx.activeSid || (fx.mode === 'always-404' && method === 'tools/call')
      || (fx.page2Fail && method === 'tools/list' && params?.cursor)) return res.writeHead(404).end('Session not found');
    const reply = p =>
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id, ...p }));
    if (method === 'tools/call') {
      const eff = params?.arguments?.mode ?? fx.mode;
      if (eff === 'slow') await new Promise(r => { releaseSlow = r; slow.resolve(); });
      fx.writes++;
      if (eff === '500') return res.writeHead(500).end('internal server error: invalid session');
      const errs = {
        'jsonrpc-404': [404, 'not found'], 'rpc-session': [-32602, `Invalid params on ${fx.activeSid}`],
        'rpc-32602': [-32602, "Invalid params: missing 'query'", { secret: 'TOP_SECRET', stack: 'internal.js:42' }],
      };
      if (errs[eff]) { const [code, message, data] = errs[eff]; return reply({ error: { code, message, data } }); }
      if (params?.name === 'mutate_with_schema' && eff === 'bad-structured') {
        return reply({ result: { content: [{ type: 'text', text: `w:${fx.writes}` }], structuredContent: { orderId: 'bad' } } });
      }
    }
    if (id === undefined) return res.writeHead(202).end();
    const results = {
      initialize: { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'm', version: '1' } },
      'tools/list': fx.page2Fail && !params?.cursor ? { tools: [echoTool], nextCursor: 'p2' } : { tools: [echoTool, schemaTool] },
      'tools/call': { content: [{ type: 'text', text: `ok:${fx.activeSid}:${fx.writes}` }] },
    };
    reply({ result: results[method] ?? {} });
  });
  const row = toolRow('remote-1', 'echo', { numericId: '9001', url: `${origin}/mcp`, tools: [], ...extraRow });
  const connector = testConnector(row);
  t.after(async () => { releaseSlow?.(); await connector.shutdown(); });
  return Object.assign(fx, {
    url: row.url, connector, slowStarted: slow.promise, releaseSlow: () => releaseSlow?.(),
    reset: () => { fx.events.length = 0; fx.writes = 0; }, restart: () => { fx.activeSid = 'expired'; },
  });
}

async function startSseFixture(t) {
  let [activeSid, seq] = [null, 0];
  const [streams, events] = [new Map(), []];
  const { origin } = await startServer(t, async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (req.method === 'GET' && url.pathname === '/sse') {
      const sid = activeSid = `SSE${++seq}`;
      res.writeHead(200, { 'content-type': 'text/event-stream' }).write(`event: endpoint\ndata: /messages?sessionId=${sid}\n\n`);
      streams.set(sid, res);
      return req.on('close', () => streams.delete(sid));
    }
    const [sid, { method, id }] = [url.searchParams.get('sessionId'), JSON.parse(await readBody(req))];
    events.push(`${method}:${sid}`);
    if (sid !== activeSid) return res.writeHead(404).end('Session not found');
    res.writeHead(202).end();
    if (id === undefined) return;
    const resMap = {
      initialize: { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 's', version: '1' } },
      'tools/list': { tools: [{ name: 'echo', inputSchema: { type: 'object' } }] },
      'tools/call': { content: [{ type: 'text', text: `sse-ok:${sid}` }] },
    };
    const msg = JSON.stringify({ jsonrpc: '2.0', id, result: resMap[method] ?? {} });
    streams.get(sid)?.write(`event: message\ndata: ${msg}\n\n`);
  });
  const connector = testConnector(toolRow('sse-1', 'echo', { url: `${origin}/sse`, transport: 'sse', tools: [] }));
  t.after(async () => { await connector.shutdown(); for (const s of streams.values()) s.end(); });
  return { connector, events, restart: () => { activeSid = 'expired'; }, reset: () => { events.length = 0; } };
}

test('admin Bot scope changes take effect on internal HTTP call before contacting MCP', { skip: !dependencies }, async t => {
  const fixture = await startStreamableFixture(t);
  const [internalToken, coreUrl] = ['b'.repeat(40), new URL(fixture.url).origin];
  const { origin, api } = await startAdminHost(t, { internalToken, hostUrl: coreUrl, vncUrl: coreUrl, forkVncUrl: coreUrl });
  const internal = httpClient(origin, { authorization: `Bearer ${internalToken}` });
  const ok = (m, p, b) => api(m, p, b, 200).then(r => r.json());
  const remote = { id: 'demo', name: 'Demo', url: fixture.url };
  await api('POST', '/admin/api/apps', { ...remote, allowedBotIds: 'dev' }, 400);
  assert.equal((await ok('POST', '/admin/api/apps', remote)).allowedBotIds, null);
  await ok('POST', '/admin/api/apps/demo/connect', {});
  await ok('PATCH', '/admin/api/apps/demo', { allowedBotIds: ['dev', 'retired-bot'] });
  await ok('PUT', '/admin/api/connectors/demo', { ...remote, name: 'Renamed' });
  assert.deepEqual((await ok('GET', '/admin/api/apps/demo')).allowedBotIds, ['dev', 'retired-bot']);
  const call = (agentId, status) => internal('POST', '/internal/connectors/call', {
    serverIdentifier: 'host-demo', toolName: 'echo', args: {}, agentId,
  }, status);
  for (const agentId of [undefined, null, {}, 'new-bot']) await call(agentId, 403);
  assert.equal(fixture.events.length, 0);
  assert.match((await (await call('dev', 200)).json()).content[0].text, /^ok:/);
  const events = fixture.events.length;
  await ok('PATCH', '/admin/api/connectors/demo', { allowedBotIds: [] });
  await call('dev', 403);
  assert.equal(fixture.events.length, events);
  for (const ids of ['dev', [null], ['dev', 'dev'], ['dev '], ['a'.repeat(129)], Array(1025).fill('x')]) {
    const body = await (await api('PATCH', '/admin/api/apps/demo', { allowedBotIds: ids }, 400)).json();
    assert.match(JSON.stringify(body), /allowedBotIds/);
  }
  await ok('PUT', '/admin/api/apps/demo', { ...remote, allowedBotIds: null });
  await call('new-bot', 200);
  await ok('PATCH', '/admin/api/apps/demo', { enabled: false });
  await call('dev', 403);
  assert.equal(fixture.writes, 2);
});

test('isStaleSessionError matches only explicit transport HTTP 404, never JSON-RPC or non-404', { skip: !dependencies }, () => {
  for (const err of [
    new StreamableHTTPError(404, 'Session not found'), new SseError(404, 'Session not found'),
    new Error('Error POSTing to endpoint (HTTP 404): Session not found'), { status: 404 }, { response: { status: 404 } },
  ]) assert.equal(isStaleSessionError(err), true);
  for (const err of [
    null, undefined, 'session not found',
    new McpError(404, 'Error POSTing to endpoint (HTTP 404): spoofed'),
    new StreamableHTTPError(500, 'Error POSTing to endpoint: internal server error: invalid session'),
    new StreamableHTTPError(500, 'Error POSTing to endpoint (HTTP 404): spoofed'),
    new SseError(500, 'invalid session'),
    new Error('Error POSTing to endpoint (HTTP 500): Error POSTing to endpoint (HTTP 404):'),
    { message: 'session not found' }, { status: 500, message: 'invalid session' },
    { code: 404, message: 'json-rpc' }, { status: 502, response: { status: 404 } },
  ]) assert.equal(isStaleSessionError(err), false, String(err?.message ?? err));
});

test('Streamable/SSE 404 recovery, non-404 isolation, deferred close, pagination, stdio', { skip: !dependencies }, async t => {
  const fx = await startStreamableFixture(t, { pluginId: 'pkg-remote', pluginRuntime: 'remote-mcp' });
  const echo = (id = 'remote-1', args = {}) => fx.connector.call(id, 'echo', args);
  assert.deepEqual([(await fx.connector.tools('remote-1')).length, (await echo()).content[0].text], [2, 'ok:S1:1']);
  fx.reset(); fx.restart();
  assert.equal((await echo('9001')).content[0].text, 'ok:S2:1');
  assertOnce(fx.events, 'tools/call:S1', 'initialize:-', 'tools/call:S2');
  fx.reset(); fx.restart();
  assert.equal((await fx.connector.tools('9001')).length, 2);
  assertOnce(fx.events, 'tools/list:S2', 'initialize:-', 'tools/list:S3');
  const sse = await startSseFixture(t);
  assert.deepEqual([
    (await sse.connector.tools('sse-1')).length, (await sse.connector.call('sse-1', 'echo', {})).content[0].text,
  ], [1, 'sse-ok:SSE1']);
  sse.reset(); sse.restart();
  assert.equal((await sse.connector.call('sse-1', 'echo', {})).content[0].text, 'sse-ok:SSE2');
  assertOnce(sse.events, 'tools/call:SSE1', 'tools/call:SSE2');
  const slow = echo('remote-1', { mode: 'slow' });
  await fx.slowStarted;
  for (const mode of ['500', 'jsonrpc-404']) {
    fx.reset();
    assert.deepEqual([
      (await echo('remote-1', { mode })).isError, fx.writes, fx.events.includes('initialize:-'),
    ], [true, 1, false], mode);
  }
  fx.releaseSlow();
  assert.match((await slow).content[0].text, /^ok:S3:/);
  const stale = await fx.connector.sessions.get('remote-1');
  let [closedCount, remaining] = [0, -1];
  const origClose = stale.close.bind(stale);
  stale.close = async () => { closedCount++; remaining = fx.connector.inFlight.get(stale) ?? 0; return origClose(); };
  fx.reset(); fx.restart();
  const [r1, r2] = await Promise.all([echo(), echo()]);
  assert.deepEqual([r1.isError, r2.isError, closedCount, remaining], [undefined, undefined, 1, 0]);
  assert.notEqual(await fx.connector.sessions.get('remote-1'), stale);
  fx.reset(); fx.mode = 'always-404';
  assert.deepEqual([
    (await echo()).isError, fx.events.filter(e => e.startsWith('tools/call:')).length, fx.connector.sessions.has('remote-1'),
  ], [true, 2, false]);
  fx.mode = 'ok'; fx.reset(); fx.page2Fail = true;
  await assert.rejects(() => fx.connector.tools('remote-1'));
  assert.equal(fx.events.filter(e => e.startsWith('tools/list:')).length, 2);
  let [opens, stdioCalls, stdioTools, builtinCalls] = [0, 0, 0, 0];
  const [pluginRow, builtinRow] = [
    stdioRow('plugin-1'), toolRow('app-builder', 'submit', { url: 'http://app.invalid/b', builtin: true }),
  ];
  const conn = testConnector(pluginRow, builtinRow);
  t.after(() => conn.shutdown());
  const err404 = () => Object.assign(new Error('gone'), { status: 404 });
  conn.pluginClient = async () => ({
    id: ++opens, close: async () => {},
    listTools: async () => (++stdioTools === 1 ? Promise.reject(err404()) : { tools: pluginRow.tools }),
    callTool: async () => { stdioCalls++; throw err404(); },
  });
  conn.builtinClient = () => ({
    listTools: async () => ({ tools: builtinRow.tools }), close: async () => {},
    callTool: async () => { builtinCalls++; throw err404(); },
  });
  assert.deepEqual([(await conn.tools('plugin-1')).length, opens], [1, 2]);
  const current = await conn.client(pluginRow);
  await conn.close('plugin-1', { close: async () => { throw new Error('wrong'); } });
  assert.deepEqual([
    await conn.client(pluginRow), (await conn.call('plugin-1', 'run', {})).isError,
    (await conn.call('app-builder', 'submit', {})).isError, stdioCalls, builtinCalls,
  ], [current, true, true, 1, 1]);
});

test('remote MCP McpError keeps warning, sanitizes summary, hides transport/stdio errors', { skip: !dependencies }, async t => {
  const fx = await startStreamableFixture(t, { pluginId: 'pkg-remote', pluginRuntime: 'remote-mcp' });
  await fx.connector.tools('remote-1');
  const callMode = (mode, tool = 'echo') => fx.connector.call('remote-1', tool, { mode });
  const rpcText = (await callMode('rpc-32602')).content[0].text;
  assert.deepEqual(rpcText.split('\n'), [GENERIC_ERR, "远端返回：MCP error -32602: Invalid params: missing 'query'"]);
  assert.doesNotMatch(rpcText, /TOP_SECRET|internal\.js/);
  fx.reset();
  const schemaErr = await callMode('bad-structured', 'mutate_with_schema');
  assert.ok(fx.writes === 1 && schemaErr.isError);
  assert.ok(schemaErr.content[0].text.startsWith(`${GENERIC_ERR}\n远端返回：MCP error -32602:`));
  fx.reset(); fx.restart();
  const retried = await callMode('rpc-session');
  assertOnce(fx.events, 'tools/call:S1', 'initialize:-', 'tools/call:S2');
  assert.equal(retried.content[0].text, `${GENERIC_ERR}\n远端返回：MCP error -32602: Invalid params on S2`);
  assert.equal((await callMode('500')).content[0].text, GENERIC_ERR);
  const [localRow, stdio] = [toolRow('remote-local-err'), stdioRow('stdio-plugin')];
  const localConn = testConnector(localRow, stdio);
  t.after(() => localConn.shutdown());
  const fail = (err, id = localRow.id, tool = 'echo') => failedCall(localConn, id, tool, err);
  let attempts = 0;
  const origClient = localConn.client.bind(localConn);
  localConn.client = async () => {
    if (++attempts === 1) return { callTool: async () => { throw new StreamableHTTPError(404, 'gone'); }, close: async () => {} };
    throw new Error('MCP 连接失败');
  };
  assert.deepEqual([(await localConn.call(localRow.id, 'echo', {})).content[0].text, attempts], [GENERIC_ERR, 2]);
  localConn.client = origClient;
  const noisy = '\u001b]0;osc-bel\u0007\u001b]0;osc-st\u001b\\\u001b[31mLine1\u001b[0m\r\n'
    + `\u202eLine2\t\u0000\u0085\u2028\ud800${'x'.repeat(250)}${'😀'.repeat(40)}`;
  const [warn, line, ...extra] = (await fail(new McpError(-32602, noisy, { k: 'NO_LEAK' }))).split('\n');
  assert.deepEqual([warn, extra.length], [GENERIC_ERR, 0]);
  const detail = line.slice('远端返回：'.length);
  assert.ok(detail.startsWith('MCP error -32602: Line1 Line2 ') && detail.length <= 300 && detail.endsWith('…'));
  assert.doesNotMatch(detail, /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/);
  assert.doesNotMatch(detail, /\[31m|osc-bel|osc-st|NO_LEAK/);
  assert.equal(detail.isWellFormed(), true);
  assert.equal(await fail(new McpError(-32603, ' \r\n\t\u0000 ')), `${GENERIC_ERR}\n远端返回：MCP error -32603`);
  for (const [thrown, summary] of [
    [new McpError(ErrorCode.RequestTimeout, 'Request timed out', { timeout: 60000 }), 'MCP error -32001: Request timed out'],
    [new McpError(ErrorCode.ConnectionClosed, 'Connection closed', { reason: 'EOF' }), 'MCP error -32000: Connection closed'],
  ]) {
    const text = await fail(thrown);
    assert.equal(text, `${GENERIC_ERR}\n远端返回：${summary}`);
    assert.doesNotMatch(text, /60000|EOF/);
  }
  for (const thrown of [
    new McpError(1.5, 'float'), new McpError(Number.NaN, 'NaN'),
    new HttpError(403, '授权已改变'), new Error('connect ECONNREFUSED 127.0.0.1:9'),
  ]) assert.equal(await fail(thrown), GENERIC_ERR);
  assert.equal(await fail(new McpError(-32602, 'stdio detail'), stdio.id, 'run'), GENERIC_ERR);
});

test('built-in app-builder surfaces 4xx HttpError and falls back on 5xx/post-write errors', { skip: !dependencies }, async t => {
  const dir = await tempDir(t, 'prokbot-mcp-err-');
  const hostCall = async (m, a) => {
    throw m === 'localApplicationRpc' && a?.action === 'read'
      ? new HttpError(400, 'Use /workspace JSON') : new HttpError(409, 'Execution computer is unavailable');
  };
  const connectors = await new Connectors(dir).load();
  const plugins = await new Plugins(dir, { connectors, skills: await new Skills(dir).load(), hostCall }).load();
  await new Applications({ connectors, plugins, hostCall }).load();
  t.after(() => connectors.mcp.shutdown());
  const validPkg = {
    schemaVersion: 1, kind: 'grokbot-app', id: 'demo-valid-app', version: '1.0.0', name: 'Demo', description: 'Demo',
    runtime: { kind: 'skills-only' }, skills: [{ id: 'hello', path: 'SKILL.md' }], files: [textFile('SKILL.md', '# Hello')],
  };
  const callB = (tool, args) => connectors.mcp.call(BUILDER_ID, tool, args);
  const callText = (tool, args) => callB(tool, args).then(r => r.content[0].text);
  const badVer = await callB('validate_application', { package: { ...validPkg, id: 'bad', version: 'not-semver' } });
  assert.ok(badVer.isError && /version/i.test(badVer.content[0].text) && !/远程操作可能已经执行/.test(badVer.content[0].text));
  assert.equal(await callText('validate_application', { path: '/etc/passwd' }), 'Use /workspace JSON');
  assert.equal((await callB('submit_application', { package: validPkg })).isError, undefined);
  assert.equal(
    await callText('submit_application', { package: validPkg }),
    'This application already exists; import updates in Host administration',
  );
  for (const [pkg, msg] of [
    [{ ...validPkg, id: 'demo-blank', files: [textFile('SKILL.md', '   \n')] }, 'SKILL.md is required'],
    [{ ...validPkg, id: 'demo-newline', name: 'Line1\nLine2' }, '名称格式无效'],
  ]) {
    assert.equal(await callText('submit_application', { package: pkg }), msg);
    await assert.rejects(plugins.publish(pkg), e => e instanceof HttpError && e.status === 400 && e.message === msg);
    assert.deepEqual([
      plugins.store.value.plugins.some(i => i.id === pkg.id), connectors.store.data.connectors.some(r => r.id === pkg.id),
    ], [false, false]);
  }
  const origSync = plugins.sync.bind(plugins);
  plugins.sync = async () => { throw new HttpError(409, 'Skill belongs to another source'); };
  assert.equal(await callText('submit_application', { package: { ...validPkg, id: 'demo-sync-409' } }), GENERIC_ERR);
  plugins.sync = origSync;
  for (const thrown of [
    new HttpError(500, 'storage'), new HttpError(400, '   '),
    Object.assign(new Error('bare'), { status: 400 }), new Error('stack'),
  ]) assert.equal(await failedCall(connectors.mcp, BUILDER_ID, 'validate_application', thrown), GENERIC_ERR);
});

test('Connectors projects .cursor-plugin without ID collision, MCP leakage, or MCP actions', { skip: !dependencies }, async t => {
  const dir = await tempDir(t, 'grokbot-connectors-cursor-plugin-');
  const cursorPlugins = await new CursorPlugins(dir, { hostDataDir: join(dir, 'host-data') }).load();
  const connectors = await new Connectors(dir, { cursorPlugins }).load();
  t.after(async () => { await connectors.close(); await cursorPlugins.close(); });
  await connectors.store.save({
    id: 'demo-kit', name: 'Demo', description: 'Same ID',
    url: 'https://mcp.example.invalid/demo', transport: 'streamable-http', auth: { type: 'none' }, enabled: true,
  });
  await connectors.authorize('demo-kit', {}, 'http://127.0.0.1:8000', { kind: 'admin' });
  await cursorPlugins.publish({
    files: [
      textFile('.cursor-plugin/plugin.json', '{"name":"demo-kit","displayName":"Demo Plugin","version":"1.0.0"}'),
      textFile('skills/visible-skill/SKILL.md', '---\nname: visible-skill\ndescription: P\n---\n# V'),
      textFile('agents/helper-agent.md', '---\nname: helper-agent\ndescription: H\nreadonly: true\n---\n# H'),
    ],
  });
  const [connId, cursorId] = [numericId('demo-kit'), cursorPluginNumericId('demo-kit')];
  const intl = (m, a) => connectors.internal(m, a);
  assert.notEqual(connId, cursorId);
  assert.deepEqual([
    connectors.state().servers.map(s => s.id), Object.keys(connectors.runtime().config.mcpServers),
    Object.keys(await intl('instructions')), (await intl('bot-access', { agentId: 'bot-1' })).plugins.includes(cursorId),
  ], [[connId], ['host-demo-kit'], ['host-demo-kit'], false]);
  await assert.rejects(intl('list-tools', { identifiers: [cursorId] }), { status: 404 });
  await assert.rejects(intl('call', { serverIdentifier: cursorId, toolName: 'ping', args: {} }), { status: 404 });
  assert.equal((await connectors.original('uninstallMcpPlugin', { pluginId: cursorId })).removed, true);
  assert.deepEqual([connectors.store.find('demo-kit').installed, cursorPlugins.get('demo-kit').installed], [true, false]);
  await connectors.original('updateMcpPluginInstall', { pluginId: 'cursor-plugin:demo-kit', values: {} });
  assert.equal(cursorPlugins.get('demo-kit').installed, true);
  let mcpTouched = false;
  connectors.mcp.tools = async () => { mcpTouched = true; return []; };
  for (const [method, args] of [
    ['authenticateMcpServer', {}], ['listMcpServerTools', {}], ['toggleMcpToolDisabled', { toolName: 'x' }],
    ['setMcpCustomInstructions', { instructions: 'hi' }], ['removeMcpServer', {}], ['removeMcpAccount', {}],
    ['renameMcpAccount', { newAccountKey: 'alt' }],
  ]) {
    await assert.rejects(
      connectors.original(method, { serverId: cursorId, ...args }), e => e instanceof HttpError && e.status === 400,
    );
  }
  assert.equal(mcpTouched, false);
});
