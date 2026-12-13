import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import {
  createHtmlPreview, HTML_PREVIEW_CSP, HTML_PREVIEW_PRIVILEGES,
  installHtmlPreviewNavigationGuard, parseHtmlPreviewUrl, shouldCancelDesktopRequest,
} from '../clients/desktop/html-preview.mjs';

const server = 'https://host.example.test';
const html = '<!doctype html><p>预览</p>';
const previewUrl = p => `sand-html-preview://attachment/${encodeURIComponent(p)}`;

test('desktop HTML preview privileges, traffic/navigation guards, CSP/errors, and reader contract', async () => {
  assert.deepEqual(HTML_PREVIEW_PRIVILEGES, { scheme: 'sand-html-preview', privileges: { standard: true, secure: true } });
  const url = previewUrl('/exports/demo.html');
  for (const [u, wc, blocked] of [
    ['file:///app/index.html', 1, false], [`${server}/api/listAgents`, 1, false],
    [url, 1, false], ['https://example.com', 1, true], [url, 2, true],
  ]) assert.equal(shouldCancelDesktopRequest({ url: u, webContentsId: wc }, { server, mainWebContentsId: 1 }), blocked, u);

  const webContents = new EventEmitter();
  installHtmlPreviewNavigationGuard({ webContents });
  const allows = (from, to, isMainFrame = false) => {
    let prevented = false;
    webContents.emit('will-frame-navigate', { isMainFrame, frame: { url: from }, url: to, preventDefault: () => { prevented = true; } });
    return !prevented;
  };
  assert.deepEqual([allows(url, 'https://example.com'), allows(url, previewUrl('a.htm')), allows(url, 'https://example.com', true)],
    [false, true, true]);

  const mainSrc = await readFile(new URL('../clients/desktop/main.mjs', import.meta.url), 'utf8');
  assert.ok(mainSrc.indexOf('registerSchemesAsPrivileged([HTML_PREVIEW_PRIVILEGES])') < mainSrc.indexOf('app.whenReady()'));
  assert.match(mainSrc, /stopConnection\(\)\s*\{\s*htmlPreview\.clearReader\(\)/);
  assert.deepEqual(parseHtmlPreviewUrl(previewUrl('/exports/中文 %2F.HTM')), { ok: true, path: '/exports/中文 %2F.HTM' });
  for (const [u, status] of [
    ['https://attachment/demo.html', 400], ['sand-html-preview://other/demo.html', 404],
    [previewUrl('/exports/demo.html.pdf'), 404], ['sand-html-preview://attachment/%E0%A4%A', 400],
  ]) assert.deepEqual(parseHtmlPreviewUrl(u), { ok: false, status }, u);

  assert.match(HTML_PREVIEW_CSP, /connect-src 'none'.*frame-src 'none'.*sandbox allow-scripts/);
  const preview = createHtmlPreview();
  const req = new Request(previewUrl('demo.html'));
  const seen = [];
  preview.setReader(({ path }) => (seen.push(path), { kind: 'bytes', bytes: new TextEncoder().encode(html) }));
  for (const method of ['GET', 'HEAD']) {
    const res = await preview.handleRequest(new Request(previewUrl('file:///exports/%E8%8D%89%20稿.HTM'), { method }));
    assert.deepEqual(
      [res.status, res.headers.get('cache-control'), res.headers.get('content-security-policy'), await res.text()],
      [200, 'no-store', HTML_PREVIEW_CSP, method === 'GET' ? html : ''],
    );
  }
  assert.deepEqual(seen, ['file:///exports/%E8%8D%89%20稿.HTM', 'file:///exports/%E8%8D%89%20稿.HTM']);
  preview.clearReader();
  for (const [input, status] of [[new Request(previewUrl('demo.txt')), 404], [new Request(req, { method: 'POST' }), 405], [req, 503]]) {
    assert.equal((await preview.handleRequest(input)).status, status);
  }
  preview.setReader(() => ({ kind: 'too-large', size: 30_000_000 }));
  assert.equal((await preview.handleRequest(req)).status, 404);
  preview.setReader(async () => { throw new Error('boom'); });
  assert.equal((await preview.handleRequest(req)).status, 503);
});
