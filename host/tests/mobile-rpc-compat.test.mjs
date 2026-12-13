import assert from 'node:assert/strict';
import { join } from 'node:path';
import test from 'node:test';
import { hasMcp as hasServerDeps, tempDir, textFile } from './fixtures.mjs';
import {
  mobileCanvasCompatMethods, mobileCompatRpc, mobileCompatRpcMethods, mobileMcpPermissionCompatMethods,
} from '../server/mobile-rpc-compat.mjs';
import { mobileConnectorMethods, mobileRpc } from '../server/connectors-mobile.mjs';
import { cursorPluginNumericId, numericId } from '../server/connectors-store.mjs';
import { HttpError } from '../server/security.mjs';

test('mobile-rpc-compat handles all 8 Canvas RPCs and both MCP tool permission RPCs outside connectors', () => {
  for (const method of mobileCompatRpcMethods) assert.equal(mobileConnectorMethods.has(method), false, method);
  assert.deepEqual([mobileCanvasCompatMethods.size, mobileMcpPermissionCompatMethods.size], [8, 2]);
  assert.deepEqual(mobileCompatRpc('ListUserCanvases'), { status: 200, body: { canvases: [], nextPageToken: '' } });
  assert.deepEqual(mobileCompatRpc('GetGrokBotMcpToolPermissions'), { status: 200, body: { servers: [] } });
  for (const [m, status, code] of [
    ['GetCanvasMetadata', 404, 'not_found'], ['GetCanvasPayload', 404, 'not_found'],
    ['SetCanvasVisibility', 501, 'unimplemented'], ['SetPageAddress', 501, 'unimplemented'],
    ['GetCanvasShareAccess', 501, 'unimplemented'], ['UpdateCanvasShareAccess', 501, 'unimplemented'],
    ['RefreshCanvasSources', 501, 'unimplemented'], ['SetGrokBotMcpToolPermissions', 501, 'unimplemented'],
  ]) { const res = mobileCompatRpc(m); assert.deepEqual([res.status, res.body.code], [status, code], m); }
  assert.throws(() => mobileCompatRpc('UnknownMethod'), err => err?.status === 404);
  mobileCompatRpcMethods.add('__TestUnhandled');
  try { assert.throws(() => mobileCompatRpc('__TestUnhandled'), /Unhandled mobile compat RPC method/); }
  finally { mobileCompatRpcMethods.delete('__TestUnhandled'); }
});

test('mobileRpc projects .cursor-plugin without MCP leakage and supports reversible toggle', { skip: !hasServerDeps }, async t => {
  const { Connectors } = await import('../server/connectors.mjs');
  const { CursorPlugins } = await import('../server/cursor-plugins.mjs');
  const root = await tempDir(t, 'grokbot-mobile-cursor-plugin-');
  const cursorPlugins = await new CursorPlugins(root, { hostDataDir: join(root, 'host-data') }).load();
  const connectors = await new Connectors(root, { cursorPlugins }).load();
  t.after(async () => { await connectors.close(); await cursorPlugins.close(); });

  await connectors.store.save({
    id: 'shared-id', name: 'Shared Connector', description: 'Connector',
    url: 'https://mcp.example.invalid/shared', transport: 'streamable-http', auth: { type: 'none' }, enabled: true,
  });
  await connectors.authorize('shared-id', {}, 'http://127.0.0.1:8000', { kind: 'admin' });
  await cursorPlugins.publish({
    files: [
      textFile('.cursor-plugin/plugin.json', JSON.stringify({ name: 'shared-id', displayName: 'Shared Cursor Plugin', version: '2.0.0', description: 'Zero-connector' })),
      textFile('skills/main-entry/SKILL.md', '---\nname: main-entry\ndescription: Visible.\n---\n\n# Entry\n'),
      textFile('agents/reviewer.md', '---\nname: reviewer\ndescription: Readonly.\nreadonly: true\n---\n\n# R\n'),
    ],
  });

  const connId = numericId('shared-id'), pluginId = cursorPluginNumericId('shared-id');
  const rpc = (method, args = {}) => mobileRpc(connectors, method, args, 'http://127.0.0.1:8000');
  const p = (await rpc('ListMarketplacePlugins')).plugins.find(e => e.id === pluginId);
  assert.deepEqual([p?.fullRef, p?.mcpServers, p?.skills.map(s => s.name), p?.subagents], ['cursor-plugin:shared-id', [], ['main-entry'], []]);
  assert.equal((await rpc('GetPluginDetails', { pluginId })).plugin.displayName, 'Shared Cursor Plugin');

  assert.deepEqual((await rpc('GetAvailableMcpServers')).servers.map(s => s.pluginId), [connId]);
  for (const [m, args, status] of [
    ['CheckHttpMcpStatus', { serverIds: [pluginId] }, 400], ['CheckHttpMcpStatus', { serverIds: ['999999999'] }, 404],
    ['DeleteMcpOAuthAccount', { serverId: pluginId }, 400], ['ListSandMcpTools', { serverIdentifiers: [pluginId] }, 400],
  ]) await assert.rejects(rpc(m, args), e => e instanceof HttpError && e.status === status);
  const val = await rpc('ValidateMcpOAuthTokens', { targets: [{ serverUrl: 'https://mcp.example.invalid/shared' }, { serverUrl: 'cursor-plugin:shared-id' }] });
  assert.deepEqual(val.results.map(r => r.hasValidToken), [true, false]);

  await rpc('UninstallUserPlugin', { pluginId });
  assert.deepEqual([cursorPlugins.get('shared-id').enabled, cursorPlugins.get('shared-id').installed], [true, false]);
  assert.equal((await rpc('GetEffectiveUserPlugins')).plugins.some(e => e.plugin.id === pluginId), false);
  await rpc('InstallUserPlugin', { pluginId, variables: {} });
  assert.equal(cursorPlugins.get('shared-id').installed, true);

  await cursorPlugins.update('shared-id', { enabled: false });
  assert.equal((await rpc('ListMarketplacePlugins')).plugins.some(e => e.id === pluginId), false);
  for (const [m, args] of [['GetPluginDetails', { pluginId }], ['InstallUserPlugin', { pluginId, variables: {} }], ['UninstallUserPlugin', { pluginId }]]) {
    await assert.rejects(rpc(m, args), e => e instanceof HttpError && e.status === 404);
  }
});
