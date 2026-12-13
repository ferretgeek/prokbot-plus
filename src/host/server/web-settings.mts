import { join } from 'node:path';
import { JsonStore, readJson } from './storage.mjs';
import { check } from './security.mjs';
import { isList, isObject } from './media-http.mjs';
import { type Provider, providerCredentials, publicProvider, validServiceId } from './media-settings.mjs';

export type WebKind = 'search' | 'fetch';
export type WebProvider = Provider<'deepseek-tools' | 'responses-search' | 'anthropic-tools' | 'http-json'> & { model: string };
type Routes = Record<WebKind, string>;
export type WebConfig = { version: number; providers: WebProvider[]; defaults: Routes; models: (Routes & { model: string })[] };

export const webDefaults: WebConfig = Object.freeze({ version: 1, providers: [], defaults: { search: '', fetch: '' }, models: [] });
const adapters = ['deepseek-tools', 'responses-search', 'anthropic-tools', 'http-json'] as const;
function isAdapter(value: unknown): value is WebProvider['adapter'] {
  return adapters.some(adapter => adapter === value);
}
export function validateWebSettings(input: unknown, previous = webDefaults): WebConfig {
  check(isObject(input) && isList(input.providers) && input.providers.length <= 30
    && isList(input.models) && input.models.length <= 150, 400, 'Invalid web service settings');
  const ids = new Set<string>();
  const providers = input.providers.map(item => {
    check(isObject(item) && validServiceId(item.id)
      && !ids.has(item.id) && isAdapter(item.adapter), 400, 'Invalid web provider'); ids.add(item.id);
    check(typeof item.name === 'string' && item.name.length <= 100 && typeof item.enabled === 'boolean', 400, 'Invalid web provider');
    const { baseUrl, apiKey } = providerCredentials(item, previous.providers, 'web');
    const model = item.model || '';
    check(typeof model === 'string' && model.length <= 200 && !/[\0\r\n]/.test(model), 400, 'Invalid web model');
    check(!item.enabled || !['responses-search', 'anthropic-tools'].includes(item.adapter) || model,
      400, 'Native web tools need a model ID');
    return { id: item.id, name: item.name.trim(), adapter: item.adapter, baseUrl, apiKey, enabled: item.enabled, model };
  });
  const routes = (value: unknown) => {
    const result = { ...webDefaults.defaults };
    for (const kind of ['search', 'fetch'] as const) {
      const selected = isObject(value) ? value[kind] ?? '' : '';
      check(selected === '' || typeof selected === 'string' && providers.some(provider => provider.id === selected && provider.enabled
        && !(kind === 'fetch' && provider.adapter === 'responses-search')), 400, `Invalid web ${kind} provider`);
      result[kind] = selected;
    }
    return result;
  };
  const modelIds = new Set<string>();
  const models = input.models.map(item => {
    check(isObject(item) && typeof item.model === 'string' && item.model.length > 0 && item.model.length <= 200 && !modelIds.has(item.model),
      400, 'Invalid model web override'); modelIds.add(item.model);
    return { model: item.model, ...routes(item) };
  });
  return { version: 1, providers, defaults: routes(input.defaults), models };
}
export function webRoute(config: WebConfig, kind: WebKind, modelId?: string) {
  const route = config.models.find(item => item.model === modelId) ?? config.defaults;
  return config.providers.find(provider => provider.enabled && provider.id === route[kind]);
}
export const readWebSettings = (directory: string) => readJson(join(directory, 'web-services.json'), webDefaults) as Promise<WebConfig>;
export class WebSettings {
  readonly store;
  constructor(directory: string) { this.store = new JsonStore(join(directory, 'web-services.json'), webDefaults); }
  async load() { await this.store.load(); return this; }
  publicConfig() { return { ...this.store.value, providers: this.store.value.providers.map(publicProvider) }; }
  async save(input: unknown) { await this.store.mutate(state => Object.assign(state, validateWebSettings(input, state))); return this.publicConfig(); }
}
