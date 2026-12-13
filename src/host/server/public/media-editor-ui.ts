import { t } from './i18n.js';
import { type PageContext, type PageForm, node, iconButton, item, toggle, menu, confirmAction } from './ui.js';
import { clientId } from './ids.js';

type Act = PageContext<unknown>['act'];
type Options = [string, string][];
type Service = { id: string; name: string; enabled: boolean; description?: string };
export type Provider = Service & {
  adapter: string; baseUrl: string; model?: string; hasApiKey?: boolean; apiKey?: string;
};

// Shared building blocks for the media and web tool pages: provider lists, editor dialogs and form fields.
export const labels: Readonly<Record<string, string>> = { image: '图片生成', video: '视频生成', watchVideo: '视频理解', videoReview: '视频审核' };

export function field(parent: HTMLElement, name: string, label: string, type: 'textarea'): HTMLTextAreaElement;
export function field(parent: HTMLElement, name: string, label: string, type?: 'url' | 'password' | 'text'): HTMLInputElement;
export function field(parent: HTMLElement, name: string, label: string, type = 'text') {
  const row = node('label', 'field', t(label));
  const input = document.createElement(type === 'textarea' ? 'textarea' : 'input');
  if (input instanceof HTMLInputElement) input.type = type;
  input.name = name;
  if (['url', 'password'].includes(type)) { input.dataset.private = ''; input.spellcheck = false; }
  if (type === 'password') input.autocomplete = 'new-password';
  row.append(input); parent.append(row);
  return input;
}

export function select(parent: HTMLElement, name: string, label: string, options: Options) {
  const row = node('label', 'field', t(label));
  const input = document.createElement('select');
  input.name = name;
  for (const [value, title] of options) input.add(new Option(title, value));
  row.append(input); parent.append(row);
  return input;
}

/** Editor dialog with a form body and a save footer. */
export function modal<Inputs extends string, Selects extends string, Textareas extends string = never>(panel: HTMLElement, title: string) {
  const dialog = node('dialog', 'dialog');
  const form = document.createElement('form') as PageForm<Inputs, Selects, Textareas>;
  const head = node('div', 'dialog-head');
  const body = node('div', 'dialog-body');
  const foot = node('div', 'dialog-foot');
  head.append(node('h2', '', t(title)), iconButton('close', t('关闭'), () => dialog.close()));
  const cancel = node('button', 'btn', t('取消')); cancel.type = 'button'; cancel.onclick = () => dialog.close();
  const submit = node('button', 'btn btn-primary', t('保存')); submit.type = 'submit';
  foot.append(cancel, submit); form.append(head, body, foot); dialog.append(form); panel.append(dialog);
  return { dialog, form, body, submit };
}

/** A provider or model row with an enable switch and an overflow menu. */
export function serviceRow<T extends Service>(entry: T, { meta, onToggle, onEdit, onRemove, act }: {
  meta: string; onToggle: (enabled: boolean) => Promise<void>; onEdit: (entry: T) => void; onRemove: () => Promise<void>; act: Act;
}) {
  const enabled = toggle(entry.enabled, `${entry.name} · ${t('启用')}`);
  enabled.onchange = () => act(enabled, () => onToggle(enabled.checked));
  const more = menu(t('更多操作'), [
    { label: t('编辑'), run: () => onEdit(entry) },
    { label: t('删除'), danger: true, run: trigger => act(trigger, async () => {
      if (await confirmAction({ title: t('删除“{0}”？', entry.name), action: t('删除') })) await onRemove();
    }) },
  ]);
  return item({ title: entry.name, meta: [meta], description: entry.description, actions: [enabled, more] });
}

export function sectionHead(title: string, addLabel: string, onAdd?: () => void) {
  const head = node('div', 'section-head');
  const actions = node('div', 'section-actions');
  head.append(node('h2', 'section-title', t(title)));
  if (onAdd) { const add = iconButton('plus', t(addLabel), onAdd); actions.append(add); head.append(actions); return { head, add }; }
  return { head };
}

export const modelOptions = (config: {
  providers: Provider[]; models: (Service & { kind: string; providerId: string })[];
}, kind: string) => [['', t('停用')], ...config.models.filter(entry => entry.kind === kind && entry.enabled
  && config.providers.find(provider => provider.id === entry.providerId)?.enabled).map(entry => [entry.id, entry.name])];
export const uid = () => clientId('service');

export function providerDialog(panel: HTMLElement, { adapters, save, act }: {
  adapters: Options; save: (entry: Provider) => Promise<void>; act: Act;
}) {
  const { dialog, form, body, submit } = modal<'name' | 'baseUrl' | 'apiKey' | 'model', 'adapter'>(panel, '供应商');
  field(body, 'name', '名称').required = true;
  select(body, 'adapter', '接口类型', adapters);
  field(body, 'baseUrl', '接口地址', 'url').required = true;
  field(body, 'apiKey', 'API Key', 'password');
  const model = field(body, 'model', '模型 ID');
  let selected: Provider | null = null;
  form.onsubmit = event => { event.preventDefault(); act(submit, async () => {
    await save({ id: selected?.id ?? uid(), enabled: selected?.enabled ?? true, name: form.elements.name.value,
      adapter: form.elements.adapter.value, baseUrl: form.elements.baseUrl.value, apiKey: form.elements.apiKey.value, model: model.value });
    dialog.close();
  }); };
  const updateAdapter = () => {
    const adapter = form.elements.adapter.value;
    if (model.parentElement) model.parentElement.hidden = !['responses-search', 'anthropic-tools'].includes(adapter);
    const known: Record<string, string> = { wavespeed: 'https://api.wavespeed.ai', 'openai-images': 'https://api.openai.com/v1',
      'deepseek-tools': 'https://api.deepseek.com', 'responses-search': 'https://api.openai.com/v1',
      'anthropic-tools': 'https://api.anthropic.com/v1' };
    if (!selected || !form.elements.baseUrl.value) form.elements.baseUrl.value = known[adapter] || '';
  };
  form.elements.adapter.onchange = updateAdapter;
  return (entry: Provider | null) => {
    selected = entry; form.reset();
    for (const key of ['name', 'adapter', 'baseUrl', 'model'] as const) {
      const value = entry?.[key];
      if (value) form.elements[key].value = value;
    }
    form.elements.apiKey.placeholder = entry?.hasApiKey ? t('已保存，留空保留') : '';
    updateAdapter(); dialog.showModal();
  };
}
