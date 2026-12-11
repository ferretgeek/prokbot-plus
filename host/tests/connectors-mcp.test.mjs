import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

// ConnectorMcp loads the MCP SDK from host/server/node_modules, which release packages do not include.
const dependencies = existsSync(
  new URL("../server/node_modules/@modelcontextprotocol/sdk/package.json", import.meta.url),
);
const { ConnectorMcp, isStaleSessionError } = dependencies
  ? await import("../server/connectors-mcp.mjs")
  : {};
const { Connectors } = dependencies ? await import("../server/connectors.mjs") : {};
const { cursorPluginNumericId, numericId } = dependencies ? await import("../server/connectors-store.mjs") : {};
const { CursorPlugins } = dependencies ? await import("../server/cursor-plugins.mjs") : {};
const { Applications, BUILDER_ID } = dependencies ? await import("../server/applications.mjs") : {};
const { Plugins } = dependencies ? await import("../server/plugins.mjs") : {};
const { Skills } = dependencies ? await import("../server/skills.mjs") : {};
const { HttpError } = dependencies ? await import("../server/security.mjs") : {};
const { StreamableHTTPError } = dependencies
  ? await import("../server/node_modules/@modelcontextprotocol/sdk/dist/esm/client/streamableHttp.js")
  : {};
const { SseError } = dependencies
  ? await import("../server/node_modules/@modelcontextprotocol/sdk/dist/esm/client/sse.js")
  : {};
const { ErrorCode, McpError } = dependencies
  ? await import("../server/node_modules/@modelcontextprotocol/sdk/dist/esm/types.js")
  : {};

const GENERIC_CALL_ERROR =
  "MCP 调用失败或超时。远程操作可能已经执行，请先核查结果，不要自动重试。";

async function startStreamableFixture(t, extraRow = {}) {
  let activeSession = null;
  let sessionSeq = 0;
  let mode = "ok";
  let toolWrites = 0;
  let page2Fail404 = false;
  let failList404 = false;
  let releaseSlow = null;
  const events = [];

  const server = http.createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const sid = req.headers["mcp-session-id"];

    if (req.method === "GET") {
      res.writeHead(405);
      res.end();
      return;
    }
    if (req.method === "DELETE") {
      events.push(`delete:${sid ?? "-"}`);
      res.writeHead(200);
      res.end();
      return;
    }

    let message;
    try {
      message = JSON.parse(raw);
    } catch {
      res.writeHead(400);
      res.end();
      return;
    }

    const method = message.method;
    events.push(`${method}:${sid ?? "-"}`);

    if (method === "initialize") {
      activeSession = `S${++sessionSeq}`;
      res.setHeader("mcp-session-id", activeSession);
    } else if (
      sid !== activeSession ||
      (mode === "always-404" && method === "tools/call") ||
      (failList404 && method === "tools/list")
    ) {
      res.writeHead(404, { "content-type": "text/plain" });
      res.end("Session not found");
      return;
    }

    if (method === "tools/call") {
      const argMode = message.params?.arguments?.mode;
      if (argMode === "slow") {
        await new Promise((resolve) => {
          releaseSlow = resolve;
        });
      }
      toolWrites++;
      const effectiveMode = argMode ?? mode;
      if (effectiveMode === "500") {
        res.writeHead(500, { "content-type": "text/plain" });
        res.end("internal server error");
        return;
      }
      if (effectiveMode === "500-invalid-session") {
        res.writeHead(500, { "content-type": "text/plain" });
        res.end("internal server error: invalid session");
        return;
      }
      if (effectiveMode === "jsonrpc-404") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: message.id,
            error: { code: 404, message: "resource not found" },
          }),
        );
        return;
      }
      if (effectiveMode === "rpc-32602") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: message.id,
            error: {
              code: -32602,
              message: "Invalid params: missing required field 'query'",
              data: { secret: "TOP_SECRET_DATA", stack: "at internal.js:42" },
            },
          }),
        );
        return;
      }
      if (effectiveMode === "rpc-32601") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: message.id,
            error: {
              code: -32601,
              message: "Method not found: deprecated_op",
            },
          }),
        );
        return;
      }
      if (effectiveMode === "rpc-32602-session") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: message.id,
            error: {
              code: -32602,
              message: `Invalid params on ${activeSession}: 'limit' must be integer`,
            },
          }),
        );
        return;
      }
      if (effectiveMode === "rpc-noisy") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: message.id,
            error: {
              code: -32602,
              message: `\u001b]0;osc-bel\u0007\u001b]0;osc-st\u001b\\\u001b[31mLine1\u001b[0m\r\n\u202eLine2\t\u0000\u0085\u2028\ud800${"x".repeat(250)}${"😀".repeat(40)}`,
              data: { leaked: "NEVER_SHOW_THIS" },
            },
          }),
        );
        return;
      }
      if (effectiveMode === "rpc-blank-message") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: message.id,
            error: {
              code: -32603,
              message: " \r\n\t\u0000 ",
            },
          }),
        );
        return;
      }
      if (message.params?.name === "mutate_with_schema" && effectiveMode === "bad-structured") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: message.id,
            result: {
              content: [{ type: "text", text: `wrote:${toolWrites}` }],
              structuredContent: { orderId: `ORD-${toolWrites}` },
            },
          }),
        );
        return;
      }
      if (message.params?.name === "mutate_with_schema" && effectiveMode === "missing-structured") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: message.id,
            result: {
              content: [{ type: "text", text: `wrote:${toolWrites}` }],
            },
          }),
        );
        return;
      }
    }

    if (method === "tools/list" && page2Fail404 && message.params?.cursor) {
      res.writeHead(404, { "content-type": "text/plain" });
      res.end("Session not found");
      return;
    }

    if (message.id === undefined) {
      res.writeHead(202);
      res.end();
      return;
    }

    let result = {};
    if (method === "initialize") {
      result = {
        protocolVersion: "2025-03-26",
        capabilities: { tools: {} },
        serverInfo: { name: "mock-mcp", version: "1.0.0" },
      };
    } else if (method === "tools/list") {
      const schemaTool = {
        name: "mutate_with_schema",
        inputSchema: { type: "object" },
        outputSchema: {
          type: "object",
          properties: { orderId: { type: "number" } },
          required: ["orderId"],
        },
      };
      result =
        page2Fail404 && !message.params?.cursor
          ? { tools: [{ name: "echo", inputSchema: { type: "object" } }], nextCursor: "page-2" }
          : { tools: [{ name: "echo", inputSchema: { type: "object" } }, schemaTool] };
    } else if (method === "tools/call") {
      result = { content: [{ type: "text", text: `ok:${activeSession}:${toolWrites}` }] };
    }

    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }));
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const row = {
    id: "remote-1",
    numericId: "9001",
    enabled: true,
    installed: true,
    url: `http://127.0.0.1:${port}/mcp`,
    transport: "http",
    disabledTools: [],
    tools: [],
    ...extraRow,
  };
  const store = {
    find: (id) => (id === row.id || id === row.numericId ? row : null),
    update: async (_row, fn) => fn(),
  };
  const connector = new ConnectorMcp(store, { headers: async () => ({}) });

  t.after(async () => {
    releaseSlow?.();
    await connector.shutdown();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });

  return {
    url: row.url,
    connector,
    events,
    get toolWrites() {
      return toolWrites;
    },
    releaseSlow() {
      releaseSlow?.();
    },
    resetCounters() {
      events.length = 0;
      toolWrites = 0;
    },
    restart() {
      activeSession = "expired-after-restart";
    },
    setMode(next) {
      mode = next;
    },
    setPage2Fail404(value) {
      page2Fail404 = value;
    },
    setFailList404(value) {
      failList404 = value;
    },
  };
}

