import { t, html } from './i18n.js';
import { $, node, item, badge, menu, empty, toggle, confirmAction, dialog, errorText, type PageContext } from './ui.js';
import { icon } from './icons.js';

type Detail = { id: string; name: string; description?: string };
type Skill = Detail & { disableModelInvocation?: boolean };
type Subagent = Detail & { isBackground?: boolean; readonly?: boolean };
type Plugin = Detail & {
  displayName?: string; version?: string; current?: string; previous?: string | null; installPath?: string;
  enabled?: boolean; installed?: boolean; skills?: Skill[]; agents?: Subagent[];
  skillCount?: number; hiddenSkillCount?: number; visibleSkillCount?: number; agentCount?: number;
};
type Preview = Plugin & { files?: { path: string }[]; fileCount?: number };
type Payload = { files: unknown[] };
export type CursorApi = {
  (path: '/admin/api/cursor-plugins'): Promise<Plugin[]>;
  (path: '/admin/api/cursor-plugins/preview', options: { method: 'POST'; body: Payload }): Promise<Preview>;
  (path: '/admin/api/cursor-plugins', options: { method: 'POST'; body: Payload }): Promise<unknown>;
  (path: '/admin/api/cursor-plugins/sync', options: { method: 'POST'; body: Record<string, never> }): Promise<unknown>;
  (path: `/admin/api/cursor-plugins/${string}`, options: { method: 'DELETE' } | { method: 'PATCH'; body: { enabled: boolean } | { installed: true } | { restore: 'previous' } }): Promise<unknown>;
};

const MAX_FILES = 4096;
const MAX_BYTES = 32 * 1024 * 1024;
const MAX_JSON_BYTES = 48 * 1024 * 1024;
const PREVIEW_LIMIT = 200;
const IGNORED = new Set(['.git', 'node_modules', '.DS_Store']);

function encodeBytes(buffer: ArrayBuffer) {
  const bytes = new Uint8Array(buffer);
  if (!bytes.includes(0)) {
    try { return { encoding: 'utf8', content: new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes) }; } catch {}
  }
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return { encoding: 'base64', content: btoa(bin) };
}

function skillSummary(p: Plugin) {
  const skills = p.skills ?? [];
  const total = p.skillCount !== undefined && Number.isInteger(p.skillCount) ? p.skillCount : skills.length;
  const hidden = p.hiddenSkillCount !== undefined && Number.isInteger(p.hiddenSkillCount) ? p.hiddenSkillCount : skills.filter(s => s.disableModelInvocation).length;
  const visible = Number.isInteger(p.visibleSkillCount) ? p.visibleSkillCount : total - hidden;
  return !total ? t('0 项技能') : hidden > 0 ? t('共 {0} 项技能，{1} 项可见 / {2} 项隐藏', total, visible, hidden) : t('共 {0} 项技能', total);
}

function detailList<T extends Detail>(summary: string, items: T[] | undefined, badgesFor: (entry: T) => Node[]) {
  if (!items?.length) return null;
  const details = node('details', 'connector-tools');
  const list = node('ul', 'cursor-plugin-detail-list');
  details.append(node('summary', '', summary), list);
  for (const entry of items) {
    const li = node('li', 'cursor-plugin-detail-item');
    li.append(node('span', 'cursor-plugin-detail-name', entry.name || entry.id), ...badgesFor(entry));
    if (entry.description) li.append(node('span', 'cursor-plugin-detail-desc', ` — ${entry.description}`));
    list.append(li);
  }
  return details;
}
const skillDetails = (s?: Skill[]) => detailList(t('技能清单（{0}）', s?.length ?? 0), s, x => x.disableModelInvocation ? [badge(t('隐藏'), 'warn')] : []);
const agentDetails = (a?: Subagent[]) => detailList(t('子代理清单（{0}）', a?.length ?? 0), a, x => [x.isBackground && badge(t('后台'), 'accent'), x.readonly && badge(t('只读'))].filter((entry): entry is HTMLSpanElement => Boolean(entry)));

