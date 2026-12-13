import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { installExternalLinks } from '../clients/desktop/external-links.mjs';
import { externalHttpUrl } from '../clients/desktop/external-url.mjs';

test('external links allow only credential-free HTTP(S) across URL parser and Electron hooks', async () => {
  for (const [inp, exp] of [
    ['https://example.com/', 'https://example.com/'],
    ['file:///etc/passwd', null],
    ['javascript:alert(1)', null],
    ['https://user:pass@example.com/', null],
  ]) assert.equal(externalHttpUrl(inp), exp, inp);

  const contents = new EventEmitter();
  const opened = [];
  const copied = [];
  contents.getURL = () => 'file:///app/index.html';
  contents.setWindowOpenHandler = cb => { contents.newWindow = cb; };
  let menu;
  installExternalLinks({ webContents: contents }, {
    openExternal: async v => opened.push(v),
    clipboard: { writeText: v => copied.push(v) },
    Menu: { buildFromTemplate: items => ({ popup: () => { menu = items; } }) },
    text: (_zh, en) => en,
  });
  assert.deepEqual(contents.newWindow({ url: 'https://example.com/new' }), { action: 'deny' });
  let prevented = 0;
  contents.emit('will-navigate', { preventDefault: () => prevented++ }, 'https://example.com/page');
  contents.newWindow({ url: 'file:///etc/passwd' });
  contents.emit('context-menu', {}, { linkURL: 'https://example.com/ctx', selectionText: '', isEditable: false });
  menu[0].click();
  menu[1].click();
  await new Promise(r => setImmediate(r));
  assert.deepEqual(
    [prevented, opened, copied],
    [1, ['https://example.com/new', 'https://example.com/page', 'https://example.com/ctx'], ['https://example.com/ctx']],
  );
});
