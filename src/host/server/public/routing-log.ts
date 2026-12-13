import { $, node, date, badge, empty, errorMessage } from './ui.js';
import { t } from './i18n.js';

type RouteTarget = Partial<Record<'profileName' | 'profileId' | 'providerName' | 'providerId' | 'model', string>>;
type FallbackEntry = {
  kind: 'model-fallback';
  agentId?: string;
  from?: RouteTarget;
  to?: RouteTarget;
  skipped?: RouteTarget[];
  reason?: string;
  session?: string;
};
type ClassificationEntry = {
  kind?: never;
  difficulty: string;
  effort: string;
  effortSource: string;
  source: string;
  fallback: boolean;
  model: string;
  classifierModel: string;
  task: string;
  elapsedMs: number;
  confidence?: unknown;
  error?: string;
};
type RoutingEntry = { id: string; at: string } & (FallbackEntry | ClassificationEntry);
export type RoutingLogResponse = { items: RoutingEntry[] };
export type RoutingLogApi = (path: '/admin/api/model/routing-log') => Promise<RoutingLogResponse>;

const tiers: Record<string, string> = { routine: '一般任务', reasoning: '中等任务', expert: '困难任务' };
const efforts: Record<string, string> = { none: '无', low: '轻度', medium: '中度', high: '高度', xhigh: '超高', max: '最高', default: '模型默认' };
const sources: Record<string, string> = { jev: '思考强度由 Jev 选择', rule: '使用规则指定的思考强度', model: '使用模型可用强度' };

function routingEntry(item: RoutingEntry, open: boolean) {
  const entry = node('details', 'disclosure routing-entry');
  entry.dataset.id = item.id;
  entry.open = open;
  const summary = node('summary');
  const copy = node('span', 'routing-copy');
  const headline = node('span', 'routing-headline');
  const body = node('div', 'routing-body');
  if (item.kind === 'model-fallback') {
    const from = item.from ?? {};
    const to = item.to ?? {};
    headline.append(node('strong', '', item.agentId || t('默认路由')), badge(t('模型回退'), 'warn'), node('time', 'hint', date(item.at)));
    const target = to.profileName ?? to.profileId ?? t('没有可用备用模型');
    copy.append(headline, node('span', 'hint', `${from.profileName ?? from.profileId ?? t('主模型')} → ${target}`));
    const details = [
      `${t('服务')}：${from.providerName ?? from.providerId ?? t('未知')} → ${to.providerName ?? to.providerId ?? t('未选择')}`,
      `${t('失败类别')}：${item.reason ?? t('未知')}${item.session ? ` · ${t('会话')}：${item.session}` : ''}`,
    ];
    if (item.skipped?.length) details.push(`${t('跳过同 API Key 的模型')}：${item.skipped.map(value =>
      value.profileName ?? value.profileId ?? value.model).join('、')}`);
    for (const value of details) body.append(node('p', 'hint', value));
  } else {
    headline.append(node('strong', '', t(tiers[item.difficulty] ?? item.difficulty)),
      badge(t(item.fallback ? '使用备用规则' : item.source === 'test' ? '测试' : '任务'), item.fallback ? 'warn' : ''),
      node('time', 'hint', date(item.at)));
    copy.append(headline, node('span', 'hint', `${item.model} · ${t(efforts[item.effort] ?? item.effort)}`));
    const task = node('p', 'routing-task', item.task);
    task.dataset.private = '';
    body.append(task,
      node('p', 'hint', `${item.classifierModel} · ${item.elapsedMs} ms${typeof item.confidence === 'number' && Number.isFinite(item.confidence) ? ` · ${t('置信度 {0}', `${Math.round(item.confidence * 100)}%`)}` : ''}`),
      node('p', 'hint', t(sources[item.effortSource] ?? '分类失败，使用中等任务规则')));
    if (item.error) body.append(node('p', 'error', item.error));
  }
  summary.append(copy);
  entry.append(summary, body);
  return entry;
}

export function createRoutingLog({ api }: { api: RoutingLogApi }) {
  let pending = false;
  let signature: string | undefined;
  async function load() {
    if (pending) return;
    pending = true;
    const root = $('#routing-log');
    try {
      const { items } = await api('/admin/api/model/routing-log');
      const next = JSON.stringify(items);
      if (signature === next) return;
      signature = next;
      const open = new Set([...root.querySelectorAll<HTMLDetailsElement>('details[open]')].map(row => row.dataset.id));
      if (!items.length) { root.replaceChildren(empty(t('暂无路由记录'))); return; }
      root.replaceChildren(...items.map(item => routingEntry(item, open.has(item.id))));
    } catch (error) {
      signature = undefined;
      root.replaceChildren(node('p', 'error', errorMessage(error)));
    } finally { pending = false; }
  }
  return { load };
}