async function readDirectoryPackage(entries: File[]) {
  const norm = entries.map(file => ({ file, segments: (file.webkitRelativePath || file.name || '').replaceAll('\\', '/').split('/').filter(Boolean) })).filter(e => e.segments.length);
  if (!norm.length) throw new Error(t('所选目录为空'));
  const first = norm[0].segments[0];
  const strip = norm.every(e => e.segments.length >= 2 && e.segments[0] === first);
  const selected = [];
  let totalBytes = 0;
  for (const { file, segments } of norm) {
    const rel = strip ? segments.slice(1) : segments;
    if (!rel.length || rel.some(s => IGNORED.has(s))) continue;
    if (selected.length >= MAX_FILES) throw new Error(t('Cursor 插件文件数量超过上限（最多 {0} 个）', MAX_FILES));
    totalBytes += file.size;
    if (totalBytes > MAX_BYTES) throw new Error(t('Cursor 插件总大小超过 32 MiB 上限'));
    selected.push({ path: rel.join('/'), file });
  }
  if (!selected.length) throw new Error(t('所选目录中没有可导入的文件'));
  selected.sort((a, b) => a.path.localeCompare(b.path));
  const files = [];
  for (const entry of selected) files.push({ path: entry.path, ...encodeBytes(await entry.file.arrayBuffer()) });
  return { files };
}

async function readJsonPackage(file: File) {
  if (file.size > MAX_JSON_BYTES) throw new Error(t('文件过大'));
  let payload: unknown;
  try { payload = JSON.parse(await file.text()); } catch { throw new Error(t('JSON 格式无效')); }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload) || !('files' in payload) || !Array.isArray(payload.files)) throw new Error(t('Cursor 插件 JSON 缺少有效的 files 字段'));
  if (payload.files.length > MAX_FILES) throw new Error(t('Cursor 插件文件数量超过上限（最多 {0} 个）', MAX_FILES));
  return payload as Payload;
}

