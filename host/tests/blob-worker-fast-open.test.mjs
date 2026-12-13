import assert from 'node:assert/strict';
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { copyFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { startServer, tempDir } from './fixtures.mjs';
import {
  DEFAULT_BLOB_QUICK_CHECK_MAX_BYTES, blobQuickCheckMaxBytes,
  quickCheckRequiredMarkerPath, quickCheckVerifiedMarkerPath, wrapOpenConversationBlobDb,
} from '../runtime/recovered-blob-worker.mjs';
import { constructRecoveredModules } from '../runtime/recovered-modules.mjs';
import { DEFAULT_UPSTREAM_HEADERS_TIMEOUT_MS, proxyHttp } from '../server/proxy.mjs';

async function waitForFile(filePath, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(filePath)) return readFileSync(filePath, 'utf8');
    await new Promise(r => setTimeout(r, 25));
  }
  throw new Error(`Timed out waiting for ${filePath}`);
}

test('blobQuickCheckMaxBytes and wrapOpenConversationBlobDb delegate boundary cases and fall back on probe errors', () => {
  for (const [val, expected] of [
    [undefined, DEFAULT_BLOB_QUICK_CHECK_MAX_BYTES], ['67108864', 67108864],
    ['0', 0], ['infinity', Number.POSITIVE_INFINITY], ['invalid', DEFAULT_BLOB_QUICK_CHECK_MAX_BYTES],
  ]) assert.equal(blobQuickCheckMaxBytes(val ? { GROKBOT_BLOB_DB_QUICK_CHECK_MAX_BYTES: val } : {}), expected);

  let originalCalls = 0, closed = false;
  const originalOpen = opts => ({ kind: 'original', call: ++originalCalls, path: opts.dbPath });
  const files = new Map(), scheduled = [];
  const io = {
    exists: p => files.has(p), readText: p => files.get(p), writeText: (p, v) => files.set(p, v),
    unlink: p => files.delete(p), scheduleBackgroundCheck: job => scheduled.push(job),
  };
  const base = { DISK_RECOVERY: { tag: 'disk' }, findPendingRecovery: () => undefined, openConfiguredConversationBlobDb: () => { throw new Error('unexpected'); } };

  for (const [dbPath, maxQuickCheckBytes, stat, pending, expectVerified] of [
    ['/tmp/small.db', 1000, () => ({ size: 1000, mtimeMs: 100 }), undefined, false],
    ['/tmp/missing.db', 1000, () => { throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); }, undefined, false],
    ['/tmp/inf.db', Number.POSITIVE_INFINITY, () => ({ size: 2e9, mtimeMs: 200 }), undefined, false],
    ['/tmp/pending.db', 1000, () => ({ size: 2e9, mtimeMs: 200 }), { pendingPath: '/tmp/p', quarantinePath: '/tmp/q' }, true],
  ]) {
    const open = wrapOpenConversationBlobDb(originalOpen, { ...base, findPendingRecovery: () => pending }, { ...io, maxQuickCheckBytes, stat });
    assert.deepEqual([open({ dbPath, busyTimeoutMs: 5000 }).kind, files.has(quickCheckVerifiedMarkerPath(dbPath))], ['original', expectVerified], dbPath);
  }
  assert.deepEqual([originalCalls, scheduled.length], [4, 0]);

  const corruptOpen = wrapOpenConversationBlobDb(originalOpen, {
    ...base,
    openConfiguredConversationBlobDb: () => ({
      prepare(sql) { if (sql.includes('blobs')) throw new Error('SQLITE_CORRUPT'); return { get: () => ({ schema_version: 1 }) }; },
      close() { closed = true; },
    }),
  }, { ...io, maxQuickCheckBytes: 1024, stat: () => ({ size: 2e9, mtimeMs: 3000 }) });
  assert.deepEqual([corruptOpen({ dbPath: '/data/blobs.db', busyTimeoutMs: 5000 }).kind, closed], ['original', true]);
});

