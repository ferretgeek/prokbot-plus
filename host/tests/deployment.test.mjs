import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { join, resolve } from 'node:path';
import { mkdir, symlink, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tempDir } from './fixtures.mjs';
import { previousImageLink, provisionResources } from '../runtime/host-resources.mjs';
import { checkDeploymentHealth } from '../deploy/healthcheck.mjs';
import { HostSupervisor } from '../deploy/host-supervisor.mjs';

for (const [script, name] of [
  ['deployment_checks.py', 'deployment platform and mode selection'],
  ['deployment_identity.py', 'same-daemon recovery identity and shared image-tag transactions'],
  ['deployment_data.py', 'Host data tree initialization'],
  ['deployment_volumes.py', 'isolated upgrade, archive round trips and fail-closed recovery'],
]) test(name, () => {
  const r = spawnSync(process.platform === 'win32' ? 'python' : 'python3',
    ['-B', fileURLToPath(new URL(script, import.meta.url))], { encoding: 'utf8', timeout: 90_000 });
  assert.ifError(r.error);
  assert.equal(r.status, 0, r.stdout + r.stderr);
});

test('remote Host health follows execution-node setup gate', async t => {
  const data = await tempDir(t, 'host-health-');
  const requests = [];
  const admin = createServer((req, res) => {
    requests.push(req.url);
    res.writeHead(req.url === '/healthz' ? 200 : 503, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: req.url === '/healthz' }));
  });
  await new Promise(r => admin.listen(0, '127.0.0.1', r));
  t.after(() => new Promise(r => { admin.close(r); admin.closeAllConnections(); }));
  const env = { GROKBOT_PORT: String(admin.address().port), GROKBOT_DATA_DIR: data, GROKBOT_REQUIRE_EXECUTION_NODE: '1',
    GROKBOT_INTERNAL_HOST_URL: `http://127.0.0.1:${admin.address().port}` };
  await writeFile(join(data, 'model.env'), 'OPENAI_BASE_URL=f\nOPENAI_API_KEY=f\nOPENAI_MODEL=f\n');
  const nodeFile = join(data, 'execution-node.json');
  assert.equal(await checkDeploymentHealth(env), true);
  await writeFile(nodeFile, JSON.stringify({ version: 1, config: { enabled: false } }));
  assert.equal(await checkDeploymentHealth(env), true);
  assert.deepEqual(requests, ['/healthz', '/healthz']);
  await writeFile(nodeFile, JSON.stringify({ version: 1, config: { enabled: true } }));
  assert.equal(await checkDeploymentHealth(env), false);
  await writeFile(nodeFile, '{');
  assert.equal(await checkDeploymentHealth(env), false);
});

test('shutdown during status write skips Host spawn; sibling image link refresh preserves user files', { skip: process.platform === 'win32' }, async t => {
  const data = await tempDir(t, 'host-shutdown-');
  const sup = new HostSupervisor({ dataDir: data, isConfigured: async () => true });
  let writing, finish, starts = 0;
  const began = new Promise(r => { writing = r; }), flushed = new Promise(r => { finish = r; });
  sup.status = async () => { writing(); await flushed; };
  sup.startHost = () => { starts++; };
  sup.start(); await began;
  const stopped = sup.stop(); finish(); await stopped;
  assert.equal(starts, 0);

  const root = resolve('artifacts'), current = join(root, 'host-abc', 'sand-host');
  assert.ok(previousImageLink(join(root, 'host-def', 'sand-host', 'version'), current, 'version'));
  for (const target of [join(current, 'version'), join(root, 'host-def', 'sand-host', 'other'),
    join(root, 'user', 'sand-host', 'version'), resolve('other', 'host-def', 'sand-host', 'version')]) {
    assert.equal(previousImageLink(target, current, 'version'), false);
  }
  const tmp = await tempDir(t, 'host-upgrade-');
  const src = join(tmp, 'host-abc', 'sand-host'), state = join(tmp, 'state');
  await mkdir(src, { recursive: true }); await mkdir(state);
  for (const n of ['version', 'data', 'link']) await writeFile(join(src, n), 'new');
  await symlink(join(tmp, 'host-def', 'sand-host', 'version'), join(state, 'version'));
  await writeFile(join(state, 'data'), 'mine'); await symlink(join(state, 'data'), join(state, 'link'));
  await provisionResources(state, src);
  assert.equal(await readFile(join(state, 'version'), 'utf8'), 'new');
  for (const n of ['data', 'link']) assert.equal(await readFile(join(state, n), 'utf8'), 'mine');
});
