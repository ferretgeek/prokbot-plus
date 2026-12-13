import { t, html, locale } from './i18n.js';
import { $, node, status, type Agent } from './ui.js';
import { icon } from './icons.js';
import { groups } from './navigation.js';
import { blink, createGaze } from './face.js';
import { createCrew } from './crew.js';

export type OverviewState = {
  host: { connected: boolean; busy?: boolean; waitingForExecutionNode?: boolean; agents: Agent[] };
  model: { model?: string; configured: boolean };
  devices: { revokedAt?: string | null }[];
};
type Switch = { enabled: boolean };
type OverviewApi = {
  (path: '/admin/api/speech' | '/admin/api/voice'): Promise<Switch>;
  (path: '/admin/api/media' | '/admin/api/web-services'): Promise<{ defaults: Record<string, unknown> }>;
  (path: '/admin/api/harness'): Promise<Record<string, boolean>>;
  (path: '/admin/api/skills' | '/admin/api/webhooks'): Promise<Switch[]>;
  (path: '/admin/api/apps'): Promise<{ apps: unknown[] }>;
  (path: '/admin/api/network'): Promise<Switch & { state: string }>;
  (path: '/admin/api/execution'): Promise<Switch & { name: string }>;
  (path: '/admin/api/federation'): Promise<{ peers: Switch[] }>;
  (path: '/admin/api/sharing'): Promise<unknown[]>;
  (path: `/admin/api/usage?timeZone=${string}`): Promise<{ requests: number; total: number }>;
};
type Summary = [text: string, on: boolean];

const enabled = (value: number): Summary => [value ? t('{0} 项已启用', value) : t('未配置'), value > 0];
const count = (value: number, template: string): Summary => [value ? t(template, value) : t('无'), value > 0];
const networkLabels: Record<string, string> = { ready: '已就绪', connecting: '正在连接', reconnecting: '正在重新连接' };

// Status polling updates these two rows. Other summaries load once per page visit.
const local: Record<string, (state: OverviewState) => Summary> = {
  model: state => [state.model.model || t('尚未配置'), state.model.configured],
  devices: state => count(state.devices.filter(device => !device.revokedAt).length, '{0} 台'),
};
const summaries: Record<string, (api: OverviewApi) => Promise<Summary>> = {
  speech: async api => {
    const [speech, voice] = await Promise.all([api('/admin/api/speech'), api('/admin/api/voice')]);
    return [`${t('识别')} ${t(speech.enabled ? '已启用' : '已停用')}，${t('通话')} ${t(voice.enabled ? '已启用' : '已停用')}`, speech.enabled || voice.enabled];
  },
  media: async api => enabled(Object.values((await api('/admin/api/media')).defaults).filter(Boolean).length),
  'web-services': async api => {
    const web = await api('/admin/api/web-services');
    return enabled(['search', 'fetch'].filter(kind => web.defaults[kind]).length);
  },
  harness: async api => {
    const harness = await api('/admin/api/harness');
    const on = Object.values(harness).filter(Boolean).length;
    return [t('{0}/{1} 已开启', on, Object.keys(harness).length), on > 0];
  },
  skills: async api => count((await api('/admin/api/skills')).filter(item => item.enabled).length, '{0} 个'),
  apps: async api => count((await api('/admin/api/apps')).apps.length, '{0} 个'),
  network: async api => {
    const network = await api('/admin/api/network');
    return [network.enabled ? t(networkLabels[network.state] ?? network.state) : t('未启用'), network.state === 'ready'];
  },
  execution: async api => {
    const computer = await api('/admin/api/execution');
    return [computer.enabled ? computer.name : t('未启用'), computer.enabled];
  },
  federation: async api => count((await api('/admin/api/federation')).peers.filter(peer => peer.enabled).length, '{0} 个 Host'),
  webhooks: async api => count((await api('/admin/api/webhooks')).filter(item => item.enabled).length, '{0} 个'),
  sharing: async api => count((await api('/admin/api/sharing')).length, '{0} 个'),
};

// The headline is set as two lines of display type.
function headline(state: OverviewState, bots: Agent[]) {
  const running = bots.filter(bot => bot.isRunning).length;
  if (!state.model.configured) return [t('配置对话模型'), t('后启动 Host')];
  if (state.host.waitingForExecutionNode) return [t('配置执行节点'), t('后启动 Host')];
  if (!state.host.connected) return [t('等待 Host'), t('启动')];
  if (running) return [t('{0} 个 Bot', running), t('正在工作')];
  return bots.length ? [t('Host 就绪'), t('{0} 个 Bot 待命', bots.length)] : [t('Host 就绪'), ''];
}

