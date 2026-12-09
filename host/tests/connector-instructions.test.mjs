import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import http from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import test from "node:test";
import { applicationsAdmin } from "../server/applications-api.mjs";
import { Applications, BUILDER_ID } from "../server/applications.mjs";
import { ConnectorStore } from "../server/connectors-store.mjs";
import { Plugins } from "../server/plugins.mjs";
import { Skills } from "../server/skills.mjs";

const dependencies = existsSync(
  new URL("../server/node_modules/@modelcontextprotocol/sdk/package.json", import.meta.url),
);
const fullServerDeps =
  dependencies &&
  existsSync(new URL("../server/node_modules/ws/package.json", import.meta.url));
const { Connectors } = dependencies ? await import("../server/connectors.mjs") : {};

const remote = { id: "demo", name: "Demo", url: "https://mcp.example.test/" };
const invalid = { status: 400, message: "指令长度无效" };

async function tempDir(t) {
  const dir = await mkdtemp(join(tmpdir(), "prokbot-connector-instructions-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test("connector saves default, preserve, replace, clear and validate customInstructions", async (t) => {
  const dir = await tempDir(t);
  const store = await new ConnectorStore(dir).load();
  const value = " \n" + "🙂".repeat(7999);
  assert.equal(value.length, 16000);

  assert.equal((await store.save(remote)).customInstructions, "");
  assert.equal((await store.save({ ...remote, customInstructions: value }, remote.id)).customInstructions, value);
  // Existing Admin UI omits customInstructions on PUT and must preserve the saved value.
  assert.equal((await store.save({ ...remote, name: "Renamed" }, remote.id)).customInstructions, value);

  const reloaded = await new ConnectorStore(dir).load();
  assert.equal(reloaded.public(reloaded.find(remote.id)).customInstructions, value);
  await reloaded.save({ ...remote, id: "other" });
  const otherRow = reloaded.find("other");

  const revBefore = reloaded.data.revision;
  for (const bad of [null, 17, {}, value + "x"]) {
    await assert.rejects(reloaded.save({ ...remote, customInstructions: bad }, remote.id), invalid);
    assert.equal(reloaded.find(remote.id).customInstructions, value);
    // Rejecting invalid customInstructions before mutate keeps live row identities intact.
    assert.equal(reloaded.find("other"), otherRow);
  }
  assert.equal(reloaded.data.revision, revBefore);

  assert.equal((await reloaded.save({ ...remote, customInstructions: "" }, remote.id)).customInstructions, "");
  assert.equal((await reloaded.save({ ...remote, id: "second", customInstructions: "Second" })).customInstructions, "Second");
});

test("instruction-only application updates skip sessions, probes and revision bumps while keeping concurrent edits safe", async (t) => {
  const dir = await tempDir(t);
  const store = await new ConnectorStore(dir).load();
  const closed = [];
  const hostCall = async () => assert.fail("instructions-only updates must not call the execution host");
  const connectors = { store, resolve: (id) => store.find(id), mcp: { close: async (id) => closed.push(id) } };
  const plugins = await new Plugins(dir, { connectors, skills: await new Skills(dir).load(), hostCall }).load();
  const apps = await new Applications({ connectors, plugins, hostCall }).load();

  const pkg = {
    schemaVersion: 1,
    kind: "grokbot-app",
    id: "sample",
    version: "1.0.0",
    name: "Sample",
    description: "Sample app",
    runtime: { kind: "node-stdio", entry: "app.js" },
    files: [{ path: "app.js", encoding: "utf8", content: "export {};" }],
  };
  await plugins.publish(pkg);
  await plugins.update(pkg.id, { enabled: true });
  await store.update(store.find(pkg.id), (row) => { row.installed = true; });
  await store.save({ ...remote, enabled: false });

  closed.length = 0;
  const revBefore = store.data.revision;
  for (const id of [remote.id, BUILDER_ID, pkg.id]) {
    const before = apps.get(id);
    assert.deepEqual(
      await apps.update(id, { customInstructions: "local rule" }),
      { ...before, customInstructions: "local rule" },
    );
    await assert.rejects(apps.update(id, { customInstructions: null }), invalid);
    await assert.rejects(apps.update(id, { customInstructions: "", enabled: false }), { status: 400 });
    assert.deepEqual(apps.get(id), { ...before, customInstructions: "local rule" });
  }
  assert.deepEqual(closed, []);
  assert.equal(store.data.revision, revBefore);

  // Concurrent instruction write during package rebuild is preserved by applyConnector.
  connectors.mcp.close = async () => {
    await apps.update(pkg.id, { customInstructions: "during rebuild" });
  };
  await plugins.update(pkg.id, { enabled: false });
  assert.equal(apps.get(pkg.id).customInstructions, "during rebuild");

  // Concurrent instruction write queued behind a package rebuild still lands on the new row.
  const beforeRow = store.find(pkg.id);
  let releaseRebuild;
  const rebuildGate = new Promise((resolve) => { releaseRebuild = resolve; });
  const gatePromise = store.mutate(async () => { await rebuildGate; }, { configuration: false });
  let patchPromise;
  const origMutate = store.mutate.bind(store);
  store.mutate = (...args) => {
    const run = origMutate(...args);
    if (!patchPromise) {
      store.mutate = origMutate;
      patchPromise = apps.update(pkg.id, { customInstructions: "after rebuild" });
    }
    return run;
  };
  connectors.mcp.close = async () => {};
  const publishPromise = plugins.publish({ ...pkg, version: "1.0.1" });
  releaseRebuild();
  await Promise.all([gatePromise, publishPromise]);
  await patchPromise;
  assert.notEqual(store.find(pkg.id), beforeRow);
  assert.equal(apps.get(pkg.id).customInstructions, "after rebuild");
});

async function adminFixture(t) {
  const dir = await tempDir(t);
  const connectors = await new Connectors(dir).load();
  t.after(() => connectors.close());
  const hostCall = async () => assert.fail("instructions-only edits must not call the execution host");
  const skills = await new Skills(dir).load();
  const plugins = await new Plugins(dir, { connectors, skills, hostCall }).load();
  const applications = await new Applications({ connectors, plugins, hostCall }).load();
  const origin = "https://admin.example.test";
  const admin = async (method, path, body = {}) => {
    if (path.startsWith("/admin/api/connectors")) return connectors.route("admin", method, path, body, origin);
    const request = Object.assign(Readable.from([Buffer.from(JSON.stringify(body))]), {
      method,
      headers: { "content-type": "application/json" },
    });
    let result;
    const response = {
      writeHead: (status) => assert.equal(status, 200),
      end: (value) => { result = JSON.parse(value); },
    };
    assert.equal(await applicationsAdmin(request, response, path, applications, origin), true);
    return result;
  };
  return { admin, connectors, applications };
}

test("Bot scope survives reload without changing OAuth credentials, instructions or portable packages", { skip: !dependencies }, async t => {
  const { admin, connectors } = await adminFixture(t);
  const store = connectors.store;
  const definition = { ...remote, description: "Demo connector", customInstructions: "Review changes.", auth: { type: "oauth2" } };
  const scope = { allowedBotIds: ["dev", "removed-bot"] };
  await admin("POST", "/admin/api/apps", { ...definition, ...scope });
  const row = store.find(remote.id);
  const credential = { accessToken: "fixture-access", refreshToken: "fixture-refresh", dcr: true };
  await store.update(row, () => { row.installed = true; row.credential = store.seal(credential); });
  const issuer = "https://issuer.example.test", redirect = "https://admin.example.test/callback";
  await store.saveRegistration({ authorizationServer: issuer, redirectUri: redirect,
    clientId: "fixture-client", clientSecret: store.seal("fixture-registration") });
  const before = connectors.runtime().revision;
  await admin("PATCH", "/admin/api/apps/demo", { allowedBotIds: [] });
  assert.ok(connectors.runtime().revision > before);
  assert.deepEqual((await connectors.internal("bot-access")).servers, ["host-demo"]);
  assert.ok(connectors.state().servers.some(server => server.serverIdentifier === "host-demo"));
  await admin("PUT", "/admin/api/apps/demo", { ...definition, ...scope });
  const reloaded = await new ConnectorStore(join(store.directory, "..")).load();
  const saved = reloaded.find(remote.id);
  assert.deepEqual(saved.allowedBotIds, scope.allowedBotIds);
  assert.equal(saved.customInstructions, definition.customInstructions);
  assert.deepEqual(reloaded.unseal(saved.credential), credential);
  assert.equal(reloaded.unsealRegistrationSecret(issuer, redirect, "fixture-client"), "fixture-registration");
  const pkg = await admin("GET", "/admin/api/apps/demo/export");
  assert.doesNotMatch(JSON.stringify(pkg), /allowedBotIds|removed-bot|fixture-access|fixture-registration/);
  const packaged = await admin("POST", "/admin/api/apps/import", { ...pkg, id: "imported" });
  assert.equal(Object.hasOwn(packaged, "allowedBotIds"), false);
  for (const id of ["imported", BUILDER_ID])
    await assert.rejects(admin("PATCH", `/admin/api/apps/${id}`, scope), { status: 400 });
});

test("admin routes, RPC and runtime instructions stay symmetric across remote, package and built-in connectors", { skip: !dependencies }, async (t) => {
  const { admin, connectors } = await adminFixture(t);
  const instructions = "  First line\nSecond line  ";

  // Remote connector POST / PUT / GET symmetry across both /admin/api/connectors and /admin/api/apps.
  await admin("POST", "/admin/api/connectors", { ...remote, customInstructions: instructions });
  await admin("POST", "/admin/api/apps", { ...remote, id: "second", customInstructions: "Second" });
  await admin("PUT", "/admin/api/apps/demo", { ...remote, name: "Renamed" });
  assert.equal((await admin("GET", "/admin/api/connectors/demo")).customInstructions, instructions);
  await admin("PUT", "/admin/api/connectors/demo", { ...remote, customInstructions: "Replaced" });
  assert.equal((await admin("GET", "/admin/api/apps")).apps.find((a) => a.id === "demo").customInstructions, "Replaced");
  await admin("PUT", "/admin/api/apps/second", { ...remote, id: "second", customInstructions: "" });
  assert.equal((await admin("GET", "/admin/api/connectors")).connectors.find((r) => r.id === "second").customInstructions, "");

  // Non-admin /local/connectors cannot edit definitions.
  await assert.rejects(
    connectors.route("local", "PUT", "/local/connectors/demo", { ...remote, customInstructions: "nope" }, "https://admin.example.test"),
    { status: 403 },
  );

  // Built-in app blocks PUT/DELETE with 400 on both routes while unsupported methods stay 405.
  for (const prefix of ["/admin/api/apps", "/admin/api/connectors"]) {
    await assert.rejects(admin("PUT", `${prefix}/${BUILDER_ID}`, { ...remote, id: BUILDER_ID }), { status: 400 });
    await assert.rejects(admin("DELETE", `${prefix}/${BUILDER_ID}`), { status: 400 });
  }
  await assert.rejects(admin("PATCH", `/admin/api/connectors/${BUILDER_ID}`, { customInstructions: "x" }), { status: 405 });

  // Built-in PATCH updates live internal("instructions") and clears without bumping revision.
  const revBeforeBuiltin = connectors.store.data.revision;
  const builtin = await admin("PATCH", `/admin/api/apps/${BUILDER_ID}`, { customInstructions: instructions });
  assert.equal(builtin.kind, "builtin");
  assert.equal(builtin.customInstructions, instructions);
  assert.equal((await connectors.internal("instructions"))[`host-${BUILDER_ID}`], instructions);
  assert.equal(connectors.store.data.revision, revBeforeBuiltin);

  await admin("PATCH", `/admin/api/apps/${BUILDER_ID}`, { customInstructions: "" });
  assert.equal((await connectors.internal("instructions"))[`host-${BUILDER_ID}`], "");

  // Package-imported node-stdio app blocks PUT with 409, allows PATCH without probing hostCall, and preserves across re-import.
  const pkg = {
    schemaVersion: 1,
    kind: "grokbot-app",
    id: "packaged",
    version: "1.0.0",
    name: "Packaged",
    description: "Demo app",
    runtime: { kind: "node-stdio", entry: "main.mjs" },
    files: [{ path: "main.mjs", encoding: "utf8", content: "export {};" }],
  };
  await admin("POST", "/admin/api/apps/import", pkg);
  for (const prefix of ["/admin/api/apps", "/admin/api/connectors"]) {
    await assert.rejects(admin("PUT", `${prefix}/${pkg.id}`, remote), { status: 409 });
  }
  await admin("PATCH", `/admin/api/apps/${pkg.id}`, { enabled: true });
  const initialPkg = await admin("PATCH", `/admin/api/apps/${pkg.id}`, { customInstructions: instructions });
  assert.equal(initialPkg.customInstructions, instructions);

  const upgraded = await admin("POST", "/admin/api/apps/import", { ...pkg, version: "1.0.1" });
  assert.equal(upgraded.customInstructions, instructions);
  assert.equal(Object.hasOwn(upgraded.package, "customInstructions"), false);

  await admin("POST", `/admin/api/apps/${pkg.id}/connect`);
  const revBeforePkg = connectors.store.data.revision;
  const patchedPkg = await admin("PATCH", `/admin/api/apps/${pkg.id}`, { customInstructions: "updated while installed" });
  assert.equal(patchedPkg.customInstructions, "updated while installed");
  assert.equal(patchedPkg.installed, true);
  assert.equal(connectors.store.data.revision, revBeforePkg);
  assert.equal((await connectors.internal("instructions"))[`host-${pkg.id}`], "updated while installed");

  // Client RPC setMcpCustomInstructions shares validation and avoids bumping revision.
  const revBeforeRpc = connectors.store.data.revision;
  await connectors.original("setMcpCustomInstructions", { serverId: pkg.id, instructions: "via rpc" });
  assert.equal((await connectors.internal("instructions"))[`host-${pkg.id}`], "via rpc");
  assert.equal(connectors.store.data.revision, revBeforeRpc);
  await assert.rejects(
    connectors.original("setMcpCustomInstructions", { serverId: pkg.id, instructions: "x".repeat(16001) }),
    invalid,
  );
});

test("self-host HTTP endpoints accept bodyless built-in DELETE with 400 and round-trip customInstructions", { skip: !fullServerDeps }, async (t) => {
  const { createSelfHostServer } = await import("../server/index.mjs");
  const dir = await tempDir(t);
  const core = http.createServer((req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(req.url === "/api/listAgents" ? JSON.stringify([
      { id: "hidden", name: "Hidden", isHiddenFromSidebar: true }, { id: "group", isGroup: true },
    ]) : "null");
  });
  await new Promise((resolve) => core.listen(0, "127.0.0.1", resolve));
  const coreUrl = `http://127.0.0.1:${core.address().port}`;
  const host = await createSelfHostServer({
    dataDir: dir,
    hostUrl: coreUrl,
    vncUrl: coreUrl,
    forkVncUrl: coreUrl,
    internalToken: "b".repeat(40),
  });
  await host.start(0, "127.0.0.1", 0);
  t.after(async () => {
    await host.close();
    await new Promise((resolve) => core.close(resolve));
  });

  const origin = `http://127.0.0.1:${host.server.address().port}`;
  const adminToken = await host.auth.setup(host.auth.setupKey, "demo-admin-password");
  const baseHeaders = { cookie: `grokbot_admin=${adminToken}`, "x-grokbot-csrf": "1" };
  const roster = await fetch(origin + "/admin/api/bot-roster", { headers: baseHeaders });
  assert.deepEqual(await roster.json(), { connected: true, agents: [{ id: "hidden", name: "Hidden" }] });

  // Bodyless DELETE without content-type must hit the built-in 400 guard, not 415.
  for (const path of [`/admin/api/connectors/${BUILDER_ID}`, `/admin/api/apps/${BUILDER_ID}`]) {
    const res = await fetch(origin + path, { method: "DELETE", headers: baseHeaders });
    assert.equal(res.status, 400, path);
  }

  // Real HTTP POST / PUT / PATCH round-trip on /admin/api/connectors and /admin/api/apps.
  const jsonHeaders = { ...baseHeaders, "content-type": "application/json" };
  const created = await fetch(origin + "/admin/api/connectors", {
    method: "POST",
    headers: jsonHeaders,
    body: JSON.stringify({ ...remote, customInstructions: "http-post" }),
  });
  assert.equal(created.status, 200);
  assert.equal((await created.json()).customInstructions, "http-post");

  const patched = await fetch(origin + `/admin/api/apps/${BUILDER_ID}`, {
    method: "PATCH",
    headers: jsonHeaders,
    body: JSON.stringify({ customInstructions: "http-patch" }),
  });
  assert.equal(patched.status, 200);
  assert.equal((await patched.json()).customInstructions, "http-patch");
});
