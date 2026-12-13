import { t, html } from './i18n.js';
import { $, node, item, badge, menu, empty, button, toggle, confirmAction, dialog, errorText, type PageContext } from './ui.js';
import { icon } from './icons.js';
import { createConnectorForm, type Connector, type ConnectorApi } from './connector-form.js';
import { appCopy, createAppPackage, type PackageApi } from './app-package.js';
import { createCursorPlugins, type CursorApi } from './cursor-plugins.js';

type Copy = Parameters<typeof appCopy>[0];
type Capability = { name?: Copy; description?: Copy; id?: string };
type App = {
  id: string; name: Copy; description?: Copy; kind: string; builtin?: boolean; pluginId?: string;
  auth: { type: string; hasCredential?: boolean }; enabled: boolean; installed: boolean;
  authorizationStatus: string; connectionStatus?: string; hasCredential?: boolean; previous?: string | null;
  iconDataUrl?: string | null; version?: string; toolCount?: number; skills?: Capability[]; tools?: Capability[];
  url?: string; lastError?: string; error?: string; allowedBotIds?: string[] | null;
};
type Action = 'configure' | 'export' | 'edit' | 'restore' | 'delete' | 'authorize' | 'connect' | 'disconnect' | 'test';
type Endpoint = `/admin/api/apps/${string}`;
type AppsApi = {
  (path: '/admin/api/apps'): Promise<{ apps: App[]; redirectUri: string }>;
  (path: Endpoint): Promise<Connector>;
  (path: Endpoint, options: { method: 'PATCH'; body: { enabled: boolean } | { restore: 'previous' } } | { method: 'DELETE' }): Promise<unknown>;
  (path: `${Endpoint}/authorize`, options: { method: 'POST'; body: { returnTo: 'admin' } }): Promise<{ authorizationUrl: string }>;
  (path: `${Endpoint}/authorize`, options: { method: 'POST'; body: { secret: string } | Record<string, never> }): Promise<unknown>;
  (path: `${Endpoint}/disconnect`, options: { method: 'POST' }): Promise<unknown>;
  (path: `${Endpoint}/test`, options: { method: 'POST' }): Promise<{ ok: boolean; error?: string; toolCount?: number }>;
} & ConnectorApi & PackageApi & CursorApi;

const statusNames: Record<string, string> = { connected: '已授权', needs_auth: '需要授权', disconnected: '未连接', error: '连接错误' };

function botAccessSummary(app: App) {
  if (!Array.isArray(app.allowedBotIds)) return t('全部 Bot');
  if (!app.allowedBotIds.length) return t('无 Bot 可用');
  return app.allowedBotIds.length === 1 ? t('仅 1 个 Bot') : t('仅 {0} 个 Bot', app.allowedBotIds.length);
}

