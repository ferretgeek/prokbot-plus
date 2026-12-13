import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { discover, main } from './official-channels.mjs';

const urls = {
  windows: 'https://api2.cursor.sh/updates/api/download/stable/win32-x64-user/sand',
  mac: 'https://api2.cursor.sh/updates/api/download/stable/darwin-arm64/sand',
  linux: 'https://api2.cursor.sh/updates/api/download/stable/linux-x64/sand',
  ios: 'https://itunes.apple.com/lookup?id=6794501026&country=us',
};
const [win, mac, linux, ios, android] = await Promise.all([
  'windows/patchers/desktop/supported.json', 'mac/patchers/desktop/supported.json',
  'linux/patchers/desktop/supported.json', 'ios/recipes/ios/manifest.json', 'android/patchers/supported.json',
].map(async p => JSON.parse(await readFile(new URL(`../${p}`, import.meta.url), 'utf8'))));
const linuxSha = linux.archive.url.match(/\/stable\/([0-9a-f]{40})\//i)?.[1] ?? 'abc1'.repeat(10);
const sha40 = 'abc1'.repeat(10);
const json = (v, type = 'application/json') => new Response(JSON.stringify(v), { headers: { 'content-type': `${type}; charset=utf-8` } });
const desktop = (ch, rel = { windows: win, linux, mac }[ch].version) => ch === 'linux'
  ? { version: rel, commitSha: linuxSha,
    downloadUrl: `https://downloads.cursor.com/grokbot/stable/${linuxSha}/linux/x64/Grok_Bot_${rel}.AppImage`,
    debUrl: `https://downloads.cursor.com/grokbot/stable/${linuxSha}/linux/x64/grok-bot_${rel}_amd64.deb` }
  : { version: rel, commitSha: sha40,
    downloadUrl: `https://downloads.cursor.com/grokbot/stable/${ch === 'windows' ? `win32-x64/${rel}/Grok_Bot_${rel}_Setup.exe` : `darwin-arm64/${rel}/Grok_Bot_${rel}.dmg`}` };
const apple = (fields = {}) => ({
  resultCount: 1,
  results: [{ kind: 'software', wrapperType: 'software', trackId: 6794501026, bundleId: 'co.anysphere.sand', trackName: 'Grok Bot',
    trackViewUrl: 'https://apps.apple.com/us/app/grok-bot/id6794501026?uo=4', currentVersionReleaseDate: '2025-11-11T05:47:21Z',
    version: ios.version, ...fields }],
});
const fakeFeeds = (overrides = {}) => {
  const calls = [];
  return { calls, async fetchImpl(url, options) {
    calls.push({ url, options });
    const ch = Object.keys(urls).find(k => urls[k] === url);
    assert.ok(ch, `Unexpected: ${url}`);
    return overrides[ch] ? overrides[ch](options) : (ch === 'ios' ? json(apple(), 'text/javascript') : json(desktop(ch)));
  } };
};
async function cli(args, fixtures) {
  let stdout = '';
  const code = await main(args, { fetchImpl: fixtures.fetchImpl, stdout: { write: s => { stdout += s; } }, stderr: { write() {} } });
  return { code, stdout };
}

test('CLI offline default, anonymous 4-GET discovery, drift/checksum checks, and fail-closed validation', async () => {
  const idle = fakeFeeds();
  for (const args of [[], ['--help'], ['--online', '--phase', 'other']]) assert.equal((await cli(args, idle)).code, args[0] === '--help' ? 0 : 2);
  assert.equal(idle.calls.length, 0);

  const feeds = fakeFeeds();
  const out = await cli(['--online', '--phase', 'planning'], feeds);
  const parsed = JSON.parse(out.stdout);
  assert.deepEqual([out.code, parsed.schema, parsed.phase, parsed.ok, parsed.artifactsVerified, parsed.channels.androidRenderer.pinned.version],
    [0, 'prokbot-official-channels/v1', 'planning', true, false, android.desktopVersion]);
  assert.deepEqual(feeds.calls.map(x => x.url).sort(), Object.values(urls).sort());
  for (const { options } of feeds.calls) {
    assert.deepEqual([options.method, options.redirect, options.credentials, options.headers], ['GET', 'error', 'omit', { accept: 'application/json' }]);
    assert.ok(options.signal instanceof AbortSignal);
  }

  const newer = `${Number(win.version.split('.')[0]) + 10}.0.0`;
  const drift = await cli(['--online'], fakeFeeds({
    windows: () => json({ ...desktop('windows', newer), sha256: 'a'.repeat(64) }),
    mac: () => json({ ...desktop('mac'), sha256: mac.archive.sha256.toUpperCase() }),
    ios: () => json(apple({ version: '0.0.0' })),
  }));
  const { channels: c } = JSON.parse(drift.stdout);
  assert.deepEqual([drift.code, c.windows.comparison.version, c.windows.comparison.archiveSha256,
    c.androidRenderer.comparison.version, c.mac.comparison.archiveSha256, c.ios.comparison.version],
  [0, 'newer', 'different-artifact', 'newer', 'same', 'older']);

  const wrong = (win.archive.sha256[0] === 'a' ? 'b' : 'a').repeat(64);
  const conflict = await cli(['--online'], fakeFeeds({ windows: () => json({ ...desktop('windows'), sha256: wrong }) }));
  assert.deepEqual([conflict.code, JSON.parse(conflict.stdout).channels.windows.comparison.archiveSha256], [1, 'mismatch']);

  const valid = desktop('windows');
  for (const fields of [{ downloadUrl: valid.downloadUrl.replace('downloads.cursor.com', 'example.invalid') }, { sha256: sha40 }]) {
    const res = await discover(fakeFeeds({ windows: () => json({ ...valid, ...fields }) }));
    assert.deepEqual([res.ok, res.channels.windows.status, res.channels.androidRenderer.status], [false, 'error', 'source-unavailable']);
  }
  const badIos = await discover(fakeFeeds({ ios: () => json(apple({ bundleId: 'com.other' }), 'text/javascript') }));
  assert.deepEqual([badIos.ok, badIos.channels.ios.status, badIos.channels.windows.status], [false, 'error', 'observed']);

  const headers = { 'content-type': 'application/json' };
  const bigStream = () => new Response(new ReadableStream({ start(ctrl) { ctrl.enqueue(new Uint8Array(160 * 1024)); ctrl.close(); } }), { headers });
  for (const [response, msg] of [
    [() => new Response('x', { status: 503 }), /HTTP 503/],
    [() => Response.redirect(win.archive.url), /HTTP 302/],
    [() => new Response('{}', { headers: { 'content-type': 'application/octet-stream' } }), /content type/],
    [bigStream, /byte limit/],
  ]) {
    const res = await discover(fakeFeeds({ mac: response }));
    assert.deepEqual([res.ok, res.channels.mac.status, res.channels.windows.status], [false, 'error', 'observed']);
    assert.match(res.channels.mac.error, msg);
  }
  const stalled = fakeFeeds({
    mac: ({ signal }) => new Response(new ReadableStream({ start(ctrl) { signal.addEventListener('abort', () => ctrl.error(signal.reason), { once: true }); } }), { headers }),
  });
  assert.match((await discover({ ...stalled, deadline: 40 })).channels.mac.error, /timed out/);
});
