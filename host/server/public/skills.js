import { t, html, locale, localizedText } from './i18n.js';
import { $, node, item, toggle, menu, empty, button, confirmAction, dialog, filePicker, errorText, errorMessage } from './ui.js';
import { icon } from './icons.js';
const skillName = (entry) => localizedText(entry?.localizedName, entry?.name ?? '');
const skillDescription = (entry) => localizedText(entry?.localizedDescription, entry?.description ?? '');
function botAccessSummary(entry) {
    if (!Array.isArray(entry?.allowedBotIds))
        return t('全部 Bot');
    if (!entry.allowedBotIds.length)
        return t('无 Bot 可用');
    return entry.allowedBotIds.length === 1 ? t('仅 1 个 Bot') : t('仅 {0} 个 Bot', entry.allowedBotIds.length);
}
function createBotScopeControl({ api, act, fieldset, status, statusText, retry, list, summary, modeRadios }) {
    let enabled = true;
    let editing = false;
    let mode = 'all';
    let touched = false;
    let savedBotIds = [];
    let selectedBotIds = new Set();
    let roster = [];
    let rosterState = 'idle';
    let rosterError = '';
    let loadSeq = 0;
    function renderSummary() {
        if (mode === 'all') {
            summary.textContent = t('当前和未来新建的 Bot 均可使用此技能。');
            return;
        }
        if (!selectedBotIds.size)
            summary.textContent = t('没有 Bot 可使用此技能，新建 Bot 默认也不会获得权限。');
        else if (selectedBotIds.size === 1)
            summary.textContent = t('仅 1 个 Bot 可使用此技能，新建 Bot 默认不可用。');
        else
            summary.textContent = t('仅 {0} 个 Bot 可使用此技能，新建 Bot 默认不可用。', selectedBotIds.size);
    }
    function renderStatus() {
        const failed = rosterState === 'disconnected' || rosterState === 'error';
        status.hidden = mode !== 'selected' || (!failed && rosterState !== 'loading');
        retry.hidden = !failed;
        if (status.hidden)
            return;
        status.className = `connector-bot-status ${failed ? 'error' : 'hint'}`;
        const keepNote = editing && !touched ? ` ${t('保存时将保留当前设置。')}` : '';
        statusText.textContent = !failed ? t('正在加载 Bot 列表…')
            : (rosterState === 'disconnected' ? t('Host 未连接，暂时无法读取 Bot 列表。') : t('无法加载 Bot 列表：{0}', rosterError)) + keepNote;
    }
    function render() {
        fieldset.hidden = !enabled;
        if (!enabled)
            return;
        for (const radio of modeRadios)
            radio.checked = radio.value === mode;
        renderStatus();
        renderSummary();
        list.hidden = mode !== 'selected';
        list.replaceChildren();
        if (mode !== 'selected')
            return;
        const names = new Map(roster.map(bot => [bot.id, bot.name || bot.id]));
        const ids = new Set([...names.keys(), ...savedBotIds]);
        if (!ids.size) {
            if (rosterState === 'ready')
                list.append(node('p', 'hint', t('暂无可用 Bot。')));
            return;
        }
        for (const id of ids) {
            const row = node('label', 'check connector-bot-row');
            const checkbox = document.createElement('input');
            checkbox.type = 'checkbox';
            checkbox.name = 'allowedBotIds';
            checkbox.value = id;
            checkbox.checked = selectedBotIds.has(id);
            checkbox.addEventListener('change', () => {
                touched = true;
                if (checkbox.checked)
                    selectedBotIds.add(id);
                else
                    selectedBotIds.delete(id);
                renderSummary();
                renderStatus();
            });
            const name = names.get(id) ?? (rosterState === 'ready' ? t('不在当前 Bot 列表') : t('已保存的 Bot'));
            row.append(checkbox, node('span', 'connector-bot-name', name), node('code', 'connector-bot-id', id));
            list.append(row);
        }
    }
    async function loadRoster() {
        if (!enabled)
            return;
        const seq = ++loadSeq;
        rosterState = 'loading';
        rosterError = '';
        render();
        try {
            const result = await api('/admin/api/bot-roster');
            if (seq !== loadSeq)
                return;
            if (!result.connected) {
                roster = [];
                rosterState = 'disconnected';
                render();
                return;
            }
            roster = result.agents;
            rosterState = 'ready';
            render();
        }
        catch (error) {
            if (seq !== loadSeq)
                return;
            roster = [];
            rosterState = 'error';
            rosterError = (error instanceof Error && errorMessage(error)) || t('无法加载 Bot 列表');
            render();
        }
    }
    for (const radio of modeRadios) {
        radio.addEventListener('change', () => {
            if (!radio.checked)
                return;
            touched = true;
            mode = radio.value;
            if (mode === 'selected' && rosterState === 'idle')
                void loadRoster();
            else
                render();
        });
    }
    retry.addEventListener('click', () => act(retry, loadRoster));
    return {
        open(allowedBotIds, { visible = true, isEditing = false } = {}) {
            loadSeq++;
            enabled = visible;
            editing = isEditing;
            savedBotIds = Array.isArray(allowedBotIds) ? [...allowedBotIds] : [];
            selectedBotIds = new Set(savedBotIds);
            mode = Array.isArray(allowedBotIds) ? 'selected' : 'all';
            touched = false;
            roster = [];
            rosterState = 'idle';
            rosterError = '';
            render();
            if (enabled && mode === 'selected')
                void loadRoster();
        },
        cancel() { loadSeq++; },
        isTouched: () => touched,
        // In "Add skill" mode, leaving the default "All Bots" omits allowedBotIds so re-importing an
        // existing restricted Host skill preserves its current allowlist instead of widening to null.
        shouldSend: () => enabled && (editing ? touched : mode === 'selected'),
        value: () => (mode === 'all' ? null : [...selectedBotIds]),
    };
}
export function createSkillsEditor({ api, toast, act }) {
    const panel = $('[data-panel=skills]');
    panel.innerHTML = html(`<header class="page-header"><h1>技能</h1><div class="page-actions"><button id="skill-new" class="btn btn-primary" type="button">添加技能</button></div></header>
    <section class="section">
      <h2>私有技能</h2>
      <p class="hint">客户端和 Bot 创建的共享私有技能，可按 Bot 启用或停用。</p>
      <div id="private-skills-list" class="card"></div>
    </section>
    <section class="section">
      <h2>Host 技能</h2>
      <div id="skills-list" class="card"></div>
    </section>
    <dialog id="private-skill-access-dialog" class="dialog"><form id="private-skill-access-form">
      <div class="dialog-head"><h2 id="private-skill-access-title">可用 Bot</h2><button type="button" class="icon-btn" data-close aria-label="关闭">${icon('close')}</button></div>
      <div class="dialog-body">
        <fieldset id="private-skill-bot-access" class="check-list connector-bot-access">
          <legend class="field">可用 Bot</legend>
          <div class="connector-bot-modes">
            <label class="check"><input name="privateSkillBotMode" type="radio" value="all" checked />全部 Bot</label>
            <label class="check"><input name="privateSkillBotMode" type="radio" value="selected" />仅指定的 Bot</label>
          </div>
          <div id="private-skill-bot-status" class="connector-bot-status" hidden>
            <span id="private-skill-bot-status-text"></span>
            <button id="private-skill-bot-retry" type="button" class="btn btn-sm" hidden>重试</button>
          </div>
          <div id="private-skill-bot-list" class="connector-bot-list" hidden></div>
          <p id="private-skill-bot-summary" class="hint" aria-live="polite"></p>
        </fieldset>
        <p id="private-skill-access-error" class="error" role="alert" hidden></p>
      </div>
      <div class="dialog-foot"><button type="button" class="btn" data-close>取消</button><button type="submit" class="btn btn-primary">保存设置</button></div>
    </form></dialog>
    <dialog id="skill-editor" class="dialog wide"><form id="skill-form">
      <div class="dialog-head"><h2 id="skill-editor-title">技能</h2><button type="button" class="icon-btn" data-close aria-label="关闭">${icon('close')}</button></div>
      <div class="dialog-body">
        <div class="field-grid"><label class="field">ID<input name="id" pattern="[a-z][a-z0-9-]{0,63}" required spellcheck="false" /></label><label class="field">名称<input name="name" maxlength="100" required /></label></div>
        <label class="field">简介<input name="description" maxlength="2000" required /></label>
        <label class="field">工具依赖<input name="requiresTools" placeholder="Read, Shell" spellcheck="false" /></label>
        <label class="field">SKILL.md<textarea name="markdown" class="mono" rows="14" required spellcheck="false" data-raw></textarea></label>
        <label class="field">导入文件<input name="file" type="file" accept=".md,.json" /><span id="skill-resources" class="hint"></span></label>
        <fieldset id="skill-bot-access" class="check-list connector-bot-access">
          <legend class="field">可用 Bot</legend>
          <div class="connector-bot-modes">
            <label class="check"><input name="skillBotMode" type="radio" value="all" checked />全部 Bot</label>
            <label class="check"><input name="skillBotMode" type="radio" value="selected" />仅指定的 Bot</label>
          </div>
          <div id="skill-bot-status" class="connector-bot-status" hidden>
            <span id="skill-bot-status-text"></span>
            <button id="skill-bot-retry" type="button" class="btn btn-sm" hidden>重试</button>
          </div>
          <div id="skill-bot-list" class="connector-bot-list" hidden></div>
          <p id="skill-bot-summary" class="hint" aria-live="polite"></p>
        </fieldset>
        <details id="skill-history" class="disclosure boxed"><summary>版本记录</summary>
          <div class="history-body"><label class="field">比较版本<select name="version"></select></label>
            <div class="compare"><div><h3>选择的版本</h3><pre id="skill-before" class="code-block" data-raw></pre></div><div><h3>当前版本</h3><pre id="skill-after" class="code-block" data-raw></pre></div></div>
            <div class="actions"><button type="button" class="btn" data-restore="baseline">恢复初始版本</button><button type="button" class="btn" data-restore="previous">恢复上一版</button></div></div>
        </details>
      </div>
      <div class="dialog-foot"><button type="button" class="btn" data-close>取消</button><button type="submit" class="btn btn-primary">发布版本</button></div>
    </form></dialog>`);
    const editor = dialog($('#skill-editor'));
    const form = $('#skill-form');
    const privateDialog = dialog($('#private-skill-access-dialog'));
    const privateForm = $('#private-skill-access-form');
    filePicker(form.elements.file);
    const managedScope = createBotScopeControl({
        api, act,
        fieldset: $('#skill-bot-access'),
        status: $('#skill-bot-status'),
        statusText: $('#skill-bot-status-text'),
        retry: $('#skill-bot-retry'),
        list: $('#skill-bot-list'),
        summary: $('#skill-bot-summary'),
        modeRadios: [...form.querySelectorAll('input[name="skillBotMode"]')],
    });
    const privateScope = createBotScopeControl({
        api, act,
        fieldset: $('#private-skill-bot-access'),
        status: $('#private-skill-bot-status'),
        statusText: $('#private-skill-bot-status-text'),
        retry: $('#private-skill-bot-retry'),
        list: $('#private-skill-bot-list'),
        summary: $('#private-skill-bot-summary'),
        modeRadios: [...privateForm.querySelectorAll('input[name="privateSkillBotMode"]')],
    });
    let selected = null;
    let selectedPrivate = null;
    let resources = [];
    let openedContent = '';
    const markdown = (content) => content.files.find(file => file.path === 'SKILL.md')?.content ?? '';
    function contentSnapshot() {
        return JSON.stringify([
            form.elements.id.value,
            form.elements.name.value,
            form.elements.description.value,
            form.elements.requiresTools.value,
            form.elements.markdown.value,
            resources,
        ]);
    }
    function fill(entry) {
        selected = entry;
        const content = entry?.content;
        form.reset();
        form.elements.id.readOnly = Boolean(entry);
        $('#skill-editor-title').textContent = entry ? skillName(entry) : t('添加技能');
        for (const key of ['id', 'name', 'description'])
            form.elements[key].value = entry?.[key] ?? '';
        form.elements.markdown.value = content ? markdown(content) : '';
        form.elements.requiresTools.value = content?.requiresTools.join(', ') ?? '';
        resources = content?.files.filter(file => file.path !== 'SKILL.md') ?? [];
        $('#skill-resources').textContent = resources.length ? t('{0} 个附带文件', resources.length) : '';
        $('#skill-history').hidden = !entry;
        $('#skill-history').open = false;
        const selector = form.elements.version;
        selector.replaceChildren();
        for (const version of [...entry?.versions ?? []].reverse())
            selector.add(new Option(`${new Date(version.at).toLocaleString(locale)} · ${version.id.slice(0, 8)}`, version.id));
        $('[data-restore=previous]', panel).disabled = !entry?.previous;
        $('#skill-after').textContent = content ? markdown(content) : '';
        $('#skill-before').textContent = $('#skill-after').textContent;
        managedScope.open(entry?.allowedBotIds ?? null, { visible: !entry || entry.source === 'host', isEditing: Boolean(entry) });
        openedContent = contentSnapshot();
    }
    function openPrivateAccess(entry) {
        selectedPrivate = entry;
        $('#private-skill-access-title').textContent = `${entry.name} · ${t('可用 Bot')}`;
        $('#private-skill-access-error').hidden = true;
        privateScope.open(entry.allowedBotIds ?? null, { visible: true, isEditing: true });
        privateDialog.showModal();
    }
    async function load() {
        const [privateEntries, entries] = await Promise.all([api('/admin/api/private-skills'), api('/admin/api/skills')]);
        const privateList = $('#private-skills-list');
        privateList.replaceChildren();
        if (!privateEntries.length) {
            privateList.append(empty(t('还没有私有技能'), t('在客户端或对话中创建的私有技能会显示在这里，可按 Bot 控制可见范围。')));
        }
        for (const entry of privateEntries) {
            const scopeBtn = button(t('可用 Bot'), { size: 'sm' });
            scopeBtn.setAttribute('aria-label', `${t('可用 Bot')} ${entry.name}`);
            scopeBtn.onclick = () => openPrivateAccess(entry);
            const row = item({
                icon: 'book',
                title: entry.name,
                description: entry.description,
                meta: [`${t('私有技能')} · ${botAccessSummary(entry)}`],
                actions: [scopeBtn],
            });
            row.dataset.privateSkillId = entry.id;
            privateList.append(row);
        }
        const list = $('#skills-list');
        list.replaceChildren();
        if (!entries.length)
            list.append(empty(t('还没有技能'), t('添加 SKILL.md，Bot 会在需要时读取。')));
        for (const entry of entries) {
            const managed = entry.source === 'host';
            const title = skillName(entry);
            const description = skillDescription(entry);
            const enabled = toggle(entry.enabled, `${title} · ${t('启用')}`);
            enabled.disabled = !managed;
            enabled.onchange = () => act(enabled, async () => {
                try {
                    await api(`/admin/api/skills/${entry.id}`, { method: 'PATCH', body: { enabled: enabled.checked } });
                }
                finally {
                    await load();
                }
            });
            const edit = button(t('编辑'), { size: 'sm' });
            edit.disabled = !managed;
            edit.setAttribute('aria-label', `${t('编辑')} ${title}`);
            edit.onclick = () => act(edit, async () => { fill(await api(`/admin/api/skills/${entry.id}`)); editor.showModal(); });
            const more = menu(t('更多操作'), [{ label: t('删除'), danger: true, disabled: !managed, run: trigger => act(trigger, async () => {
                        if (!await confirmAction({ title: t('删除“{0}”？', title), message: t('Bot 将无法再使用此技能。'), action: t('删除') }))
                            return;
                        await api(`/admin/api/skills/${entry.id}`, { method: 'DELETE' });
                        await load();
                    }) }]);
            const metaParts = [
                entry.source.startsWith('plugin:') ? t('应用附带') : entry.source === 'host' ? 'Host' : entry.source,
                entry.current.slice(0, 8),
                managed ? botAccessSummary(entry) : '',
            ].filter(Boolean);
            const row = item({ icon: 'book', title, description, meta: [metaParts.join(' · ')], actions: [enabled, edit, more] });
            row.dataset.skillId = entry.id;
            list.append(row);
        }
    }
    editor.addEventListener('close', () => managedScope.cancel());
    privateDialog.addEventListener('close', () => { privateScope.cancel(); selectedPrivate = null; });
    $('#skill-new').onclick = () => { fill(null); editor.showModal(); };
    form.elements.file.onchange = async () => {
        try {
            const file = form.elements.file.files?.[0];
            if (!file)
                return;
            if (file.size > 15 * 1024 * 1024)
                throw new Error(t('文件过大'));
            const source = await file.text();
            if (file.name.endsWith('.json')) {
                const value = JSON.parse(source);
                fill({ ...value, content: { ...value, requiresTools: value.requiresTools ?? [] }, versions: [], current: '', previous: null });
                selected = null;
                form.elements.id.readOnly = false;
                $('#skill-history').hidden = true;
            }
            else
                form.elements.markdown.value = source;
        }
        catch (error) {
            toast(errorMessage(error), true);
        }
    };
    form.elements.version.onchange = async () => {
        if (!selected?.id)
            return;
        try {
            $('#skill-before').textContent = markdown((await api(`/admin/api/skills/${selected.id}?version=${form.elements.version.value}`)).content);
        }
        catch (error) {
            toast(errorMessage(error), true);
        }
    };
    for (const control of panel.querySelectorAll('[data-restore]'))
        control.onclick = () => act(control, async () => {
            if (!selected?.id || !control.dataset.restore)
                return;
            fill(await api(`/admin/api/skills/${selected.id}`, { method: 'PATCH', body: { restore: control.dataset.restore } }));
            await load();
            toast(t('配置已保存'));
        });
    form.onsubmit = event => {
        event.preventDefault();
        act($('[type=submit]', form), async () => {
            if (selected?.id && managedScope.isTouched() && contentSnapshot() === openedContent) {
                await api(`/admin/api/skills/${encodeURIComponent(selected.id)}`, { method: 'PATCH', body: { allowedBotIds: managedScope.value() } });
            }
            else {
                const body = {
                    id: form.elements.id.value, name: form.elements.name.value, description: form.elements.description.value,
                    requiresTools: form.elements.requiresTools.value.split(',').map(value => value.trim()).filter(Boolean),
                    files: [{ path: 'SKILL.md', encoding: 'utf8', content: form.elements.markdown.value }, ...resources],
                };
                if (managedScope.shouldSend())
                    body.allowedBotIds = managedScope.value();
                await api('/admin/api/skills', { method: 'POST', body });
            }
            editor.close();
            await load();
            toast(t('配置已保存'));
        });
    };
    privateForm.onsubmit = event => {
        event.preventDefault();
        act($('[type=submit]', privateForm), async () => {
            try {
                $('#private-skill-access-error').hidden = true;
                if (selectedPrivate && privateScope.isTouched()) {
                    await api(`/admin/api/private-skills/${encodeURIComponent(selectedPrivate.id)}`, {
                        method: 'PATCH',
                        body: { allowedBotIds: privateScope.value() },
                    });
                }
                privateDialog.close();
                await load();
                toast(t('配置已保存'));
            }
            catch (error) {
                errorText('#private-skill-access-error', error);
            }
        });
    };
    return {
        load,
        reset() {
            managedScope.cancel();
            privateScope.cancel();
            selected = null;
            selectedPrivate = null;
            editor.close();
            privateDialog.close();
        },
    };
}