test("admin Bot scope changes take effect on the internal HTTP call before contacting MCP", { skip: !dependencies }, async (t) => {
  const fixture = await startStreamableFixture(t);
  const { createSelfHostServer } = await import("../server/index.mjs");
  const dataDir = mkdtempSync(join(tmpdir(), "prokbot-bot-access-"));
  const internalToken = "b".repeat(40);
  const coreUrl = new URL(fixture.url).origin;
  const host = await createSelfHostServer({ dataDir, internalToken, modelAutoSync: false,
    hostUrl: coreUrl, vncUrl: coreUrl, forkVncUrl: coreUrl });
  t.after(async () => { await host.close(); rmSync(dataDir, { recursive: true, force: true }); });
  await host.start(0, "127.0.0.1", 0);
  const token = await host.auth.setup(host.auth.setupKey, "demo-admin-password");
  const origin = `http://127.0.0.1:${host.server.address().port}`;
  const request = (method, path, body) => fetch(origin + path, {
    method, headers: { "content-type": "application/json", ...(path.startsWith("/internal/")
      ? { authorization: `Bearer ${internalToken}` }
      : { cookie: `grokbot_admin=${token}`, "x-grokbot-csrf": "1" }) },
    body: JSON.stringify(body),
  });
  const ok = async (...args) => {
    const res = await request(...args);
    const json = await res.json();
    assert.equal(res.status, 200, JSON.stringify(json));
    return json;
  };
  const apps = "/admin/api/apps", app = `${apps}/demo`;
  const remote = { id: "demo", name: "Demo", url: fixture.url };
  assert.equal((await request("POST", apps, { ...remote, allowedBotIds: "dev" })).status, 400);
  assert.equal((await ok("POST", apps, remote)).allowedBotIds, null);
  await ok("POST", app + "/connect", {});
  const restricted = { allowedBotIds: ["dev", "retired-bot"] };
  await ok("PATCH", app, restricted);
  assert.equal((await request("PUT", app, { ...remote, allowedBotIds: [123] })).status, 400);
  await ok("PUT", "/admin/api/connectors/demo", { ...remote, name: "Renamed" });
  assert.deepEqual((await ok("GET", app)).allowedBotIds, restricted.allowedBotIds);
  const call = agentId => request("POST", "/internal/connectors/call", {
    serverIdentifier: "host-demo", toolName: "echo", args: {}, agentId,
  });
  for (const agentId of [undefined, null, {}, "new-bot"]) assert.equal((await call(agentId)).status, 403);
  assert.equal(fixture.events.length, 0);
  const allowed = await call("dev");
  assert.equal(allowed.status, 200);
  assert.match((await allowed.json()).content[0].text, /^ok:/);
  const events = fixture.events.length;
  await ok("PATCH", "/admin/api/connectors/demo", { allowedBotIds: [] });
  assert.equal((await call("dev")).status, 403);
  assert.equal(fixture.events.length, events);
  for (const ids of ["dev", [null], ["dev", "dev"], ["dev "], ["a".repeat(129)], Array(1025).fill("x")]) {
    const response = await request("PATCH", app, { allowedBotIds: ids });
    assert.equal(response.status, 400);
    assert.match(JSON.stringify(await response.json()), /allowedBotIds/);
  }
  await ok("PUT", app, { ...remote, allowedBotIds: null });
  assert.equal((await call("new-bot")).status, 200);
  assert.equal(fixture.toolWrites, 2);
  await ok("PATCH", app, { enabled: false });
  assert.equal((await call("dev")).status, 403);
  assert.equal(fixture.toolWrites, 2);
});

