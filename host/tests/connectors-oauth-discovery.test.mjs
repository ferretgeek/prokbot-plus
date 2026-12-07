import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  assertUrlAllowed,
  createSafeFetch,
  isAllowedIp,
  isLanOrLoopbackIp,
  isPublicIp,
  resolvePolicyForMcpUrl,
} from "../server/connectors-net.mjs";
import {
  ConnectorStore,
  rawConnectorUrl,
  validateConnector,
} from "../server/connectors-store.mjs";
import { validatePlugin } from "../server/plugin-package.mjs";
import { HttpError } from "../server/security.mjs";

const dependencies = existsSync(
  new URL(
    "../server/node_modules/@modelcontextprotocol/sdk/package.json",
    import.meta.url,
  ),
);
const fullServerDeps =
  dependencies &&
  existsSync(new URL("../server/node_modules/ws/package.json", import.meta.url));

const {
  discoverRemoteMcpOAuth,
  probeRemoteMcp,
  registerDynamicClient,
} = dependencies ? await import("../server/connectors-discovery.mjs") : {};
const { ConnectorOAuth } = dependencies
  ? await import("../server/connectors-oauth.mjs")
  : {};
const { Connectors } = dependencies
  ? await import("../server/connectors.mjs")
  : {};
const { Plugins } = dependencies ? await import("../server/plugins.mjs") : {};
const { Skills } = dependencies ? await import("../server/skills.mjs") : {};
const { Applications, BUILDER_ID } = dependencies
  ? await import("../server/applications.mjs")
  : {};

async function tempDir(t) {
  const dir = await mkdtemp(join(tmpdir(), "prokbot-oauth-discovery-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function startServer(t, handler) {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const { port } = server.address();
  return { server, port, origin: `http://127.0.0.1:${port}` };
}

async function readBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8");
}

/**
 * Pure offline 127.0.0.1 mock MCP + RFC 9728 + RFC 8414 + RFC 7591 + Token server.
 */
async function startMockOAuthMcpServer(t, options = {}) {
  const state = {
    registerCalls: 0,
    tokenCalls: [],
    registeredClients: new Map(),
    mcpCalls: 0,
  };
  let clientSeq = 0;

  const { server, port, origin } = await startServer(t, async (req, res) => {
    const url = new URL(req.url, origin);
    const path = url.pathname;
    const body = await readBody(req);
    const mcpPath = options.mcpPath ?? "/mcp";
    const issuerBase = options.issuerOverride ?? origin;
    const prmPath =
      options.prmPath ??
      (mcpPath === "/"
        ? "/.well-known/oauth-protected-resource"
        : `/.well-known/oauth-protected-resource${mcpPath}`);
    const asPath = options.asPath ?? "/.well-known/oauth-authorization-server";

    if (options.redirectPath && path === options.redirectPath) {
      res.writeHead(302, { location: `${origin}/redirected` });
      res.end();
      return;
    }

    if (path === mcpPath) {
      state.mcpCalls++;
      if (options.mcpStatus === 200) {
        if (options.sseKeepOpen) {
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.write(": connected\n\n");
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: 1, result: {} }));
        return;
      }
      if (options.mcpStatus === 404 || options.mcpStatus === 410) {
        res.writeHead(options.mcpStatus, { "content-type": "text/plain" });
        res.end("Not found");
        return;
      }
      const wwwAuthParts = [];
      if (options.includeResourceMetadataHeader !== false) {
        const rmUrl =
          options.wwwAuthResourceMetadataUrl ?? `${origin}${prmPath}`;
        wwwAuthParts.push(`resource_metadata="${rmUrl}"`);
      }
      if (options.wwwAuthScope) {
        wwwAuthParts.push(`scope="${options.wwwAuthScope}"`);
      }
      const header =
        wwwAuthParts.length > 0 ? `Bearer ${wwwAuthParts.join(", ")}` : "Bearer";
      res.writeHead(401, {
        "www-authenticate": header,
        "content-type": "application/json",
      });
      res.end(JSON.stringify({ error: "unauthorized" }));
      return;
    }

    if (path === prmPath && options.servePrm !== false) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          resource: options.prmResourceFromOrigin?.(origin) ?? options.prmResource ?? `${origin}${mcpPath}`,
          authorization_servers: options.prmAuthServers ?? [issuerBase],
          ...(options.prmScopes ? { scopes_supported: options.prmScopes } : {}),
        }),
      );
      return;
    }

    if (path === asPath && options.serveAs !== false) {
      const authMethods = options.tokenEndpointAuthMethods ?? ["none"];
      const payload = {
        issuer: options.asIssuerFromBase?.(issuerBase) ?? options.asIssuer ?? issuerBase,
        authorization_endpoint: options.authorizationEndpoint ?? `${origin}/authorize`,
        token_endpoint: options.tokenEndpoint ?? `${origin}/token`,
        response_types_supported: options.responseTypesSupported ?? ["code"],
        token_endpoint_auth_methods_supported: authMethods,
        ...(options.omitPkce
          ? {}
          : {
              code_challenge_methods_supported:
                options.codeChallengeMethods ?? ["S256"],
            }),
        ...(options.supportsDcr !== false
          ? {
              registration_endpoint:
                options.registrationEndpoint ?? `${origin}/register`,
            }
          : {}),
        ...(options.issParamSupported !== undefined
          ? {
              authorization_response_iss_parameter_supported:
                options.issParamSupported,
            }
          : {}),
      };
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(payload));
      return;
    }

    if (path === "/register" && req.method === "POST") {
      state.registerCalls++;
      const reqJson = JSON.parse(body || "{}");
      if (options.rejectNonHttpsNonLoopbackRedirect) {
        const bad = (reqJson.redirect_uris ?? []).some((u) => {
          const parsed = new URL(u);
          return (
            parsed.protocol === "http:" &&
            !["127.0.0.1", "localhost", "::1"].includes(
              parsed.hostname.replace(/^\[|\]$/g, ""),
            )
          );
        });
        if (bad) {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              error: "invalid_redirect_uri",
              error_description: "HTTPS or loopback redirect_uri required",
            }),
          );
          return;
        }
      }
      const id = options.clientIdPrefix
        ? `${options.clientIdPrefix}-${++clientSeq}`
        : `dcr-client-${++clientSeq}`;
      const method =
        options.registeredAuthMethod ??
        reqJson.token_endpoint_auth_method ??
        "none";
      const secret =
        method === "none"
          ? undefined
          : options.clientSecretValue ?? `sec:ret/+${clientSeq}`;
      const record = {
        client_id: id,
        ...(secret ? { client_secret: secret } : {}),
        redirect_uris: reqJson.redirect_uris,
        token_endpoint_auth_method: method,
        ...(options.clientSecretExpiresAt !== undefined
          ? { client_secret_expires_at: options.clientSecretExpiresAt }
          : {}),
      };
      state.registeredClients.set(id, record);
      res.writeHead(201, { "content-type": "application/json" });
      res.end(JSON.stringify(record));
      return;
    }

    if (path === "/token" && req.method === "POST") {
      const form = new URLSearchParams(body);
      const authHeader = req.headers.authorization ?? null;
      state.tokenCalls.push({
        grantType: form.get("grant_type"),
        authorization: authHeader,
        form: Object.fromEntries(form.entries()),
      });

      const requiredAuthMethod = options.requireTokenAuthMethod;
      if (requiredAuthMethod === "client_secret_basic") {
        if (
          !authHeader?.startsWith("Basic ") ||
          form.has("client_id") ||
          form.has("client_secret")
        ) {
          res.writeHead(401, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "invalid_client" }));
          return;
        }
        const decoded = Buffer.from(authHeader.slice(6), "base64").toString("utf8");
        const colon = decoded.indexOf(":");
        const cid = decodeURIComponent(decoded.slice(0, colon));
        const csec = decodeURIComponent(decoded.slice(colon + 1));
        const registered = state.registeredClients.get(cid);
        if (!registered || registered.client_secret !== csec) {
          res.writeHead(401, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "invalid_client" }));
          return;
        }
      } else if (requiredAuthMethod === "client_secret_post") {
        if (authHeader || !form.get("client_id") || !form.get("client_secret")) {
          res.writeHead(401, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "invalid_client" }));
          return;
        }
        const registered = state.registeredClients.get(form.get("client_id"));
        if (!registered || registered.client_secret !== form.get("client_secret")) {
          res.writeHead(401, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "invalid_client" }));
          return;
        }
      } else if (requiredAuthMethod === "none") {
        if (authHeader || !form.get("client_id") || form.has("client_secret")) {
          res.writeHead(401, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "invalid_client" }));
          return;
        }
      }

      if (options.rejectUnknownClients && !state.registeredClients.has(form.get("client_id"))) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "invalid_client" }));
        return;
      }

      const seq = state.tokenCalls.length;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          access_token: `access-tok-${seq}`,
          refresh_token: `refresh-tok-${seq}`,
          token_type: "Bearer",
          expires_in: 3600,
        }),
      );
      return;
    }

    res.writeHead(404, { "content-type": "text/plain" });
    res.end("not found");
  });

  return {
    server,
    port,
    origin,
    mcpUrl: `${origin}${options.mcpPath ?? "/mcp"}`,
    state,
  };
}

// ============================================================================
// 1. Pure IP classification, store validation, and package validation (no SDK)
// ============================================================================