export function createApps(context: PageContext<AppsApi>) {
  const { api, toast, act } = context;
  $('[data-panel=apps]').innerHTML = html(`<header class="page-header"><h1>应用</h1><div class="page-actions"><button id="refresh-connectors" class="icon-btn" type="button" aria-label="刷新">${icon('refresh')}</button><button id="app-import" class="btn" type="button">导入</button><button id="add-connector" class="btn btn-primary" type="button">添加应用</button></div></header>
    <section class="section"><p id="connectors-error" class="error" role="alert" hidden></p><div id="connector-list" class="card"></div></section>
    <dialog id="connector-dialog" class="dialog wide"></dialog>
    <dialog id="connector-authorize-dialog" class="dialog"><form id="connector-authorize-form">
      <div class="dialog-head"><h2 id="connector-authorize-title">授权应用</h2><button class="icon-btn" type="button" data-close aria-label="关闭">${icon('close')}</button></div>
      <div class="dialog-body"><label class="field">访问凭证<input id="connector-secret" type="password" required autocomplete="new-password" data-private /></label><p id="connector-authorize-error" class="error" role="alert" hidden></p></div>
      <div class="dialog-foot"><button type="button" class="btn" data-close>取消</button><button type="submit" class="btn btn-primary">保存授权</button></div>
    </form></dialog>`);
  let redirectUri = '';
  let pending = false;
  let authorizing: string | null = null;
  const authorizeDialog = dialog($<HTMLDialogElement>('#connector-authorize-dialog'));
  const editor = createConnectorForm({ ...context, onSave: load, getRedirectUri: () => redirectUri });
  const packages = createAppPackage({ ...context, onSave: load });
  const cursorPlugins = createCursorPlugins(context);

  async function run(app: App, action: Action) {
    const id = encodeURIComponent(app.id);
    const name = appCopy(app.name);
    const endpoint: Endpoint = `/admin/api/apps/${id}`;
    if (action === 'configure') return packages.configure(app);
    if (action === 'export') return packages.export(app);
    if (action === 'edit') return editor.open(await api(endpoint));
    if (action === 'restore') { await api(endpoint, { method: 'PATCH', body: { restore: 'previous' } }); return load(); }
    if (action === 'delete') {
      if (!await confirmAction({ title: t('删除“{0}”？', name), action: t('删除应用') })) return;
      await api(endpoint, { method: 'DELETE' }); toast(t('应用已删除')); return load();
    }
    if (action === 'authorize' && app.auth.type !== 'oauth2') {
      authorizing = app.id;
      $<HTMLInputElement>('#connector-secret').value = ''; $('#connector-authorize-error').hidden = true;
      $('#connector-authorize-title').textContent = t('授权 {0}', name);
      authorizeDialog.showModal(); $<HTMLInputElement>('#connector-secret').focus(); return;
    }
    if (action === 'authorize') {
      const url = new URL((await api(`${endpoint}/authorize`, { method: 'POST', body: { returnTo: 'admin' } })).authorizationUrl);
      if (!['http:', 'https:'].includes(url.protocol)) throw new Error(t('授权地址无效'));
      return location.assign(url.href);
    }
    if (action === 'connect') { await api(`${endpoint}/authorize`, { method: 'POST', body: {} }); toast(t('应用已连接')); return load(); }
    if (action === 'disconnect') { await api(`${endpoint}/disconnect`, { method: 'POST' }); toast(t('应用授权已断开')); return load(); }
    const result = await api(`${endpoint}/test`, { method: 'POST' });
    await load();
    if (!result.ok) throw new Error(result.error || t('连接测试未通过'));
    toast(t('连接成功，发现 {0} 个工具', result.toolCount));
  }
  function capabilityList(title: string, entries?: Capability[]) {
    if (!entries?.length) return null;
    const details = node('details', 'connector-tools');
    const list = node('ul');
    details.append(node('summary', '', t(title, entries.length)));
    for (const entry of entries) list.append(node('li', '', [appCopy(entry.name) || entry.id, appCopy(entry.description)].filter(Boolean).join(' — ')));
    details.append(list); return details;
  }
  function row(app: App) {
    const name = appCopy(app.name);
    const builtin = app.kind === 'builtin' || app.builtin;
    const packaged = app.kind === 'package' || Boolean(app.pluginId);
    const auth = app.auth?.type || 'none';
    const disabled = app.enabled === false;
    const credential = app.hasCredential || app.auth?.hasCredential;
    const state = disabled ? '已停用' : builtin ? '已启用' : app.installed && auth === 'none' ? '已连接' : statusNames[app.authorizationStatus] || '尚未连接';
    const badges = [badge(t(state), ['已连接', '已授权', '已启用'].includes(state) ? 'success' : app.authorizationStatus === 'error' ? 'danger' : '')];
    if (builtin) badges.push(badge(t('内置')));
    if (app.connectionStatus === 'error') badges.push(badge(t('连接失败'), 'danger'));
    const actions: [Action, string][] = [];
    if (!builtin) {
      actions.push([packaged ? 'configure' : 'edit', packaged ? '配置' : '编辑'], ['export', '导出应用']);
      if (app.installed) actions.push(['test', '测试连接']);
      if (auth !== 'none') actions.push(['authorize', credential ? '重新授权' : '授权']);
      else if (!app.installed) actions.push(['connect', '连接']);
      if (app.installed || credential) actions.push(['disconnect', '断开授权']);
      if (app.previous) actions.push(['restore', '恢复上一版']);
      actions.push(['delete', '删除']);
    }
    const controls = [];
    const enabled = toggle(!disabled, `${name} · ${t('启用')}`);
    enabled.onchange = () => act(enabled, async () => {
      try { await api(`/admin/api/apps/${encodeURIComponent(app.id)}`, { method: 'PATCH', body: { enabled: enabled.checked } }); }
      finally { await load(); }
    });
    controls.push(enabled);
    const priorities: Action[] = credential ? ['configure', 'edit', 'authorize'] : ['authorize', 'connect', 'configure', 'edit'];
    const preferred = priorities.map(key => actions.find(([action]) => action === key)).find(entry => entry !== undefined);
    if (preferred) {
      const [primaryKey, label] = preferred;
      const primary = button(t(label), { size: 'sm' });
      primary.setAttribute('aria-label', `${t(label)} ${name}`);
      primary.disabled = disabled && ['authorize', 'connect'].includes(primaryKey);
      primary.onclick = () => act(primary, () => run(app, primaryKey)); controls.push(primary);
    }
    if (actions.length) controls.push(menu(t('{0} 的更多操作', name), actions.filter(([action]) => action !== preferred?.[0]).map(([action, label]) => ({
      label: t(label), danger: action === 'delete', disabled: disabled && ['test', 'connect', 'authorize'].includes(action),
      run: trigger => act(trigger, () => run(app, action)) }))));
    const valid = /^data:image\/(png|jpeg|webp);base64,/.test(app.iconDataUrl || '');
    const meta = [
      app.version,
      Number.isInteger(app.toolCount) && t('{0} 个工具', app.toolCount),
      app.skills?.length && t('{0} 个技能', app.skills.length),
      !builtin && !packaged && botAccessSummary(app),
    ].filter(Boolean);
    const element = item({ image: valid ? app.iconDataUrl ?? undefined : '', icon: builtin ? 'bolt' : 'plug', title: name, badges,
      description: appCopy(app.description), meta: meta.length ? [meta.join(' · ')] : [], actions: controls });
    element.classList.add('connector-row'); element.dataset.appId = app.id;
    const content = $('.item-copy', element);
    if (app.url && !packaged && !builtin) { const url = node('p', 'item-meta', app.url); url.dataset.private = ''; content.append(url); }
    if (app.lastError || app.error) content.append(node('p', 'error', app.lastError || app.error));
    for (const section of [capabilityList('工具（{0}）', app.tools), capabilityList('附带技能（{0}）', app.skills)]) if (section) content.append(section);
    return element;
  }
  async function load() {
    if (pending) return;
    pending = true;
    try {
      await Promise.all([
        api('/admin/api/apps').then(r => { redirectUri = r.redirectUri || ''; $('#connectors-error').hidden = true; $('#connector-list').replaceChildren(...(r.apps.length ? r.apps.map(row) : [empty(t('还没有添加应用'))])); }).catch(e => errorText('#connectors-error', e)),
        cursorPlugins.load(),
      ]);
    } finally { pending = false; }
  }
  $<HTMLButtonElement>('#app-import').onclick = () => packages.import();
  $<HTMLButtonElement>('#add-connector').addEventListener('click', () => editor.open());
  $<HTMLButtonElement>('#refresh-connectors').addEventListener('click', event => act(event.currentTarget as HTMLButtonElement, load));
  authorizeDialog.addEventListener('close', () => { $<HTMLInputElement>('#connector-secret').value = ''; authorizing = null; });
  $<HTMLFormElement>('#connector-authorize-form').addEventListener('submit', event => {
    event.preventDefault(); act(event.submitter as HTMLButtonElement, async () => {
      try {
        if (!authorizing) return;
        await api(`/admin/api/apps/${encodeURIComponent(authorizing)}/authorize`, { method: 'POST', body: { secret: $<HTMLInputElement>('#connector-secret').value } });
        authorizeDialog.close(); toast(t('应用授权已保存')); await load();
      } catch (error) { errorText('#connector-authorize-error', error); }
    });
  });
  return { load, reset() { redirectUri = ''; authorizing = null; editor.reset(); packages.reset(); cursorPlugins.reset(); authorizeDialog.close(); $('#connector-list').replaceChildren(); } };
}