async function startSseFixture(t) {
  let activeSession = null;
  let sessionSeq = 0;
  const streams = new Map();
  const events = [];

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    if (req.method === "GET" && url.pathname === "/sse") {
      const sid = `SSE${++sessionSeq}`;
      activeSession = sid;
      events.push(`sse-open:${sid}`);
      res.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
        connection: "keep-alive",
      });
      res.write(`event: endpoint\ndata: /messages?sessionId=${sid}\n\n`);
      streams.set(sid, res);
      req.on("close", () => streams.delete(sid));
      return;
    }
    if (req.method === "POST" && url.pathname === "/messages") {
      let raw = "";
      for await (const chunk of req) raw += chunk;
      const sid = url.searchParams.get("sessionId");
      const message = JSON.parse(raw);
      events.push(`${message.method}:${sid}`);
      if (sid !== activeSession) {
        res.writeHead(404, { "content-type": "text/plain" });
        res.end("Session not found");
        return;
      }
      res.writeHead(202);
      res.end();
      if (message.id === undefined) return;
      const stream = streams.get(sid);
      let result = {};
      if (message.method === "initialize") {
        result = {
          protocolVersion: "2024-11-05",
          capabilities: { tools: {} },
          serverInfo: { name: "mock-sse", version: "1.0.0" },
        };
      } else if (message.method === "tools/list") {
        result = { tools: [{ name: "echo", inputSchema: { type: "object" } }] };
      } else if (message.method === "tools/call") {
        result = { content: [{ type: "text", text: `sse-ok:${sid}` }] };
      }
      stream?.write(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: message.id, result })}\n\n`);
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const row = {
    id: "sse-1",
    enabled: true,
    installed: true,
    url: `http://127.0.0.1:${port}/sse`,
    transport: "sse",
    disabledTools: [],
    tools: [],
  };
  const store = {
    find: (id) => (id === row.id ? row : null),
    update: async (_row, fn) => fn(),
  };
  const connector = new ConnectorMcp(store, { headers: async () => ({}) });

  t.after(async () => {
    await connector.shutdown();
    for (const stream of streams.values()) stream.end();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });

  return {
    connector,
    events,
    restart() {
      activeSession = "expired-sse";
    },
    resetCounters() {
      events.length = 0;
    },
  };
}

test("isStaleSessionError matches only explicit transport HTTP 404, never JSON-RPC or non-404", { skip: !dependencies }, () => {
  assert.equal(isStaleSessionError(new StreamableHTTPError(404, "Session not found")), true);
  assert.equal(isStaleSessionError(new SseError(404, "Session not found")), true);
  assert.equal(isStaleSessionError(new Error("Error POSTing to endpoint (HTTP 404): Session not found")), true);
  assert.equal(isStaleSessionError({ status: 404 }), true);
  assert.equal(isStaleSessionError({ response: { status: 404 } }), true);

  for (const error of [
    null,
    undefined,
    "session not found",
    new McpError(404, "resource not found"),
    new McpError(404, "Error POSTing to endpoint (HTTP 404): spoofed"),
    new StreamableHTTPError(500, "Error POSTing to endpoint: internal server error: invalid session"),
    new StreamableHTTPError(500, "Error POSTing to endpoint (HTTP 404): spoofed"),
    new SseError(500, "invalid session"),
    new Error("Error POSTing to endpoint (HTTP 500): Error POSTing to endpoint (HTTP 404):"),
    { message: "session not found" },
    { status: 500, message: "internal server error: invalid session" },
    { code: 404, message: "bare json-rpc code" },
    { status: 502, response: { status: 404 } },
  ]) {
    assert.equal(isStaleSessionError(error), false, String(error?.message ?? error));
  }
});

test("Streamable HTTP connector recovers once on HTTP 404 for call and tools, including numericId and remote-mcp plugin", { skip: !dependencies }, async (t) => {
  for (const extraRow of [{}, { pluginId: "pkg-remote", pluginRuntime: "remote-mcp" }]) {
    const fx = await startStreamableFixture(t, extraRow);
    const discovered = await fx.connector.tools("remote-1");
    assert.equal(discovered.length, 2);
    const first = await fx.connector.call("remote-1", "echo", {});
    assert.equal(first.content[0].text, "ok:S1:1");

    // Restart invalidates S1; calling via numericId alias must still evict row.id
    fx.resetCounters();
    fx.restart();
    const recovered = await fx.connector.call("9001", "echo", {});
    assert.equal(recovered.content[0].text, "ok:S2:1");
    assert.equal(fx.toolWrites, 1);
    assert.equal(fx.events.filter((e) => e === "tools/call:S1").length, 1);
    assert.equal(fx.events.filter((e) => e === "initialize:-").length, 1);
    assert.equal(fx.events.filter((e) => e === "tools/call:S2").length, 1);

    // Another restart before tools() discovery
    fx.resetCounters();
    fx.restart();
    const refreshed = await fx.connector.tools("9001");
    assert.equal(refreshed.length, 2);
    assert.equal(fx.events.filter((e) => e === "tools/list:S2").length, 1);
    assert.equal(fx.events.filter((e) => e === "initialize:-").length, 1);
    assert.equal(fx.events.filter((e) => e === "tools/list:S3").length, 1);
  }
});

test("SSE transport recovers once on HTTP 404 for call and tools", { skip: !dependencies }, async (t) => {
  const fx = await startSseFixture(t);
  assert.equal((await fx.connector.tools("sse-1")).length, 1);
  assert.equal((await fx.connector.call("sse-1", "echo", {})).content[0].text, "sse-ok:SSE1");

  fx.resetCounters();
  fx.restart();
  assert.equal((await fx.connector.call("sse-1", "echo", {})).content[0].text, "sse-ok:SSE2");
  assert.equal(fx.events.filter((e) => e === "tools/call:SSE1").length, 1);
  assert.equal(fx.events.filter((e) => e === "tools/call:SSE2").length, 1);

  fx.resetCounters();
  fx.restart();
  assert.equal((await fx.connector.tools("sse-1")).length, 1);
  assert.equal(fx.events.filter((e) => e === "tools/list:SSE2").length, 1);
  assert.equal(fx.events.filter((e) => e === "tools/list:SSE3").length, 1);
});