export function createOverview({ api, status: current }: { api: OverviewApi; status(): OverviewState | null }) {
  const panel = $('[data-panel=overview]');
  panel.innerHTML = html(`<section class="hero" aria-labelledby="hero-title">
      <div class="hero-copy">
        <h1 id="hero-title" class="hero-title"></h1>
        <p id="hero-status-error" class="hero-usage" role="status" hidden></p>
        <p id="hero-usage" class="hero-usage"></p>
      </div>
      <div id="hero-host" class="hero-host"></div>
      <div id="bot-crew" class="crew"></div>
    </section>
    <section id="attention" class="section" hidden><div class="section-head"><h2 class="section-title">待处理</h2></div><div id="attention-list" class="card"></div></section>
    <div id="overview-groups" class="overview-grid"></div>`);
  const values = new Map<string, HTMLSpanElement>();
  const crew = createCrew($('#bot-crew'), $('#hero-host'));
  for (const group of groups.filter(group => group.title)) {
    const section = node('section', 'section');
    const head = node('div', 'section-head');
    const card = node('div', 'card');
    head.append(node('h2', 'section-title', t(group.title)));
    for (const [view, label, glyph] of group.items.filter(([view]) => view in local || view in summaries)) {
      const row = node('button', 'row link'); row.type = 'button'; row.dataset.view = view;
      const title = node('span', 'row-title row-icon-title'); title.innerHTML = icon(glyph); title.append(t(label));
      const value = status('—'); values.set(view, value);
      const chevron = node('span', 'chevron'); chevron.innerHTML = icon('chevron');
      const control = node('span', 'row-control auto');
      const copyNode = node('span', 'row-copy');
      copyNode.append(title); control.append(value, chevron); row.append(copyNode, control); card.append(row);
    }
    section.append(head, card); $('#overview-groups').append(section);
  }
  blink(crew.faces);
  createGaze(crew.faces, { active: () => !panel.hidden });

  function show(view: string, [text, on]: Summary) {
    const value = values.get(view);
    if (!value) return;
    value.textContent = text; value.dataset.tone = on ? 'success' : '';
  }
  function renderAttention(state: OverviewState) {
    const items = [];
    if (!state.model.configured) items.push(['还没有对话模型', '配置 OpenAI Chat Completions、OpenAI Responses 或 Anthropic Messages 接口后，Host 才会启动。', '配置模型', 'model']);
    if (state.host.waitingForExecutionNode) items.push(['需要执行节点', '分机部署需要连接独立的执行电脑，Bot 才能开始聊天。', '配置节点', 'execution']);
    if (!state.devices.some(device => !device.revokedAt)) items.push(['还没有配对设备', '用配对码连接电脑或手机客户端。', '配对设备', 'devices']);
    $('#attention').hidden = !items.length;
    $('#attention-list').replaceChildren(...items.map(([title, hint, action, view]) => {
      const row = node('div', 'row');
      const copyNode = node('span', 'row-copy');
      const button = node('button', 'btn btn-sm', t(action));
      copyNode.append(node('span', 'row-title', t(title)), node('span', 'row-hint', t(hint)));
      button.type = 'button'; button.dataset.view = view;
      row.append(copyNode, button);
      return row;
    }));
  }
  function render(state: OverviewState) {
    const bots = state.host.agents.filter(agent => !agent.isGroup);
    $('#hero-status-error').hidden = true;
    $('#hero-host').hidden = $('#bot-crew').hidden = $('#hero-usage').hidden = false;
    $('#hero-title').replaceChildren(...headline(state, bots).filter(Boolean).map(line => node('span', '', line)));
    crew.render(state, bots);
    renderAttention(state);
    for (const [view, summarize] of Object.entries(local)) show(view, summarize(state));
  }
  function statusUnavailable(title: string, detail = '') {
    $('#hero-title').textContent = title;
    $('#hero-status-error').textContent = detail;
    $('#hero-status-error').hidden = !detail;
    $('#hero-host').hidden = $('#bot-crew').hidden = $('#hero-usage').hidden = $('#attention').hidden = true;
    for (const view of Object.keys(local)) show(view, ['—', false]);
  }
  async function loadUsage() {
    const usage = await api(`/admin/api/usage?timeZone=${encodeURIComponent(Intl.DateTimeFormat().resolvedOptions().timeZone)}`);
    const compact = new Intl.NumberFormat(locale, { notation: 'compact', maximumFractionDigits: 1 });
    $('#hero-usage').textContent = usage.requests
      ? t('今天 {0} Token，{1} 次请求', compact.format(usage.total), usage.requests)
      : t('今天还没有模型请求');
  }
  async function load() {
    const state = current(); if (state) render(state);
    await Promise.all([loadUsage().catch(() => { $('#hero-usage').textContent = ''; }),
      ...Object.entries(summaries).map(async ([view, summarize]) => {
        try { show(view, await summarize(api)); }
        catch { show(view, ['—', false]); }
      })]);
  }
  return { load, status: render, statusUnavailable };
}
