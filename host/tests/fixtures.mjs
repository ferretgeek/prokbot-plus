import assert from 'node:assert/strict';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Platform archives omit host/server/node_modules. Keep optional integration skips explicit.
export const hasMcp = existsSync(new URL('../server/node_modules/@modelcontextprotocol/sdk/package.json', import.meta.url));
export const fullServerDeps = hasMcp && existsSync(new URL('../server/node_modules/ws/package.json', import.meta.url));

export async function tempDir(t, prefix = 'prokbot-test-', beforeRemove) {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  t.after(async () => {
    await beforeRemove?.(dir);
    await rm(dir, { recursive: true, force: true });
  });
  return dir;
}

export function setTestEnv(t, values) {
  for (const [key, value] of Object.entries(values)) {
    const previous = process.env[key];
    process.env[key] = value;
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
  }
}

export function textFile(path, content) {
  return { path, encoding: 'utf8', content };
}

export async function readJson(...parts) {
  return JSON.parse(await readFile(join(...parts), 'utf8'));
}

export function httpClient(base, headers = {}) {
  return async (method, path, body, expectedStatus) => {
    const response = await fetch(base + path, {
      method,
      headers: body === undefined ? headers : { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (expectedStatus !== undefined) assert.equal(response.status, expectedStatus, method + ' ' + path);
    return response;
  };
}

export async function startServer(t, handler) {
  const server = createServer(handler);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => {
    server.close(resolve);
    server.closeAllConnections();
  }));
  const { port } = server.address();
  return { server, port, origin: `http://127.0.0.1:${port}` };
}

export async function startAdminHost(t, options = {}) {
  const { createSelfHostServer } = await import('../server/index.mjs');
  const { setupAdmin = true, ...serverOptions } = options;
  const dataDir = serverOptions.dataDir ?? await tempDir(t);
  const host = await createSelfHostServer({
    dataDir,
    hostDataDir: join(dataDir, 'host-data'),
    modelAutoSync: false,
    ...serverOptions,
  });
  t.after(() => host.close());
  host.server.listen(0, '127.0.0.1');
  await once(host.server, 'listening');
  const origin = `http://127.0.0.1:${host.server.address().port}`;
  const headers = { 'x-grokbot-csrf': '1' };
  const api = httpClient(origin, headers);
  if (setupAdmin) {
    const res = await api('POST', '/admin/api/setup', { setupKey: host.auth.setupKey, password: 'AdminPassword12345!' }, 200);
    headers.cookie = res.headers.get('set-cookie').split(';')[0];
  }
  return { host, dataDir, origin, headers, api };
}