test("non-404 and JSON-RPC 404 errors never replay and do not abort concurrent healthy calls", { skip: !dependencies }, async (t) => {
  const fx = await startStreamableFixture(t);
  await fx.connector.tools("remote-1");

  // Keep a concurrent healthy call in flight while another call hits HTTP 500
  const slowPromise = fx.connector.call("remote-1", "echo", { mode: "slow" });
  await new Promise((resolve) => setTimeout(resolve, 40));

  for (const mode of ["500", "500-invalid-session", "jsonrpc-404"]) {
    fx.resetCounters();
    const res = await fx.connector.call("remote-1", "echo", { mode });
    assert.equal(res.isError, true, `mode=${mode}`);
    assert.equal(fx.toolWrites, 1, `mode=${mode} must not replay side-effecting call`);
    assert.equal(fx.events.filter((e) => e === "initialize:-").length, 0);
  }

  // Concurrent healthy call must complete on the original session S1
  fx.releaseSlow();
  const slowRes = await slowPromise;
  assert.equal(slowRes.isError, undefined);
  assert.match(slowRes.content[0].text, /^ok:S1:/);
});

test("concurrent 404 calls recover cleanly and defer closing the evicted client until all siblings settle", { skip: !dependencies }, async (t) => {
  const fx = await startStreamableFixture(t);
  await fx.connector.tools("remote-1");

  const staleClient = await fx.connector.sessions.get("remote-1");
  let staleClosedCount = 0;
  let remainingAtClose = -1;
  const originalClose = staleClient.close.bind(staleClient);
  staleClient.close = async () => {
    staleClosedCount++;
    remainingAtClose = fx.connector.inFlight.get(staleClient) ?? 0;
    return originalClose();
  };

  fx.resetCounters();
  fx.restart();
  const [r1, r2] = await Promise.all([
    fx.connector.call("remote-1", "echo", {}),
    fx.connector.call("remote-1", "echo", {}),
  ]);
  assert.equal(r1.isError, undefined);
  assert.equal(r2.isError, undefined);
  assert.equal(staleClosedCount, 1);
  assert.equal(remainingAtClose, 0);
  assert.equal(fx.connector.sessions.has("remote-1"), true);
  assert.notEqual(await fx.connector.sessions.get("remote-1"), staleClient);
});

test("persistent 404 stops after one retry for call and tools, and tools never replays mid-pagination", { skip: !dependencies }, async (t) => {
  const fx = await startStreamableFixture(t);
  await fx.connector.tools("remote-1");

  fx.resetCounters();
  fx.setMode("always-404");
  const failed = await fx.connector.call("remote-1", "echo", {});
  assert.equal(failed.isError, true);
  assert.equal(fx.events.filter((e) => e.startsWith("tools/call:")).length, 2);
  assert.equal(fx.events.filter((e) => e === "initialize:-").length, 1);
  assert.equal(fx.connector.sessions.has("remote-1"), false);

  fx.setMode("ok");
  fx.resetCounters();
  fx.setFailList404(true);
  await assert.rejects(() => fx.connector.tools("remote-1"));
  assert.equal(fx.events.filter((e) => e.startsWith("tools/list:")).length, 2);
  assert.equal(fx.connector.sessions.has("remote-1"), false);

  fx.setFailList404(false);
  fx.resetCounters();
  fx.setPage2Fail404(true);
  await assert.rejects(() => fx.connector.tools("remote-1"));
  assert.equal(fx.events.filter((e) => e.startsWith("tools/list:")).length, 2);
  assert.equal(fx.connector.sessions.has("remote-1"), false);
});

test("close(id, expectedClient) preserves a newer session and builtin / node-stdio plugin call never replays on 404", { skip: !dependencies }, async () => {
  let pluginOpens = 0;
  let pluginCalls = 0;
  let pluginToolsCalls = 0;
  let builtinCalls = 0;

  const pluginRow = {
    id: "plugin-1",
    enabled: true,
    installed: true,
    url: "http://app.invalid/plugin-1",
    pluginId: "plugin-1",
    pluginRuntime: "node-stdio",
    disabledTools: [],
    tools: [{ name: "run", inputSchema: { type: "object" } }],
  };
  const builtinRow = {
    id: "app-builder",
    enabled: true,
    installed: true,
    url: "http://app.invalid/builder",
    builtin: true,
    disabledTools: [],
    tools: [{ name: "submit", inputSchema: { type: "object" } }],
  };
  const store = {
    find: (id) => (id === pluginRow.id ? pluginRow : id === builtinRow.id ? builtinRow : null),
    update: async (_row, fn) => fn(),
  };
  const connector = new ConnectorMcp(store, { headers: async () => ({}) });
  connector.pluginClient = async () => ({
    id: ++pluginOpens,
    listTools: async () => {
      pluginToolsCalls++;
      if (pluginToolsCalls === 1) throw Object.assign(new Error("gone"), { status: 404 });
      return { tools: [{ name: "run", inputSchema: { type: "object" } }] };
    },
    callTool: async () => {
      pluginCalls++;
      throw Object.assign(new Error("not found"), { status: 404 });
    },
    close: async () => {},
  });
  connector.builtinClient = () => ({
    listTools: async () => ({ tools: builtinRow.tools }),
    callTool: async () => {
      builtinCalls++;
      throw Object.assign(new Error("Unknown application tool"), { status: 404 });
    },
    close: async () => {},
  });

  // node-stdio plugin tools() keeps existing 404 discovery recovery
  const tools = await connector.tools("plugin-1");
  assert.equal(tools.length, 1);
  assert.equal(pluginOpens, 2);

  // close(id, staleClient) preserves current session
  const current = await connector.client(pluginRow);
  await connector.close("plugin-1", { close: async () => { throw new Error("wrong client"); } });
  assert.equal(await connector.client(pluginRow), current);

  // Neither node-stdio plugin nor builtin call() replays on status 404
  assert.equal((await connector.call("plugin-1", "run", {})).isError, true);
  assert.equal(pluginCalls, 1);
  assert.equal((await connector.call("app-builder", "submit", {})).isError, true);
  assert.equal(builtinCalls, 1);

  await connector.shutdown();
});

