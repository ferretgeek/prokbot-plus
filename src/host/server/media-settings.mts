import { join } from 'node:path';
import { JsonStore, readJson } from './storage.mjs';
import { check } from './security.mjs';
import { serviceUrl, serviceJson, checkSchema, isObject, isList, type Fields, type InputSchema } from './media-http.mjs';

export type MediaKind = 'image' | 'video' | 'watchVideo' | 'videoReview';
export type Provider<A extends string> = {
  id: string; name: string; adapter: A; baseUrl: string; enabled: boolean; apiKey: string;
};
export type MediaProvider = Provider<'wavespeed' | 'openai-images' | 'http-json'>;
export type MediaModel = {
  id: string; providerId: string; model: string; kind: MediaKind; enabled: boolean; name: string;
  description: string; parameters: Fields; inputSchema?: InputSchema; basePrice?: number;
};
export type MediaConfig = {
  version: number; providers: MediaProvider[]; models: MediaModel[]; defaults: Record<MediaKind, string>;
};
export const mediaDefaults: MediaConfig = Object.freeze({ version: 1, providers: [], models: [],
  defaults: { image: '', video: '', watchVideo: '', videoReview: '' } });
const kinds = ['image', 'video', 'watchVideo', 'videoReview'] as const;
export const validServiceId = (value: unknown): value is string => typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,79}$/.test(value);
const text = (value: unknown, max: number): value is string => typeof value === 'string' && value.length <= max && !/[\0\r\n]/.test(value);

function isMediaKind(value: unknown): value is MediaKind {
  return kinds.some(kind => value === kind);
}

export function providerCredentials(item: Fields, previous: Provider<string>[], kind: 'media' | 'web') {
  const baseUrl = serviceUrl(item.baseUrl);
  const old = previous.find(provider => provider.id === item.id);
  const retained = old?.baseUrl === baseUrl && old.adapter === item.adapter && !item.clearApiKey;
  check(item.apiKey === undefined || typeof item.apiKey === 'string', 400, `Invalid ${kind} API key`);
  const apiKey = item.apiKey?.trim() || (retained ? old.apiKey : '') || '';
  check(text(apiKey, 4096), 400, `Invalid ${kind} API key`);
  return { baseUrl, apiKey };
}
export function publicProvider<T extends Provider<string>>({ apiKey, ...provider }: T) {
  return { ...provider, hasApiKey: Boolean(apiKey) };
}

export function validateMediaSettings(input: unknown, previous = mediaDefaults): MediaConfig {
  check(isObject(input) && isList(input.providers) && input.providers.length <= 30
    && isList(input.models) && input.models.length <= 150, 400, 'Invalid media settings');
  const providerIds = new Set<string>();
  const modelIds = new Set<string>();
  const providers = input.providers.map<MediaProvider>(item => {
    check(isObject(item) && validServiceId(item.id) && !providerIds.has(item.id) && (item.adapter === 'wavespeed' || item.adapter === 'openai-images' || item.adapter === 'http-json'), 400, 'Invalid media provider');
    providerIds.add(item.id);
    check(text(item.name, 100) && typeof item.enabled === 'boolean', 400, 'Invalid media provider');
    const { baseUrl, apiKey } = providerCredentials(item, previous.providers, 'media');
    return { id: item.id, name: item.name.trim(), adapter: item.adapter, baseUrl, enabled: item.enabled, apiKey };
  });
  const models = input.models.map<MediaModel>(item => {
    check(isObject(item) && validServiceId(item.id) && !modelIds.has(item.id) && typeof item.providerId === 'string' && providerIds.has(item.providerId), 400, 'Invalid media model');
    modelIds.add(item.id);
    check(isMediaKind(item.kind) && typeof item.enabled === 'boolean' && text(item.name, 120)
      && typeof item.description === 'string' && item.description.length <= 2000 && !item.description.includes('\0'), 400, 'Invalid media model');
    check(typeof item.model === 'string' && /^[A-Za-z0-9][A-Za-z0-9_./:-]{0,199}$/.test(item.model)
      && !item.model.includes('..'), 400, 'Invalid provider model ID');
    check(item.inputSchema === undefined || (isObject(item.inputSchema)
      && !Array.isArray(item.inputSchema) && JSON.stringify(item.inputSchema).length <= 60_000), 400, 'Invalid model schema');
    const defaults = item.parameters ?? {};
    check(isObject(defaults) && !Array.isArray(defaults) && JSON.stringify(defaults).length <= 16_000,
      400, 'Invalid model parameters');
    // Required prompt/reference values arrive with the tool call, not administrator defaults.
    checkSchema(defaults, { ...item.inputSchema, required: [] });
    const provider = providers.find(candidate => candidate.id === item.providerId);
    check(provider, 400, 'Invalid media model');
    check(provider.adapter !== 'openai-images' || item.kind === 'image', 400, 'OpenAI Images only supports image generation');
    check(provider.adapter !== 'wavespeed' || ['image', 'video'].includes(item.kind), 400, 'Use an analysis adapter for video understanding');
    check(!item.enabled || provider.adapter !== 'wavespeed' || item.inputSchema?.type === 'object', 400, 'Refresh the WaveSpeed model schema before enabling it');
    return { id: item.id, providerId: item.providerId, model: item.model, kind: item.kind, enabled: item.enabled,
      name: item.name.trim(), description: item.description.trim(), parameters: defaults,
      ...(item.inputSchema ? { inputSchema: item.inputSchema } : {}),
      ...(typeof item.basePrice === 'number' && Number.isFinite(item.basePrice) && item.basePrice >= 0 ? { basePrice: item.basePrice } : {}) };
  });
  const defaults = { ...mediaDefaults.defaults };
  for (const kind of kinds) {
    const value = isObject(input.defaults) ? input.defaults[kind] ?? '' : '';
    check(value === '' || typeof value === 'string' && models.some(model => model.id === value && model.kind === kind && model.enabled
      && providers.find(provider => provider.id === model.providerId)?.enabled), 400, `Invalid default ${kind} model`);
    defaults[kind] = value;
  }
  return { version: 1, providers, models, defaults };
}

