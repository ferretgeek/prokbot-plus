// Disposable Host for web client browser tests: node web/tests/fixture-host.mjs <GrokBotLocal-web-*.zip>
import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSelfHostServer } from '../../host/server/index.mjs';
import { RateLimit } from '../../host/server/security.mjs';

const PASSWORD = 'demo-admin-password';
const LISTS = new Set([
  'skillsCatalog', 'getMcpCatalog', 'getTrays', 'getEffectiveMcpPlugins',
  'getAsyncTasks', 'getSubagents', 'getAgentWorkflows',
]);
// 160x100 solid PNG (browser-flows.py checks naturalWidth === 160).
const IMAGE = 'data:image/png;base64,'
  + 'iVBORw0KGgoAAAANSUhEUgAAAKAAAABkAQAAAAApzQYiAAAAGElEQVR4nGNgGAWjYBSMglEwCkbBKCAMAAg0AAERR6Y8AAAAAElFTkSuQmCC';

const bundle = process.argv[2];
if (!bundle) throw new Error('Usage: node web/tests/fixture-host.mjs <GrokBotLocal-web-*.zip>');
const dataDir = await mkdtemp(join(tmpdir(), 'grokbot-web-fixture-'));
const received = { sends: [], uploads: [], methods: [] };
const streams = new Set();
let agents = [{
  id: 'demo', name: 'Demo Bot', title: '', description: '', role: 'assistant',
  harness: 'temporal', avatarShape: 'circle', avatarColor: 'blue', status: 'idle',
}];
let entries = [{
  kind: 'send-message', id: 'demo-1', seq: 1, timestampMs: 1767225600000,
  message: {
    type: 'text', content: 'Here is the screenshot.',
    images: [{ url: 'file:///data/runtime/host-data/agents/demo/attachments/demo.png', alt: 'Demo screenshot', width: 160, height: 100 }],
  },
}];

const readBody = async req => {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  return chunks.length ? JSON.parse(Buffer.concat(chunks)) : {};
};
const sendJson = (res, v, s = 200) => {
  res.writeHead(s, { 'content-type': 'application/json' });
  res.end(JSON.stringify(v ?? null));
};

function api(method, input) {
  received.methods.push(method);
  if (method === 'uploadAttachmentChunk') {
    received.uploads.push([input.filename, Buffer.from(input.bytesBase64, 'base64').toString()]);
    return { committedPath: `/demo/${input.filename}` };
  }
  if (method === 'listAgents') return agents;
  if (method === 'getAgentTranscriptTail' || method === 'openAgentTail') return { entries, nextBeforeSeq: null, cloudAgentPeerIds: [] };
  if (method === 'getMcpState') return { servers: [] };
  if (method === 'readAttachmentImage') return { dataUrl: IMAGE };
  if (LISTS.has(method) || method.startsWith('list')) return [];
  if (method === 'sendPrompt') { received.sends.push(input); return { accepted: true }; }
  if (method === 'promptAcceptanceStatus') return { outcome: 'not_found' };
  return method.startsWith('get') ? {} : null;
}

let host;
const core = http.createServer(async (req, res) => {
  try {
    const p = req.url.split('?')[0];
    if (req.method === 'GET' && p === '/events') {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' });
      res.write('id: fixture-1\ndata: {}\n\n');
      streams.add(res);
      return res.on('close', () => streams.delete(res));
    }
    if (req.method === 'POST' && p.startsWith('/api/')) return sendJson(res, api(p.slice(5), await readBody(req)));
    if (p === '/__control/pairing') return sendJson(res, await host.auth.createPairing());
    if (p === '/__control/received') return sendJson(res, { ...received, devices: host.auth.devices() });
    if (p === '/__control/scene') {
      const s = await readBody(req);
      if (s.agents) agents = s.agents;
      if (s.entries) entries = s.entries;
      if (s.displayName) await host.profile.save({ displayName: s.displayName, avatarDataUrl: null });
      return sendJson(res, { ok: true });
    }
    if (p === '/__control/notify') return sendJson(res, await host.notifications.publish(await readBody(req)));
    if (p === '/__control/web-client') return sendJson(res, await host.webClient.setEnabled((await readBody(req)).enabled));
    sendJson(res, { error: 'Unknown fixture route' }, 404);
  } catch (err) {
    sendJson(res, { error: String(err.message ?? err) }, err.status ?? 500);
  }
});
await new Promise(r => core.listen(0, '127.0.0.1', r));
const coreUrl = `http://127.0.0.1:${core.address().port}`;
class TestRateLimit extends RateLimit { check(key, limit = 10, windowMs) { return super.check(key, limit * 20, windowMs); } }
host = await createSelfHostServer({
  dataDir, hostUrl: coreUrl, internalToken: randomBytes(24).toString('base64url'),
  vncUrl: coreUrl, forkVncUrl: coreUrl, rateLimit: new TestRateLimit(),
});
await host.auth.setup(host.auth.setupKey, PASSWORD);
await host.webClient.install(await readFile(bundle));
const address = await host.start(0, '127.0.0.1');
process.stdout.write(`${JSON.stringify({
  origin: `http://127.0.0.1:${address.port}`, web: `http://127.0.0.1:${host.webServer.address().port}`,
  control: `${coreUrl}/__control`, password: PASSWORD,
})}\n`);
const stop = async () => {
  for (const s of streams) s.destroy();
  await host.close();
  await new Promise(r => core.close(r));
  await rm(dataDir, { recursive: true, force: true });
  process.exit(0);
};
process.stdin.resume();
process.stdin.on('end', stop);
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