test("remote MCP McpError keeps conservative warning, appends bounded single-line summary, and never leaks data", { skip: !dependencies }, async (t) => {
  const fx = await startStreamableFixture(t);
  await fx.connector.tools("remote-1");

  fx.resetCounters();
  const invalidParams = await fx.connector.call("remote-1", "echo", { mode: "rpc-32602" });
  assert.equal(invalidParams.isError, true);
  assert.equal(fx.toolWrites, 1);
  assert.equal(fx.events.filter((e) => e === "initialize:-").length, 0);
  const [warning32602, detail32602, ...extra32602] = invalidParams.content[0].text.split("\n");
  assert.equal(warning32602, GENERIC_CALL_ERROR);
  assert.equal(detail32602, "远端返回：MCP error -32602: Invalid params: missing required field 'query'");
  assert.equal(extra32602.length, 0);
  assert.doesNotMatch(invalidParams.content[0].text, /TOP_SECRET_DATA|internal\.js/);

  fx.resetCounters();
  const methodNotFound = await fx.connector.call("remote-1", "echo", { mode: "rpc-32601" });
  assert.equal(methodNotFound.isError, true);
  assert.equal(
    methodNotFound.content[0].text,
    `${GENERIC_CALL_ERROR}\n远端返回：MCP error -32601: Method not found: deprecated_op`,
  );

  // Post-execution SDK outputSchema validation errors (-32602 / -32600) must keep the conservative warning
  fx.resetCounters();
  const badStructured = await fx.connector.call("remote-1", "mutate_with_schema", {
    mode: "bad-structured",
  });
  assert.equal(fx.toolWrites, 1);
  assert.equal(badStructured.isError, true);
  assert.ok(badStructured.content[0].text.startsWith(`${GENERIC_CALL_ERROR}\n远端返回：MCP error -32602:`));

  fx.resetCounters();
  const missingStructured = await fx.connector.call("remote-1", "mutate_with_schema", {
    mode: "missing-structured",
  });
  assert.equal(fx.toolWrites, 1);
  assert.equal(missingStructured.isError, true);
  assert.ok(missingStructured.content[0].text.startsWith(`${GENERIC_CALL_ERROR}\n远端返回：MCP error -32600:`));

  // Control characters, ANSI/OSC escapes, BiDi controls, lone surrogates, newlines and excessive length are sanitized and bounded to <= 300 chars
  const noisy = await fx.connector.call("remote-1", "echo", { mode: "rpc-noisy" });
  assert.equal(noisy.isError, true);
  const [noisyWarning, noisyLine, ...noisyExtra] = noisy.content[0].text.split("\n");
  assert.equal(noisyWarning, GENERIC_CALL_ERROR);
  assert.equal(noisyExtra.length, 0);
  assert.ok(noisyLine.startsWith("远端返回："));
  const noisyDetail = noisyLine.slice("远端返回：".length);
  assert.ok(noisyDetail.startsWith("MCP error -32602: Line1 Line2 "));
  assert.ok(noisyDetail.length <= 300, `detail length ${noisyDetail.length} exceeds 300`);
  assert.ok(noisyDetail.endsWith("…"));
  assert.doesNotMatch(
    noisyDetail,
    /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/,
  );
  assert.doesNotMatch(noisyDetail, /\[31m|osc-bel|osc-st|NEVER_SHOW_THIS/);
  assert.equal(noisyDetail.isWellFormed(), true);

  // Blank remote error message keeps only the code without trailing colon
  const blankMsg = await fx.connector.call("remote-1", "echo", { mode: "rpc-blank-message" });
  assert.equal(blankMsg.isError, true);
  assert.equal(blankMsg.content[0].text, `${GENERIC_CALL_ERROR}\n远端返回：MCP error -32603`);

  // remote-mcp plugin rows also append the sanitized McpError summary
  const pluginFx = await startStreamableFixture(t, {
    id: "pkg-remote",
    pluginId: "pkg-remote",
    pluginRuntime: "remote-mcp",
  });
  await pluginFx.connector.tools("pkg-remote");
  const pluginRpcErr = await pluginFx.connector.call("pkg-remote", "echo", { mode: "rpc-32602" });
  assert.equal(pluginRpcErr.isError, true);
  assert.equal(
    pluginRpcErr.content[0].text,
    `${GENERIC_CALL_ERROR}\n远端返回：MCP error -32602: Invalid params: missing required field 'query'`,
  );
});

test("HTTP 404 reconnect preserves retryError summary and falls back cleanly if reconnect itself fails", { skip: !dependencies }, async (t) => {
  const fx = await startStreamableFixture(t);
  await fx.connector.tools("remote-1");

  fx.resetCounters();
  fx.restart();
  const result = await fx.connector.call("remote-1", "echo", { mode: "rpc-32602-session" });
  assert.equal(result.isError, true);
  assert.equal(fx.events.filter((e) => e === "tools/call:S1").length, 1);
  assert.equal(fx.events.filter((e) => e === "initialize:-").length, 1);
  assert.equal(fx.events.filter((e) => e === "tools/call:S2").length, 1);
  assert.equal(fx.connector.sessions.has("remote-1"), true);
  assert.equal(
    result.content[0].text,
    `${GENERIC_CALL_ERROR}\n远端返回：MCP error -32602: Invalid params on S2: 'limit' must be integer`,
  );

  // If reconnecting itself fails after HTTP 404, the non-McpError reconnect failure stays on the generic warning
  const reconnectFailRow = {
    id: "remote-reconnect-fail",
    enabled: true,
    installed: true,
    url: "http://127.0.0.1:9/mcp",
    transport: "http",
    disabledTools: [],
    tools: [{ name: "echo", inputSchema: { type: "object" } }],
  };
  const reconnectFailConnector = new ConnectorMcp(
    {
      find: (id) => (id === reconnectFailRow.id ? reconnectFailRow : null),
      update: async (_row, fn) => fn(),
    },
    { headers: async () => ({}) },
  );
  t.after(() => reconnectFailConnector.shutdown());
  let clientAttempts = 0;
  reconnectFailConnector.client = async () => {
    clientAttempts++;
    if (clientAttempts === 1) {
      return {
        callTool: async () => {
          throw new StreamableHTTPError(404, "Session not found");
        },
        close: async () => {},
      };
    }
    throw new Error("MCP 连接失败，请检查服务地址、传输类型和授权");
  };
  const reconnectFailed = await reconnectFailConnector.call(reconnectFailRow.id, "echo", {});
  assert.equal(clientAttempts, 2);
  assert.equal(reconnectFailed.isError, true);
  assert.equal(reconnectFailed.content[0].text, GENERIC_CALL_ERROR);
});

test("SDK timeout/connection-closed McpError keeps conservative warning, while transport/HTTP/non-builtin errors return only generic text", { skip: !dependencies }, async (t) => {
  const fx = await startStreamableFixture(t);
  await fx.connector.tools("remote-1");

  const http500 = await fx.connector.call("remote-1", "echo", { mode: "500" });
  assert.equal(http500.isError, true);
  assert.equal(http500.content[0].text, GENERIC_CALL_ERROR);

  fx.setMode("always-404");
  const persistent404 = await fx.connector.call("remote-1", "echo", {});
  assert.equal(persistent404.isError, true);
  assert.equal(persistent404.content[0].text, GENERIC_CALL_ERROR);

  const row = {
    id: "remote-local-err",
    enabled: true,
    installed: true,
    url: "http://127.0.0.1:9/mcp",
    transport: "http",
    disabledTools: [],
    tools: [{ name: "echo", inputSchema: { type: "object" } }],
  };
  const store = {
    find: (id) => (id === row.id ? row : null),
    update: async (_row, fn) => fn(),
  };
  const connector = new ConnectorMcp(store, { headers: async () => ({}) });
  t.after(() => connector.shutdown());

  // SDK-generated timeout and connection-closed McpErrors keep the conservative warning and append the sanitized message without data
  for (const [thrown, expectedSummary] of [
    [
      new McpError(ErrorCode.RequestTimeout, "Request timed out", { timeout: 60000 }),
      "MCP error -32001: Request timed out",
    ],
    [
      new McpError(ErrorCode.ConnectionClosed, "Connection closed", { reason: "EOF" }),
      "MCP error -32000: Connection closed",
    ],
  ]) {
    connector.sessions.set(
      row.id,
      Promise.resolve({
        callTool: async () => {
          throw thrown;
        },
        close: async () => {},
      }),
    );
    const res = await connector.call(row.id, "echo", {});
    assert.equal(res.isError, true);
    assert.equal(res.content[0].text, `${GENERIC_CALL_ERROR}\n远端返回：${expectedSummary}`);
    assert.doesNotMatch(res.content[0].text, /60000|EOF/);
  }

  for (const thrown of [
    new McpError(1.5, "non-integer code"),
    new McpError(Number.NaN, "NaN code"),
    new HttpError(403, "连接器配置或授权已改变"),
    new Error("connect ECONNREFUSED 127.0.0.1:9"),
  ]) {
    connector.sessions.set(
      row.id,
      Promise.resolve({
        callTool: async () => {
          throw thrown;
        },
        close: async () => {},
      }),
    );
    const res = await connector.call(row.id, "echo", {});
    assert.equal(res.isError, true);
    assert.equal(res.content[0].text, GENERIC_CALL_ERROR);
  }

  // node-stdio plugins never surface McpError details
  const stdioRow = {
    id: "stdio-plugin",
    enabled: true,
    installed: true,
    url: "http://app.invalid/stdio-plugin",
    pluginId: "stdio-plugin",
    pluginRuntime: "node-stdio",
    disabledTools: [],
    tools: [{ name: "run", inputSchema: { type: "object" } }],
  };
  const stdioConnector = new ConnectorMcp(
    { find: (id) => (id === stdioRow.id ? stdioRow : null), update: async (_row, fn) => fn() },
    { headers: async () => ({}) },
  );
  t.after(() => stdioConnector.shutdown());
  stdioConnector.sessions.set(
    stdioRow.id,
    Promise.resolve({
      callTool: async () => {
        throw new McpError(-32602, "stdio internal detail");
      },
      close: async () => {},
    }),
  );
  const stdioRes = await stdioConnector.call(stdioRow.id, "run", {});
  assert.equal(stdioRes.isError, true);
  assert.equal(stdioRes.content[0].text, GENERIC_CALL_ERROR);
});

test("built-in app-builder surfaces controlled 4xx HttpError messages while falling back on 5xx and non-HttpError", { skip: !dependencies }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "prokbot-mcp-err-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const hostCall = async (method, args) => {
    if (method === "localApplicationRpc" && args?.action === "read") {
      throw new HttpError(400, "Use an application JSON file in /workspace");
    }
    throw new HttpError(409, "Execution computer is unavailable");
  };
  const connectors = await new Connectors(dir).load();
  const skills = await new Skills(dir).load();
  const plugins = await new Plugins(dir, { connectors, skills, hostCall }).load();
  await new Applications({ connectors, plugins, hostCall }).load();
  t.after(() => connectors.mcp.shutdown());

  const invalidVersionPkg = {
    schemaVersion: 1,
    kind: "grokbot-app",
    id: "demo-invalid-ver",
    version: "not-semver",
    name: "Demo",
    description: "Demo app",
    runtime: { kind: "skills-only" },
    skills: [{ id: "hello", path: "SKILL.md" }],
    files: [{ path: "SKILL.md", encoding: "utf8", content: "# Hello" }],
  };

  // validate_application 400 (schema validation)
  const badPkg = await connectors.mcp.call(BUILDER_ID, "validate_application", {
    package: invalidVersionPkg,
  });
  assert.equal(badPkg.isError, true);
  assert.notEqual(badPkg.content[0].text, GENERIC_CALL_ERROR);
  assert.doesNotMatch(badPkg.content[0].text, /远程操作可能已经执行/);
  assert.match(badPkg.content[0].text, /version/i);

  // validate_application 400 (path check via hostCall)
  const badPath = await connectors.mcp.call(BUILDER_ID, "validate_application", {
    path: "/etc/passwd",
  });
  assert.equal(badPath.isError, true);
  assert.equal(badPath.content[0].text, "Use an application JSON file in /workspace");

  // submit_application 409 (duplicate application ID)
  const validPkg = { ...invalidVersionPkg, id: "demo-valid-app", version: "1.0.0" };
  const created = await connectors.mcp.call(BUILDER_ID, "submit_application", {
    package: validPkg,
  });
  assert.equal(created.isError, undefined);

  const duplicate = await connectors.mcp.call(BUILDER_ID, "submit_application", {
    package: validPkg,
  });
  assert.equal(duplicate.isError, true);
  assert.equal(
    duplicate.content[0].text,
    "This application already exists; import updates in Host administration",
  );

  // Controlled fallback for 5xx HttpError, blank 4xx HttpError, and post-write failures (even if 4xx HttpError)
  const origUpdate = plugins.update.bind(plugins);
  plugins.update = async () => {
    throw new Error("EACCES: /data/plugins.json");
  };
  const partialFailure = await connectors.mcp.call(BUILDER_ID, "submit_application", {
    package: { ...validPkg, id: "demo-partial-fail" },
  });
  assert.equal(partialFailure.isError, true);
  assert.equal(partialFailure.content[0].text, GENERIC_CALL_ERROR);

  // Even a 4xx HttpError during post-publish update (e.g. concurrent removal) must fall back to generic text
  plugins.update = async () => {
    await plugins.remove("demo-update-404");
    throw new HttpError(404, "Plugin not found");
  };
  const postPublish404 = await connectors.mcp.call(BUILDER_ID, "submit_application", {
    package: { ...validPkg, id: "demo-update-404" },
  });
  plugins.update = origUpdate;
  assert.equal(postPublish404.isError, true);
  assert.equal(postPublish404.content[0].text, GENERIC_CALL_ERROR);

  // Packages whose skills or connector would fail after publish() stores them are rejected before anything is written
  for (const [label, pkg, message] of [
    ["blank SKILL.md", { ...validPkg, id: "demo-blank-skill", files: [{ path: "SKILL.md", encoding: "utf8", content: "   \n" }] }, "SKILL.md is required"],
    ["newline name", { ...validPkg, id: "demo-newline-name", name: "Line1\nLine2" }, "名称格式无效"],
  ]) {
    for (const tool of ["validate_application", "submit_application"]) {
      const res = await connectors.mcp.call(BUILDER_ID, tool, { package: pkg });
      assert.equal(res.isError, true, `${label} ${tool}`);
      assert.equal(res.content[0].text, message, `${label} ${tool}`);
    }
    // Host administration imports publish directly
    await assert.rejects(plugins.publish(pkg), (error) => error instanceof HttpError && error.status === 400 && error.message === message);
    assert.equal(plugins.store.value.plugins.some((item) => item.id === pkg.id), false, label);
    assert.equal(connectors.store.data.connectors.some((row) => row.id === pkg.id), false, label);
  }
  const another = await connectors.mcp.call(BUILDER_ID, "submit_application", {
    package: { ...validPkg, id: "demo-after-rejected" },
  });
  assert.equal(another.isError, undefined);

  // A 4xx HttpError inside publish() after the package is stored still falls back to the conservative warning
  const origSync = plugins.sync.bind(plugins);
  plugins.sync = async () => {
    throw new HttpError(409, "Skill belongs to another source");
  };
  const publishLate409 = await connectors.mcp.call(BUILDER_ID, "submit_application", {
    package: { ...validPkg, id: "demo-sync-409" },
  });
  plugins.sync = origSync;
  assert.equal(publishLate409.isError, true);
  assert.equal(publishLate409.content[0].text, GENERIC_CALL_ERROR);
  assert.equal(plugins.store.value.plugins.some((item) => item.id === "demo-sync-409"), true);

  for (const thrown of [
    new HttpError(500, "internal storage failure"),
    new HttpError(400, "   "),
    Object.assign(new Error("bare status"), { status: 400 }),
    new Error("unexpected stack detail"),
  ]) {
    const builtinRow = connectors.store.find(BUILDER_ID);
    await connectors.mcp.close(BUILDER_ID);
    connectors.mcp.sessions.set(
      builtinRow.id,
      Promise.resolve({
        callTool: async () => {
          throw thrown;
        },
        close: async () => {},
      }),
    );
    const res = await connectors.mcp.call(BUILDER_ID, "validate_application", {});
    assert.equal(res.isError, true);
    assert.equal(res.content[0].text, GENERIC_CALL_ERROR);
  }
});

