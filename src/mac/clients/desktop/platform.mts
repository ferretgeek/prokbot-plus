// Platform window chrome and shell integration. macOS keeps the original inset
// traffic lights; Windows uses the original frameless window with native caption
// buttons drawn by the title-bar overlay, a notification-area icon and a Start menu
// shortcut that carries the toast identity; Linux uses the original frameless
// workspace window with renderer-drawn controls and a standard framed pairing dialog.
import path from 'node:path';
import { linkSync, lstatSync, mkdtempSync, rmdirSync, unlinkSync } from 'node:fs';
import { lstat, readFile } from 'node:fs/promises';

export const isWindows = process.platform === 'win32';
export const isLinux = process.platform === 'linux';
export const APP_USER_MODEL_ID = 'dev.grokbot.local';
export const SHORTCUT_NAME = 'Grok Bot Local.lnk';

// Values of the original Windows client: 52 px chrome minus its divider, and the
// modal dimming layers used while a sheet covers the window.
const OVERLAY_HEIGHT = 51;
const OVERLAY_TONE_HEIGHT = 43;
const COVER = { rgb: [20, 20, 20], alpha: 0.95 };
const TOP_BAR = { rgb: [0, 0, 0], alpha: 0.55 };
const FALLBACK = [24, 24, 24];
const rgb = (hex: string) => /^#[0-9a-f]{6}$/i.test(hex) ? [1, 3, 5].map(at => Number.parseInt(hex.slice(at, at + 2), 16)) : undefined;
const blend = (layer: typeof COVER, hex: string) => {
  const base = rgb(hex) ?? FALLBACK;
  return `#${layer.rgb.map((value, index) => Math.round(value * layer.alpha + base[index] * (1 - layer.alpha))
    .toString(16).padStart(2, '0')).join('')}`;
};
const symbolColor = (hex: string) => {
  const [red, green, blue] = rgb(hex) ?? FALLBACK;
  return (red * 299 + green * 587 + blue * 114) / 1000 < 128 ? '#FFFFFF' : '#000000';
};

export function titleBarOverlay(background: string, tone = false) {
  const color = tone ? blend(TOP_BAR, blend(COVER, background)) : background;
  return { color, symbolColor: symbolColor(color), height: tone ? OVERLAY_TONE_HEIGHT : OVERLAY_HEIGHT };
}

export function windowChrome(background: string, platform = process.platform) {
  if (platform === 'win32') return { frame: false, titleBarStyle: 'hidden' as const, titleBarOverlay: titleBarOverlay(background) };
  if (platform === 'linux') return { frame: false, titleBarStyle: 'default' as const, autoHideMenuBar: true };
  return { frame: true, titleBarStyle: 'hiddenInset' as const, trafficLightPosition: { x: 16, y: 15 } };
}

/** The pairing window keeps its 42 px drag strip on macOS/Windows and uses a normal frame on Linux. */
export function connectWindowChrome(platform = process.platform) {
  if (platform === 'win32') return { frame: false, titleBarStyle: 'hidden' as const, titleBarOverlay: { color: '#111111', symbolColor: '#FFFFFF', height: 42 } };
  if (platform === 'linux') return { frame: true, autoHideMenuBar: true };
  return { titleBarStyle: 'hiddenInset' as const, trafficLightPosition: { x: 16, y: 15 } };
}

type Bounds = { width: number; x: number; height: number; y: number };
type WindowEvent = 'maximize' | 'unmaximize' | 'enter-full-screen' | 'leave-full-screen';
type Workspace = {
  isDestroyed(): boolean;
  setTitleBarOverlay(options: ReturnType<typeof titleBarOverlay>): void;
  isFullScreen(): boolean;
  isMaximized(): boolean;
  on(event: WindowEvent, listener: () => void): void;
  webContents: { send(channel: string, state: { isFullscreen: boolean; isMaximized: boolean }): void };
  minimize(): void;
  show(): void;
  focus(): void;
  unmaximize(): void;
  maximize(): void;
  close(): void;
  getBounds(): Bounds;
  setBounds(bounds: Bounds): void;
};

/** Original window RPCs used by the Windows and Linux renderer's title bar. */
export function windowHandlers<W extends Workspace>(win: W, background: string,
  { platform = process.platform, workArea }: { platform?: NodeJS.Platform; workArea?(win: W): Pick<Bounds, 'width' | 'x'> } = {}) {
  let color = background;
  let tone = false;
  const customChrome = platform !== 'darwin';
  const overlay = platform === 'win32';
  const apply = () => { if (overlay && !win.isDestroyed()) win.setTitleBarOverlay(titleBarOverlay(color, tone)); };
  const state = () => ({ isFullscreen: win.isFullScreen(), isMaximized: win.isMaximized() });
  if (customChrome) for (const event of ['maximize', 'unmaximize', 'enter-full-screen', 'leave-full-screen'] as const)
    win.on(event, () => { if (!win.isDestroyed()) win.webContents.send('dune-rpc:main:e:window-state', state()); });
  return {
    setBackground(value: string) { color = value; apply(); },
    handlers: customChrome ? {
      getWindowState: state,
      minimizeWindow: () => { win.minimize(); return null; },
      focusWindow: () => { win.show(); win.focus(); return null; },
      toggleMaximizeWindow: () => { if (win.isMaximized()) win.unmaximize(); else win.maximize(); return null; },
      closeWindow: () => { win.close(); return null; },
      resizeWindowWidth: ({ deltaWidth }: { deltaWidth: number }) => {
        if (!Number.isFinite(deltaWidth) || win.isMaximized() || win.isFullScreen()) return null;
        const bounds = win.getBounds();
        const area = workArea?.(win) ?? bounds;
        const width = Math.max(720, Math.min(area.width, Math.round(bounds.width + deltaWidth)));
        win.setBounds({ ...bounds, width, x: Math.min(bounds.x, area.x + area.width - width) });
        return null;
      },
      setTitleBarOverlayTone: ({ isOverlayTone }: { isOverlayTone: boolean }) => { tone = isOverlayTone === true; apply(); return null; },
    } : {},
  };
}