test("IP classification handles all IPv4, IPv6, IPv4-mapped, NAT64, link-local, and cloud metadata ranges", () => {
  const publicIps = [
    "1.1.1.1",
    "8.8.8.8",
    "93.184.216.34",
    "100.63.255.254",
    "100.128.0.1",
    "172.15.255.255",
    "172.32.0.1",
    "2606:4700:4700::1111",
    "2001:4860:4860::8888",
    // fake-ip proxies (Clash / mihomo) answer DNS from 198.18.0.0/15 and forward by name.
    "198.18.0.1",
    "198.19.255.254",
    // DNS64 on IPv6-only networks wraps public IPv4 addresses.
    "64:ff9b::93.184.216.34",
  ];
  for (const ip of publicIps) {
    assert.equal(isPublicIp(ip), true, `expected public: ${ip}`);
    assert.equal(isLanOrLoopbackIp(ip), false, `expected not lan: ${ip}`);
    assert.equal(isAllowedIp(ip, "public-only"), true, `public-only: ${ip}`);
    assert.equal(isAllowedIp(ip, "allow-lan"), true, `allow-lan: ${ip}`);
  }

  const lanOrLoopbackIps = [
    "10.0.0.1",
    "100.64.0.1",
    "100.127.255.254",
    "127.0.0.1",
    "127.1.2.3",
    "172.16.0.1",
    "172.31.255.254",
    "192.168.1.1",
    "::1",
    "fc00::1",
    "fd12:3456:789a::1",
    "::ffff:127.0.0.1",
    "0:0:0:0:0:ffff:7f00:1",
    "0000:0000:0000:0000:0000:ffff:10.0.0.1",
    "::ffff:192.168.1.20",
  ];
  for (const ip of lanOrLoopbackIps) {
    assert.equal(isPublicIp(ip), false, `expected not public: ${ip}`);
    assert.equal(isLanOrLoopbackIp(ip), true, `expected lan: ${ip}`);
    assert.equal(isAllowedIp(ip, "public-only"), false, `public-only: ${ip}`);
    assert.equal(isAllowedIp(ip, "allow-lan"), true, `allow-lan: ${ip}`);
  }

  const alwaysBlockedIps = [
    "0.0.0.0",
    "0.1.2.3",
    "169.254.169.254",
    "169.254.1.5",
    "100.100.100.200",
    "192.0.0.1",
    "192.0.2.1",
    "198.51.100.1",
    "203.0.113.1",
    "224.0.0.1",
    "239.255.255.250",
    "240.0.0.1",
    "255.255.255.255",
    "::",
    "fe80::1",
    "febf::1",
    "ff02::1",
    "2001:db8::1",
    "fd00:ec2::254",
    "::ffff:169.254.169.254",
    "0:0:0:0:0:ffff:a9fe:a9fe",
    "::ffff:100.100.100.200",
    "::ffff:93.184.216.34",
    "64:ff9b::127.0.0.1",
    "64:ff9b:1::1",
    "64:ff9b::10.0.0.1",
    "168.63.129.16",
    "2002:c0a8:101::1",
    "2001:0:4136:e378::1",
  ];
  for (const ip of alwaysBlockedIps) {
    assert.equal(isPublicIp(ip), false, `expected blocked public: ${ip}`);
    assert.equal(isLanOrLoopbackIp(ip), false, `expected blocked lan: ${ip}`);
    assert.equal(isAllowedIp(ip, "public-only"), false, `public-only: ${ip}`);
    assert.equal(isAllowedIp(ip, "allow-lan"), false, `allow-lan: ${ip}`);
  }
});

test("connectors-store preserves exact issuer/resource strings, supports DCR oauth2 mode, and persists registrations without bumping revision", async (t) => {
  assert.equal(
    rawConnectorUrl("https://auth.example.test", "Issuer"),
    "https://auth.example.test",
  );
  assert.equal(
    rawConnectorUrl("https://auth.example.test/", "Issuer"),
    "https://auth.example.test/",
  );

  // DCR mode: no clientId, authorizationUrl/tokenUrl optional.
  const dcrMinimal = validateConnector({
    id: "dcr-minimal",
    name: "DCR Minimal",
    url: "https://mcp.example.test/mcp",
    auth: { type: "oauth2" },
  });
  assert.deepEqual(dcrMinimal.auth, { type: "oauth2", scopes: [] });

  const dcrWithHints = validateConnector({
    id: "dcr-hints",
    name: "DCR Hints",
    url: "https://mcp.example.test/mcp",
    auth: {
      type: "oauth2",
      authorizationUrl: "https://auth.example.test/authorize",
      tokenUrl: "https://auth.example.test/token",
      issuer: "https://auth.example.test",
      resource: "https://mcp.example.test",
      scopes: ["read"],
    },
  });
  assert.equal(dcrWithHints.auth.clientId, undefined);
  assert.equal(dcrWithHints.auth.issuer, "https://auth.example.test");
  assert.equal(dcrWithHints.auth.resource, "https://mcp.example.test");

  // Manual mode: non-empty clientId still requires authorizationUrl and tokenUrl.
  assert.throws(
    () =>
      validateConnector({
        id: "manual-bad",
        name: "Manual Bad",
        url: "https://mcp.example.test/mcp",
        auth: { type: "oauth2", clientId: "cid-1" },
      }),
    { status: 400 },
  );

  // Store registrations use configuration: false and skip expired entries (60s margin).
  const dir = await tempDir(t);
  const store = await new ConnectorStore(dir).load();
  await store.save({
    id: "dcr-app",
    name: "DCR App",
    url: "https://mcp.example.test/mcp",
    auth: { type: "oauth2" },
  });
  const row = store.find("dcr-app");
  const revBefore = store.data.revision;
  const updatedBefore = row.updatedAt;

  await store.saveRegistration({
    authorizationServer: "https://auth.example.test",
    redirectUri: "https://host.example.test/connectors/oauth/callback",
    registrationEndpoint: "https://auth.example.test/register",
    clientId: "cid-1",
    tokenEndpointAuthMethod: "none",
    createdAt: Date.now(),
    expiresAt: Date.now() + 300_000,
  });
  assert.equal(store.data.revision, revBefore);
  assert.equal(row.updatedAt, updatedBefore);
  assert.equal(
    store.findRegistration(
      "https://auth.example.test",
      "https://host.example.test/connectors/oauth/callback",
      "https://auth.example.test/register",
    )?.clientId,
    "cid-1",
  );

  // Registration expiring within 60s margin is skipped.
  await store.saveRegistration({
    authorizationServer: "https://expiring.example.test",
    redirectUri: "https://host.example.test/connectors/oauth/callback",
    registrationEndpoint: "https://expiring.example.test/register",
    clientId: "cid-exp",
    tokenEndpointAuthMethod: "none",
    createdAt: Date.now(),
    expiresAt: Date.now() + 30_000,
  });
  assert.equal(
    store.findRegistration(
      "https://expiring.example.test",
      "https://host.example.test/connectors/oauth/callback",
      "https://expiring.example.test/register",
    ),
    null,
  );
});

test("plugin-package validates remote-mcp DCR packages and enforces public HTTPS literals", () => {
  const basePkg = {
    schemaVersion: 1,
    kind: "grokbot-app",
    id: "remote-dcr",
    version: "1.0.0",
    name: "Remote DCR",
    description: "Public remote MCP with DCR",
    runtime: {
      kind: "remote-mcp",
      url: "https://mcp.example.test/mcp",
      transport: "streamable-http",
      auth: { type: "oauth2" },
    },
    files: [],
  };
  const valid = validatePlugin(basePkg);
  assert.equal(valid.runtime.auth.type, "oauth2");
  assert.equal(valid.runtime.auth.clientId, undefined);

  for (const badUrl of [
    "http://mcp.example.test/mcp",
    "https://localhost/mcp",
    "https://127.0.0.1/mcp",
    "https://10.0.0.5/mcp",
    "https://169.254.169.254/latest",
    "https://[::1]/mcp",
  ]) {
    assert.throws(
      () =>
        validatePlugin({
          ...basePkg,
          runtime: { ...basePkg.runtime, url: badUrl },
        }),
      { status: 400 },
      `expected rejection for ${badUrl}`,
    );
  }
});

// ============================================================================
// 2. Real 127.0.0.1 socket tests for createSafeFetch (DNS rebinding, SSRF, redirects, maxBytes)
// ============================================================================

