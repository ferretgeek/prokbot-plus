import assert from 'node:assert/strict';
import net from 'node:net';
import test from 'node:test';
import { fullServerDeps, hasMcp as dependencies, startAdminHost, startServer, tempDir } from './fixtures.mjs';
import {
  assertUrlAllowed, createSafeFetch, isAllowedIp, isLanOrLoopbackIp, isPublicIp, resolvePolicyForMcpUrl,
} from '../server/connectors-net.mjs';
import { ConnectorStore, rawConnectorUrl, validateConnector } from '../server/connectors-store.mjs';
import { validatePlugin } from '../server/plugin-package.mjs';
import { HttpError } from '../server/security.mjs';

const imp = p => (dependencies ? import(p) : {});
const { discoverRemoteMcpOAuth, probeRemoteMcp, registerDynamicClient } = await imp('../server/connectors-discovery.mjs');
const { ConnectorOAuth } = await imp('../server/connectors-oauth.mjs');
const { Connectors } = await imp('../server/connectors.mjs');
const { Plugins } = await imp('../server/plugins.mjs');
const { Skills } = await imp('../server/skills.mjs');
const { Applications, BUILDER_ID } = await imp('../server/applications.mjs');

const readBody = async req => { let s = ''; for await (const c of req) s += c; return s; };
const sendJson = (res, status, payload, headers = {}) =>
  res.writeHead(status, { 'content-type': 'application/json', ...headers }).end(JSON.stringify(payload));
const toAddr = ip => ({ address: ip, family: ip.includes(':') ? 6 : 4 });
const makeRemotePkg = (id, url, auth) => ({
  schemaVersion: 1, kind: 'grokbot-app', id, version: '1.0.0', name: id, description: 'd',
  runtime: { kind: 'remote-mcp', url, transport: 'streamable-http', auth }, files: [],
});

/** Offline 127.0.0.1 mock MCP + RFC 9728 + RFC 8414/OIDC + RFC 7591 + Token server. */
async function startMockOAuthMcpServer(t, initialOpts = {}) {
  const opts = { ...initialOpts };
  const state = { registerCalls: 0, regMethods: [], tokenCalls: [], clients: new Map() };
  const { origin } = await startServer(t, async (req, res) => {
    const mcpPath = opts.mcpPath ?? '/mcp';
    const prmPath = opts.prmPath ?? `/.well-known/oauth-protected-resource${mcpPath === '/' ? '' : mcpPath}`;
    const [path, body] = [new URL(req.url, origin).pathname, await readBody(req)];
    if (opts.redirectPath === path || (opts.oidcFallback
      && (path === '/.well-known/oauth-protected-resource/mcp' || path === '/.well-known/oauth-authorization-server'))) {
      return res.writeHead(302, { location: `${origin}/redir` }).end();
    }
    if (path === mcpPath) {
      if (opts.mcpStatus === 200) {
        return opts.sseKeepOpen
          ? res.writeHead(200, { 'content-type': 'text/event-stream' }).write(': ok\n\n')
          : sendJson(res, 200, { jsonrpc: '2.0', id: 1, result: {} });
      }
      if (opts.mcpStatus >= 400) return res.writeHead(opts.mcpStatus).end('Not found');
      const hdr = [
        opts.rmHeader !== false && `resource_metadata="${origin}${prmPath}"`, opts.wwwAuthScope && `scope="${opts.wwwAuthScope}"`,
      ].filter(Boolean).join(', ');
      return sendJson(res, 401, { error: 'unauthorized' }, { 'www-authenticate': hdr ? `Bearer ${hdr}` : 'Bearer' });
    }
    if ((path === prmPath || (opts.oidcFallback && path === '/.well-known/oauth-protected-resource')) && opts.prm !== false) {
      const extra = typeof opts.prm === 'function' ? opts.prm(origin) : opts.prm;
      return sendJson(res, 200, { resource: origin + mcpPath, authorization_servers: [origin], ...extra });
    }
    const isOidc = opts.oidcFallback && path === '/.well-known/openid-configuration';
    if ((isOidc || path === '/.well-known/oauth-authorization-server') && opts.as !== false) {
      const extra = typeof opts.as === 'function' ? opts.as(origin) : opts.as;
      const meta = isOidc
        ? { jwks_uri: `${origin}/jwks`, subject_types_supported: ['public'],
          id_token_signing_alg_values_supported: ['RS256'], authorization_response_iss_parameter_supported: true }
        : { token_endpoint_auth_methods_supported: ['none'], registration_endpoint: `${origin}/register` };
      return sendJson(res, 200, {
        issuer: origin, authorization_endpoint: `${origin}/authorize`, token_endpoint: `${origin}/token`,
        response_types_supported: ['code'], code_challenge_methods_supported: ['S256'], ...meta, ...extra,
      });
    }
    if (path === '/register' && req.method === 'POST') {
      state.registerCalls++;
      const reqJson = JSON.parse(body || '{}');
      state.regMethods.push(reqJson.token_endpoint_auth_method);
      if (opts.fallbackBasic && reqJson.token_endpoint_auth_method === 'none') {
        return sendJson(res, 400, { error: 'invalid_client_metadata' });
      }
      const bad = u => {
        const p = new URL(u);
        return p.protocol === 'http:' && !['127.0.0.1', 'localhost', '::1'].includes(p.hostname.replace(/^\[|\]$/g, ''));
      };
      if (opts.strictRedirect && (reqJson.redirect_uris ?? []).some(bad)) {
        return sendJson(res, 400, { error: 'invalid_redirect_uri' });
      }
      const id = `client+id-${state.registerCalls}`;
      const method = opts.regAuthMethod ?? reqJson.token_endpoint_auth_method ?? 'none';
      const rec = {
        client_id: id, ...(method !== 'none' ? { client_secret: 'sec/ret+val=1' } : {}),
        redirect_uris: reqJson.redirect_uris, token_endpoint_auth_method: method,
      };
      state.clients.set(id, rec);
      return sendJson(res, 201, rec);
    }
    if (path === '/token' && req.method === 'POST') {
      if (opts.tokenReply) {
        const b = typeof opts.tokenReply.body === 'string' ? opts.tokenReply.body : JSON.stringify(opts.tokenReply.body);
        return res.writeHead(opts.tokenReply.status, { 'content-type': 'application/json' }).end(b);
      }
      const [form, auth] = [new URLSearchParams(body), req.headers.authorization ?? null];
      state.tokenCalls.push({ grantType: form.get('grant_type'), authorization: auth, form: Object.fromEntries(form) });
      const id = auth?.startsWith('Basic ')
        ? decodeURIComponent(Buffer.from(auth.slice(6), 'base64').toString('utf8').split(':')[0]) : form.get('client_id');
      if (opts.rejectUnknown && !state.clients.has(id)) return sendJson(res, 401, { error: 'invalid_client' });
      const n = state.tokenCalls.length;
      return sendJson(res, 200, {
        access_token: `access-tok-${n}`, refresh_token: `refresh-tok-${n}`, token_type: 'Bearer', expires_in: 3600,
      });
    }
    res.writeHead(404).end('not found');
  });
  const set = (next = {}) => { for (const k of Object.keys(opts)) delete opts[k]; Object.assign(opts, next); };
  return { origin, get mcpUrl() { return origin + (opts.mcpPath ?? '/mcp'); }, state, opts, set };
}

