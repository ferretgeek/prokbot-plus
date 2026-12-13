import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { startServer } from './fixtures.mjs';

const exec = promisify(execFile), cli = fileURLToPath(new URL('../tools/host-admin.mjs', import.meta.url));

test('admin CLI validates options locally, tests/saves cleanly, handles split wait, and rejects HTML proxy replies', async t => {
  const calls = [], reply = {};
  const { origin } = await startServer(t, async (req, res) => {
    const path = req.url.slice('/admin/api/'.length);
    let body = '';
    for await (const chunk of req) body += chunk;
    calls.push({ method: req.method, path, body: body ? JSON.parse(body) : null });
    if (reply[path]) { res.writeHead(reply[path], { 'content-type': 'text/html' }); return res.end('<html><title>DEMO PROXY</title></html>'); }
    const fixture = {
      session: { initialized: true }, login: { ok: true }, setup: { ok: true },
      model: { model: 'demo', apiFormat: 'openai', baseUrl: 'https://model.example.invalid/v1' },
      'model/catalog': { models: [{ id: 'demo', efforts: ['low', 'high'] }] }, 'model/test': { ok: true },
      status: { host: reply.splitWait ? { connected: false, waitingForExecutionNode: true } : { connected: true }, model: { reload: { status: 'applied' } } },
    };
    res.writeHead(path in fixture ? 200 : 404, { 'content-type': 'application/json' });
    res.end(JSON.stringify(fixture[path] ?? { error: 'Unknown' }));
  });
  const env = {
    ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
    GROKBOT_URL: origin, GROKBOT_ADMIN_PASSWORD: 'demo-only-password', GROKBOT_SETUP_KEY: 'demo-only', MODEL_API_KEY: 'demo-only',
  };
  const run = async args => {
    calls.length = 0;
    try { return { code: 0, ...await exec(process.execPath, [cli, ...args], { env, timeout: 8000 }) }; }
    catch (err) { if (!Number.isInteger(err.code)) throw err; return err; }
  };

  const set = ['model-set', '--model', 'demo'];
  for (const args of [
    [...set, '--test-onyl', 'yes'], [...set, '--context', '1.5'], [...set, '--format', 'chat'],
    [...set, '--efforts', 'low', '--effort', 'high'], [...set, '--base-url', 'not-a-url'],
    ['pair', '--test-only'], [...set, '--api-key-file', 'missing-key'],
  ]) {
    const res = await run(args);
    assert.ok(res.code !== 0 && calls.length === 0, args.join(' '));
  }

  const args = ['model-set', '--model', 'demo', '--format', 'anthropic', '--effort', 'low', '--context', '0'];
  assert.equal((await run([...args, '--test-only'])).code, 0);
  assert.deepEqual(calls.map(c => c.path), ['login', 'model', 'model/catalog', 'model/test']);
  assert.equal((await run([...args, '--efforts', 'low,high'])).code, 0);
  assert.deepEqual(calls.map(c => `${c.method} ${c.path}`), ['POST login', 'GET model', 'POST model/test', 'PUT model', 'GET status']);

  reply.splitWait = true;
  const split = await run(['model-set', '--model', 'demo', '--efforts', 'low']);
  delete reply.splitWait;
  assert.ok(split.code === 0 && /执行节点/.test(split.stdout) && !/已应用/.test(split.stdout));

  for (const [path, status] of [['login', 401], ['model/test', 502], ['model/test', 200], ['model/test', 204]]) {
    reply[path] = status;
    const res = await run(['model-set', '--model', 'demo', '--efforts', 'low']);
    delete reply[path];
    assert.ok(res.code !== 0 && !/<html|DEMO PROXY/i.test(res.stdout + res.stderr) && !calls.some(c => c.method === 'PUT'));
  }
});