test("createSafeFetch enforces connection-time DNS rebinding protection, redirect rejection, byte cap, and null-body 204", async (t) => {
  let serverHits = 0;
  const { port, origin } = await startServer(t, (req, res) => {
    serverHits++;
    if (req.url === "/ok") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (req.url === "/redirect") {
      res.writeHead(302, { location: `${origin}/ok` });
      res.end();
      return;
    }
    if (req.url === "/big-declared") {
      const payload = Buffer.alloc(4096, 0x61);
      res.writeHead(200, { "content-length": String(payload.length) });
      res.end(payload);
      return;
    }
    if (req.url === "/big-chunked") {
      res.writeHead(200, { "transfer-encoding": "chunked" });
      res.write("a".repeat(2000));
      res.write("b".repeat(2000));
      res.end();
      return;
    }
    if (req.url === "/empty") {
      res.writeHead(204);
      res.end();
      return;
    }
    res.writeHead(404);
    res.end();
  });

  // Under public-only, DNS resolving to loopback/private/link-local/IPv4-mapped must reject at connect time without ever hitting the socket.
  for (const addr of [
    { address: "127.0.0.1", family: 4 },
    { address: "10.0.0.1", family: 4 },
    { address: "169.254.169.254", family: 4 },
    { address: "::ffff:127.0.0.1", family: 6 },
    { address: "0:0:0:0:0:ffff:7f00:1", family: 6 },
  ]) {
    const safeFetch = createSafeFetch({
      policy: "public-only",
      resolveDns: async () => [addr],
    });
    await assert.rejects(
      () => safeFetch(`https://rebind.example.test:${port}/ok`),
      (err) =>
        err instanceof HttpError &&
        err.status === 502 &&
        /不允许访问的网络地址/.test(err.message),
      `expected policy reject for ${addr.address}`,
    );
  }
  assert.equal(serverHits, 0);

  // Classic DNS rebinding: first lookup (pre-check) returns public IP, second lookup (connect time) rebinds to 127.0.0.1.
  let dnsCount = 0;
  const rebindingDns = async () => {
    dnsCount++;
    return dnsCount === 1
      ? [{ address: "93.184.216.34", family: 4 }]
      : [{ address: "127.0.0.1", family: 4 }];
  };
  await assertUrlAllowed(`https://rebind.example.test:${port}/ok`, {
    policy: "public-only",
    resolveDns: rebindingDns,
  });
  const rebindFetch = createSafeFetch({
    policy: "public-only",
    resolveDns: rebindingDns,
  });
  await assert.rejects(
    () => rebindFetch(`https://rebind.example.test:${port}/ok`),
    (err) =>
      err instanceof HttpError &&
      err.status === 502 &&
      /不允许访问的网络地址/.test(err.message),
  );
  assert.equal(serverHits, 0);

  // allow-lan permits 127.0.0.1 while STILL blocking cloud metadata & link-local.
  for (const badAddr of [
    { address: "169.254.169.254", family: 4 },
    { address: "169.254.1.5", family: 4 },
    { address: "100.100.100.200", family: 4 },
    { address: "fe80::1", family: 6 },
  ]) {
    const lanFetchBlocked = createSafeFetch({
      policy: "allow-lan",
      resolveDns: async () => [badAddr],
    });
    await assert.rejects(
      () => lanFetchBlocked(`http://lan-bad.example.test:${port}/ok`),
      { status: 502 },
    );
  }
  const lanFetch = createSafeFetch({
    policy: "allow-lan",
    resolveDns: async () => [{ address: "127.0.0.1", family: 4 }],
    maxBytes: 1024,
  });
  await assert.rejects(
    () => lanFetch("http://metadata.google.internal/computeMetadata/v1/"),
    { status: 502 },
  );

  // Valid request works over allow-lan.
  const okRes = await lanFetch(`http://local-mcp.lan:${port}/ok`);
  assert.equal(okRes.status, 200);
  assert.deepEqual(await okRes.json(), { ok: true });

  // Null-body 204 works cleanly.
  const emptyRes = await lanFetch(`http://local-mcp.lan:${port}/empty`);
  assert.equal(emptyRes.status, 204);
  assert.equal(await emptyRes.text(), "");

  // 3xx redirect rejected immediately (even same-origin).
  await assert.rejects(
    () => lanFetch(`http://local-mcp.lan:${port}/redirect`),
    { status: 502 },
  );

  // Oversized Content-Length rejected immediately.
  await assert.rejects(
    () => lanFetch(`http://local-mcp.lan:${port}/big-declared`),
    { status: 502 },
  );

  // Oversized chunked response aborted mid-stream.
  const chunkedRes = await lanFetch(`http://local-mcp.lan:${port}/big-chunked`);
  await assert.rejects(() => chunkedRes.text(), { status: 502 });
});

test("resolvePolicyForMcpUrl selects public-only vs allow-lan and honors forcePublicOnly", async () => {
  assert.equal(
    await resolvePolicyForMcpUrl("http://127.0.0.1:8080/mcp", {
      forcePublicOnly: true,
    }),
    "public-only",
  );
  assert.equal(
    await resolvePolicyForMcpUrl("http://127.0.0.1:8080/mcp"),
    "allow-lan",
  );
  assert.equal(
    await resolvePolicyForMcpUrl("https://mcp.example.test/mcp", {
      resolveDns: async () => [{ address: "93.184.216.34", family: 4 }],
    }),
    "public-only",
  );
  assert.equal(
    await resolvePolicyForMcpUrl("http://nas.local/mcp", {
      resolveDns: async () => [{ address: "192.168.1.50", family: 4 }],
    }),
    "allow-lan",
  );
  await assert.rejects(
    () =>
      resolvePolicyForMcpUrl("http://meta.local/mcp", {
        resolveDns: async () => [{ address: "169.254.169.254", family: 4 }],
      }),
    { status: 502 },
  );
});

// ============================================================================
// 3. Probe tests (none, sse keep-open, bearer, oauth2+DCR, root fallback, 404/410)
// ============================================================================

test("probeRemoteMcp handles auth-free 200, SSE keep-open 200, bearer 401, OAuth2+DCR 401, root fallback, and 404/410 without DCR or store mutation", { skip: !dependencies }, async (t) => {
  // 200 streamable-http -> none
  const openSrv = await startMockOAuthMcpServer(t, { mcpStatus: 200 });
  const openRes = await probeRemoteMcp({ url: openSrv.mcpUrl });
  assert.deepEqual(openRes, {
    url: openSrv.mcpUrl,
    transport: "streamable-http",
    auth: { type: "none" },
    supportsDcr: false,
  });

  // 200 SSE stream that never closes -> resolves immediately as none
  const sseSrv = await startMockOAuthMcpServer(t, {
    mcpStatus: 200,
    sseKeepOpen: true,
  });
  const sseRes = await probeRemoteMcp({ url: sseSrv.mcpUrl, transport: "sse" });
  assert.deepEqual(sseRes, {
    url: sseSrv.mcpUrl,
    transport: "sse",
    auth: { type: "none" },
    supportsDcr: false,
  });

  // 401 without OAuth well-known metadata -> bearer
  const bearerSrv = await startMockOAuthMcpServer(t, {
    servePrm: false,
    serveAs: false,
    includeResourceMetadataHeader: false,
  });
  const bearerRes = await probeRemoteMcp({ url: bearerSrv.mcpUrl });
  assert.deepEqual(bearerRes, {
    url: bearerSrv.mcpUrl,
    transport: "streamable-http",
    auth: { type: "bearer" },
    supportsDcr: false,
  });

  // 401 with RFC 9728 path-inserted PRM + RFC 8414 + DCR + issParamSupported
  const oauthDcrSrv = await startMockOAuthMcpServer(t, {
    mcpPath: "/v1/mcp",
    prmScopes: ["mcp:read", "mcp:write"],
    issParamSupported: true,
  });
  const oauthDcrRes = await probeRemoteMcp({ url: oauthDcrSrv.mcpUrl });
  assert.equal(oauthDcrRes.auth.type, "oauth2");
  assert.equal(oauthDcrRes.supportsDcr, true);
  assert.equal(oauthDcrRes.auth.authorizationUrl, `${oauthDcrSrv.origin}/authorize`);
  assert.equal(oauthDcrRes.auth.tokenUrl, `${oauthDcrSrv.origin}/token`);
  assert.deepEqual(oauthDcrRes.auth.scopes, ["mcp:read", "mcp:write"]);
  assert.equal(oauthDcrRes.auth.resource, oauthDcrSrv.mcpUrl);
  assert.equal(oauthDcrRes.auth.issuer, oauthDcrSrv.origin);
  assert.equal(oauthDcrSrv.state.registerCalls, 0);

  // 401 with root PRM fallback (no WWW-Authenticate resource_metadata header) and no DCR
  const rootFallbackSrv = await startMockOAuthMcpServer(t, {
    mcpPath: "/deep/mcp",
    prmPath: "/.well-known/oauth-protected-resource",
    includeResourceMetadataHeader: false,
    supportsDcr: false,
    wwwAuthScope: "tools:run",
  });
  const fallbackRes = await probeRemoteMcp({ url: rootFallbackSrv.mcpUrl });
  assert.equal(fallbackRes.auth.type, "oauth2");
  assert.equal(fallbackRes.supportsDcr, false);
  assert.deepEqual(fallbackRes.auth.scopes, ["tools:run"]);
  assert.equal(fallbackRes.auth.issuer, undefined);

  // 404 and 410 -> clear 400 guidance
  for (const status of [404, 410]) {
    const goneSrv = await startMockOAuthMcpServer(t, { mcpStatus: status });
    await assert.rejects(
      () => probeRemoteMcp({ url: goneSrv.mcpUrl }),
      (err) =>
        err instanceof HttpError &&
        err.status === 400 &&
        err.message.includes(`HTTP ${status}`) &&
        err.message.includes("可能已经换了"),
    );
  }
});

// ============================================================================
// 4. Metadata validation (resource mismatch, issuer mismatch, PKCE S256, redirect, SSRF)
// ============================================================================