async function localDcr(t, opts = {}) {
  const [dir, srv] = [await tempDir(t), await startMockOAuthMcpServer(t, opts)];
  const store = await new ConnectorStore(dir).load();
  await store.save({ id: 'dcr-local', name: 'DCR', url: srv.mcpUrl, auth: { type: 'oauth2' } });
  return { dir, srv, store, row: store.find('dcr-local'), oauth: new ConnectorOAuth(store) };
}

async function completeAuth(oauth, id, code, params = {}, expectedError) {
  const { stateId } = await oauth.begin(id, 'http://127.0.0.1:18080', { kind: 'admin', hash: 'adm' });
  const run = () => oauth.complete(new URLSearchParams({ state: stateId, code, ...params }));
  return expectedError ? assert.rejects(run, expectedError) : run();
}

test('IP classification and rawConnectorUrl handle IPv4, IPv6, mapped, NAT64, link-local, metadata', () => {
  for (const [pub, lan, ips] of [
    [true, false, [
      '1.1.1.1', '8.8.8.8', '93.184.216.34', '100.63.255.254', '100.128.0.1', '172.15.255.255', '172.32.0.1',
      '2606:4700:4700::1111', '2001:4860:4860::8888', '198.18.0.1', '198.19.255.254', '64:ff9b::93.184.216.34',
    ]],
    [false, true, [
      '10.0.0.1', '100.64.0.1', '100.127.255.254', '127.0.0.1', '127.1.2.3', '172.16.0.1', '172.31.255.254',
      '192.168.1.1', '::1', 'fc00::1', 'fd12:3456:789a::1', '::ffff:127.0.0.1',
      '0:0:0:0:0:ffff:7f00:1', '0000:0000:0000:0000:0000:ffff:10.0.0.1', '::ffff:192.168.1.20',
    ]],
    [false, false, [
      '0.0.0.0', '0.1.2.3', '169.254.169.254', '169.254.1.5', '100.100.100.200', '192.0.0.1', '192.0.2.1',
      '198.51.100.1', '203.0.113.1', '224.0.0.1', '239.255.255.250', '240.0.0.1', '255.255.255.255',
      '::', 'fe80::1', 'febf::1', 'ff02::1', '2001:db8::1', 'fd00:ec2::254', '::ffff:169.254.169.254',
      '0:0:0:0:0:ffff:a9fe:a9fe', '::ffff:100.100.100.200', '::ffff:93.184.216.34', '64:ff9b::127.0.0.1',
      '64:ff9b:1::1', '64:ff9b::10.0.0.1', '168.63.129.16', '2002:c0a8:101::1', '2001:0:4136:e378::1',
    ]],
  ]) {
    for (const ip of ips) {
      assert.deepEqual(
        [isPublicIp(ip), isLanOrLoopbackIp(ip), isAllowedIp(ip, 'public-only'), isAllowedIp(ip, 'allow-lan')],
        [pub, lan, pub, pub || lan], ip,
      );
    }
  }
  for (const blocked of [
    'http://168.63.129.16/t', 'http://[::ffff:168.63.129.16]/t', 'http://[::ffff:a83f:8110]/t',
    'http://[64:ff9b::168.63.129.16]/t', 'http://[64:ff9b::169.254.169.254]/t', 'http://[64:ff9b::100.100.100.200]/t',
  ]) assert.throws(() => rawConnectorUrl(blocked), { status: 400 }, blocked);
  assert.equal(rawConnectorUrl('http://192.168.1.10:8000/token'), 'http://192.168.1.10:8000/token');
});