test("Connectors projects .cursor-plugin without ID collision, MCP leakage, or unguarded MCP actions", { skip: !dependencies }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "grokbot-connectors-cursor-plugin-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cursorPlugins = await new CursorPlugins(dir, { hostDataDir: join(dir, "host-data") }).load();
  const connectors = await new Connectors(dir, { cursorPlugins }).load();
  t.after(async () => { await connectors.close(); await cursorPlugins.close(); });

  await connectors.store.save({
    id: "demo-kit", name: "Demo Connector", description: "Same string ID connector",
    url: "https://mcp.example.invalid/demo", transport: "streamable-http", auth: { type: "none" }, enabled: true,
  });
  await connectors.authorize("demo-kit", {}, "http://127.0.0.1:8000", { kind: "admin" });
  await cursorPlugins.publish({
    files: [
      { path: ".cursor-plugin/plugin.json", encoding: "utf8", content: JSON.stringify({ name: "demo-kit", displayName: "Demo Cursor Plugin", version: "1.0.0", description: "Zero-connector plugin" }) },
      { path: "skills/visible-skill/SKILL.md", encoding: "utf8", content: "---\nname: visible-skill\ndescription: Public skill.\n---\n\n# Visible\n" },
      { path: "skills/a-hidden-skill/SKILL.md", encoding: "utf8", content: "---\nname: a-hidden-skill\ndescription: Hidden skill.\ndisable-model-invocation: true\n---\n\n# Hidden\n" },
      { path: "agents/helper-agent.md", encoding: "utf8", content: "---\nname: helper-agent\ndescription: Helper subagent.\nreadonly: true\n---\n\n# Helper\n" },
    ],
  });

  const connId = numericId("demo-kit"), cursorId = cursorPluginNumericId("demo-kit");
  assert.notEqual(connId, cursorId);
  const catalog = connectors.catalog();
  const cursorEntry = catalog.find((c) => c.id === cursorId);
  assert.equal(catalog.find((c) => c.id === connId)?.connectors.length, 1);
  assert.deepEqual(cursorEntry?.connectors, []);
  assert.deepEqual(cursorEntry?.fields, []);
  assert.deepEqual(cursorEntry?.skills.map((s) => s.name), ["visible-skill", "a-hidden-skill"]);
  assert.ok(connectors.effective().some((e) => e.pluginId === connId && e.isEnabled));
  assert.ok(connectors.effective().some((e) => e.pluginId === cursorId && e.isEnabled));

  // Zero leakage into MCP state, runtime, instructions, bot-access, list-tools, call
  assert.deepEqual(connectors.state().servers.map((s) => s.id), [connId]);
  assert.deepEqual(Object.keys(connectors.runtime().config.mcpServers), ["host-demo-kit"]);
  assert.deepEqual(connectors.runtime().display.servers.map((s) => s.id), [connId]);
  assert.deepEqual(Object.keys(await connectors.internal("instructions")), ["host-demo-kit"]);
  assert.equal((await connectors.internal("bot-access", { agentId: "bot-1" })).plugins.includes(cursorId), false);
  await assert.rejects(connectors.internal("list-tools", { identifiers: [cursorId] }), (e) => e instanceof HttpError && e.status === 404);
  await assert.rejects(connectors.internal("call", { serverIdentifier: cursorId, toolName: "ping", args: {} }), (e) => e instanceof HttpError && e.status === 404);

  // Reversible client toggle updates installed only, leaves admin enabled and same-ID connector untouched
  assert.equal((await connectors.original("uninstallMcpPlugin", { pluginId: cursorId })).removed, true);
  assert.equal(cursorPlugins.get("demo-kit").enabled, true);
  assert.equal(cursorPlugins.get("demo-kit").installed, false);
  assert.equal(connectors.store.find("demo-kit").installed, true);
  assert.equal(connectors.catalog().some((c) => c.id === cursorId), true);
  assert.equal(connectors.effective().some((e) => e.pluginId === cursorId), false);
  assert.equal(connectors.effective().some((e) => e.pluginId === connId), true);
  await connectors.original("updateMcpPluginInstall", { pluginId: "cursor-plugin:demo-kit", values: {} });
  assert.equal(cursorPlugins.get("demo-kit").enabled, true);
  assert.equal(cursorPlugins.get("demo-kit").installed, true);

  let mcpTouched = false;
  connectors.mcp.tools = async () => { mcpTouched = true; return []; };
  for (const [method, args] of [
    ["authenticateMcpServer", { serverId: cursorId }], ["listMcpServerTools", { serverId: cursorId }],
    ["toggleMcpToolDisabled", { serverId: cursorId, toolName: "x" }], ["setMcpCustomInstructions", { serverId: cursorId, instructions: "hi" }],
    ["removeMcpServer", { serverId: cursorId }], ["removeMcpAccount", { serverId: cursorId }], ["renameMcpAccount", { serverId: cursorId, newAccountKey: "alt" }],
  ]) {
    await assert.rejects(connectors.original(method, args), (e) => e instanceof HttpError && e.status === 400);
  }
  assert.equal(mcpTouched, false);

  // Admin disable removes package from catalog/effective and rejects client mutations with 404
  await cursorPlugins.update("demo-kit", { enabled: false });
  assert.equal(connectors.catalog().some((c) => c.id === cursorId), false);
  assert.equal(connectors.effective().some((e) => e.pluginId === cursorId), false);
  await assert.rejects(connectors.original("installMcpEntry", { entryId: cursorId, values: {} }), (e) => e instanceof HttpError && e.status === 404);
  await assert.rejects(connectors.original("uninstallMcpPlugin", { pluginId: cursorId }), (e) => e instanceof HttpError && e.status === 404);
  assert.equal(cursorPlugins.get("demo-kit").enabled, false);
});
