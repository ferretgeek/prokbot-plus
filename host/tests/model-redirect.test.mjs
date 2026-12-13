import assert from 'node:assert/strict';
import test from 'node:test';
import { startServer } from './fixtures.mjs';
import { postWithFallback } from '../runtime/model-common.mjs';

test('model requests never forward credentials or conversation bodies through a redirect', async t => {
  let hits = 0;
  const { origin: other } = await startServer(t, (_req, res) => { hits++; res.end('unexpected'); });
  const { origin: url } = await startServer(t, (_req, res) => { res.writeHead(307, { location: other }); res.end(); });
  await assert.rejects(postWithFallback({
    fetchImpl: fetch, url, headers: { 'x-api-key': 'test-only' },
    build: () => ({ messages: ['private'] }), state: { dropped: new Set() },
  }));
  assert.equal(hits, 0);
});