test('connectors-store & plugin-package validate DCR/manual oauth2 and protect active registrations', async t => {
  assert.deepEqual(
    [rawConnectorUrl('https://auth.example.test', 'Issuer'), rawConnectorUrl('https://auth.example.test/', 'Issuer')],
    ['https://auth.example.test', 'https://auth.example.test/'],
  );
  assert.throws(
    () => validateConnector({ id: 'b', name: 'B', url: 'https://mcp.example.test/mcp', auth: { type: 'oauth2', clientId: 'c' } }),
    { status: 400 },
  );
  const pkg = (u, a) => makeRemotePkg('remote-dcr', u, a);
  assert.equal(validatePlugin(pkg('https://mcp.example.test/mcp', { type: 'oauth2' })).runtime.auth.clientId, undefined);
  for (const url of [
    'http://mcp.example.test/mcp', 'https://localhost/mcp', 'https://127.0.0.1/mcp',
    'https://10.0.0.5/mcp', 'https://169.254.169.254/x', 'https://[::1]/mcp',
  ]) assert.throws(() => validatePlugin(pkg(url, { type: 'oauth2' })), { status: 400 }, url);
  const lanAuth = cid => ({
    type: 'oauth2', ...(cid ? { clientId: cid } : {}),
    authorizationUrl: 'http://192.168.1.10/a', tokenUrl: 'http://192.168.1.10/t',
  });
  assert.equal(validatePlugin(pkg('http://192.168.1.10/mcp', lanAuth('cid'))).runtime.auth.clientId, 'cid');
  assert.throws(() => validatePlugin(pkg('http://192.168.1.10/mcp', lanAuth())), { status: 400 });
  const store = await new ConnectorStore(await tempDir(t)).load();
  await store.save({ id: 'dcr-app', name: 'D', url: 'https://mcp.example.test/mcp', auth: { type: 'oauth2' } });
  const [redir, activeAs] = ['https://host.example.test/connectors/oauth/callback', 'https://auth-active.example.test'];
  const reg = (as, extra) => ({
    authorizationServer: as, redirectUri: redir, tokenEndpointAuthMethod: 'none', createdAt: Date.now(), ...extra,
  });
  await store.saveRegistration(reg('https://exp.example.test', { clientId: 'exp', expiresAt: Date.now() + 30_000 }));
  assert.equal(store.findRegistration('https://exp.example.test', redir), null);
  await store.saveRegistration(reg(activeAs, {
    clientId: 'active-cid', clientSecret: store.seal('active-sec'), tokenEndpointAuthMethod: 'client_secret_basic', createdAt: 1,
  }));
  await store.update(store.find('dcr-app'), r => Object.assign(r, {
    installed: true,
    credential: store.seal({
      accessToken: 't', refreshToken: 'r', expiresAt: Date.now() + 60_000, dcr: true, tokenUrl: `${activeAs}/token`,
      clientId: 'active-cid', authorizationServer: activeAs, redirectUri: redir,
      tokenEndpointAuthMethod: 'client_secret_basic', policy: 'public-only',
    }),
  }));
  for (let i = 0; i < 205; i++) {
    await store.saveRegistration(reg(`https://auth-${i}.example.test`, { clientId: `c-${i}`, createdAt: 1000 + i }));
  }
  assert.deepEqual(
    [store.unsealRegistrationSecret(activeAs, redir, 'active-cid'), store.findRegistration(activeAs, redir)?.clientId],
    ['active-sec', 'active-cid'],
  );
});