test('real worker thread runs PRAGMA quick_check(1), constructRecoveredModules overrides, and proxyHttp timeouts', async t => {
  const dir = await tempDir(t, 'grokbot-blob-worker-real-');
  const healthyPath = join(dir, 'healthy-blobs.db'), corruptPath = join(dir, 'corrupt-blobs.db');
  const seed = new DatabaseSync(healthyPath);
  seed.exec('PRAGMA journal_mode = WAL; CREATE TABLE blobs (id TEXT PRIMARY KEY, data BLOB);');
  const insert = seed.prepare('INSERT INTO blobs (id, data) VALUES (?, ?)');
  for (let i = 0; i < 40; i++) insert.run(`blob-${i}`, Buffer.alloc(4096, (i % 251) + 1));
  seed.exec('PRAGMA wal_checkpoint(TRUNCATE);');
  seed.close();

  await copyFile(healthyPath, corruptPath);
  const bytes = readFileSync(corruptPath), off = Math.max(4096 * 4, bytes.length - 8192);
  bytes.fill(0xff, off, Math.min(bytes.length, off + 4096));
  writeFileSync(corruptPath, bytes);

  let originalCalls = 0;
  const fastOpen = wrapOpenConversationBlobDb(
    opts => ({ kind: 'original-recovery', call: ++originalCalls, path: opts.dbPath }),
    { DISK_RECOVERY: { tag: 'disk' }, findPendingRecovery: () => undefined,
      openConfiguredConversationBlobDb: (p, ms = 5000) => { const db = new DatabaseSync(p); db.exec(`PRAGMA busy_timeout = ${ms}`); return db; } },
    { maxQuickCheckBytes: 1024, backgroundDelayMs: 0 },
  );

  const initialStat = statSync(healthyPath);
  const healthyDb = fastOpen({ dbPath: healthyPath, busyTimeoutMs: 5000 });
  t.after(() => { try { healthyDb.close(); } catch {} });
  const writeStmt = healthyDb.prepare('INSERT OR REPLACE INTO blobs (id, data) VALUES (?, ?)');
  for (let i = 0; i < 10; i++) writeStmt.run(`live-${i}`, Buffer.alloc(512, i + 1));
  const verified = JSON.parse(await waitForFile(quickCheckVerifiedMarkerPath(healthyPath)));
  assert.deepEqual([verified.path, verified.size, verified.mtimeMs], [healthyPath, initialStat.size, initialStat.mtimeMs]);
  healthyDb.close();

  const corruptDb = fastOpen({ dbPath: corruptPath, busyTimeoutMs: 5000 });
  t.after(() => { try { corruptDb.close(); } catch {} });
  const required = JSON.parse(await waitForFile(quickCheckRequiredMarkerPath(corruptPath)));
  assert.ok(required.path === corruptPath && required.reason.length > 0);
  corruptDb.close();
  assert.equal(fastOpen({ dbPath: corruptPath, busyTimeoutMs: 5000 }).kind, 'original-recovery');
  assert.deepEqual([originalCalls, existsSync(quickCheckRequiredMarkerPath(corruptPath))], [1, false]);

  await writeFile(join(dir, 'base.mjs'), `export function createRecoveredModule() { return { openDb: n => 'orig:' + n, helper: () => 'ok' }; }`);
  await writeFile(join(dir, 'consumer.mjs'), `export function createRecoveredModule({ openDb }) { return { useDb: n => openDb(n) }; }`);
  const { bindings } = await constructRecoveredModules({
    modules: [
      { name: 'base.mjs', dependencies: [], recoveredDependencies: [], originalDependencies: [], exports: ['openDb', 'helper'] },
      { name: 'consumer.mjs', dependencies: ['openDb'], recoveredDependencies: ['openDb'], originalDependencies: [], exports: ['useDb'] },
    ],
  }, {}, dir, 'Test', { overrides: { openDb: (orig, b) => name => `wrapped:${b.helper()}:${orig(name)}` } });
  assert.equal(bindings.useDb('blobs'), 'wrapped:ok:orig:blobs');

  assert.equal(DEFAULT_UPSTREAM_HEADERS_TIMEOUT_MS, 120_000);
  const { origin: upstream } = await startServer(t, (req, res) => {
    const timer = setTimeout(() => { if (!res.destroyed) { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"ok":true}'); } }, req.url === '/slow' ? 200 : 10);
    req.on('close', () => clearTimeout(timer));
  });
  const target = new URL(upstream + '/');
  const { origin: proxy } = await startServer(t, (req, res) => proxyHttp(req, res, { target, path: req.url, headersTimeoutMs: 60 }));
  assert.deepEqual([(await fetch(proxy + '/fast')).status, (await fetch(proxy + '/slow')).status], [200, 502]);
});
