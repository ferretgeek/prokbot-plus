import { externalHttpUrl } from './external-url.mjs';

type EditAction = 'undo' | 'redo' | 'cut' | 'copy' | 'paste' | 'selectAll';
type Context<Frame> = {
  linkURL: string;
  isEditable: boolean;
  editFlags: Record<`can${Capitalize<EditAction>}`, boolean>;
  selectionText?: string;
  frame?: Frame | null;
};
type LinkWindow<Frame> = {
  webContents: Record<EditAction, () => void> & {
    getURL(): string;
    setWindowOpenHandler(handler: (details: { url: string }) => { action: 'deny' }): void;
    on(event: 'will-navigate', handler: (event: { preventDefault(): void }, url: string) => void): void;
    on(event: 'context-menu', handler: (event: unknown, params: Context<Frame>) => void): void;
  };
};
type Item = { type: 'separator' } | { label: string; click(): void; enabled?: boolean; accelerator?: string };
type Options<W, Frame> = {
  openExternal(url: string): unknown;
  clipboard: { writeText(value: string): void };
  Menu: { buildFromTemplate(items: Item[]): { popup(options: { window: W; frame?: Frame }): void } };
  text(zh: string, en: string): string;
};

export function installExternalLinks<W extends LinkWindow<Frame>, Frame>(window: W, { openExternal, clipboard, Menu, text }: Options<W, Frame>) {
  const open = (value: unknown) => {
    const target = externalHttpUrl(value);
    if (target) void Promise.resolve(openExternal(target)).catch(() => {});
  };
  window.webContents.setWindowOpenHandler(({ url }) => { open(url); return { action: 'deny' }; });
  window.webContents.on('will-navigate', (event, url) => {
    if (url === window.webContents.getURL()) return;
    event.preventDefault(); open(url);
  });
  window.webContents.on('context-menu', (_event, params) => {
    const template: Item[] = [];
    const link = externalHttpUrl(params.linkURL);
    if (link) template.push(
      { label: text('打开链接', 'Open Link'), click: () => open(link) },
      { label: text('复制链接地址', 'Copy Link Address'), click: () => clipboard.writeText(link) },
    );
    if (params.isEditable) {
      if (template.length) template.push({ type: 'separator' });
      for (const [action, label, english, flag, shortcut] of [
        ['undo', '撤销', 'Undo', 'canUndo', 'CmdOrCtrl+Z'],
        ['redo', '重做', 'Redo', 'canRedo', 'Shift+CmdOrCtrl+Z'],
        ['cut', '剪切', 'Cut', 'canCut', 'CmdOrCtrl+X'],
        ['copy', '复制', 'Copy', 'canCopy', 'CmdOrCtrl+C'],
        ['paste', '粘贴', 'Paste', 'canPaste', 'CmdOrCtrl+V'],
        ['selectAll', '全选', 'Select All', 'canSelectAll', 'CmdOrCtrl+A'],
      ] as const) template.push({ label: text(label, english), enabled: params.editFlags[flag],
        accelerator: shortcut, click: () => window.webContents[action]() });
    } else if (params.selectionText?.trim()) {
      if (template.length) template.push({ type: 'separator' });
      template.push({ label: text('复制', 'Copy'), click: () => window.webContents.copy() });
    }
    if (template.length) Menu.buildFromTemplate(template).popup({ window, frame: params.frame ?? undefined });
  });
}