test('createSafeFetch & resolvePolicyForMcpUrl enforce rebinding, redirects, byte-cap, timeout, DNS', async t => {
  let hits = 0;
  const { port, origin } = await startServer(t, (req, res) => {
    hits++;
    if (req.url === '/ok') return sendJson(res, 200, { ok: true });
    if (req.url === '/redirect') return res.writeHead(302, { location: `${origin}/ok` }).end();
    if (req.url === '/big-declared') return res.writeHead(200, { 'content-length': '4096' }).end(Buffer.alloc(4096, 0x61));
    if (req.url === '/big-chunked') {
      res.writeHead(200, { 'transfer-encoding': 'chunked' }).write('a'.repeat(2000));
      return res.end('b'.repeat(2000));
    }
    res.writeHead(req.url === '/empty' ? 204 : 404).end();
  });
  const safe = (policy, ips, extra = {}) => createSafeFetch({ policy, resolveDns: async () => ips.map(toAddr), ...extra });
  const isBlocked = e => e instanceof HttpError && e.status === 502 && /不允许访问的网络地址/.test(e.message);
  for (const ip of ['127.0.0.1', '169.254.169.254', '::ffff:127.0.0.1']) {
    await assert.rejects(() => safe('public-only', [ip])(`https://rebind.example.test:${port}/ok`), isBlocked, ip);
  }
  let dnsCount = 0;
  const rebindDns = async () => [toAddr(++dnsCount === 1 ? '93.184.216.34' : '127.0.0.1')];
  await assertUrlAllowed(`https://rebind.example.test:${port}/ok`, { policy: 'public-only', resolveDns: rebindDns });
  await assert.rejects(
    () => createSafeFetch({ policy: 'public-only', resolveDns: rebindDns })(`https://rebind.example.test:${port}/ok`), isBlocked,
  );
  assert.equal(hits, 0);
  for (const ip of ['169.254.169.254', '100.100.100.200', 'fe80::1']) {
    await assert.rejects(() => safe('allow-lan', [ip])(`http://lan-bad.example.test:${port}/ok`), { status: 502 });
  }
  const lanFetch = safe('allow-lan', ['127.0.0.1'], { maxBytes: 1024 });
  await assert.rejects(() => lanFetch('http://metadata.google.internal/computeMetadata/v1/'), { status: 502 });
  assert.deepEqual(await (await lanFetch(`http://local.lan:${port}/ok`)).json(), { ok: true });
  const emptyRes = await lanFetch(`http://local.lan:${port}/empty`);
  assert.deepEqual([emptyRes.status, await emptyRes.text()], [204, '']);
  for (const p of ['/redirect', '/big-declared']) {
    await assert.rejects(() => lanFetch(`http://local.lan:${port}${p}`), { status: 502 });
  }
  await assert.rejects(() => lanFetch(`http://local.lan:${port}/big-chunked`).then(r => r.text()), { status: 502 });
  const slowDns = createSafeFetch({ policy: 'public-only', timeoutMs: 60, resolveDns: () => new Promise(() => {}) });
  await assert.rejects(
    () => slowDns('https://stalled.example.test/mcp'), e => e instanceof HttpError && e.status === 502 && /超时/.test(e.message),
  );
  for (const [url, opts, expected] of [
    ['http://127.0.0.1:8080/mcp', { forcePublicOnly: true }, 'public-only'],
    ['http://127.0.0.1:8080/mcp', {}, 'allow-lan'],
    ['https://mcp.example.test/mcp', { resolveDns: async () => [toAddr('93.184.216.34')] }, 'public-only'],
    ['https://mixed.example.test/mcp', { resolveDns: async () => ['93.184.216.34', '192.168.1.10'].map(toAddr) }, 'public-only'],
    ['http://lan.example.test/mcp', { resolveDns: async () => ['192.168.1.10', '10.0.0.5'].map(toAddr) }, 'allow-lan'],
  ]) assert.equal(await resolvePolicyForMcpUrl(url, opts), expected, url);
  await assert.rejects(
    () => resolvePolicyForMcpUrl('http://meta.local/mcp', { resolveDns: async () => [toAddr('169.254.169.254')] }),
    { status: 502 },
  );
  // Abnormal upstream HTTP status lines must turn into controlled errors or clean responses, never crash the Host.
  for (const [statusLine, expectOk] of [
    ['HTTP/1.1 600 Weird', false], ['HTTP/1.1 999 Weird', false], ['HTTP/1.1 101 Switching', false],
    ['HTTP/1.1 200 OK\x7f', true], ['HTTP/1.1 200 O\x01K', true],
  ]) {
    const raw = net.createServer(sock => sock.once('data', () => sock.end(Buffer.concat([
      Buffer.from(statusLine, 'latin1'), Buffer.from('\r\ncontent-length: 2\r\nconnection: close\r\n\r\n{}'),
    ]))));
    await new Promise(resolve => raw.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise(resolve => raw.close(resolve)));
    const url = `http://local.lan:${raw.address().port}/mcp`;
    if (expectOk) assert.deepEqual([(await lanFetch(url)).status, await (await lanFetch(url)).text()], [200, '{}'], statusLine);
    else await assert.rejects(() => lanFetch(url), err => err instanceof HttpError && err.status === 502, statusLine);
  }
});