export function mediaPublicConfig(config: MediaConfig) {
  return { ...config, providers: config.providers.map(publicProvider) };
}
export function mediaModels(config: MediaConfig, kind?: MediaKind) {
  return config.models.filter(model => model.enabled && (!kind || model.kind === kind)
    && config.providers.find(provider => provider.id === model.providerId)?.enabled);
}
/** Supply model choice and parameter limits without putting provider credentials in a prompt. */
export function describeMediaModels(models: MediaModel[]) {
  return models.map(model => {
    const parameters = Object.fromEntries(Object.entries(model.inputSchema?.properties ?? {})
      .filter(([name]) => !['prompt', 'images', 'image', 'enable_sync_mode', 'enable_base64_output'].includes(name))
      .map(([name, schema]) => [name, Object.fromEntries(['type', 'enum', 'minimum', 'maximum', 'maxItems', 'default']
        .filter(key => schema?.[key] !== undefined).map(key => [key, schema[key]]))]));
    const lines = [`${model.id}: ${model.name}. ${model.description}`];
    if (Number.isFinite(model.basePrice)) lines.push(`Catalog base price: USD ${model.basePrice}; actual cost depends on parameters.`);
    lines.push(`Defaults: ${JSON.stringify(model.parameters ?? {})}`);
    if (Object.keys(parameters).length) lines.push(`Parameters: ${JSON.stringify(parameters)}`);
    return lines.join('\n');
  }).join('\n');
}
export async function readMediaSettings(directory: string) {
  return readJson(join(directory, 'media.json'), mediaDefaults) as Promise<MediaConfig>;
}

export class MediaSettings {
  readonly store;
  constructor(directory: string) { this.store = new JsonStore(join(directory, 'media.json'), mediaDefaults); }
  async load() { await this.store.load(); return this; }
  publicConfig() { return mediaPublicConfig(this.store.value); }
  async save(input: unknown) {
    await this.store.mutate(current => Object.assign(current, validateMediaSettings(input, current)));
    return this.publicConfig();
  }
  async catalog(providerId: string, signal?: AbortSignal) {
    const provider = this.store.value.providers.find(item => item.id === providerId);
    check(provider, 404, 'Media provider not found');
    check(provider.adapter === 'wavespeed', 400, 'This provider uses manually configured models');
    const response = await serviceJson(`${provider.baseUrl}/api/v3/models`, {
      apiKey: provider.apiKey, signal: signal ?? AbortSignal.timeout(30_000), limit: 16 * 1024 * 1024 });
    check(response.code === 200 && isList(response.data), 502, 'Invalid WaveSpeed catalog');
    return response.data.flatMap(model => {
      if (!isObject(model) || typeof model.type !== 'string') return [];
      const kind = ['text-to-image', 'image-to-image'].includes(model.type) ? 'image'
        : ['text-to-video', 'image-to-video', 'video-to-video'].includes(model.type) ? 'video' : null;
      const schemas = isObject(model.api_schema) && model.api_schema.api_schemas;
      const run = isList(schemas) && schemas.find(item => isObject(item) && item.type === 'model_run');
      const schema = isObject(run) && run.request_schema;
      if (!kind || !schema) return [];
      return [{ model: model.model_id, name: model.name, description: model.description ?? '', kind,
        type: model.type, basePrice: model.base_price, inputSchema: schema }];
    });
  }
}
