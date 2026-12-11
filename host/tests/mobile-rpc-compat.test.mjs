import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  mobileCanvasCompatMethods,
  mobileCompatRpc,
  mobileCompatRpcMethods,
  mobileMcpPermissionCompatMethods,
} from "../server/mobile-rpc-compat.mjs";
import { mobileConnectorMethods, mobileRpc } from "../server/connectors-mobile.mjs";
import { cursorPluginNumericId, numericId } from "../server/connectors-store.mjs";
import { HttpError } from "../server/security.mjs";

const hasServerDeps = existsSync(
  new URL("../server/node_modules/@modelcontextprotocol/sdk/package.json", import.meta.url),
);

test("mobile-rpc-compat handles all 8 Canvas RPCs and both MCP tool permission RPCs outside connectors", () => {
  for (const method of mobileCompatRpcMethods) {
    assert.equal(
      mobileConnectorMethods.has(method),
      false,
      `${method} should stay separate from connectors-mobile.mjs`,
    );
  }

  assert.equal(mobileCanvasCompatMethods.size, 8);
  assert.equal(mobileMcpPermissionCompatMethods.size, 2);

  assert.deepEqual(mobileCompatRpc("ListUserCanvases"), {
    status: 200,
    body: { canvases: [], nextPageToken: "" },
  });

  for (const method of ["GetCanvasMetadata", "GetCanvasPayload"]) {
    const res = mobileCompatRpc(method);
    assert.equal(res.status, 404);
    assert.equal(res.body.code, "not_found");
    assert.equal(typeof res.body.message, "string");
  }

  for (const method of [
    "SetCanvasVisibility",
    "SetPageAddress",
    "GetCanvasShareAccess",
    "UpdateCanvasShareAccess",
    "RefreshCanvasSources",
  ]) {
    const res = mobileCompatRpc(method);
    assert.equal(res.status, 501);
    assert.equal(res.body.code, "unimplemented");
    assert.equal(typeof res.body.message, "string");
  }

  assert.deepEqual(mobileCompatRpc("GetGrokBotMcpToolPermissions"), {
    status: 200,
    body: { servers: [] },
  });
  const setMcpRes = mobileCompatRpc("SetGrokBotMcpToolPermissions");
  assert.equal(setMcpRes.status, 501);
  assert.equal(setMcpRes.body.code, "unimplemented");
  assert.equal(typeof setMcpRes.body.message, "string");

  assert.throws(
    () => mobileCompatRpc("UnknownMethod"),
    (err) => err?.status === 404,
  );

  // If a method is registered in mobileCompatRpcMethods without a handler branch,
  // fail loudly instead of silently returning 501.
  mobileCompatRpcMethods.add("__TestUnhandledMethod");
  try {
    assert.throws(
      () => mobileCompatRpc("__TestUnhandledMethod"),
      /Unhandled mobile compat RPC method: __TestUnhandledMethod/,
    );
  } finally {
    mobileCompatRpcMethods.delete("__TestUnhandledMethod");
  }
});