test("discoverRemoteMcpOAuth rejects mismatched resource, mismatched issuer, missing S256, redirects, and SSRF", { skip: !dependencies }, async (t) => {
  // RFC 9728 §3.3 resource mismatch (/mcp vs root /)
  const wrongResSrv = await startMockOAuthMcpServer(t, {
    mcpPath: "/mcp",
    prmResource: "http://127.0.0.1:1/",
  });
  await assert.rejects(
    () =>
      discoverRemoteMcpOAuth(wrongResSrv.mcpUrl, {
        policy: "allow-lan",
      }),
    { status: 502 },
  );

  // Same-origin path prefix is accepted like the MCP SDK (Slack publishes the bare origin for /mcp)...
  const prefixSrv = await startMockOAuthMcpServer(t, {
    mcpPath: "/mcp",
    prmResourceFromOrigin: (origin) => origin,
  });
  const prefixDiscovery = await discoverRemoteMcpOAuth(prefixSrv.mcpUrl, { policy: "allow-lan" });
  assert.equal(prefixDiscovery.resource, new URL(prefixSrv.mcpUrl).origin);
  // ...but a same-origin sibling path is not.
  const siblingSrv = await startMockOAuthMcpServer(t, {
    mcpPath: "/mcp",
    prmResourceFromOrigin: (origin) => `${origin}/other`,
  });
  await assert.rejects(
    () => discoverRemoteMcpOAuth(siblingSrv.mcpUrl, { policy: "allow-lan" }),
    { status: 502 },
  );

  // RFC 8414 §3.3 issuer mismatch
  const badIssuerSrv = await startMockOAuthMcpServer(t, {
    asIssuer: "https://evil-issuer.example.test",
  });
  await assert.rejects(
    () =>
      discoverRemoteMcpOAuth(badIssuerSrv.mcpUrl, {
        policy: "allow-lan",
      }),
    { status: 502 },
  );

  // A root issuer may differ only by its trailing slash; any path difference is still rejected.
  const slashIssuerSrv = await startMockOAuthMcpServer(t, { asIssuerFromBase: (base) => `${base}/` });
  const slashDiscovery = await discoverRemoteMcpOAuth(slashIssuerSrv.mcpUrl, { policy: "allow-lan" });
  assert.match(slashDiscovery.authorizationServer, /\/$/);
  const pathIssuerSrv = await startMockOAuthMcpServer(t, { asIssuerFromBase: (base) => `${base}/tenant` });
  await assert.rejects(
    () => discoverRemoteMcpOAuth(pathIssuerSrv.mcpUrl, { policy: "allow-lan" }),
    { status: 502 },
  );

  // Missing PKCE code_challenge_methods_supported or missing S256
  const noPkceSrv = await startMockOAuthMcpServer(t, { omitPkce: true });
  await assert.rejects(
    () =>
      discoverRemoteMcpOAuth(noPkceSrv.mcpUrl, {
        policy: "allow-lan",
      }),
    { status: 502 },
  );
  const plainPkceSrv = await startMockOAuthMcpServer(t, {
    codeChallengeMethods: ["plain"],
  });
  await assert.rejects(
    () =>
      discoverRemoteMcpOAuth(plainPkceSrv.mcpUrl, {
        policy: "allow-lan",
      }),
    { status: 502 },
  );

  // 3xx on the resource_metadata URL the server named is rejected; a redirected AS metadata
  // guess is never followed, and with no other candidate left discovery fails closed.
  const redirectPrmSrv = await startMockOAuthMcpServer(t, {
    redirectPath: "/.well-known/oauth-protected-resource/mcp",
  });
  await assert.rejects(
    () => probeRemoteMcp({ url: redirectPrmSrv.mcpUrl }),
    { status: 502 },
  );

  const redirectAsSrv = await startMockOAuthMcpServer(t, {
    redirectPath: "/.well-known/oauth-authorization-server",
  });
  await assert.rejects(
    () => probeRemoteMcp({ url: redirectAsSrv.mcpUrl }),
    { status: 502 },
  );

  // 3xx redirect on DCR /register and /token endpoints must also be rejected!
  const redirectRegSrv = await startMockOAuthMcpServer(t, {
    redirectPath: "/register",
  });
  const regDisc = await discoverRemoteMcpOAuth(redirectRegSrv.mcpUrl, {
    policy: "allow-lan",
  });
  await assert.rejects(
    () =>
      registerDynamicClient({
        discovery: regDisc,
        redirectUri: "http://127.0.0.1:18080/connectors/oauth/callback",
        policy: "allow-lan",
      }),
    { status: 502 },
  );

  const redirectTokDir = await tempDir(t);
  const redirectTokSrv = await startMockOAuthMcpServer(t, {
    redirectPath: "/token",
  });
  const redirectTokStore = await new ConnectorStore(redirectTokDir).load();
  await redirectTokStore.save({
    id: "redir-tok",
    name: "Redir Tok",
    url: redirectTokSrv.mcpUrl,
    auth: { type: "oauth2" },
  });
  const redirectTokOAuth = new ConnectorOAuth(redirectTokStore);
  const redirBegun = await redirectTokOAuth.begin(
    "redir-tok",
    "http://127.0.0.1:18080",
    { kind: "admin", hash: "adm" },
  );
  await assert.rejects(
    () =>
      redirectTokOAuth.complete(
        new URLSearchParams({ state: redirBegun.stateId, code: "c-redir" }),
      ),
    { status: 502 },
  );

  // WWW-Authenticate resource_metadata pointing to cloud metadata or non-HTTPS under public-only must reject!
  await assert.rejects(
    () =>
      discoverRemoteMcpOAuth("https://mcp.example.test/mcp", {
        policy: "public-only",
        resourceMetadataUrl: new URL("http://169.254.169.254/latest/meta-data"),
        resolveDns: async () => [{ address: "93.184.216.34", family: 4 }],
      }),
    { status: 502 },
  );
  await assert.rejects(
    () =>
      discoverRemoteMcpOAuth("https://mcp.example.test/mcp", {
        policy: "public-only",
        resourceMetadataUrl: new URL("http://mcp.example.test/.well-known/oauth-protected-resource"),
        resolveDns: async () => [{ address: "93.184.216.34", family: 4 }],
      }),
    { status: 502 },
  );
});

// ============================================================================
// 5. On-demand DCR in begin(), reuse per AS + redirectUri, no revision/updatedAt bump, complete()
// ============================================================================

test("ConnectorOAuth.begin runs on-demand DCR, reuses per redirectUri, preserves updatedAt/revision, and completes without 409", { skip: !dependencies }, async (t) => {
  const dir = await tempDir(t);
  const srvOptions = {
    tokenEndpointAuthMethods: ["none"],
    requireTokenAuthMethod: "none",
  };
  const srv = await startMockOAuthMcpServer(t, srvOptions);
  const store = await new ConnectorStore(dir).load();
  await store.save({
    id: "dcr-local",
    name: "DCR Local",
    url: srv.mcpUrl,
    auth: { type: "oauth2" },
  });
  const row = store.find("dcr-local");
  const revBefore = store.data.revision;
  const updatedBefore = row.updatedAt;

  const oauth = new ConnectorOAuth(store);
  const actor = { kind: "admin", hash: "admin-session-1" };

  // First begin() registers a client for origin A.
  const first = await oauth.begin("dcr-local", "http://127.0.0.1:18080", actor, "admin");
  assert.equal(srv.state.registerCalls, 1);
  assert.equal(store.data.revision, revBefore);
  assert.equal(row.updatedAt, updatedBefore);
  assert.equal(row.auth.clientId, undefined); // Never written into connector definition.
  const authUrl1 = new URL(first.authorizationUrl);
  const clientId1 = authUrl1.searchParams.get("client_id");
  assert.equal(clientId1, "dcr-client-1");
  assert.equal(authUrl1.searchParams.get("code_challenge_method"), "S256");

  // Second begin() with same origin reuses the registration.
  const second = await oauth.begin("dcr-local", "http://127.0.0.1:18080", actor, "admin");
  assert.equal(srv.state.registerCalls, 1);
  assert.equal(new URL(second.authorizationUrl).searchParams.get("client_id"), clientId1);

  // begin() with a DIFFERENT origin registers a separate client.
  const third = await oauth.begin("dcr-local", "http://localhost:18080", actor, "admin");
  assert.equal(srv.state.registerCalls, 2);
  const clientId2 = new URL(third.authorizationUrl).searchParams.get("client_id");
  assert.equal(clientId2, "dcr-client-2");

  // Calling origin A again still reuses client 1.
  const fourth = await oauth.begin("dcr-local", "http://127.0.0.1:18080", actor, "admin");
  assert.equal(srv.state.registerCalls, 2);
  assert.equal(new URL(fourth.authorizationUrl).searchParams.get("client_id"), clientId1);

  // complete() succeeds without 409 even though begin() wrote registrations.
  const completed = await oauth.complete(
    new URLSearchParams({ state: first.stateId, code: "auth-code-1" }),
  );
  assert.deepEqual(completed, { ok: true, returnTo: "admin" });
  assert.equal(row.installed, true);
  assert.deepEqual(await oauth.headers(row), {
    authorization: "Bearer access-tok-1",
  });

  // An authorization server that forgot client 1 answers invalid_client: the token exchange
  // fails, the dead registration is dropped, and the next begin() registers a new client.
  srv.state.registeredClients.delete(clientId1);
  const revBeforeRenew = store.data.revision;
  const forgotten = await oauth.begin("dcr-local", "http://127.0.0.1:18080", actor, "admin");
  srvOptions.rejectUnknownClients = true;
  await assert.rejects(
    () => oauth.complete(new URLSearchParams({ state: forgotten.stateId, code: "auth-code-x" })),
    { status: 502 },
  );
  assert.equal(store.findRegistration(new URL(srv.mcpUrl).origin, "http://127.0.0.1:18080/connectors/oauth/callback"), null);
  const renewed = await oauth.begin("dcr-local", "http://127.0.0.1:18080", actor, "admin");
  assert.equal(srv.state.registerCalls, 3);
  const clientId3 = new URL(renewed.authorizationUrl).searchParams.get("client_id");
  assert.equal(clientId3, "dcr-client-3");
  assert.equal(store.data.revision, revBeforeRenew);
  assert.equal(row.updatedAt, updatedBefore);

  // Reloading store from disk keeps registrations and reuses client 1.
  const reloadedStore = await new ConnectorStore(dir).load();
  const reloadedOAuth = new ConnectorOAuth(reloadedStore);
  const afterReload = await reloadedOAuth.begin(
    "dcr-local",
    "http://127.0.0.1:18080",
    actor,
    "admin",
  );
  assert.equal(srv.state.registerCalls, 3);
  assert.equal(new URL(afterReload.authorizationUrl).searchParams.get("client_id"), clientId3);
});