/** A side-by-side install shares userData, but the legacy install keeps the OS registrations. */
export async function canRegisterDesktopIntegration({ isolatedProfile, platform = process.platform, execPath = process.execPath }:
  { isolatedProfile?: boolean; platform?: NodeJS.Platform; execPath?: string }) {
  if (isolatedProfile) return false;
  if (platform !== 'win32') return true;
  const directory = path.dirname(execPath);
  const file = path.join(directory, '.grokbot-installation.json');
  let stat: import('node:fs').Stats;
  try { stat = await lstat(file); }
  catch (error) { return (error as NodeJS.ErrnoException).code === 'ENOENT'; } // Portable build: no installer receipt.
  if (!stat.isFile() || stat.size > 4 * 1024 * 1024) return false;
  try {
    const receipt = JSON.parse(await readFile(file, 'utf8'));
    return receipt.format === 1 && receipt.appId === APP_USER_MODEL_ID &&
      receipt.directory?.toLowerCase() === directory.toLowerCase() && !Object.hasOwn(receipt, 'sideBySideOf');
  } catch { return false; }
}

/** Windows delivers toasts only for an app with a Start menu shortcut carrying its AppUserModelID. */
export function ensureStartMenuShortcut({ app, shell, execPath = process.execPath }: {
  app: { getPath(name: 'appData'): string };
  shell: {
    readShortcutLink(link: string): { target: string; appUserModelId?: string };
    writeShortcutLink(link: string, operation: 'create' | 'update', options: {
      appUserModelId: string; target?: string; cwd?: string; description?: string; icon?: string; iconIndex?: number;
    }): boolean;
  };
  execPath?: string;
}) {
  const link = path.join(app.getPath('appData'), 'Microsoft', 'Windows', 'Start Menu', 'Programs', SHORTCUT_NAME);
  const stat = lstatSync(link, { throwIfNoEntry: false });
  if (stat) {
    if (!stat.isFile()) return false;
    let current: ReturnType<typeof shell.readShortcutLink>;
    try { current = shell.readShortcutLink(link); } catch { return false; }
    if (typeof current?.target !== 'string' || path.resolve(current.target).toLowerCase() !== execPath.toLowerCase() ||
        current.appUserModelId === APP_USER_MODEL_ID) return false;
    if (!shell.writeShortcutLink(link, 'update', { appUserModelId: APP_USER_MODEL_ID })) throw new Error('Could not update the Start menu shortcut');
    return true;
  }
  const options = { target: execPath, cwd: path.dirname(execPath), description: 'Grok Bot Local',
    icon: execPath, iconIndex: 0, appUserModelId: APP_USER_MODEL_ID };
  // Electron's create mode overwrites. Publish the finished link only if the destination is still free.
  const stage = mkdtempSync(path.join(path.dirname(link), '.grokbot-link-'));
  const pending = path.join(stage, SHORTCUT_NAME);
  const cleanup = () => {
    try { unlinkSync(pending); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    rmdirSync(stage);
  };
  try {
    if (!shell.writeShortcutLink(pending, 'create', options)) throw new Error('Could not create the Start menu shortcut');
    try { linkSync(pending, link); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false; throw error; }
    return true;
  } finally {
    cleanup();
  }
}

type TrayActions<M> = {
  setToolTip(value: string): void;
  setContextMenu(menu: M): void;
  on(event: 'click', handler: () => void): void;
};

export function createTray<Image, M, T extends TrayActions<M>>({
  Tray, Menu, nativeImage, clientRoot, show, quit, text, platform = process.platform,
}: {
  Tray: new (icon: Image) => T;
  Menu: { buildFromTemplate(items: ({ label: string; click(): void } | { type: 'separator' })[]): M };
  nativeImage: { createFromPath(path: string): Image };
  clientRoot: string;
  show(): void;
  quit(): void;
  text(zh: string, en: string): string;
  platform?: NodeJS.Platform;
}) {
  const icon = platform === 'win32' ? 'icon.ico' : 'icon.png';
  const tray = new Tray(nativeImage.createFromPath(path.join(clientRoot, icon)));
  tray.setToolTip('Grok Bot');
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: text('打开 Grok Bot', 'Open Grok Bot'), click: show },
    { type: 'separator' },
    { label: text('退出', 'Quit'), click: quit },
  ]));
  tray.on('click', show);
  return tray;
}

export function initialLink(argv: readonly string[]) {
  return argv.find(value => typeof value === 'string' && value.startsWith('grokbot-local:')) ?? null;
}
