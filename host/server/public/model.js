import { t, html } from './i18n.js';
import { $, node, item, badge, empty, iconButton, menu, confirmAction, errorMessage, errorText } from './ui.js';
import { createRoutingLog } from './routing-log.js';
import { clientId } from './ids.js';
const formats = [
    ['openai', 'OpenAI Chat Completions'],
    ['openai-responses', 'OpenAI Responses'],
    ['anthropic', 'Anthropic Messages'],
];
const levels = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
const levelLabels = { default: '模型默认', none: '无', minimal: '极低', low: '轻度', medium: '中度', high: '高度', xhigh: '超高', max: '最高' };
const defaultUrls = { openai: 'https://api.openai.com/v1', 'openai-responses': 'https://api.openai.com/v1', anthropic: 'https://api.anthropic.com' };
const defaultContextWindowTokens = 0;
const defaultSummaryThresholdTokens = 0;
const choice = (select, values, selected) => {
    select.replaceChildren(...values.map(([value, label]) => new Option(t(label), value)));
    select.value = values.some(([value]) => value === selected) ? selected : values[0]?.[0] ?? '';
};
const parseTokenCount = (value) => {
    const source = String(value ?? '').trim();
    if (!source)
        return 0;
    const match = source.match(/^(\d+(?:\.\d*)?|\.\d+)\s*([km]?)$/i);
    if (!match)
        return Number.NaN;
    const unit = match[2].toLowerCase();
    const precision = unit === 'm' ? 6 : unit === 'k' ? 3 : 0;
    const [whole, decimals = ''] = match[1].split('.');
    const fraction = decimals.replace(/0+$/, '');
    if (fraction.length > precision)
        return Number.NaN;
    const number = Number((whole || '0') + fraction.padEnd(precision, '0'));
    return Number.isSafeInteger(number) && number <= 100_000_000 ? number : Number.NaN;
};
const formatTokenCount = (value) => {
    if (!value)
        return '';
    if (value >= 1_000_000)
        return `${(value / 1_000_000).toFixed(6).replace(/\.?0+$/, '')}M`;
    if (value >= 1_000)
        return `${(value / 1_000).toFixed(3).replace(/\.?0+$/, '')}K`;
    return String(value);
};
const recommendedSummaryThreshold = (tokens) => {
    if (!Number.isSafeInteger(tokens) || tokens < 2)
        return 0;
    if (tokens < 2_000)
        return Math.max(1, Math.floor(tokens * 0.75));
    return Math.max(1, Math.floor(tokens * 0.75 / 1_000) * 1_000);
};
const contextSourceLabels = {
    provider: '来源：API 目录返回（自动同步）',
    reference: '来源：内置模型规格参考（仅作建议，点击采用后按手动保存）',
    observed: '来源：运行时溢出观测上限（已持久化，可清除或改用手动模式）',
    manual: '来源：手动设置',
    unknown: '来源：未知（将沿用 Host 默认策略，可手动填写）',
};
const effectiveSourceTags = {
    provider: '自动·API',
    reference: '自动·规格',
    observed: '自动·观测',
    configured: '自动',
    unknown: '自动·待同步',
};
const catalogOptionLabel = (candidate) => {
    const cap = formatTokenCount(candidate.contextWindowTokens);
    if (!cap)
        return candidate.id;
    const tag = candidate.contextSource === 'provider' ? t('API') : t('规格');
    return `${candidate.id} · ${cap} (${tag})`;
};
const emptyRouting = () => ({ version: 1, providers: [], profiles: [], defaultRoute: null, botRoutes: {}, reviewRoute: null });
function editor(panel, id) {
    const dialog = node('dialog', 'dialog wide');
    dialog.id = id;
    const form = document.createElement('form');
    const head = node('div', 'dialog-head');
    const title = node('h2');
    const body = node('div', 'dialog-body');
    const foot = node('div', 'dialog-foot');
    const cancel = node('button', 'btn', t('取消'));
    cancel.type = 'button';
    cancel.onclick = () => dialog.close();
    const submit = node('button', 'btn btn-primary', t('保存'));
    submit.type = 'submit';
    head.append(title, iconButton('close', t('关闭'), () => dialog.close()));
    foot.append(cancel, submit);
    form.append(head, body, foot);
    dialog.append(form);
    panel.append(dialog);
    return { dialog, form, title, body, submit };
}
function formField(parent, name, label, type = 'text') {
    const field = node('label', 'field', t(label));
    const input = document.createElement('input');
    input.type = type;
    input.name = name;
    if (type === 'password') {
        input.autocomplete = 'new-password';
        input.dataset.private = '';
    }
    if (type === 'url') {
        input.spellcheck = false;
        input.dataset.private = '';
    }
    field.append(input);
    parent.append(field);
    return input;
}
function formSelect(parent, name, label) {
    const field = node('label', 'field', t(label));
    const select = document.createElement('select');
    select.name = name;
    field.append(select);
    parent.append(field);
    return select;
}
export function createModelPage({ api, toast, busy, refresh }) {
    const panel = $('[data-panel=model]');
    panel.innerHTML = html(`<header class="page-header"><h1>对话模型</h1></header>
    <form id="model-form" class="sections">
      <section class="section"><div class="section-head"><h2 class="section-title">模型服务</h2><div class="section-actions"><button id="add-model-provider" class="icon-btn" type="button" aria-label="添加模型服务"></button></div></div><div id="model-providers" class="card"></div></section>
      <section class="section"><div class="section-head"><h2 class="section-title">模型档案</h2><div class="section-actions"><button id="sync-model-contexts" class="btn btn-sm" type="button" hidden>同步上游能力</button><button id="auto-fill-model-contexts" class="btn btn-sm" type="button" hidden>补全未知上下文</button><button id="add-model-profile" class="icon-btn" type="button" aria-label="添加模型档案"></button></div></div><div id="model-profiles" class="card"></div>
        <details class="disclosure card"><summary class="row"><span class="row-copy"><span class="row-title">上游同步设置</span><span class="row-hint">控制后台 /models 请求与探测方式</span></span></summary>
          <label class="row"><span class="row-copy"><span class="row-title">自动同步上游模型能力</span><span class="row-hint">在启动、保存配置和每 6 小时携带 API Key 请求 /models，更新「自动」档案。</span></span><input id="model-auto-sync" type="checkbox" role="switch" /></label>
          <label class="row"><span class="row-copy"><span class="row-title">附带 Codex 客户端版本参数探测清单</span><span class="row-hint">默认关闭。仅当自建网关需要 ?client_version=0.160.0 才会返回上下文和思考档位时开启。</span></span><input id="model-codex-probe" type="checkbox" role="switch" /></label>
        </details>
      </section>
      <section class="section"><div class="section-head"><h2 class="section-title">默认路由</h2></div><div id="model-default-route" class="card"></div></section>
      <section class="section"><div class="section-head"><h2 class="section-title">自动审查</h2></div>
        <div class="card review-route">
          <label class="row"><span class="row-title">审查模型</span><select id="model-review-profile"></select></label>
          <p id="model-review-destination" class="hint" role="status" hidden></p>
          <label class="row"><span class="row-title">思考强度</span><select id="model-review-effort"></select></label>
          <p id="model-review-effort-warning" class="hint" role="status" hidden></p>
        </div>
      </section>
      <section class="section"><div class="section-head"><h2 class="section-title">Bot 路由</h2><div class="section-actions"><button id="refresh-model-bots" class="icon-btn" type="button" aria-label="刷新 Bot"></button></div></div><div id="model-bot-routes" class="card"></div></section>
      <p id="legacy-routing-notice" class="hint" role="status" hidden></p>
      <p id="model-error" class="error" role="alert" hidden></p>
      <div class="actions"><span id="model-apply-title" class="status-text" role="status"></span><button type="submit" class="btn btn-primary">保存配置</button></div>
    </form>
    <section class="section"><div class="section-head"><h2 class="section-title">模型路由记录</h2><div class="section-actions"><button id="refresh-routing" class="icon-btn" type="button" aria-label="刷新"></button></div></div><div id="routing-log" class="card"></div></section>`);
    const form = $('#model-form');
    const autoSyncSwitch = $('#model-auto-sync');
    const codexProbeSwitch = $('#model-codex-probe');
    const providersRoot = $('#model-providers');
    const profilesRoot = $('#model-profiles');
    const defaultRoot = $('#model-default-route');
    const botsRoot = $('#model-bot-routes');
    const routingLog = createRoutingLog({ api });
    const reviewProfile = $('#model-review-profile');
    const reviewEffort = $('#model-review-effort');
    const reviewDestination = $('#model-review-destination');
    const reviewEffortWarning = $('#model-review-effort-warning');
    const providerEditor = editor(panel, 'model-provider-editor');
    const profileEditor = editor(panel, 'model-profile-editor');
    const botEditor = editor(panel, 'model-bot-route-editor');
    let config = emptyRouting();
    const pendingKeys = new Map();
    let loaded = false;
    let dirty = false;
    let active = false;
    let agents = [];
    let agentSignature = '';
    let legacyRouting = false;
    let legacyAdaptive = false;
    const routeEffortWarnings = [];
    function profileById(id) { return config.profiles.find(profile => profile.id === id); }
    function providerById(id) { return config.providers.find(provider => provider.id === id); }
    function profileLabel(profile) {
        const provider = providerById(profile.providerId);
        return `${profile.name} · ${profile.model}${provider ? ` · ${provider.name}` : ''}`;
    }
    function providerHasKey(provider) { return Boolean(pendingKeys.get(provider.id) || provider.hasApiKey); }
    function effortFor(profile, value) { return value && value !== 'default' && profile?.efforts?.includes(value) ? value : 'default'; }
    function reviewEffortFor(profile, value = 'auto') { return value === 'auto' ? value : effortFor(profile, value); }
    function routeCopy(route) {
        const primary = profileById(route?.profileId) ?? config.profiles[0];
        if (!primary)
            return null;
        const seen = new Set([primary.id]);
        const fallbacks = [];
        for (const item of route?.fallbacks ?? []) {
            const profile = profileById(item.profileId);
            if (!profile || seen.has(profile.id))
                continue;
            seen.add(profile.id);
            fallbacks.push({ profileId: profile.id, effort: effortFor(profile, item.effort) });
        }
        return { profileId: primary.id, effort: effortFor(primary, route?.effort), fallbacks };
    }
    function copyBotRoutes(routes) {
        return Object.fromEntries(Object.entries(routes)
            .map(([id, route]) => [id, routeCopy(route)])
            .filter((entry) => entry[1] !== null));
    }
    function routeDescription(route) {
        const current = routeCopy(route);
        if (!current)
            return t('尚未配置');
        const primary = profileById(current.profileId);
        const fallback = current.fallbacks.map(item => profileById(item.profileId)?.name).filter(Boolean);
        return `${primary?.name ?? current.profileId} · ${t(levelLabels[current.effort] ?? current.effort)}${fallback.length ? ` → ${fallback.join(' → ')}` : ''}`;
    }
    function markDirty() {
        dirty = true;
        $('#model-apply-title').textContent = t('有未保存的修改');
    }
    function applyText(value) {
        if (!value?.configured)
            return t('保存后启动 Host');
        const labels = { applied: '配置已应用', waiting: '任务结束后应用', pending: '任务结束后应用', error: '配置应用失败，请检查 Host 日志' };
        return t(labels[value.reload?.status ?? 'none'] ?? '配置已保存');
    }
    function serializedProvider(provider) {
        return { id: provider.id, name: provider.name, apiFormat: provider.apiFormat, baseUrl: provider.baseUrl,
            apiKey: pendingKeys.get(provider.id) ?? '' };
    }
    function input() {
        if (!config.providers.length)
            throw new Error(t('请先添加模型服务。'));
        if (!config.profiles.length)
            throw new Error(t('请先添加模型档案。'));
        if (!config.defaultRoute)
            throw new Error(t('请设置默认路由。'));
        for (const provider of config.providers)
            if (!providerHasKey(provider))
                throw new Error(t('请填写“{0}”的 API Key。', provider.name));
        return { version: 1, ...(legacyRouting ? { migrateLegacyRouting: true } : {}), providers: config.providers.map(serializedProvider), profiles: config.profiles.map(profile => ({
                id: profile.id, name: profile.name, providerId: profile.providerId, model: profile.model, efforts: [...profile.efforts],
                ...(profile.effortsMode ? { effortsMode: profile.effortsMode } : {}),
                contextWindowTokens: profile.contextWindowTokens ?? 0, summaryThresholdTokens: profile.summaryThresholdTokens ?? 0,
                ...(profile.contextMode ? { contextMode: profile.contextMode } : {}),
            })), defaultRoute: routeCopy(config.defaultRoute), reviewRoute: config.reviewRoute && {
                profileId: config.reviewRoute.profileId,
                effort: reviewEffortFor(profileById(config.reviewRoute.profileId), config.reviewRoute.effort),
            }, botRoutes: copyBotRoutes(config.botRoutes) };
    }
    function setConfig(value) {
        legacyRouting = value.routingMigrated === true;
        // Only an adaptive policy used task-difficulty routing; a single model converts without loss.
        legacyAdaptive = legacyRouting && value.legacyAdaptiveRouting === true;
        if (autoSyncSwitch)
            autoSyncSwitch.checked = value.contextSync?.autoSync !== false;
        if (codexProbeSwitch)
            codexProbeSwitch.checked = value.contextSync?.codexManifestProbe === true;
        config = { version: 1, providers: (value.providers ?? []).map(provider => ({ ...provider })),
            profiles: (value.profiles ?? []).map(profile => {
                const syncedEfforts = profile.effortsMode === 'auto' && Array.isArray(profile.effectiveEfforts?.efforts) && profile.effectiveEfforts.efforts.length
                    ? profile.effectiveEfforts.efforts
                    : (profile.efforts ?? []);
                return { ...profile, efforts: [...syncedEfforts] };
            }),
            defaultRoute: null, botRoutes: {}, reviewRoute: value.reviewRoute ? { ...value.reviewRoute } : null };
        routeEffortWarnings.length = 0;
        const checkRouteEfforts = (route, label) => {
            if (!route)
                return;
            const checkItem = (profileId, effort) => {
                if (!effort || effort === 'default')
                    return;
                const prof = profileById(profileId);
                if (prof && !prof.efforts?.includes(effort)) {
                    routeEffortWarnings.push(`${label}（${prof.name}：${t(levelLabels[effort] ?? effort)}）`);
                }
            };
            checkItem(route.profileId, route.effort);
            for (const fb of route.fallbacks ?? [])
                checkItem(fb.profileId, fb.effort);
        };
        checkRouteEfforts(value.defaultRoute, t('默认路由'));
        for (const [id, route] of Object.entries(value.botRoutes ?? {})) {
            checkRouteEfforts(route, agents.find(agent => agent.id === id)?.name ?? id);
        }
        config.defaultRoute = value.defaultRoute ? routeCopy(value.defaultRoute) : null;
        config.botRoutes = copyBotRoutes(value.botRoutes ?? {});
        pendingKeys.clear();
        dirty = false;
        loaded = true;
        render();
        const notice = $('#legacy-routing-notice');
        notice.hidden = !legacyRouting;
        notice.textContent = !legacyRouting ? '' : legacyAdaptive
            ? t('当前仍使用旧版按任务难度路由（Jev）。保存后会迁移为按 Bot 路由，并移除智能路由界面；如需保留旧配置，请不要保存。')
            : t('当前是旧版单模型配置。保存后会转成服务和档案的格式，模型、API Key 和思考强度不变。');
        $('#model-apply-title').textContent = applyText(value);
    }
    function providerOptions(select, selected) {
        choice(select, config.providers.map(provider => [provider.id, provider.name]), selected);
    }
    function profileOptions(select, selected, excluded = new Set()) {
        choice(select, config.profiles.filter(profile => !excluded.has(profile.id)).map(profile => [profile.id, profileLabel(profile)]), selected);
    }
    function effortOptions(select, profileId, selected) {
        const profile = profileById(profileId);
        choice(select, [['default', '模型默认'], ...(profile?.efforts ?? []).map(level => [level, levelLabels[level]])], effortFor(profile, selected));
    }
    function routeEditor(root, route, onChange) {
        const current = routeCopy(route);
        if (!current)
            return;
        const update = (next) => onChange(routeCopy(next));
        const primary = node('div', 'row');
        const primaryCopy = node('span', 'row-copy');
        const primaryControl = node('span', 'row-control wide');
        primaryCopy.append(node('span', 'row-title', t('主模型')));
        const primaryProfile = document.createElement('select');
        const primaryEffort = document.createElement('select');
        primaryProfile.setAttribute('aria-label', t('主模型'));
        primaryEffort.setAttribute('aria-label', t('思考强度'));
        profileOptions(primaryProfile, current.profileId);
        effortOptions(primaryEffort, current.profileId, current.effort);
        primaryProfile.onchange = () => {
            const nextProfile = profileById(primaryProfile.value);
            update({ ...current, profileId: primaryProfile.value, effort: effortFor(nextProfile, current.effort),
                fallbacks: current.fallbacks.filter(item => item.profileId !== primaryProfile.value) });
        };
        primaryEffort.onchange = () => update({ ...current, effort: primaryEffort.value });
        primaryControl.append(primaryProfile, primaryEffort);
        primary.append(primaryCopy, primaryControl);
        root.append(primary);
        current.fallbacks.forEach((fallback, index) => {
            const line = node('div', 'row');
            const copy = node('span', 'row-copy');
            const control = node('span', 'row-control wide');
            copy.append(node('span', 'row-title', t('备用模型 {0}', index + 1)));
            const excluded = new Set([current.profileId, ...current.fallbacks.filter((_, itemIndex) => itemIndex !== index).map(item => item.profileId)]);
            const profile = document.createElement('select');
            const effort = document.createElement('select');
            profile.setAttribute('aria-label', t('备用模型 {0}', index + 1));
            effort.setAttribute('aria-label', t('思考强度'));
            profileOptions(profile, fallback.profileId, excluded);
            effortOptions(effort, fallback.profileId, fallback.effort);
            profile.onchange = () => {
                const next = structuredClone(current);
                next.fallbacks[index].profileId = profile.value;
                next.fallbacks[index].effort = effortFor(profileById(profile.value), fallback.effort);
                update(next);
            };
            effort.onchange = () => { const next = structuredClone(current); next.fallbacks[index].effort = effort.value; update(next); };
            const remove = iconButton('close', t('移除备用模型'));
            remove.onclick = () => { const next = structuredClone(current); next.fallbacks.splice(index, 1); update(next); };
            control.append(profile, effort, remove);
            line.append(copy, control);
            root.append(line);
        });
        const used = new Set([current.profileId, ...current.fallbacks.map(item => item.profileId)]);
        const nextProfile = config.profiles.find(profile => !used.has(profile.id));
        const add = iconButton('plus', t('添加备用模型'));
        add.disabled = !nextProfile;
        if (nextProfile)
            add.onclick = () => update({ ...current, fallbacks: [...current.fallbacks, { profileId: nextProfile.id, effort: 'default' }] });
        const actions = node('div', 'actions');
        actions.append(add);
        root.append(actions);
    }
    function renderProviders() {
        providersRoot.replaceChildren();
        if (!config.providers.length) {
            providersRoot.append(empty(t('还没有模型服务'), t('添加一个模型服务后，再创建模型档案。')));
            return;
        }
        for (const provider of config.providers) {
            const linked = config.profiles.filter(profile => profile.providerId === provider.id);
            const more = menu(t('{0} 的更多操作', provider.name), [
                { label: t('编辑'), run: () => showProvider(provider) },
                { label: t('删除'), danger: true, disabled: linked.length > 0, run: (trigger) => busy(trigger, async () => {
                        if (!await confirmAction({ title: t('删除“{0}”？', provider.name), message: t('请先移除或改用引用此服务的模型档案。'), action: t('删除') }))
                            return;
                        config.providers = config.providers.filter(item => item.id !== provider.id);
                        pendingKeys.delete(provider.id);
                        markDirty();
                        render();
                    }) },
            ]);
            providersRoot.append(item({ icon: 'model', title: provider.name,
                badges: [badge(provider.apiFormat), badge(providerHasKey(provider) ? t('已配置') : t('缺少 API Key'), providerHasKey(provider) ? 'success' : 'danger')],
                meta: [provider.baseUrl, linked.length ? t('{0} 个模型档案', linked.length) : t('尚未创建模型档案')], actions: [more] }));
        }
    }
    async function testProfile(profile) {
        const result = await api('/admin/api/model/test', { method: 'POST', body: { ...input(), profileId: profile.id } });
        toast(result.message);
    }
    function profileRouteReferences(profileId) {
        const entries = [];
        const uses = (route) => route?.profileId === profileId || route?.fallbacks?.some(item => item.profileId === profileId);
        if (uses(config.defaultRoute))
            entries.push(t('默认路由'));
        if (config.reviewRoute?.profileId === profileId)
            entries.push(t('自动审查'));
        for (const [agentId, route] of Object.entries(config.botRoutes))
            if (uses(route))
                entries.push(agents.find(agent => agent.id === agentId)?.name ?? agentId);
        return entries;
    }
    function renderProfiles() {
        $('#add-model-profile').disabled = !config.providers.length;
        const syncBtn = $('#sync-model-contexts');
        if (syncBtn)
            syncBtn.hidden = !config.providers.length;
        const autoFillBtn = $('#auto-fill-model-contexts');
        const missingCount = config.profiles.filter(profile => !profile.contextWindowTokens).length;
        autoFillBtn.hidden = missingCount === 0;
        profilesRoot.replaceChildren();
        if (!config.profiles.length) {
            profilesRoot.append(empty(t('还没有模型档案'), t('每个档案绑定一个服务、模型和可用思考强度。')));
            return;
        }
        for (const profile of config.profiles) {
            const provider = providerById(profile.providerId);
            const references = profileRouteReferences(profile.id);
            const test = iconButton('pulse', t('测试连接'));
            test.onclick = () => busy(test, () => testProfile(profile)).catch(toastError);
            const effEfforts = profile.effectiveEfforts;
            const isEffortsAuto = profile.effortsMode === 'auto';
            const activeEfforts = isEffortsAuto && effEfforts?.efforts?.length ? effEfforts.efforts : profile.efforts;
            const effortsTag = isEffortsAuto ? `（${t((effEfforts && effectiveSourceTags[effEfforts.effortsSource]) ?? '自动')}）` : '';
            const effortText = `${activeEfforts.length ? activeEfforts.map(level => t(levelLabels[level])).join(' · ') : t('仅模型默认')}${effortsTag}`;
            const eff = profile.effectiveContext;
            const isAuto = profile.contextMode === 'auto';
            const activeCapacity = isAuto ? (eff?.contextWindowTokens || profile.contextWindowTokens || 0) : (profile.contextWindowTokens || 0);
            const activeThreshold = isAuto ? (eff?.summaryThresholdTokens || profile.summaryThresholdTokens || 0) : (profile.summaryThresholdTokens || 0);
            const modeTag = isAuto ? `（${t((eff && effectiveSourceTags[eff.contextSource]) ?? '自动')}）` : '';
            const observedCap = eff?.observed?.contextWindowTokens;
            const observedNote = observedCap
                ? (isAuto
                    ? (eff?.contextSource !== 'observed' ? ` · ${t('观测上限 {0}', formatTokenCount(observedCap))}` : '')
                    : ` · ${t('已记录观测上限 {0}（手动模式不受影响）', formatTokenCount(observedCap))}`)
                : '';
            const actionsMenu = menu(t('{0} 的更多操作', profile.name), [
                { label: t('编辑'), run: () => showProfile(profile) },
                ...(observedCap ? [{ label: t('清除观测上限'), run: (trigger) => busy(trigger, async () => {
                            const updated = await api('/admin/api/model/observed/clear', { method: 'POST', body: { profileId: profile.id } });
                            if (!dirty)
                                setConfig(updated);
                            else {
                                if (profile.effectiveContext)
                                    Reflect.deleteProperty(profile.effectiveContext, 'observed');
                                renderProfiles();
                            }
                            toast(t('已清除观测上限'));
                        }) }] : []),
                { label: t('删除'), danger: true, disabled: references.length > 0, run: (trigger) => busy(trigger, async () => {
                        if (!await confirmAction({ title: t('删除“{0}”？', profile.name), message: t('请先从 {0} 移除此档案。', references.join('、')), action: t('删除') }))
                            return;
                        config.profiles = config.profiles.filter(item => item.id !== profile.id);
                        markDirty();
                        render();
                    }) },
            ]);
            profilesRoot.append(item({ icon: 'model', title: profile.name, badges: [badge(profile.model)],
                meta: [`${provider?.name ?? profile.providerId} · ${effortText}`, t('上下文 {0} · 摘要 {1}', `${formatTokenCount(activeCapacity) || t('未知')}${modeTag}`, formatTokenCount(activeThreshold) || t('原策略')) + observedNote],
                actions: [test, actionsMenu] }));
        }
    }
    function renderDefaultRoute() {
        defaultRoot.replaceChildren();
        if (!config.profiles.length) {
            defaultRoot.append(empty(t('还没有可路由的模型'), t('添加模型档案后，设置所有 Bot 的默认模型。')));
            return;
        }
        if (!config.defaultRoute)
            config.defaultRoute = { profileId: config.profiles[0].id, effort: 'default', fallbacks: [] };
        routeEditor(defaultRoot, config.defaultRoute, route => { config.defaultRoute = route; markDirty(); render(); });
        if (routeEffortWarnings.length) {
            defaultRoot.append(node('p', 'hint', t('部分路由所选思考强度已不在上游支持列表中，已重置为模型默认；未重新保存前，运行时会自动降级：{0}', routeEffortWarnings.join('、'))));
        }
        defaultRoot.append(node('p', 'hint', t('仅在主模型未输出任何内容时，才会按顺序尝试备用模型。')));
    }
    function renderReviewRoute() {
        const route = config.reviewRoute;
        const profile = profileById(route?.profileId);
        const effort = reviewEffortFor(profile, route?.effort);
        choice(reviewProfile, [['', '跟随默认模型'], ...config.profiles.map(item => [item.id, profileLabel(item)])], profile?.id ?? '');
        choice(reviewEffort, [['auto', '自动'], ['default', '模型默认'],
            ...(profile?.efforts ?? []).map(level => [level, levelLabels[level]])], effort);
        reviewProfile.disabled = !config.profiles.length;
        reviewEffort.disabled = !profile;
        const provider = providerById(profile?.providerId);
        const conversationRoutes = [config.defaultRoute, ...Object.values(config.botRoutes)];
        const differs = provider && conversationRoutes.some(route => [route, ...(route?.fallbacks ?? [])].some(item => {
            const conversationProvider = profileById(item?.profileId)?.providerId;
            return conversationProvider && conversationProvider !== provider.id;
        }));
        reviewDestination.hidden = !differs;
        reviewDestination.textContent = reviewDestination.hidden || !provider ? '' :
            t('自动审查会把对话上下文和待执行操作发送给 {0}。', provider.name);
        reviewEffortWarning.hidden = !route || effort === route.effort;
        reviewEffortWarning.textContent = reviewEffortWarning.hidden ? '' :
            t('审查档案已不支持原思考强度。保存后将使用模型默认。');
    }
    function knownBots() {
        const result = new Map(agents.map(agent => [agent.id, agent]));
        for (const id of Object.keys(config.botRoutes))
            if (!result.has(id))
                result.set(id, { id, name: id, missing: true });
        return [...result.values()];
    }
    function renderBots() {
        botsRoot.replaceChildren();
        if (!config.profiles.length) {
            botsRoot.append(empty(t('先设置默认路由'), t('模型档案准备好后，才可为单个 Bot 覆盖路由。')));
            return;
        }
        const bots = knownBots();
        if (!bots.length) {
            botsRoot.append(empty(t('Host 未连接或尚无 Bot'), t('Host 连接后会在这里显示可覆盖的 Bot。')));
            return;
        }
        for (const bot of bots) {
            const override = config.botRoutes[bot.id];
            const route = override ?? config.defaultRoute;
            const summarize = iconButton('archive', t('压缩上下文'));
            summarize.disabled = Boolean(bot.missing || bot.isRunning || bot.isGroup);
            summarize.onclick = () => busy(summarize, async () => {
                if (!await confirmAction({ title: t('压缩“{0}”的上下文？', bot.name),
                    message: t('将使用此 Bot 当前路由的模型生成摘要。原始对话会保留，并会消耗模型 Token。也可以在这个 Bot 的私聊里单独发送 /compact。'),
                    action: t('开始压缩'), danger: false }))
                    return;
                const result = await api(`/admin/api/agents/${encodeURIComponent(bot.id)}/summarize`, { method: 'POST' });
                toast(result.message ?? t('上下文已压缩'));
                await refresh();
            }).catch(toastError);
            const edit = iconButton('edit', t('编辑 Bot 路由'));
            edit.onclick = () => showBotRoute(bot);
            botsRoot.append(item({ icon: 'share', title: bot.name,
                badges: [badge(override ? t('已覆盖') : t('使用默认'), override ? 'accent' : '')],
                meta: [routeDescription(route), bot.missing ? t('当前 Host 未报告此 Bot；保存时会保留其路由。') : ''], actions: [summarize, edit] }));
        }
    }
    function render() { renderProviders(); renderProfiles(); renderDefaultRoute(); renderReviewRoute(); renderBots(); }
    function showProvider(entry) {
        const current = entry ? structuredClone(entry) : { id: clientId('provider'), name: '', apiFormat: 'openai', baseUrl: '' };
        const { form: editForm, title, body, submit, dialog } = providerEditor;
        body.replaceChildren();
        editForm.reset();
        title.textContent = t(entry ? '编辑模型服务' : '添加模型服务');
        const name = formField(body, 'name', '名称');
        const apiFormat = formSelect(body, 'apiFormat', '接口格式');
        choice(apiFormat, formats, current.apiFormat);
        const baseUrl = formField(body, 'baseUrl', 'Base URL', 'url');
        const apiKey = formField(body, 'apiKey', 'API Key', 'password');
        name.required = true;
        baseUrl.required = true;
        name.value = current.name;
        baseUrl.value = current.baseUrl;
        apiKey.placeholder = providerHasKey(current) ? t('已保存，留空保留') : t('输入 API Key');
        apiFormat.onchange = () => { if (!baseUrl.value)
            baseUrl.value = defaultUrls[apiFormat.value]; };
        editForm.onsubmit = event => {
            event.preventDefault();
            if (!editForm.reportValidity())
                return;
            busy(submit, async () => {
                const next = { ...current, name: name.value.trim(), apiFormat: apiFormat.value, baseUrl: baseUrl.value.trim() };
                if (apiKey.value.trim())
                    pendingKeys.set(next.id, apiKey.value.trim());
                config.providers = [...config.providers.filter(provider => provider.id !== next.id), next];
                markDirty();
                dialog.close();
                render();
            }).catch(toastError);
        };
        dialog.showModal();
        name.focus();
    }
    function addEffortControls(parent, selected) {
        const group = node('fieldset', 'check-list');
        group.append(node('legend', 'field', t('可用思考强度')));
        const controls = levels.map(level => {
            const label = node('label', 'check');
            const input = document.createElement('input');
            input.type = 'checkbox';
            input.name = `effort-${level}`;
            input.value = level;
            input.checked = selected.includes(level);
            label.append(input, node('span', '', t(levelLabels[level])));
            group.append(label);
            return { level, input };
        });
        parent.append(group);
        return controls;
    }
    function showProfile(entry) {
        if (!config.providers.length)
            return;
        const current = entry ? structuredClone(entry) : { id: clientId('profile'), name: '', providerId: config.providers[0].id, model: '', efforts: [],
            effortsMode: 'auto', contextWindowTokens: defaultContextWindowTokens, summaryThresholdTokens: defaultSummaryThresholdTokens, contextMode: 'auto' };
        const initialContextMode = current.contextMode ?? 'manual';
        const initialEffortsMode = current.effortsMode ?? 'manual';
        const { form: editForm, title, body, submit, dialog } = profileEditor;
        body.replaceChildren();
        editForm.reset();
        title.textContent = t(entry ? '编辑模型档案' : '添加模型档案');
        const name = formField(body, 'name', '名称');
        const providerId = formSelect(body, 'providerId', '模型服务');
        providerOptions(providerId, current.providerId);
        const modelField = node('label', 'field', t('模型 ID'));
        const modelRow = node('div', 'inline-field');
        const model = document.createElement('input');
        model.name = 'model';
        model.required = true;
        model.value = current.model;
        model.spellcheck = false;
        const list = document.createElement('datalist');
        list.id = `model-catalog-${current.id}`;
        model.setAttribute('list', list.id);
        const catalog = node('button', 'btn btn-sm', t('同步模型'));
        catalog.type = 'button';
        const catalogSelect = document.createElement('select');
        catalogSelect.hidden = true;
        catalogSelect.setAttribute('aria-label', t('从同步列表选择模型'));
        modelRow.append(model, catalog);
        modelField.append(modelRow, catalogSelect, list);
        body.append(modelField);
        const effortsModeLine = node('label', 'check');
        const effortsModeToggle = document.createElement('input');
        effortsModeToggle.type = 'checkbox';
        effortsModeToggle.name = 'effortsModeAuto';
        effortsModeToggle.checked = initialEffortsMode === 'auto';
        effortsModeLine.append(effortsModeToggle, node('span', '', t('自动跟随上游思考强度（同步模型或每 6 小时自动更新可选档位）')));
        const shownEfforts = initialEffortsMode === 'auto'
            ? (current.effectiveEfforts?.efforts?.length ? current.effectiveEfforts.efforts : (current.efforts ?? []))
            : (current.efforts ?? []);
        body.append(effortsModeLine);
        const effortControls = addEffortControls(body, shownEfforts);
        const initialEffortsSource = initialEffortsMode === 'auto'
            ? (current.effectiveEfforts?.effortsSource || (shownEfforts.length ? 'reference' : 'unknown'))
            : (shownEfforts.length ? 'manual' : 'unknown');
        const effortsSourceHint = node('p', 'hint', t(contextSourceLabels[initialEffortsSource] ?? contextSourceLabels.unknown));
        effortsSourceHint.dataset.effortsSource = '';
        body.append(effortsSourceHint);
        const autoModeLine = node('label', 'check');
        const autoModeToggle = document.createElement('input');
        autoModeToggle.type = 'checkbox';
        autoModeToggle.name = 'contextModeAuto';
        autoModeToggle.checked = initialContextMode === 'auto';
        autoModeLine.append(autoModeToggle, node('span', '', t('自动跟随上游上下文（每 6 小时自动同步并按 75% 计算摘要阈值）')));
        const contextFields = node('div', 'field-grid');
        const capacity = formField(contextFields, 'contextWindowTokens', '上下文容量');
        const threshold = formField(contextFields, 'summaryThresholdTokens', '摘要阈值');
        const shownCapacity = initialContextMode === 'auto'
            ? (current.effectiveContext?.contextWindowTokens || current.contextWindowTokens)
            : current.contextWindowTokens;
        const shownThreshold = initialContextMode === 'auto'
            ? (current.effectiveContext?.summaryThresholdTokens || current.summaryThresholdTokens)
            : current.summaryThresholdTokens;
        capacity.placeholder = t('未知');
        threshold.placeholder = t('原策略');
        capacity.value = formatTokenCount(shownCapacity);
        threshold.value = formatTokenCount(shownThreshold);
        const initialSource = initialContextMode === 'auto'
            ? (current.effectiveContext?.contextSource || (shownCapacity > 0 ? 'provider' : 'unknown'))
            : (shownCapacity > 0 ? 'manual' : 'unknown');
        const sourceHint = node('p', 'hint', t(contextSourceLabels[initialSource] ?? contextSourceLabels.unknown));
        sourceHint.setAttribute('role', 'status');
        const suggestionRow = node('div', 'inline-field');
        suggestionRow.hidden = true;
        const suggestionHint = node('span', 'hint');
        const applySuggestionBtn = node('button', 'btn btn-sm', t('采用建议'));
        applySuggestionBtn.type = 'button';
        suggestionRow.append(suggestionHint, applySuggestionBtn);
        const observedRow = node('div', 'inline-field');
        const observedCap = current.effectiveContext?.observed?.contextWindowTokens;
        observedRow.hidden = !observedCap;
        const observedHint = node('span', 'hint', observedCap ? t('当前存在运行时溢出观测上限：{0}', formatTokenCount(observedCap)) : '');
        const clearObservedBtn = node('button', 'btn btn-sm', t('清除观测上限'));
        clearObservedBtn.type = 'button';
        observedRow.append(observedHint, clearObservedBtn);
        body.append(autoModeLine, contextFields, sourceHint, suggestionRow, observedRow, node('p', 'hint', t('支持 1M、400K、128K。输入模型 ID 或同步模型后自动识别上下文容量并按 75% 计算摘要阈值。')));
        let closed = false;
        let catalogModels = new Map();
        let pendingSuggestion = null;
        let thresholdCustom = Boolean(current.summaryThresholdTokens && current.contextWindowTokens &&
            current.summaryThresholdTokens !== recommendedSummaryThreshold(current.contextWindowTokens));
        let contextManual = initialContextMode === 'manual';
        let effortsManual = initialEffortsMode === 'manual';
        let contextAutoFilled = initialContextMode === 'auto' && shownCapacity > 0;
        let lastModelId = current.model.trim();
        let lastResolvedModelId = '';
        let inFlightModelId = '';
        let resolveSeq = 0;
        let resolveTimer;
        const cancelPendingResolve = () => {
            clearTimeout(resolveTimer);
            resolveTimer = undefined;
            resolveSeq++;
            inFlightModelId = '';
        };
        const setContextSource = (source, matchedFamily) => {
            const base = t(contextSourceLabels[source] ?? contextSourceLabels.unknown);
            sourceHint.textContent = source === 'reference' && matchedFamily ? `${base} · ${matchedFamily}` : base;
        };
        const setEffortsSource = (source) => {
            effortsSourceHint.textContent = t(contextSourceLabels[source] ?? contextSourceLabels.unknown);
        };
        const showSuggestion = (spec) => {
            if (spec && spec.contextSource === 'reference' && Number.isSafeInteger(spec.contextWindowTokens) && spec.contextWindowTokens > 0) {
                pendingSuggestion = spec;
                suggestionHint.textContent = t('参考建议：{0}（{1}）', formatTokenCount(spec.contextWindowTokens), spec.matchedFamily || spec.id);
                suggestionRow.hidden = false;
            }
            else {
                pendingSuggestion = null;
                suggestionRow.hidden = true;
            }
        };
        applySuggestionBtn.onclick = () => {
            if (!pendingSuggestion)
                return;
            const cap = pendingSuggestion.contextWindowTokens;
            const thr = pendingSuggestion.summaryThresholdTokens ?? recommendedSummaryThreshold(cap);
            capacity.value = formatTokenCount(cap);
            threshold.value = formatTokenCount(thr);
            autoModeToggle.checked = false;
            contextManual = true;
            contextAutoFilled = false;
            thresholdCustom = false;
            setContextSource('manual');
            showSuggestion(null);
        };
        clearObservedBtn.onclick = () => busy(clearObservedBtn, async () => {
            if (entry) {
                const updated = await api('/admin/api/model/observed/clear', { method: 'POST', body: { profileId: current.id } });
                if (!dirty)
                    setConfig(updated);
            }
            if (current.effectiveContext)
                Reflect.deleteProperty(current.effectiveContext, 'observed');
            observedRow.hidden = true;
            if (autoModeToggle.checked && model.value.trim()) {
                lastResolvedModelId = '';
                void lookupModelCapabilities(model.value.trim(), { applyEfforts: false });
            }
            toast(t('已清除观测上限'));
        }).catch(toastError);
        const applyCapabilities = (spec, { onlyMissingContext = false, applyEfforts = true } = {}) => {
            if (!spec)
                return;
            if (applyEfforts && effortsModeToggle.checked && !effortsManual && Array.isArray(spec.efforts)) {
                for (const { level, input } of effortControls)
                    input.checked = spec.efforts.includes(level);
                setEffortsSource(spec.efforts.length ? (spec.source || 'reference') : 'unknown');
            }
            const currentCapacity = parseTokenCount(capacity.value);
            const hasCapacity = Number.isFinite(currentCapacity) && currentCapacity > 0;
            const isAuthoritative = spec.contextSource === 'provider' || spec.contextSource === 'observed';
            if (isAuthoritative && Number.isSafeInteger(spec.contextWindowTokens) && spec.contextWindowTokens > 0) {
                showSuggestion(null);
                if (autoModeToggle.checked && !contextManual && (!onlyMissingContext || !hasCapacity)) {
                    capacity.value = formatTokenCount(spec.contextWindowTokens);
                    threshold.value = formatTokenCount(spec.summaryThresholdTokens ?? recommendedSummaryThreshold(spec.contextWindowTokens));
                    thresholdCustom = false;
                    contextAutoFilled = true;
                    setContextSource(spec.contextSource, spec.matchedFamily);
                }
            }
            else {
                showSuggestion(spec.contextSource === 'reference' ? spec : null);
                if (!onlyMissingContext && autoModeToggle.checked && !contextManual) {
                    if (contextAutoFilled) {
                        capacity.value = '';
                        threshold.value = '';
                        thresholdCustom = false;
                        contextAutoFilled = false;
                    }
                    setContextSource('unknown');
                }
                else if (!autoModeToggle.checked) {
                    setContextSource(hasCapacity ? 'manual' : 'unknown');
                }
            }
        };
        const lookupModelCapabilities = async (modelId, { onlyMissingContext = false, applyEfforts = true } = {}) => {
            if (closed || !dialog.open)
                return;
            const trimmed = String(modelId ?? '').trim();
            if (!trimmed)
                return;
            if (catalogModels.has(trimmed)) {
                lastResolvedModelId = trimmed;
                inFlightModelId = '';
                applyCapabilities(catalogModels.get(trimmed), { onlyMissingContext, applyEfforts });
                return;
            }
            const seq = ++resolveSeq;
            inFlightModelId = trimmed;
            try {
                const res = await api('/admin/api/model/resolve', { method: 'POST', body: { model: trimmed, providerId: providerId.value } });
                if (closed || !dialog.open || seq !== resolveSeq || model.value.trim() !== trimmed)
                    return;
                lastResolvedModelId = trimmed;
                applyCapabilities(res.model, { onlyMissingContext, applyEfforts });
            }
            catch {
                /* Non-blocking hint lookup. */
            }
            finally {
                if (seq === resolveSeq)
                    inFlightModelId = '';
            }
        };
        effortsModeToggle.onchange = () => {
            if (effortsModeToggle.checked) {
                effortsManual = false;
                const trimmed = model.value.trim();
                if (trimmed)
                    void lookupModelCapabilities(trimmed, { onlyMissingContext: true, applyEfforts: true });
            }
            else {
                effortsManual = true;
                const anyChecked = effortControls.some(({ input }) => input.checked);
                setEffortsSource(anyChecked ? 'manual' : 'unknown');
            }
        };
        autoModeToggle.onchange = () => {
            if (autoModeToggle.checked) {
                contextManual = false;
                thresholdCustom = false;
                const trimmed = model.value.trim();
                if (trimmed)
                    void lookupModelCapabilities(trimmed, { applyEfforts: false });
            }
            else {
                contextManual = true;
                contextAutoFilled = false;
                const parsed = parseTokenCount(capacity.value);
                setContextSource(Number.isFinite(parsed) && parsed > 0 ? 'manual' : 'unknown');
            }
        };
        for (const { input } of effortControls) {
            input.onchange = () => {
                effortsManual = true;
                effortsModeToggle.checked = false;
                cancelPendingResolve();
                const anyChecked = effortControls.some(({ input }) => input.checked);
                setEffortsSource(anyChecked ? 'manual' : 'unknown');
            };
        }
        capacity.oninput = () => {
            contextManual = true;
            contextAutoFilled = false;
            autoModeToggle.checked = false;
            showSuggestion(null);
            cancelPendingResolve();
            const parsed = parseTokenCount(capacity.value);
            if (!Number.isFinite(parsed))
                return;
            setContextSource(parsed > 0 ? 'manual' : 'unknown');
            if (!thresholdCustom) {
                threshold.value = formatTokenCount(recommendedSummaryThreshold(parsed));
            }
        };
        threshold.oninput = () => {
            contextManual = true;
            contextAutoFilled = false;
            autoModeToggle.checked = false;
            thresholdCustom = Boolean(threshold.value.trim());
            cancelPendingResolve();
            const parsedCapacity = parseTokenCount(capacity.value);
            if (Number.isFinite(parsedCapacity) && parsedCapacity > 0)
                setContextSource('manual');
        };
        const handleModelChange = () => {
            const trimmed = model.value.trim();
            if (trimmed !== lastModelId) {
                lastModelId = trimmed;
                lastResolvedModelId = '';
                inFlightModelId = '';
                if (autoModeToggle.checked)
                    contextManual = false;
                if (effortsModeToggle.checked)
                    effortsManual = false;
                showSuggestion(null);
                if (!trimmed && contextAutoFilled && autoModeToggle.checked) {
                    capacity.value = '';
                    threshold.value = '';
                    thresholdCustom = false;
                    contextAutoFilled = false;
                    setContextSource('unknown');
                }
            }
            return trimmed;
        };
        model.onchange = () => {
            const trimmed = handleModelChange();
            clearTimeout(resolveTimer);
            resolveTimer = undefined;
            if (!trimmed || trimmed === lastResolvedModelId || trimmed === inFlightModelId)
                return;
            void lookupModelCapabilities(trimmed);
        };
        model.oninput = () => {
            const trimmed = handleModelChange();
            cancelPendingResolve();
            if (!trimmed || trimmed === lastResolvedModelId)
                return;
            resolveTimer = setTimeout(() => {
                resolveTimer = undefined;
                void lookupModelCapabilities(model.value);
            }, 350);
        };
        providerId.onchange = () => {
            catalogModels.clear();
            catalogSelect.hidden = true;
            catalogSelect.replaceChildren();
            list.replaceChildren();
            lastResolvedModelId = '';
            cancelPendingResolve();
            const trimmed = model.value.trim();
            if (trimmed)
                void lookupModelCapabilities(trimmed);
        };
        catalogSelect.onchange = () => {
            if (!catalogSelect.value)
                return;
            const nextId = catalogSelect.value.trim();
            model.value = catalogSelect.value;
            lastModelId = nextId;
            lastResolvedModelId = '';
            if (autoModeToggle.checked)
                contextManual = false;
            if (effortsModeToggle.checked)
                effortsManual = false;
            cancelPendingResolve();
            void lookupModelCapabilities(nextId);
        };
        catalog.onclick = () => busy(catalog, async () => {
            const provider = providerById(providerId.value);
            if (!provider)
                throw new Error(t('请先选择模型服务。'));
            const selectedProviderId = provider.id;
            const result = await api('/admin/api/model/catalog', { method: 'POST', body: { provider: serializedProvider(provider) } });
            if (closed || !dialog.open || providerId.value !== selectedProviderId)
                return;
            catalogModels = new Map(result.models.map(candidate => [candidate.id, candidate]));
            list.replaceChildren(...result.models.map(candidate => new Option(catalogOptionLabel(candidate), candidate.id)));
            catalogSelect.replaceChildren(new Option(t('从同步列表选择模型'), ''), ...result.models.map(candidate => new Option(catalogOptionLabel(candidate), candidate.id)));
            const trimmedModel = model.value.trim();
            catalogSelect.value = result.models.some(candidate => candidate.id === trimmedModel) ? trimmedModel : '';
            if (catalogSelect.value)
                applyCapabilities(catalogModels.get(trimmedModel), { onlyMissingContext: true });
            else if (trimmedModel)
                void lookupModelCapabilities(trimmedModel, { onlyMissingContext: true });
            catalogSelect.hidden = false;
            const detected = result.models.filter(candidate => candidate.contextWindowTokens > 0).length;
            toast(detected > 0 ? t('已同步 {0} 个模型（已识别 {1} 个上下文上限）', result.models.length, detected) : t('已同步 {0} 个模型', result.models.length));
        }).catch((error) => { if (!closed && dialog.open)
            toastError(error); });
        editForm.onsubmit = event => {
            event.preventDefault();
            if (!editForm.reportValidity())
                return;
            busy(submit, async () => {
                const contextWindowTokens = parseTokenCount(capacity.value);
                const summaryThresholdTokens = parseTokenCount(threshold.value);
                if (!Number.isFinite(contextWindowTokens) || !Number.isFinite(summaryThresholdTokens))
                    throw new Error(t('请输入 0–100M 的整数 Token 数，如 1M、400K。'));
                if (summaryThresholdTokens && (!contextWindowTokens || summaryThresholdTokens >= contextWindowTokens))
                    throw new Error(t('摘要阈值必须小于上下文容量。'));
                const contextMode = autoModeToggle.checked ? 'auto' : 'manual';
                const effortsMode = effortsModeToggle.checked ? 'auto' : 'manual';
                const { effectiveContext, effectiveEfforts, ...profile } = current;
                const next = { ...profile, name: name.value.trim(), providerId: providerId.value, model: model.value.trim(),
                    efforts: effortControls.filter(({ input }) => input.checked).map(({ level }) => level), effortsMode, contextWindowTokens, summaryThresholdTokens, contextMode };
                config.profiles = [...config.profiles.filter(profile => profile.id !== next.id), next];
                if (!config.defaultRoute)
                    config.defaultRoute = { profileId: next.id, effort: 'default', fallbacks: [] };
                markDirty();
                dialog.close();
                render();
            }).catch(toastError);
        };
        dialog.addEventListener('close', () => {
            closed = true;
            cancelPendingResolve();
        }, { once: true });
        dialog.showModal();
        name.focus();
    }
    function showBotRoute(bot) {
        const { form: editForm, title, body, submit, dialog } = botEditor;
        let useDefault = !config.botRoutes[bot.id];
        let route = routeCopy(config.botRoutes[bot.id] ?? config.defaultRoute);
        body.replaceChildren();
        editForm.reset();
        title.textContent = bot.name;
        const toggleLine = node('label', 'check');
        const toggle = document.createElement('input');
        toggle.type = 'checkbox';
        toggle.checked = useDefault;
        toggleLine.append(toggle, node('span', '', t('使用默认路由')));
        body.append(toggleLine);
        const routeRoot = node('div', 'dialog-group');
        body.append(routeRoot);
        const draw = () => {
            routeRoot.replaceChildren();
            routeRoot.hidden = useDefault;
            if (!useDefault)
                routeEditor(routeRoot, route, value => { route = value; draw(); });
        };
        toggle.onchange = () => { useDefault = toggle.checked; if (!useDefault && !route)
            route = routeCopy(config.defaultRoute); draw(); };
        draw();
        editForm.onsubmit = event => {
            event.preventDefault();
            busy(submit, async () => {
                if (useDefault)
                    delete config.botRoutes[bot.id];
                else
                    config.botRoutes[bot.id] = routeCopy(route);
                markDirty();
                dialog.close();
                renderReviewRoute();
                renderBots();
            }).catch(toastError);
        };
        dialog.showModal();
    }
    function updateAgents(next) {
        const entries = (next ?? []).map(agent => ({ id: agent.id, name: agent.name, isGroup: Boolean(agent.isGroup), isRunning: Boolean(agent.isRunning) }))
            .filter(agent => typeof agent.id === 'string' && typeof agent.name === 'string');
        const signature = JSON.stringify(entries);
        if (signature === agentSignature)
            return;
        agents = entries;
        agentSignature = signature;
        if (loaded)
            renderBots();
    }
    function toastError(error) { toast(errorMessage(error), true); }
    function setIcon(target, name, label) {
        const source = iconButton(name, t(label));
        target.innerHTML = source.innerHTML;
        target.title = t(label);
    }
    setIcon($('#add-model-provider'), 'plus', '添加模型服务');
    setIcon($('#add-model-profile'), 'plus', '添加模型档案');
    reviewProfile.onchange = () => {
        const profileId = reviewProfile.value;
        const effort = reviewEffortFor(profileById(profileId), config.reviewRoute?.effort);
        config.reviewRoute = profileId ? { profileId, effort } : null;
        markDirty();
        renderProfiles();
        renderReviewRoute();
    };
    reviewEffort.onchange = () => {
        if (!config.reviewRoute)
            return;
        config.reviewRoute.effort = reviewEffort.value;
        markDirty();
        renderReviewRoute();
    };
    $('#add-model-provider').onclick = () => showProvider();
    $('#add-model-profile').onclick = () => showProfile();
    for (const [toggle, key] of [[autoSyncSwitch, 'autoSync'], [codexProbeSwitch, 'codexManifestProbe']]) {
        if (!toggle)
            continue;
        toggle.onchange = async () => {
            const nextValue = toggle.checked;
            autoSyncSwitch.disabled = true;
            codexProbeSwitch.disabled = true;
            try {
                await api('/admin/api/model/sync-settings', { method: 'PUT', body: { [key]: nextValue } });
                toast(t('配置已保存'));
            }
            catch (error) {
                toggle.checked = !nextValue;
                toastError(error);
            }
            finally {
                autoSyncSwitch.disabled = false;
                codexProbeSwitch.disabled = false;
            }
        };
    }
    const syncContextsBtn = $('#sync-model-contexts');
    if (syncContextsBtn) {
        syncContextsBtn.onclick = () => busy(syncContextsBtn, async () => {
            const result = await api('/admin/api/model/sync-contexts', { method: 'POST', body: {} });
            const summary = result.syncResult ?? {};
            if (!dirty)
                setConfig(result);
            toast(t('已同步 {0} 个模型服务（上下文 {1} 个 · 思考强度 {2} 个）', summary.ok ?? 0, summary.modelsDetected ?? 0, summary.effortsDetected ?? 0));
        }).catch(toastError);
    }
    $('#auto-fill-model-contexts').onclick = () => busy($('#auto-fill-model-contexts'), async () => {
        const snapshots = config.profiles
            .filter(profile => !profile.contextWindowTokens && profile.model)
            .map(profile => ({ id: profile.id, providerId: profile.providerId, model: profile.model }));
        if (!snapshots.length)
            return;
        const res = await api('/admin/api/model/resolve', {
            method: 'POST',
            body: {
                models: snapshots.map(item => item.model),
                profiles: snapshots,
                providers: config.providers.map(serializedProvider),
                preferUpstream: true,
            },
        });
        let updated = 0;
        snapshots.forEach(({ id, model }, index) => {
            const live = profileById(id);
            if (!live || live.contextWindowTokens || live.model !== model)
                return;
            const spec = res.models?.[index];
            if (spec && spec.contextWindowTokens > 0) {
                live.contextWindowTokens = spec.contextWindowTokens;
                live.summaryThresholdTokens = spec.summaryThresholdTokens || recommendedSummaryThreshold(spec.contextWindowTokens);
                if (spec.contextSource === 'reference')
                    live.contextMode = 'manual';
                if (!live.efforts.length && spec.efforts?.length)
                    live.efforts = [...spec.efforts];
                updated++;
            }
        });
        if (!updated) {
            toast(t('未匹配到上游 API 或内置规格，请在编辑档案中手动填写上下文上限或开启自动跟随。'));
            return;
        }
        markDirty();
        render();
        toast(t('已自动填充 {0} 个档案的上下文上限，请点击「保存配置」生效', updated));
    }).catch(toastError);
    setIcon($('#refresh-model-bots'), 'refresh', '刷新 Bot');
    $('#refresh-model-bots').onclick = () => busy($('#refresh-model-bots'), refresh).catch(toastError);
    setIcon($('#refresh-routing'), 'refresh', '刷新');
    $('#refresh-routing').onclick = () => routingLog.load();
    form.onsubmit = event => {
        event.preventDefault();
        $('#model-error').hidden = true;
        busy(event.submitter, async () => {
            try {
                if (legacyAdaptive && !await confirmAction({
                    title: t('迁移旧版模型路由？'),
                    message: t('保存后会改为按 Bot 选择模型，旧版按任务难度路由和 Jev 选择将不再生效。'),
                    action: t('迁移并保存'),
                }))
                    return;
                const result = await api('/admin/api/model', { method: 'PUT', body: input() });
                legacyRouting = false;
                legacyAdaptive = false;
                $('#legacy-routing-notice').hidden = true;
                setConfig(result);
                toast(t('配置已保存'));
                await refresh();
            }
            catch (error) {
                errorText('#model-error', error);
            }
        });
    };
    return {
        status(next, isActive) {
            active = isActive;
            updateAgents(next.host?.agents);
            if (!loaded)
                setConfig(next.model);
            else if (!dirty)
                $('#model-apply-title').textContent = applyText(next.model);
            if (active)
                routingLog.load();
        },
        async load() {
            if (!dirty)
                setConfig(await api('/admin/api/model'));
            if (active)
                await routingLog.load();
        },
        reset() {
            config = emptyRouting();
            pendingKeys.clear();
            loaded = false;
            dirty = false;
            active = false;
            agents = [];
            agentSignature = '';
            legacyRouting = false;
            legacyAdaptive = false;
            $('#legacy-routing-notice').hidden = true;
            form.reset();
        },
    };
}