// ============================================================================
// 6. client_secret_basic & client_secret_post on both code grant and refresh grant
// ============================================================================

test("DCR token exchange and refresh honor client_secret_basic, client_secret_post, and none", { skip: !dependencies }, async (t) => {
  for (const method of ["client_secret_basic", "client_secret_post", "none"]) {
    const dir = await tempDir(t);
    const srv = await startMockOAuthMcpServer(t, {
      tokenEndpointAuthMethods: [method],
      registeredAuthMethod: method,
      requireTokenAuthMethod: method,
      clientIdPrefix: "client+id",
      clientSecretValue: "sec/ret+val=1",
    });
    const store = await new ConnectorStore(dir).load();
    await store.save({
      id: "auth-method-test",
      name: "Auth Method Test",
      url: srv.mcpUrl,
      auth: { type: "oauth2" },
    });
    const oauth = new ConnectorOAuth(store);
    const actor = { kind: "admin", hash: "adm" };

    const begun = await oauth.begin("auth-method-test", "http://127.0.0.1:18080", actor);
    await oauth.complete(
      new URLSearchParams({ state: begun.stateId, code: "code-1" }),
    );
    assert.equal(srv.state.tokenCalls.length, 1);
    assert.equal(srv.state.tokenCalls[0].grantType, "authorization_code");

    if (method === "client_secret_basic") {
      const expected = Buffer.from(
        `${encodeURIComponent("client+id-1")}:${encodeURIComponent("sec/ret+val=1")}`,
        "utf8",
      ).toString("base64");
      assert.equal(srv.state.tokenCalls[0].authorization, `Basic ${expected}`);
      assert.equal(srv.state.tokenCalls[0].form.client_id, undefined);
      assert.equal(srv.state.tokenCalls[0].form.client_secret, undefined);
    } else if (method === "client_secret_post") {
      assert.equal(srv.state.tokenCalls[0].authorization, null);
      assert.equal(srv.state.tokenCalls[0].form.client_id, "client+id-1");
      assert.equal(srv.state.tokenCalls[0].form.client_secret, "sec/ret+val=1");
    } else {
      assert.equal(srv.state.tokenCalls[0].authorization, null);
      assert.equal(srv.state.tokenCalls[0].form.client_id, "client+id-1");
      assert.equal(srv.state.tokenCalls[0].form.client_secret, undefined);
    }

    // Force token expiry and verify refresh uses the exact same auth method and preserves DCR metadata.
    const row = store.find("auth-method-test");
    const cred = store.unseal(row.credential);
    cred.expiresAt = Date.now() - 10_000;
    row.credential = store.seal(cred);

    const hdrs1 = await oauth.headers(row);
    assert.deepEqual(hdrs1, { authorization: "Bearer access-tok-2" });
    assert.equal(srv.state.tokenCalls.length, 2);
    assert.equal(srv.state.tokenCalls[1].grantType, "refresh_token");

    // Second refresh still has preserved DCR runtime metadata.
    const cred2 = store.unseal(row.credential);
    assert.equal(cred2.dcr, true);
    assert.equal(cred2.tokenEndpointAuthMethod, method);
    cred2.expiresAt = Date.now() - 10_000;
    row.credential = store.seal(cred2);

    const hdrs2 = await oauth.headers(row);
    assert.deepEqual(hdrs2, { authorization: "Bearer access-tok-3" });
    assert.equal(srv.state.tokenCalls.length, 3);
    assert.equal(srv.state.tokenCalls[2].grantType, "refresh_token");
  }
});

// ============================================================================
// 7. RFC 9207 iss exact match (manual + discovery conditional)
// ============================================================================