export function createCursorPlugins({ api, toast, act }: PageContext<CursorApi>) {
  const host = document.createElement('div');
  host.innerHTML = html(`<section id="cursor-plugins-section" class="section">
    <div class="section-head"><h2 class="section-title">Cursor 插件（.cursor-plugin）</h2>
      <div class="section-actions"><button id="cursor-plugin-sync" class="btn btn-sm" type="button">重新同步</button>
        <button id="cursor-plugin-import-dir" class="btn btn-sm" type="button">导入目录</button>
        <button id="cursor-plugin-import-json" class="btn btn-sm" type="button">导入 JSON</button></div></div>
    <p class="section-note">无需 MCP 连接器的整包插件，为 Bot 提供技能与子代理，并自动在客户端「管理插件和技能」展示。</p>
    <p id="cursor-plugins-error" class="error" role="alert" hidden></p><div id="cursor-plugin-list" class="card"></div></section>
    <input id="cursor-plugin-dir-input" type="file" webkitdirectory multiple hidden />
    <input id="cursor-plugin-json-input" type="file" accept=".json,application/json" hidden />
    <dialog id="cursor-plugin-preview-dialog" class="dialog wide">
      <div class="dialog-head"><h2 id="cursor-plugin-preview-title">导入 Cursor 插件</h2>
        <button class="icon-btn" type="button" data-close aria-label="关闭">${icon('close')}</button></div>
      <div class="dialog-body"><div id="cursor-plugin-preview-content" class="preview"></div>
        <details class="disclosure boxed"><summary id="cursor-plugin-preview-files-summary">文件清单</summary>
          <ul id="cursor-plugin-preview-files" class="plain-list cursor-plugin-detail-list"></ul></details>
        <p id="cursor-plugin-preview-error" class="error" role="alert" hidden></p></div>
      <div class="dialog-foot"><button class="btn" type="button" data-close>取消</button>
        <button id="cursor-plugin-publish" class="btn btn-primary" type="button">确认导入</button></div></dialog>`);
  $('[data-panel=apps]').append(...host.childNodes);

  const previewDialog = dialog($<HTMLDialogElement>('#cursor-plugin-preview-dialog'));
  let candidate: Payload | null = null;
  let loadSeq = 0;
  previewDialog.addEventListener('close', () => { candidate = null; $('#cursor-plugin-preview-error').hidden = true; });

  async function runAction(plugin: Plugin, action: 'install' | 'restore' | 'sync' | 'delete') {
    const id = encodeURIComponent(plugin.id);
    const name = plugin.displayName || plugin.name;
    if (action === 'install') { await api(`/admin/api/cursor-plugins/${id}`, { method: 'PATCH', body: { installed: true } }); toast(t('已重新添加到客户端')); }
    else if (action === 'restore') { await api(`/admin/api/cursor-plugins/${id}`, { method: 'PATCH', body: { restore: 'previous' } }); toast(t('配置已保存')); }
    else if (action === 'sync') { await api('/admin/api/cursor-plugins/sync', { method: 'POST', body: {} }); toast(t('已同步')); }
    else if (action === 'delete') {
      if (!await confirmAction({ title: t('删除“{0}”？', name), message: t('此 Cursor 插件及其附带技能和子代理将从 Host 移除。'), action: t('删除') })) return;
      await api(`/admin/api/cursor-plugins/${id}`, { method: 'DELETE' });
      toast(t('Cursor 插件已删除'));
    }
    return load();
  }

  function row(plugin: Plugin) {
    const name = plugin.displayName || plugin.name;
    const disabled = plugin.enabled === false;
    const removedInClient = !disabled && plugin.installed === false;
    const rev = plugin.current ? plugin.current.slice(0, 12) : '';
    const agentCount = Number.isInteger(plugin.agentCount) ? plugin.agentCount : (plugin.agents?.length ?? 0);
    const meta = [plugin.version && t('版本 {0}', plugin.version), rev && t('修订 {0}', rev), skillSummary(plugin), t('{0} 个子代理', agentCount)].filter(Boolean);
    const enabled = toggle(!disabled, `${name} · ${t('启用')}`);
    enabled.onchange = () => act(enabled, async () => {
      try { await api(`/admin/api/cursor-plugins/${encodeURIComponent(plugin.id)}`, { method: 'PATCH', body: { enabled: enabled.checked } }); toast(t(enabled.checked ? '已启用' : '已停用')); }
      finally { await load(); }
    });
    const badges = [badge(t(disabled ? '已停用' : '已启用'), disabled ? '' : 'success')];
    if (removedInClient) badges.push(badge(t('客户端已移除')));
    const menuItems: Parameters<typeof menu>[1] = [
      removedInClient && { label: t('重新添加到客户端'), run: el => act(el, () => runAction(plugin, 'install')) },
      Boolean(plugin.previous) && { label: t('恢复上一版'), run: el => act(el, () => runAction(plugin, 'restore')) },
      { label: t('重新同步'), run: el => act(el, () => runAction(plugin, 'sync')) },
      { label: t('删除'), danger: true, run: el => act(el, () => runAction(plugin, 'delete')) },
    ];
    const el = item({
      icon: 'package', title: name, badges,
      description: plugin.description || '', meta: meta.length ? [meta.join(' · ')] : [], actions: [enabled, menu(t('{0} 的更多操作', name), menuItems)],
    });
    el.classList.add('cursor-plugin-row');
    el.dataset.cursorPluginId = plugin.id;
    const copy = $('.item-copy', el);
    if (plugin.installPath) { const p = node('p', 'item-meta cursor-plugin-path', t('安装路径：{0}', plugin.installPath)); p.dataset.private = ''; copy.append(p); }
    for (const d of [skillDetails(plugin.skills), agentDetails(plugin.agents)]) if (d) copy.append(d);
    return el;
  }

  function showPreview(payload: Payload, preview: Preview) {
    candidate = payload;
    const titleRow = node('div', 'item-title');
    const files = preview.files ?? [];
    titleRow.append(node('h3', '', preview.displayName || preview.name), badge(t(preview.previous ? '将更新已有插件' : '新插件'), preview.previous ? 'warn' : 'success'));
    const agentCount = Number.isInteger(preview.agentCount) ? preview.agentCount : (preview.agents?.length ?? 0);
    const summary = [preview.id && `ID: ${preview.id}`, preview.version && t('版本 {0}', preview.version), preview.current && t('修订 {0}', preview.current.slice(0, 12)), t('{0} 个文件', preview.fileCount ?? files.length)].filter(Boolean);
    $('#cursor-plugin-preview-content').replaceChildren(...[
      titleRow, preview.description && node('p', 'item-desc', preview.description),
      node('p', 'hint', summary.join(' · ')), node('p', 'hint', `${skillSummary(preview)} · ${t('{0} 个子代理', agentCount)}`),
      skillDetails(preview.skills), agentDetails(preview.agents),
    ].filter(entry => typeof entry === 'object' && entry !== null));
    $('#cursor-plugin-preview-files-summary').textContent = t('文件清单（{0}）', preview.fileCount ?? files.length);
    const list = $('#cursor-plugin-preview-files');
    list.replaceChildren(...files.slice(0, PREVIEW_LIMIT).map(f => node('li', '', f.path)));
    if (files.length > PREVIEW_LIMIT) list.append(node('li', 'hint', t('另有 {0} 个文件未展开', files.length - PREVIEW_LIMIT)));
    $('#cursor-plugin-preview-error').hidden = true;
    previewDialog.showModal();
  }

  async function load() {
    const seq = ++loadSeq;
    try {
      const plugins = await api('/admin/api/cursor-plugins');
      if (seq !== loadSeq) return;
      $('#cursor-plugins-error').hidden = true;
      $('#cursor-plugin-list').replaceChildren(...(plugins.length ? plugins.map(row) : [empty(t('还没有 Cursor 插件'), t('导入 .cursor-plugin 目录或 JSON 包，为 Bot 添加整包技能与子代理。'))]));
    } catch (error) { if (seq === loadSeq) errorText('#cursor-plugins-error', error); }
  }

  const bindImport = (inputId: string, buttonId: string, reader: (files: File[]) => Promise<Payload>) => {
    $<HTMLButtonElement>(buttonId).addEventListener('click', () => $(inputId).click());
    $(inputId).addEventListener('change', e => {
      const input = e.target as HTMLInputElement;
      const files = input.files ? [...input.files] : []; input.value = '';
      if (files.length) act($<HTMLButtonElement>(buttonId), async () => { const payload = await reader(files); showPreview(payload, await api('/admin/api/cursor-plugins/preview', { method: 'POST', body: payload })); });
    });
  };
  bindImport('#cursor-plugin-dir-input', '#cursor-plugin-import-dir', readDirectoryPackage);
  bindImport('#cursor-plugin-json-input', '#cursor-plugin-import-json', files => readJsonPackage(files[0]));
  $<HTMLButtonElement>('#cursor-plugin-sync').addEventListener('click', e => act(e.currentTarget as HTMLButtonElement, async () => { await api('/admin/api/cursor-plugins/sync', { method: 'POST', body: {} }); toast(t('已同步')); await load(); }));
  $<HTMLButtonElement>('#cursor-plugin-publish').addEventListener('click', e => act(e.currentTarget as HTMLButtonElement, async () => {
    if (!candidate) return;
    try { await api('/admin/api/cursor-plugins', { method: 'POST', body: candidate }); previewDialog.close(); await load(); toast(t('已导入')); }
    catch (error) { errorText('#cursor-plugin-preview-error', error); }
  }));

  return { load, reset() { loadSeq++; candidate = null; previewDialog.close(); $('#cursor-plugins-error').hidden = true; $('#cursor-plugin-list').replaceChildren(); } };
}
