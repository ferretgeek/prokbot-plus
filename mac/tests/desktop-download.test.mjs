import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { acquireDesktopSource } from '../patchers/desktop/download-original.mjs';

const body = Buffer.alloc(32 * 1024, 97);

test('downloads verified original, caches, replaces corrupted cache, cleans failures, and pins explicit DMGs', async t => {
  const cacheDirectory = await mkdtemp(path.join(tmpdir(), 'desktop-download-'));
  let requests = 0;
  let mode = 'valid';
  const server = createServer((_req, res) => {
    requests++;
    if (mode === 'unavailable') return res.writeHead(503).end();
    res.end(mode === 'invalid' ? Buffer.alloc(body.length, 98) : body);
  });
  server.listen(0, '127.0.0.1');
  await new Promise(r => server.once('listening', r));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(r => server.close(r));
    await rm(cacheDirectory, { recursive: true, force: true });
  });
  const supported = {
    version: '0.71.2',
    archive: { url: `http://127.0.0.1:${server.address().port}/original.dmg`, bytes: body.length, sha256: createHash('sha256').update(body).digest('hex') },
  };
  const opts = { cacheDirectory, supported };

  const file = await acquireDesktopSource(opts);
  assert.deepEqual([await readFile(file), requests, await acquireDesktopSource(opts), requests], [body, 1, file, 1]);
  await writeFile(file, Buffer.alloc(body.length, 98));
  assert.deepEqual([await acquireDesktopSource(opts), await readFile(file), requests], [file, body, 2]);
  await rm(file);

  mode = 'unavailable';
  await assert.rejects(acquireDesktopSource(opts), /HTTP 503/);
  mode = 'invalid';
  await assert.rejects(acquireDesktopSource(opts), /校验失败/);
  assert.deepEqual(await readdir(cacheDirectory), []);

  const source = path.join(cacheDirectory, 'input.DMG');
  await writeFile(source, body);
  assert.equal(await acquireDesktopSource({ ...opts, source, fetchImpl: () => assert.fail('network') }), source);
  await writeFile(source, Buffer.alloc(body.length, 98));
  await assert.rejects(acquireDesktopSource({ ...opts, source, fetchImpl: () => assert.fail('network') }), /DMG/);
});