test("mobileRpc projects .cursor-plugin without leaking into MCP server RPCs and supports reversible toggle", { skip: !hasServerDeps }, async (t) => {
  const { Connectors } = await import("../server/connectors.mjs");
  const { CursorPlugins } = await import("../server/cursor-plugins.mjs");
  const root = await mkdtemp(join(tmpdir(), "grokbot-mobile-cursor-plugin-"));
  const hostDataDir = join(root, "host-data");
  t.after(() => rm(root, { recursive: true, force: true }));
  const cursorPlugins = await new CursorPlugins(root, { hostDataDir }).load();
  const connectors = await new Connectors(root, { cursorPlugins }).load();
  t.after(async () => { await connectors.close(); await cursorPlugins.close(); });

  await connectors.store.save({
    id: "shared-id", name: "Shared Connector", description: "Same string ID connector",
    url: "https://mcp.example.invalid/shared", transport: "streamable-http", auth: { type: "none" }, enabled: true,
  });
  await connectors.authorize("shared-id", {}, "http://127.0.0.1:8000", { kind: "admin" });
  await cursorPlugins.publish({
    files: [
      { path: ".cursor-plugin/plugin.json", encoding: "utf8", content: JSON.stringify({ name: "shared-id", displayName: "Shared Cursor Plugin", version: "2.0.0", description: "Zero-connector plugin" }) },
      { path: "skills/main-entry/SKILL.md", encoding: "utf8", content: "---\nname: main-entry\ndescription: Visible skill.\n---\n\n# Entry\n" },
      { path: "skills/a-hidden/SKILL.md", encoding: "utf8", content: "---\nname: a-hidden\ndescription: Hidden skill.\ndisable-model-invocation: true\n---\n\n# Hidden\n" },
      { path: "agents/reviewer.md", encoding: "utf8", content: "---\nname: reviewer\ndescription: Readonly reviewer.\nreadonly: true\n---\n\n# Reviewer\n" },
    ],
  });

  const connId = numericId("shared-id"), pluginId = cursorPluginNumericId("shared-id");
  const rpc = (method, args = {}) => mobileRpc(connectors, method, args, "http://127.0.0.1:8000");
  const list = await rpc("ListMarketplacePlugins");
  assert.equal(list.plugins.some((p) => p.id === connId), true);
  const p = list.plugins.find((entry) => entry.id === pluginId);
  assert.equal(p?.fullRef, "cursor-plugin:shared-id");
  assert.deepEqual(p?.curatedCategoryKeys, ["Host"]);
  assert.deepEqual(p?.mcpServers, []);
  assert.deepEqual(p?.variables, { type: "object", properties: {}, required: [] });
  assert.deepEqual(p?.skills.map((s) => s.name), ["main-entry", "a-hidden"]);
  assert.deepEqual(p?.subagents, []);
  assert.equal((await rpc("GetPluginDetails", { pluginId })).plugin.displayName, "Shared Cursor Plugin");
  assert.ok((await rpc("GetEffectiveUserPlugins")).plugins.some((e) => e.plugin.id === connId && e.isEnabled));
  assert.ok((await rpc("GetEffectiveUserPlugins")).plugins.some((e) => e.plugin.id === pluginId && e.isEnabled));

  // Zero leakage into MCP server RPCs (400 for cursor-plugin ID, 404 for unknown)
  assert.deepEqual((await rpc("GetAvailableMcpServers")).servers.map((s) => s.pluginId), [connId]);
  await assert.rejects(rpc("CheckHttpMcpStatus", { serverIds: [pluginId] }), (e) => e instanceof HttpError && e.status === 400);
  await assert.rejects(rpc("CheckHttpMcpStatus", { serverIds: ["999999999"] }), (e) => e instanceof HttpError && e.status === 404);
  await assert.rejects(rpc("DeleteMcpOAuthAccount", { serverId: pluginId }), (e) => e instanceof HttpError && e.status === 400);
  await assert.rejects(rpc("ListSandMcpTools", { serverIdentifiers: [pluginId] }), (e) => e instanceof HttpError && e.status === 400);
  await assert.rejects(rpc("ListSandMcpTools", { serverIdentifiers: "not-an-array" }), (e) => e instanceof HttpError && e.status === 400);
  const validated = await rpc("ValidateMcpOAuthTokens", { targets: [{ serverUrl: "https://mcp.example.invalid/shared" }, { serverUrl: "cursor-plugin:shared-id" }] });
  assert.deepEqual(validated.results.map((r) => r.hasValidToken), [true, false]);

  // Reversible UninstallUserPlugin -> InstallUserPlugin / UpdateUserPlugin toggles installed only
  await rpc("UninstallUserPlugin", { pluginId });
  assert.equal(cursorPlugins.get("shared-id").enabled, true);
  assert.equal(cursorPlugins.get("shared-id").installed, false);
  assert.equal(connectors.store.find("shared-id").installed, true);
  assert.equal((await rpc("ListMarketplacePlugins")).plugins.some((e) => e.id === pluginId), true);
  assert.equal((await rpc("GetEffectiveUserPlugins")).plugins.some((e) => e.plugin.id === pluginId), false);
  await rpc("InstallUserPlugin", { pluginId, variables: {} });
  assert.equal(cursorPlugins.get("shared-id").installed, true);
  await rpc("UpdateUserPlugin", { pluginId, variables: {} });
  assert.equal(cursorPlugins.get("shared-id").installed, true);

  // Admin disable hides from mobile catalog, details (404), effective, and blocks client install/uninstall (404)
  await cursorPlugins.update("shared-id", { enabled: false });
  assert.equal((await rpc("ListMarketplacePlugins")).plugins.some((e) => e.id === pluginId), false);
  assert.equal((await rpc("GetEffectiveUserPlugins")).plugins.some((e) => e.plugin.id === pluginId), false);
  await assert.rejects(rpc("GetPluginDetails", { pluginId }), (e) => e instanceof HttpError && e.status === 404);
  await assert.rejects(rpc("InstallUserPlugin", { pluginId, variables: {} }), (e) => e instanceof HttpError && e.status === 404);
  await assert.rejects(rpc("UninstallUserPlugin", { pluginId }), (e) => e instanceof HttpError && e.status === 404);
  assert.equal(cursorPlugins.get("shared-id").enabled, false);
});