test('probeRemoteMcp & discoverRemoteMcpOAuth enforce modes, metadata, PKCE, redirects', { skip: !dependencies }, async t => {
  const srv = await startMockOAuthMcpServer(t);
  const disc = () => discoverRemoteMcpOAuth(srv.mcpUrl, { policy: 'allow-lan' });
  for (const [opts, transport, expected] of [
    [{ mcpStatus: 200 }, undefined, { transport: 'streamable-http', auth: { type: 'none' }, supportsDcr: false }],
    [{ mcpStatus: 200, sseKeepOpen: true }, 'sse', { transport: 'sse', auth: { type: 'none' }, supportsDcr: false }],
    [{ prm: false, as: false, rmHeader: false }, undefined, {
      transport: 'streamable-http', auth: { type: 'bearer' }, supportsDcr: false,
    }],
  ]) {
    srv.set(opts);
    assert.deepEqual(await probeRemoteMcp({ url: srv.mcpUrl, transport }), { url: srv.mcpUrl, ...expected });
  }
  srv.set({
    mcpPath: '/deep/mcp', prmPath: '/.well-known/oauth-protected-resource', rmHeader: false,
    as: { registration_endpoint: undefined }, wwwAuthScope: 'tools:run',
  });
  const fbRes = await probeRemoteMcp({ url: srv.mcpUrl });
  assert.deepEqual(
    [fbRes.auth.type, fbRes.supportsDcr, fbRes.auth.scopes, fbRes.auth.issuer], ['oauth2', false, ['tools:run'], undefined],
  );
  srv.set({ mcpStatus: 410 });
  await assert.rejects(
    () => probeRemoteMcp({ url: srv.mcpUrl }),
    e => e instanceof HttpError && e.status === 400 && e.message.includes('HTTP 410') && e.message.includes('可能已经换了'),
  );
  for (const [label, opts] of [
    ['wrong resource', { prm: { resource: 'http://127.0.0.1:1/' } }],
    ['sibling resource', { prm: o => ({ resource: `${o}/other` }) }],
    ['malformed PRM', { prm: { resource: undefined, authorization_servers: undefined } }],
    ['issuer origin', { as: { issuer: 'https://evil-issuer.example.test' } }],
    ['issuer path', { as: o => ({ issuer: `${o}/tenant` }) }],
    ['issuer userinfo', { as: o => ({ issuer: o.replace(/^http:\/\//, 'http://user:pass@') }) }],
    ['missing PKCE', { as: { code_challenge_methods_supported: undefined } }],
    ['plain PKCE', { as: { code_challenge_methods_supported: ['plain'] } }],
  ]) {
    srv.set(opts);
    await assert.rejects(disc, { status: 502 }, label);
  }
  srv.set({ prm: o => ({ resource: o }), as: o => ({ issuer: `${o}/` }) });
  const prefixDisc = await disc();
  assert.deepEqual([prefixDisc.resource, prefixDisc.authorizationServer], [srv.origin, `${srv.origin}/`]);
  // Redirects rejected on AS metadata, /register, /token, explicit PRM; skipped on well-known guesses -> OIDC.
  srv.set({ redirectPath: '/.well-known/oauth-authorization-server' });
  await assert.rejects(() => probeRemoteMcp({ url: srv.mcpUrl }), { status: 502 });
  srv.set({ redirectPath: '/register' });
  const redirDisc = await disc();
  await assert.rejects(
    () => registerDynamicClient({ discovery: redirDisc, redirectUri: 'http://127.0.0.1:18080/cb', policy: 'allow-lan' }),
    { status: 502 },
  );
  const redirTok = await localDcr(t, { redirectPath: '/token' });
  await completeAuth(redirTok.oauth, redirTok.row.id, 'c-redir', {}, { status: 502 });
  srv.set({ oidcFallback: true, rmHeader: false });
  const probed = await probeRemoteMcp({ url: srv.mcpUrl });
  assert.deepEqual([probed.auth.type, probed.auth.tokenUrl, probed.auth.issuer], ['oauth2', `${srv.origin}/token`, srv.origin]);
  srv.opts.rmHeader = true;
  await assert.rejects(
    () => probeRemoteMcp({ url: srv.mcpUrl }), e => e instanceof HttpError && e.status === 502 && /重定向/.test(e.message),
  );
  for (const url of ['http://169.254.169.254/latest/meta-data', 'http://mcp.example.test/.well-known/oauth-protected-resource']) {
    await assert.rejects(() => discoverRemoteMcpOAuth('https://mcp.example.test/mcp', {
      policy: 'public-only', resourceMetadataUrl: new URL(url), resolveDns: async () => [toAddr('93.184.216.34')],
    }), { status: 502 }, url);
  }
  srv.set({ strictRedirect: true, fallbackBasic: true, as: { token_endpoint_auth_methods_supported: undefined } });
  const strictDisc = await disc();
  await assert.rejects(
    () => registerDynamicClient({ discovery: strictDisc, redirectUri: 'http://192.168.1.50:18080/cb', policy: 'allow-lan' }),
    e => e instanceof HttpError && e.status === 502 && e.message.includes('GROKBOT_PUBLIC_URL') && e.message.includes('HTTPS'),
  );
  srv.state.regMethods.length = 0;
  const reg = await registerDynamicClient({
    discovery: strictDisc, redirectUri: 'http://127.0.0.1:18080/cb', policy: 'allow-lan',
  });
  assert.deepEqual([srv.state.regMethods, reg.tokenEndpointAuthMethod], [['none', 'client_secret_basic'], 'client_secret_basic']);
});

test('ConnectorOAuth DCR lifecycle: reuse, renewal, auth methods, RFC 9207 iss, eviction', { skip: !dependencies }, async t => {
  const { dir, srv, store, row, oauth } = await localDcr(t);
  const [rev0, upd0, actor] = [store.data.revision, row.updatedAt, { kind: 'admin', hash: 'adm' }];
  const beginId = async origin =>
    new URL((await oauth.begin('dcr-local', origin, actor, 'admin')).authorizationUrl).searchParams.get('client_id');
  const first = await oauth.begin('dcr-local', 'http://127.0.0.1:18080', actor, 'admin');
  const u1 = new URL(first.authorizationUrl);
  assert.deepEqual([srv.state.registerCalls, store.data.revision, row.updatedAt, row.auth.clientId], [1, rev0, upd0, undefined]);
  assert.deepEqual([u1.searchParams.get('client_id'), u1.searchParams.get('code_challenge_method')], ['client+id-1', 'S256']);
  assert.deepEqual(
    [await beginId('http://127.0.0.1:18080'), await beginId('http://localhost:18080'), await beginId('http://127.0.0.1:18080')],
    ['client+id-1', 'client+id-2', 'client+id-1'],
  );
  assert.equal(srv.state.registerCalls, 2);
  assert.deepEqual(
    await oauth.complete(new URLSearchParams({ state: first.stateId, code: 'c1' })), { ok: true, returnTo: 'admin' },
  );
  assert.deepEqual(await oauth.headers(row), { authorization: 'Bearer access-tok-1' });
  // Forgotten client drops dead registration, renews on next begin(), and survives reload.
  srv.state.clients.delete('client+id-1');
  const forgotten = await oauth.begin('dcr-local', 'http://127.0.0.1:18080', actor, 'admin');
  srv.opts.rejectUnknown = true;
  await assert.rejects(() => oauth.complete(new URLSearchParams({ state: forgotten.stateId, code: 'cx' })), { status: 502 });
  assert.equal(store.findRegistration(srv.origin, 'http://127.0.0.1:18080/connectors/oauth/callback'), null);
  assert.equal(await beginId('http://127.0.0.1:18080'), 'client+id-3');
  const reloadedOAuth = new ConnectorOAuth(await new ConnectorStore(dir).load());
  const afterReload = await reloadedOAuth.begin('dcr-local', 'http://127.0.0.1:18080', actor, 'admin');
  const reloadId = new URL(afterReload.authorizationUrl).searchParams.get('client_id');
  assert.deepEqual([reloadId, srv.state.registerCalls], ['client+id-3', 3]);
  // Token auth methods (client_secret_basic, client_secret_post, none) on code + refresh grants.
  const basic = Buffer.from(`${encodeURIComponent('client+id-1')}:${encodeURIComponent('sec/ret+val=1')}`).toString('base64');
  for (const method of ['client_secret_basic', 'client_secret_post', 'none']) {
    const fx = await localDcr(t, { as: { token_endpoint_auth_methods_supported: [method] }, regAuthMethod: method });
    await completeAuth(fx.oauth, fx.row.id, 'code-1');
    const cred = fx.store.unseal(fx.row.credential);
    assert.deepEqual([cred.dcr, cred.tokenEndpointAuthMethod], [true, method]);
    fx.row.credential = fx.store.seal({ ...cred, expiresAt: Date.now() - 10_000 });
    assert.deepEqual(await fx.oauth.headers(fx.row), { authorization: 'Bearer access-tok-2' });
    for (const [i, grant] of ['authorization_code', 'refresh_token'].entries()) {
      const { grantType, authorization, form } = fx.srv.state.tokenCalls[i];
      assert.deepEqual([grantType, authorization, form.client_id, form.client_secret], [
        grant, method === 'client_secret_basic' ? `Basic ${basic}` : null,
        method === 'client_secret_basic' ? undefined : 'client+id-1',
        method === 'client_secret_post' ? 'sec/ret+val=1' : undefined,
      ]);
    }
  }
  // RFC 9207 iss exact match (manual + advertised) and manual plain-HTTP token fetch.
  srv.set({ as: { authorization_response_iss_parameter_supported: true } });
  const issuer = 'https://auth.example.test';
  await store.save({
    id: 'manual-iss', name: 'M', url: 'https://mcp.public.test/mcp',
    auth: { type: 'oauth2', authorizationUrl: `${issuer}/a`, tokenUrl: `${srv.origin}/token`, clientId: 'cid', issuer },
  });
  const manualOAuth = new ConnectorOAuth(store, { resolveDns: async () => [toAddr('93.184.216.34')] });
  await completeAuth(manualOAuth, 'manual-iss', 'c1', { iss: `${issuer}/` }, { status: 400 });
  assert.deepEqual(await completeAuth(manualOAuth, 'manual-iss', 'c2', { iss: issuer }), { ok: true, returnTo: 'client' });
  assert.equal(srv.state.tokenCalls.at(-1).form.client_id, 'cid');
  await completeAuth(oauth, row.id, 'c4', {}, { status: 400 });
  await completeAuth(oauth, row.id, 'c5', { iss: `${srv.origin}/` }, { status: 400 });
  assert.deepEqual(await completeAuth(oauth, row.id, 'c6', { iss: srv.origin }), { ok: true, returnTo: 'client' });
  // DCR token errors: keep registration on 401/400 invalid_grant; drop on invalid_client or bare/object 401.
  const redir = 'http://127.0.0.1:18080/connectors/oauth/callback';
  const baseReg = { authorizationServer: srv.origin, redirectUri: redir, tokenEndpointAuthMethod: 'client_secret_basic' };
  for (const [id, status, body, keep] of [
    ['cid-keep-401', 401, { error: 'invalid_grant' }, true], ['cid-drop-400', 400, { error: 'invalid_client' }, false],
    ['cid-bare-401', 401, 'Unauthorized', false], ['cid-obj-401', 401, { error: { code: 401 } }, false],
    ['cid-keep-400', 400, { error: 'invalid_grant' }, true],
  ]) {
    await store.saveRegistration({ ...baseReg, clientId: id, clientSecret: store.seal('sec'), createdAt: Date.now() });
    srv.opts.tokenReply = { status, body };
    const rt = { ...baseReg, dcr: true, tokenUrl: `${srv.origin}/token`, clientId: id, clientSecret: 'sec', policy: 'allow-lan' };
    await assert.rejects(() => oauth.exchange(row, { grant_type: 'refresh_token', refresh_token: 'rt' }, rt), { status: 502 });
    assert.equal(store.findRegistration(srv.origin, redir)?.clientId ?? null, keep ? id : null, id);
  }
});

test('grokbot-app remote-mcp DCR checks pinned URLs, public-only, and export hygiene', { skip: !dependencies }, async t => {
  const [dir, pub, auth] = [await tempDir(t), 'https://mcp.example.test', 'https://auth.example.test'];
  const base = { authEp: `${auth}/authorize`, tokenEp: `${auth}/token`, prmAs: auth, ip: '93.184.216.34' };
  const cfg = { ...base };
  const jRes = (b, s = 200, h = {}) =>
    new Response(JSON.stringify(b), { status: s, headers: { 'content-type': 'application/json', ...h } });
  const prmUrl = `${pub}/.well-known/oauth-protected-resource/mcp`;
  const mockFetch = async (input, init = {}) => {
    const href = new URL(typeof input === 'string' || input instanceof URL ? input : input.url).href;
    if (href === `${pub}/mcp`) return jRes({}, 401, { 'www-authenticate': `Bearer resource_metadata="${prmUrl}"` });
    if (href === prmUrl) return jRes({ resource: `${pub}/mcp`, authorization_servers: [cfg.prmAs] });
    if (href === `${auth}/.well-known/oauth-authorization-server`) {
      return jRes({
        issuer: auth, authorization_endpoint: cfg.authEp, token_endpoint: cfg.tokenEp, registration_endpoint: `${auth}/register`,
        response_types_supported: ['code'], code_challenge_methods_supported: ['S256'],
        token_endpoint_auth_methods_supported: ['client_secret_basic'], authorization_response_iss_parameter_supported: true,
      });
    }
    if (href === `${auth}/register`) {
      return jRes({
        client_id: 'pub-dcr-cid', client_secret: 'pub-dcr-secret',
        redirect_uris: JSON.parse(String(init.body ?? '{}')).redirect_uris, token_endpoint_auth_method: 'client_secret_basic',
      }, 201);
    }
    if (href === `${auth}/token`) {
      return jRes({ access_token: 'pub-access-tok', refresh_token: 'pub-refresh-tok', token_type: 'Bearer', expires_in: 3600 });
    }
    return new Response('404', { status: 404 });
  };
  const connectors = await new Connectors(dir, { resolveDns: async () => [toAddr(cfg.ip)], discoveryFetch: mockFetch }).load();
  t.after(() => connectors.close());
  const hostCall = async () => assert.fail('unexpected hostCall');
  const plugins = await new Plugins(dir, { connectors, skills: await new Skills(dir).load(), hostCall }).load();
  const apps = await new Applications({ connectors, plugins, hostCall }).load();
  const dcrPkg = makeRemotePkg('cloud-dcr', `${pub}/mcp`, {
    type: 'oauth2', authorizationUrl: `${auth}/authorize`, tokenUrl: `${auth}/token`,
  });
  const callB = (n, a) => connectors.mcp.call(BUILDER_ID, n, a).then(r => JSON.parse(r.content[0].text));
  assert.deepEqual([
    (await callB('validate_application', { package: dcrPkg })).valid, (await callB('submit_application', { package: dcrPkg })).id,
  ], [true, 'cloud-dcr']);
  const begin = () => connectors.oauth.begin('cloud-dcr', 'https://host.example.test', { kind: 'admin', hash: 'adm' }, 'admin');
  for (const patch of [
    { ip: '127.0.0.1' }, { ip: '10.0.0.5' }, { ip: '169.254.169.254' },
    { prmAs: 'http://auth.example.test' }, { authEp: `${auth}/hijacked-a` }, { tokenEp: `${auth}/hijacked-t` },
  ]) {
    Object.assign(cfg, base, patch);
    await assert.rejects(begin, { status: 502 }, JSON.stringify(patch));
  }
  Object.assign(cfg, base);
  await connectors.oauth.complete(new URLSearchParams({ state: (await begin()).stateId, code: 'pkg', iss: auth }));
  const exp = apps.export('cloud-dcr');
  assert.equal(exp.runtime.auth.clientId, undefined);
  assert.doesNotMatch(JSON.stringify(exp), /pub-dcr-cid|pub-dcr-secret|pub-access-tok|pub-refresh-tok/);
});

test('POST /admin/api/apps/probe enforces admin auth + CSRF and never mutates catalog', { skip: !fullServerDeps }, async t => {
  const core = await startServer(t, (_req, res) => sendJson(res, 200, null));
  const mockMcp = await startMockOAuthMcpServer(t, {
    prm: { scopes_supported: ['read', 'write'] }, as: { authorization_response_iss_parameter_supported: true },
  });
  const { host, origin, headers, api } = await startAdminHost(t, {
    hostUrl: core.origin, vncUrl: core.origin, forkVncUrl: core.origin, internalToken: 'c'.repeat(40),
    connectorOptions: { resolveDns: async () => [toAddr('127.0.0.1')] },
  });
  const rawProbe = hdrs => fetch(`${origin}/admin/api/apps/probe`, {
    method: 'POST', headers: { 'content-type': 'application/json', ...hdrs }, body: JSON.stringify({ url: mockMcp.mcpUrl }),
  });
  assert.equal((await rawProbe({ cookie: headers.cookie })).status, 403);
  assert.equal((await rawProbe({ 'x-grokbot-csrf': '1' })).status, 401);
  const { data: sd } = host.connectors.store;
  const snap = () => [sd.connectors.length, sd.registrations.length, sd.revision];
  const before = snap();
  const data = await (await api('POST', '/admin/api/apps/probe', {
    url: mockMcp.mcpUrl, transport: 'streamable-http',
  }, 200)).json();
  assert.deepEqual(data, {
    url: mockMcp.mcpUrl, transport: 'streamable-http', supportsDcr: true,
    auth: {
      type: 'oauth2', authorizationUrl: `${mockMcp.origin}/authorize`, tokenUrl: `${mockMcp.origin}/token`,
      scopes: ['read', 'write'], issuer: mockMcp.origin, resource: mockMcp.mcpUrl,
    },
  });
  assert.deepEqual([mockMcp.state.registerCalls, snap()], [0, before]);
  mockMcp.opts.mcpStatus = 404;
  assert.match((await (await api('POST', '/admin/api/apps/probe', { url: mockMcp.mcpUrl }, 400)).json()).error, /HTTP 404/);
});