test("RFC 9207 iss preserves exact string and is checked only when advertised or manually configured", { skip: !dependencies }, async (t) => {
  // Manual mode: exact raw issuer without trailing slash.
  const dirManual = await tempDir(t);
  const manualStore = await new ConnectorStore(dirManual).load();
  await manualStore.save({
    id: "manual-iss",
    name: "Manual Iss",
    url: "https://mcp.example.test/mcp",
    auth: {
      type: "oauth2",
      authorizationUrl: "https://auth.example.test/authorize",
      tokenUrl: "https://auth.example.test/token",
      clientId: "manual-cid",
      issuer: "https://auth.example.test",
    },
  });
  const manualOAuth = new ConnectorOAuth(manualStore, {
    fetcher: async () =>
      new Response(
        JSON.stringify({
          access_token: "manual-tok",
          token_type: "Bearer",
          expires_in: 3600,
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
  });
  const actor = { kind: "admin", hash: "adm" };

  // Trailing slash mismatch must fail 400.
  const b1 = await manualOAuth.begin("manual-iss", "http://127.0.0.1:18080", actor);
  await assert.rejects(
    () =>
      manualOAuth.complete(
        new URLSearchParams({
          state: b1.stateId,
          code: "c1",
          iss: "https://auth.example.test/",
        }),
      ),
    { status: 400 },
  );
  // Exact match succeeds.
  const b2 = await manualOAuth.begin("manual-iss", "http://127.0.0.1:18080", actor);
  assert.deepEqual(
    await manualOAuth.complete(
      new URLSearchParams({
        state: b2.stateId,
        code: "c2",
        iss: "https://auth.example.test",
      }),
    ),
    { ok: true, returnTo: "client" },
  );

  // Discovery when authorization_response_iss_parameter_supported is omitted -> callback without iss succeeds.
  const dirNoIss = await tempDir(t);
  const srvNoIss = await startMockOAuthMcpServer(t, {});
  const storeNoIss = await new ConnectorStore(dirNoIss).load();
  await storeNoIss.save({
    id: "dcr-no-iss",
    name: "No Iss",
    url: srvNoIss.mcpUrl,
    auth: { type: "oauth2" },
  });
  const oauthNoIss = new ConnectorOAuth(storeNoIss);
  const bNoIss = await oauthNoIss.begin("dcr-no-iss", "http://127.0.0.1:18080", actor);
  assert.deepEqual(
    await oauthNoIss.complete(new URLSearchParams({ state: bNoIss.stateId, code: "c3" })),
    { ok: true, returnTo: "client" },
  );

  // Discovery when authorization_response_iss_parameter_supported: true -> exact iss required.
  const dirWithIss = await tempDir(t);
  const srvWithIss = await startMockOAuthMcpServer(t, { issParamSupported: true });
  const storeWithIss = await new ConnectorStore(dirWithIss).load();
  await storeWithIss.save({
    id: "dcr-with-iss",
    name: "With Iss",
    url: srvWithIss.mcpUrl,
    auth: { type: "oauth2" },
  });
  const oauthWithIss = new ConnectorOAuth(storeWithIss);

  const bMissing = await oauthWithIss.begin("dcr-with-iss", "http://127.0.0.1:18080", actor);
  await assert.rejects(
    () => oauthWithIss.complete(new URLSearchParams({ state: bMissing.stateId, code: "c4" })),
    { status: 400 },
  );

  const bWrong = await oauthWithIss.begin("dcr-with-iss", "http://127.0.0.1:18080", actor);
  await assert.rejects(
    () =>
      oauthWithIss.complete(
        new URLSearchParams({
          state: bWrong.stateId,
          code: "c5",
          iss: `${srvWithIss.origin}/`,
        }),
      ),
    { status: 400 },
  );

  const bExact = await oauthWithIss.begin("dcr-with-iss", "http://127.0.0.1:18080", actor);
  assert.deepEqual(
    await oauthWithIss.complete(
      new URLSearchParams({
        state: bExact.stateId,
        code: "c6",
        iss: srvWithIss.origin,
      }),
    ),
    { ok: true, returnTo: "client" },
  );
});

// ============================================================================
// 8. Non-HTTPS non-loopback redirect_uri rejection guidance (Spec 7)
// ============================================================================

test("registerDynamicClient gives clear HTTPS/loopback guidance when DCR rejects non-loopback HTTP redirect_uri", { skip: !dependencies }, async (t) => {
  const srv = await startMockOAuthMcpServer(t, {
    rejectNonHttpsNonLoopbackRedirect: true,
  });
  const discovery = await discoverRemoteMcpOAuth(srv.mcpUrl, {
    policy: "allow-lan",
  });
  await assert.rejects(
    () =>
      registerDynamicClient({
        discovery,
        redirectUri: "http://192.168.1.50:18080/connectors/oauth/callback",
        policy: "allow-lan",
      }),
    (err) =>
      err instanceof HttpError &&
      err.status === 502 &&
      err.message.includes("GROKBOT_PUBLIC_URL") &&
      err.message.includes("HTTPS"),
  );
});

// ============================================================================
// 9. Suggestion A: grokbot-app + Build an app + pinned URL mismatch + public-only + export hygiene
// ============================================================================

test("grokbot-app remote-mcp DCR works with Build an app, checks pinned URLs, enforces public-only, and exports without secrets", { skip: !dependencies }, async (t) => {
  const dir = await tempDir(t);
  const publicOrigin = "https://mcp.example.test";
  const authOrigin = "https://auth.example.test";

  // In-memory mock fetch for https://mcp.example.test and https://auth.example.test (purely offline!)
  let mockAuthEndpoint = `${authOrigin}/authorize`;
  let mockTokenEndpoint = `${authOrigin}/token`;
  let mockPrmAuthServer = authOrigin;

  const mockHttpsFetch = async (input, init = {}) => {
    const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
    if (url.origin === publicOrigin && url.pathname === "/mcp") {
      return new Response(JSON.stringify({ error: "unauthorized" }), {
        status: 401,
        headers: {
          "www-authenticate": `Bearer resource_metadata="${publicOrigin}/.well-known/oauth-protected-resource/mcp"`,
          "content-type": "application/json",
        },
      });
    }
    if (url.origin === publicOrigin && url.pathname === "/.well-known/oauth-protected-resource/mcp") {
      return new Response(
        JSON.stringify({
          resource: `${publicOrigin}/mcp`,
          authorization_servers: [mockPrmAuthServer],
          scopes_supported: ["mcp:tools"],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (url.origin === authOrigin && url.pathname === "/.well-known/oauth-authorization-server") {
      return new Response(
        JSON.stringify({
          issuer: authOrigin,
          authorization_endpoint: mockAuthEndpoint,
          token_endpoint: mockTokenEndpoint,
          registration_endpoint: `${authOrigin}/register`,
          response_types_supported: ["code"],
          code_challenge_methods_supported: ["S256"],
          token_endpoint_auth_methods_supported: ["client_secret_basic"],
          authorization_response_iss_parameter_supported: true,
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (url.origin === authOrigin && url.pathname === "/register") {
      const reqBody = JSON.parse(String(init.body ?? "{}"));
      return new Response(
        JSON.stringify({
          client_id: "pub-dcr-cid",
          client_secret: "pub-dcr-secret",
          redirect_uris: reqBody.redirect_uris,
          token_endpoint_auth_method: "client_secret_basic",
        }),
        { status: 201, headers: { "content-type": "application/json" } },
      );
    }
    if (url.origin === authOrigin && url.pathname === "/token") {
      return new Response(
        JSON.stringify({
          access_token: "pub-access-token",
          refresh_token: "pub-refresh-token",
          token_type: "Bearer",
          expires_in: 3600,
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    return new Response("not found", { status: 404 });
  };

  let resolvedIp = "93.184.216.34";
  const resolveDns = async () => [{ address: resolvedIp, family: 4 }];

  const connectors = await new Connectors(dir, {
    resolveDns,
    discoveryFetch: mockHttpsFetch,
  }).load();
  t.after(() => connectors.close());
  const skills = await new Skills(dir).load();
  const hostCall = async () => assert.fail("unexpected hostCall");
  const plugins = await new Plugins(dir, { connectors, skills, hostCall }).load();
  const applications = await new Applications({ connectors, plugins, hostCall }).load();

  const dcrPkg = {
    schemaVersion: 1,
    kind: "grokbot-app",
    id: "cloud-dcr-app",
    version: "1.0.0",
    name: "Cloud DCR App",
    description: "Remote MCP using DCR",
    runtime: {
      kind: "remote-mcp",
      url: `${publicOrigin}/mcp`,
      transport: "streamable-http",
      auth: { type: "oauth2" },
    },
    files: [],
  };

  // Validate and submit via built-in Build an app MCP tool!
  const valRes = await connectors.mcp.call(BUILDER_ID, "validate_application", {
    package: dcrPkg,
  });
  assert.equal(valRes.isError, undefined);
  assert.equal(JSON.parse(valRes.content[0].text).valid, true);

  const subRes = await connectors.mcp.call(BUILDER_ID, "submit_application", {
    package: dcrPkg,
  });
  assert.equal(subRes.isError, undefined);
  assert.equal(JSON.parse(subRes.content[0].text).id, "cloud-dcr-app");

  const actor = { kind: "admin", hash: "adm" };

  // pluginId enforces public-only: DNS returning loopback/private/link-local MUST fail (no LAN relaxation!).
  for (const badIp of ["127.0.0.1", "10.0.0.5", "169.254.169.254"]) {
    resolvedIp = badIp;
    await assert.rejects(
      () =>
        connectors.oauth.begin(
          "cloud-dcr-app",
          "https://host.example.test",
          actor,
          "admin",
        ),
      { status: 502 },
      `expected pluginId public-only rejection for ${badIp}`,
    );
  }

  // pluginId rejects http:// metadata even when DNS returns a public IP.
  resolvedIp = "93.184.216.34";
  mockPrmAuthServer = "http://auth.example.test";
  await assert.rejects(
    () =>
      connectors.oauth.begin(
        "cloud-dcr-app",
        "https://host.example.test",
        actor,
        "admin",
      ),
    { status: 502 },
  );
  mockPrmAuthServer = authOrigin;

  // Authorize submitted grokbot-app successfully.
  const pkgBegun = await connectors.oauth.begin(
    "cloud-dcr-app",
    "https://host.example.test",
    actor,
    "admin",
  );
  await connectors.oauth.complete(
    new URLSearchParams({
      state: pkgBegun.stateId,
      code: "pkg-code",
      iss: authOrigin,
    }),
  );

  // Package with pinned authorizationUrl / tokenUrl that mismatches discovery MUST fail in begin().
  const pinnedPkg = {
    ...dcrPkg,
    id: "pinned-dcr-app",
    runtime: {
      ...dcrPkg.runtime,
      auth: {
        type: "oauth2",
        authorizationUrl: `${authOrigin}/authorize`,
        tokenUrl: `${authOrigin}/token`,
      },
    },
  };
  await connectors.mcp.call(BUILDER_ID, "submit_application", {
    package: pinnedPkg,
  });

  mockAuthEndpoint = `${authOrigin}/hijacked-authorize`;
  await assert.rejects(
    () =>
      connectors.oauth.begin(
        "pinned-dcr-app",
        "https://host.example.test",
        actor,
        "admin",
      ),
    { status: 502 },
  );
  mockAuthEndpoint = `${authOrigin}/authorize`;

  mockTokenEndpoint = `${authOrigin}/hijacked-token`;
  await assert.rejects(
    () =>
      connectors.oauth.begin(
        "pinned-dcr-app",
        "https://host.example.test",
        actor,
        "admin",
      ),
    { status: 502 },
  );
  mockTokenEndpoint = `${authOrigin}/token`;

  // Also create an admin-entered DCR connector and authorize it.
  await connectors.store.save({
    id: "admin-dcr-app",
    name: "Admin DCR App",
    description: "Admin-created remote MCP using DCR",
    url: `${publicOrigin}/mcp`,
    auth: { type: "oauth2" },
  });
  const admBegun = await connectors.oauth.begin(
    "admin-dcr-app",
    "https://host.example.test",
    actor,
    "admin",
  );
  await connectors.oauth.complete(
    new URLSearchParams({
      state: admBegun.stateId,
      code: "adm-code",
      iss: authOrigin,
    }),
  );

  // applications.export(id) for BOTH packaged and admin-created DCR connectors MUST NOT leak DCR clientId, clientSecret, or tokens!
  for (const id of ["cloud-dcr-app", "admin-dcr-app"]) {
    const exported = applications.export(id);
    const serialized = JSON.stringify(exported);
    assert.equal(exported.runtime.auth.clientId, undefined);
    assert.equal(serialized.includes("pub-dcr-cid"), false, `${id} leaked clientId`);
    assert.equal(serialized.includes("pub-dcr-secret"), false, `${id} leaked clientSecret`);
    assert.equal(serialized.includes("pub-access-token"), false, `${id} leaked accessToken`);
    assert.equal(serialized.includes("pub-refresh-token"), false, `${id} leaked refreshToken`);
  }
});

// ============================================================================
// 10. Real createSelfHostServer() HTTP test for POST /admin/api/apps/probe
// ============================================================================

test("POST /admin/api/apps/probe enforces admin auth + CSRF, returns discovery form-fill data, and never mutates catalog", { skip: !fullServerDeps }, async (t) => {
  const { createSelfHostServer } = await import("../server/index.mjs");
  const dir = await tempDir(t);
  const core = await startServer(t, (_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end("null");
  });
  const mockMcp = await startMockOAuthMcpServer(t, {
    mcpPath: "/mcp",
    prmScopes: ["read", "write"],
    issParamSupported: true,
  });
  const goneMcp = await startMockOAuthMcpServer(t, { mcpStatus: 404 });

  const host = await createSelfHostServer({
    dataDir: dir,
    hostUrl: core.origin,
    vncUrl: core.origin,
    forkVncUrl: core.origin,
    internalToken: "c".repeat(40),
    connectorOptions: {
      resolveDns: async () => [{ address: "127.0.0.1", family: 4 }],
    },
  });
  await host.start(0, "127.0.0.1", 0);
  t.after(() => host.close());

  const origin = `http://127.0.0.1:${host.server.address().port}`;
  const adminToken = await host.auth.setup(host.auth.setupKey, "probe-admin-password");

  // Missing CSRF header -> 403
  const noCsrf = await fetch(`${origin}/admin/api/apps/probe`, {
    method: "POST",
    headers: {
      cookie: `grokbot_admin=${adminToken}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ url: mockMcp.mcpUrl }),
  });
  assert.equal(noCsrf.status, 403);

  // Missing admin cookie -> 401
  const noAuth = await fetch(`${origin}/admin/api/apps/probe`, {
    method: "POST",
    headers: {
      "x-grokbot-csrf": "1",
      "content-type": "application/json",
    },
    body: JSON.stringify({ url: mockMcp.mcpUrl }),
  });
  assert.equal(noAuth.status, 401);

  const countBefore = host.connectors.store.data.connectors.length;
  const regBefore = host.connectors.store.data.registrations.length;
  const revBefore = host.connectors.store.data.revision;

  // Authenticated admin with CSRF -> 200 form-fill discovery result
  const ok = await fetch(`${origin}/admin/api/apps/probe`, {
    method: "POST",
    headers: {
      cookie: `grokbot_admin=${adminToken}`,
      "x-grokbot-csrf": "1",
      "content-type": "application/json",
    },
    body: JSON.stringify({ url: mockMcp.mcpUrl, transport: "streamable-http" }),
  });
  assert.equal(ok.status, 200);
  const data = await ok.json();
  assert.equal(data.url, mockMcp.mcpUrl);
  assert.equal(data.transport, "streamable-http");
  assert.equal(data.supportsDcr, true);
  assert.equal(data.auth.type, "oauth2");
  assert.equal(data.auth.authorizationUrl, `${mockMcp.origin}/authorize`);
  assert.equal(data.auth.tokenUrl, `${mockMcp.origin}/token`);
  assert.deepEqual(data.auth.scopes, ["read", "write"]);
  assert.equal(data.auth.issuer, mockMcp.origin);
  assert.equal(data.auth.resource, mockMcp.mcpUrl);

  // Probe must NOT have run DCR or mutated catalog.
  assert.equal(mockMcp.state.registerCalls, 0);
  assert.equal(host.connectors.store.data.connectors.length, countBefore);
  assert.equal(host.connectors.store.data.registrations.length, regBefore);
  assert.equal(host.connectors.store.data.revision, revBefore);

  // 404 endpoint -> 400 with clear guidance
  const notFound = await fetch(`${origin}/admin/api/apps/probe`, {
    method: "POST",
    headers: {
      cookie: `grokbot_admin=${adminToken}`,
      "x-grokbot-csrf": "1",
      "content-type": "application/json",
    },
    body: JSON.stringify({ url: goneMcp.mcpUrl }),
  });
  assert.equal(notFound.status, 400);
  const errBody = await notFound.json();
  assert.match(errBody.error, /HTTP 404/);
});

test("review hardening: mixed DNS stays public-only, DNS timeout aborts, manual OAuth packages keep LAN endpoints while DCR packages need public HTTPS, and active registrations survive 200-entry pruning", async (t) => {
  // Mixed public + LAN DNS must NOT relax to allow-lan.
  assert.equal(
    await resolvePolicyForMcpUrl("https://mixed.example.test/mcp", {
      resolveDns: async () => [
        { address: "93.184.216.34", family: 4 },
        { address: "192.168.1.10", family: 4 },
      ],
    }),
    "public-only",
  );
  // Pure LAN DNS still relaxes to allow-lan for admin-entered MCP.
  assert.equal(
    await resolvePolicyForMcpUrl("http://lan-only.example.test/mcp", {
      resolveDns: async () => [
        { address: "192.168.1.10", family: 4 },
        { address: "10.0.0.5", family: 4 },
      ],
    }),
    "allow-lan",
  );

  // Stalled DNS lookup aborts cleanly under timeoutMs.
  const slowDnsFetch = createSafeFetch({
    policy: "public-only",
    timeoutMs: 80,
    resolveDns: () => new Promise(() => {}),
  });
  await assert.rejects(
    () => slowDnsFetch("https://stalled.example.test/mcp"),
    (err) => err instanceof HttpError && err.status === 502 && /超时/.test(err.message),
  );

  // Packages with a Client ID keep the old address rules (admin connectors on a LAN IdP must
  // still export), while the same package without a Client ID (DCR) must use public HTTPS.
  const manualPackage = (clientId) => ({
    schemaVersion: 1,
    kind: "grokbot-app",
    id: "manual-http-oauth",
    version: "1.0.0",
    name: "Manual HTTP OAuth",
    description: "desc",
    runtime: {
      kind: "remote-mcp",
      url: "http://192.168.1.10:8000/mcp",
      transport: "streamable-http",
      auth: {
        type: "oauth2",
        ...(clientId ? { clientId } : {}),
        authorizationUrl: "http://192.168.1.10:8000/authorize",
        tokenUrl: "http://192.168.1.10:8000/token",
      },
    },
    files: [],
  });
  assert.equal(validatePlugin(manualPackage("manual-cid")).runtime.auth.clientId, "manual-cid");
  assert.throws(() => validatePlugin(manualPackage()), { status: 400 });

  // 200-entry pruning never evicts a registration referenced by an active connector credential.
  const dir = await tempDir(t);
  const store = await new ConnectorStore(dir).load();
  await store.save({
    id: "active-dcr",
    name: "Active DCR",
    url: "https://mcp.example.test/mcp",
    auth: { type: "oauth2" },
  });
  const activeAs = "https://auth-active.example.test";
  const activeRedirect = "https://host.example.test/connectors/oauth/callback";
  await store.saveRegistration({
    authorizationServer: activeAs,
    redirectUri: activeRedirect,
    clientId: "active-cid",
    clientSecret: store.seal("active-secret"),
    tokenEndpointAuthMethod: "client_secret_basic",
    createdAt: 1,
  });
  await store.update(store.find("active-dcr"), (row) => {
    row.installed = true;
    row.credential = store.seal({
      accessToken: "tok",
      refreshToken: "ref",
      expiresAt: Date.now() + 60_000,
      dcr: true,
      tokenUrl: `${activeAs}/token`,
      clientId: "active-cid",
      authorizationServer: activeAs,
      redirectUri: activeRedirect,
      tokenEndpointAuthMethod: "client_secret_basic",
      policy: "public-only",
    });
  });
  for (let i = 0; i < 205; i++) {
    await store.saveRegistration({
      authorizationServer: `https://auth-${i}.example.test`,
      redirectUri: activeRedirect,
      clientId: `cid-${i}`,
      tokenEndpointAuthMethod: "none",
      createdAt: 1000 + i,
    });
  }
  assert.equal(
    store.unsealRegistrationSecret(activeAs, activeRedirect, "active-cid"),
    "active-secret",
  );
  // Keyed strictly by (authorizationServer, redirectUri)
  assert.equal(store.findRegistration(activeAs, activeRedirect)?.clientId, "active-cid");
});

test("review hardening: malformed PRM 200 fails closed, OIDC preserves iss support, DCR falls back to client_secret_basic, and manual exchange keeps its configured fetcher", { skip: !dependencies }, async (t) => {
  // 1. Malformed PRM returning 200 OK must reject rather than silently falling back.
  const badPrm = await startServer(t, (req, res) => {
    if (req.url === "/.well-known/oauth-protected-resource/mcp") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ not_a_resource: true }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await assert.rejects(
    () =>
      discoverRemoteMcpOAuth(`${badPrm.origin}/mcp`, {
        policy: "allow-lan",
      }),
    (err) => err instanceof HttpError && err.status === 502 && /Protected Resource Metadata/.test(err.message),
  );

  // 2. OIDC discovery (/.well-known/openid-configuration) preserves authorization_response_iss_parameter_supported: true.
  const oidc = await startServer(t, (req, res) => {
    if (req.url === "/.well-known/oauth-protected-resource/mcp") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          resource: `${oidc.origin}/mcp`,
          authorization_servers: [oidc.origin],
        }),
      );
      return;
    }
    if (req.url === "/.well-known/openid-configuration") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          issuer: oidc.origin,
          authorization_endpoint: `${oidc.origin}/authorize`,
          token_endpoint: `${oidc.origin}/token`,
          jwks_uri: `${oidc.origin}/jwks.json`,
          response_types_supported: ["code"],
          subject_types_supported: ["public"],
          id_token_signing_alg_values_supported: ["RS256"],
          code_challenge_methods_supported: ["S256"],
          authorization_response_iss_parameter_supported: true,
        }),
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });
  const oidcDisc = await discoverRemoteMcpOAuth(`${oidc.origin}/mcp`, {
    policy: "allow-lan",
  });
  assert.equal(oidcDisc.issuer, oidc.origin);

  // 3. DCR fallback from "none" to "client_secret_basic" when token_endpoint_auth_methods_supported is omitted.
  const seenMethods = [];
  const basicOnlyDcr = await startServer(t, async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    if (req.url === "/register" && req.method === "POST") {
      const body = JSON.parse(raw);
      seenMethods.push(body.token_endpoint_auth_method);
      if (body.token_endpoint_auth_method === "none") {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "invalid_client_metadata", error_description: "basic auth required" }));
        return;
      }
      res.writeHead(201, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          client_id: "basic-fallback-cid",
          client_secret: "basic-fallback-sec",
          redirect_uris: body.redirect_uris,
          token_endpoint_auth_method: "client_secret_basic",
        }),
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });
  const regResult = await registerDynamicClient({
    discovery: {
      authorizationServer: basicOnlyDcr.origin,
      registrationEndpoint: `${basicOnlyDcr.origin}/register`,
      supportsDcr: true,
      tokenEndpointAuthMethods: [],
      metadata: {
        issuer: basicOnlyDcr.origin,
        authorization_endpoint: `${basicOnlyDcr.origin}/authorize`,
        token_endpoint: `${basicOnlyDcr.origin}/token`,
        registration_endpoint: `${basicOnlyDcr.origin}/register`,
        response_types_supported: ["code"],
        code_challenge_methods_supported: ["S256"],
      },
    },
    redirectUri: "http://127.0.0.1:18080/connectors/oauth/callback",
    policy: "allow-lan",
  });
  assert.deepEqual(seenMethods, ["none", "client_secret_basic"]);
  assert.equal(regResult.clientId, "basic-fallback-cid");
  assert.equal(regResult.tokenEndpointAuthMethod, "client_secret_basic");

  // 4. Manual-mode OAuth exchange() keeps the plain fetch with the admin's own endpoints
  //    (no discovery, no address policy), exactly as before DCR support: a public MCP whose
  //    manually configured token endpoint is plain HTTP on this machine still works.
  const manualCalls = [];
  const manualToken = await startServer(t, async (req, res) => {
    manualCalls.push({ url: req.url, body: await readBody(req) });
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ access_token: "manual-at", token_type: "Bearer" }));
  });
  const dir = await tempDir(t);
  const store = await new ConnectorStore(dir).load();
  await store.save({
    id: "manual-pub",
    name: "Manual Public",
    url: "https://mcp.public.test/mcp",
    auth: {
      type: "oauth2",
      clientId: "cid",
      authorizationUrl: "https://auth.public.test/authorize",
      tokenUrl: `${manualToken.origin}/token`,
    },
  });
  const manualOAuth = new ConnectorOAuth(store, {
    resolveDns: async () => [{ address: "93.184.216.34", family: 4 }],
  });
  const manualTokens = await manualOAuth.exchange(store.find("manual-pub"), {
    grant_type: "authorization_code",
    code: "c",
    redirect_uri: "https://host.example.test/connectors/oauth/callback",
    code_verifier: "v",
  });
  assert.equal(manualTokens.accessToken, "manual-at");
  assert.equal(manualCalls.length, 1);
  assert.equal(manualCalls[0].url, "/token");
  assert.match(manualCalls[0].body, /client_id=cid/);
});

test("discovery skips redirected well-known guesses like the SDK, but an explicit resource_metadata redirect still fails", { skip: !dependencies }, async (t) => {
  let explicitHeader = false;
  const srv = await startServer(t, (req, res) => {
    const origin = `http://127.0.0.1:${srv.port}`;
    const path = new URL(req.url, origin).pathname;
    if (path === "/mcp") {
      res.writeHead(401, {
        "www-authenticate": explicitHeader
          ? `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"`
          : "Bearer",
      });
      return res.end();
    }
    if (path === "/.well-known/oauth-protected-resource/mcp" || path === "/.well-known/oauth-authorization-server") {
      res.writeHead(302, { location: "/login" });
      return res.end();
    }
    const json = (body) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (path === "/.well-known/oauth-protected-resource") {
      return json({ resource: `${origin}/mcp`, authorization_servers: [origin] });
    }
    if (path === "/.well-known/openid-configuration") {
      return json({
        issuer: origin,
        authorization_endpoint: `${origin}/authorize`,
        token_endpoint: `${origin}/token`,
        jwks_uri: `${origin}/jwks`,
        response_types_supported: ["code"],
        subject_types_supported: ["public"],
        id_token_signing_alg_values_supported: ["RS256"],
        code_challenge_methods_supported: ["S256"],
      });
    }
    res.writeHead(404);
    res.end();
  });
  const probed = await probeRemoteMcp({ url: `${srv.origin}/mcp` });
  assert.equal(probed.auth.type, "oauth2");
  assert.equal(probed.auth.tokenUrl, `${srv.origin}/token`);

  explicitHeader = true;
  await assert.rejects(() => probeRemoteMcp({ url: `${srv.origin}/mcp` }), (error) =>
    error instanceof HttpError && error.status === 502 && /重定向/.test(error.message));
});

test("createSafeFetch turns out-of-range status codes and odd reason phrases into errors instead of crashing the Host", async (t) => {
  for (const [statusLine, expectOk] of [
    ["HTTP/1.1 600 Weird", false],
    ["HTTP/1.1 999 Weird", false],
    ["HTTP/1.1 101 Switching", false],
    ["HTTP/1.1 200 OK\x7f", true],
    ["HTTP/1.1 200 O\x01K", true],
  ]) {
    const server = net.createServer((socket) => {
      socket.once("data", () =>
        socket.end(Buffer.concat([
          Buffer.from(statusLine, "latin1"),
          Buffer.from("\r\ncontent-length: 2\r\nconnection: close\r\n\r\n{}"),
        ])),
      );
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    t.after(() => new Promise((resolve) => server.close(resolve)));
    const safeFetch = createSafeFetch({ policy: "allow-lan" });
    const url = `http://127.0.0.1:${server.address().port}/`;
    if (expectOk) {
      const res = await safeFetch(url);
      assert.equal(res.status, 200);
      assert.deepEqual(await res.json(), {});
    } else {
      await assert.rejects(() => safeFetch(url), (error) => error instanceof HttpError && error.status === 502);
    }
  }
});

test("rawConnectorUrl blocks IPv4-mapped and NAT64 cloud metadata addresses including Azure WireServer", () => {
  for (const blocked of [
    "http://168.63.129.16/token",
    "http://[::ffff:168.63.129.16]/token",
    "http://[::ffff:a83f:8110]/token",
    "http://[64:ff9b::168.63.129.16]/token",
    "http://[64:ff9b::169.254.169.254]/token",
    "http://[64:ff9b::100.100.100.200]/token",
  ]) {
    assert.throws(() => rawConnectorUrl(blocked), { status: 400 }, `expected blocked: ${blocked}`);
  }
  assert.equal(rawConnectorUrl("http://192.168.1.10:8000/token"), "http://192.168.1.10:8000/token");
});

test("discoverRemoteMcpOAuth rejects root issuer with userinfo while tolerating a single trailing slash", { skip: !dependencies }, async (t) => {
  const userinfoIssuerSrv = await startMockOAuthMcpServer(t, {
    asIssuerFromBase: (base) => base.replace(/^http:\/\//, "http://user:pass@"),
  });
  await assert.rejects(
    () => discoverRemoteMcpOAuth(userinfoIssuerSrv.mcpUrl, { policy: "allow-lan" }),
    (error) => error instanceof HttpError && error.status === 502,
  );

  const slashIssuerSrv = await startMockOAuthMcpServer(t, {
    asIssuerFromBase: (base) => `${base}/`,
  });
  const ok = await discoverRemoteMcpOAuth(slashIssuerSrv.mcpUrl, { policy: "allow-lan" });
  assert.equal(ok.authorizationServer, `${new URL(slashIssuerSrv.mcpUrl).origin}/`);
});

test("DCR token endpoint keeps registration on 401 invalid_grant and drops it on invalid_client or bare 401", { skip: !dependencies }, async (t) => {
  let nextReply = { status: 401, body: JSON.stringify({ error: "invalid_grant" }) };
  const tokenSrv = await startServer(t, async (req, res) => {
    await readBody(req);
    res.writeHead(nextReply.status, { "content-type": "application/json" });
    res.end(nextReply.body);
  });

  const dir = await tempDir(t);
  const store = await new ConnectorStore(dir).load();
  await store.save({
    id: "dcr-err",
    name: "DCR Err",
    url: `${tokenSrv.origin}/mcp`,
    auth: { type: "oauth2" },
  });
  const row = store.find("dcr-err");
  const authServer = tokenSrv.origin;
  const redirectUri = "http://127.0.0.1:18080/connectors/oauth/callback";
  const oauth = new ConnectorOAuth(store);

  const seedRegistration = async (clientId) => {
    await store.saveRegistration({
      authorizationServer: authServer,
      redirectUri,
      clientId,
      clientSecret: store.seal("secret-val"),
      tokenEndpointAuthMethod: "client_secret_basic",
      createdAt: Date.now(),
    });
    return {
      dcr: true,
      tokenUrl: `${tokenSrv.origin}/token`,
      clientId,
      clientSecret: "secret-val",
      authorizationServer: authServer,
      redirectUri,
      tokenEndpointAuthMethod: "client_secret_basic",
      policy: "allow-lan",
    };
  };

  // 1. 401 invalid_grant must NOT drop a valid shared DCR registration.
  const runtime1 = await seedRegistration("cid-keep");
  nextReply = { status: 401, body: JSON.stringify({ error: "invalid_grant" }) };
  await assert.rejects(
    () => oauth.exchange(row, { grant_type: "refresh_token", refresh_token: "rt-1" }, runtime1),
    { status: 502 },
  );
  assert.equal(store.findRegistration(authServer, redirectUri)?.clientId, "cid-keep");

  // 2. 400 invalid_client must drop the registration.
  nextReply = { status: 400, body: JSON.stringify({ error: "invalid_client" }) };
  await assert.rejects(
    () => oauth.exchange(row, { grant_type: "refresh_token", refresh_token: "rt-1" }, runtime1),
    { status: 502 },
  );
  assert.equal(store.findRegistration(authServer, redirectUri), null);

  // 3. Bare 401 without an OAuth error code must also drop the registration.
  const runtime2 = await seedRegistration("cid-bare-401");
  nextReply = { status: 401, body: "Unauthorized" };
  await assert.rejects(
    () => oauth.exchange(row, { grant_type: "refresh_token", refresh_token: "rt-2" }, runtime2),
    { status: 502 },
  );
  assert.equal(store.findRegistration(authServer, redirectUri), null);

  // 4. A 401 whose "error" is not an OAuth error code string (non-standard object) counts as bare.
  const runtime3 = await seedRegistration("cid-object-401");
  nextReply = { status: 401, body: JSON.stringify({ error: { code: 401, message: "Unauthorized" } }) };
  await assert.rejects(
    () => oauth.exchange(row, { grant_type: "refresh_token", refresh_token: "rt-3" }, runtime3),
    { status: 502 },
  );
  assert.equal(store.findRegistration(authServer, redirectUri), null);

  // 5. Other 400 errors keep the registration.
  const runtime4 = await seedRegistration("cid-keep-400");
  nextReply = { status: 400, body: JSON.stringify({ error: "invalid_grant" }) };
  await assert.rejects(
    () => oauth.exchange(row, { grant_type: "refresh_token", refresh_token: "rt-4" }, runtime4),
    { status: 502 },
  );
  assert.equal(store.findRegistration(authServer, redirectUri)?.clientId, "cid-keep-400");
});
