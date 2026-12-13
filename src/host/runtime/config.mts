import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { defaultPolicy, parseModelPolicy } from './model-policy.mjs';
import { API_FORMATS, MODEL_ROUTING_ENV, modelRouteForAgent, modelRouteForProfile, parseModelRouting } from './model-routing.mjs';

export const root = resolve(import.meta.dirname, '..');

export function envValues(source: string): Record<string, string | undefined> {
  return Object.fromEntries(source.split(/\r?\n/).filter(line => line && !line.startsWith('#') && line.includes('='))
    .map(line => { const i = line.indexOf('='); return [line.slice(0, i), line.slice(i + 1)]; }));
}

function contextCapacity(value?: string) {
  const capacity = String(value ?? '').trim();
  const parsed = capacity === '' ? 0 : Number(capacity);
  if ((capacity !== '' && !/^\d+$/.test(capacity)) || !Number.isSafeInteger(parsed))
    throw new Error('OPENAI_CONTEXT_WINDOW_TOKENS must be a nonnegative safe integer');
  return parsed;
}

export function modelEnvDefaults(values: ReturnType<typeof envValues>, model?: string) {
  return {
    apiFormat: API_FORMATS.find(format => format === values.MODEL_API_FORMAT) ?? 'openai',
    model: model ?? '',
    baseUrl: values.OPENAI_BASE_URL,
    apiKey: values.OPENAI_API_KEY,
    policy: parseModelPolicy(values.GROKBOT_MODEL_POLICY, model),
    jevApiKey: values.JEV_API_KEY || '',
  };
}

function legacyConfig(values: ReturnType<typeof envValues>, env: NodeJS.ProcessEnv) {
  const model = env.GROKBOT_MODEL ?? values.OPENAI_MODEL ?? 'deepseek-v4.1-flash';
  return {
    ...modelEnvDefaults(values, model),
    contextWindowTokens: contextCapacity(env.OPENAI_CONTEXT_WINDOW_TOKENS ?? values.OPENAI_CONTEXT_WINDOW_TOKENS),
  };
}

export async function loadModelConfig({ env = process.env }: { env?: NodeJS.ProcessEnv } = {}) {
  const path = env.GROKBOT_MODEL_ENV ?? resolve(root, '.runtime/model.env');
  const values = envValues(await readFile(path, 'utf8'));
  const legacy = legacyConfig(values, env);
  const dataDirectory = resolve(env.GROKBOT_DATA_DIR ?? resolve(path, '..'));
  const common = {
    jevApiKey: legacy.jevApiKey,
    dataDirectory,
    usageDirectory: resolve(dataDirectory, 'usage'),
    routingDirectory: resolve(dataDirectory, 'routing'),
  };
  if (!values[MODEL_ROUTING_ENV]) {
    if (!legacy.baseUrl || !legacy.apiKey) throw new Error('Missing model configuration');
    return { ...legacy, contextMode: 'manual', effortsMode: 'manual', ...common, modelBaseUrls: [legacy.baseUrl] };
  }
  const { config: modelRouting } = parseModelRouting(values[MODEL_ROUTING_ENV]);
  const route = modelRouteForAgent(modelRouting);
  if (!route.baseUrl || !route.apiKey || !route.model) throw new Error('Missing model configuration');
  // Resolve only the selected profile, without inheriting Bot routes or backups.
  let reviewModel: (Pick<typeof route, 'apiFormat' | 'baseUrl' | 'apiKey' | 'model' | 'efforts'> &
    { effort: typeof route.effort | 'auto'; usageDirectory: string }) | undefined;
  if (modelRouting.reviewRoute) {
    const { profileId, effort } = modelRouting.reviewRoute;
    const { apiFormat, baseUrl, apiKey, model, efforts } = modelRouteForProfile(modelRouting, profileId);
    reviewModel = { apiFormat, baseUrl, apiKey, model, efforts, effort, usageDirectory: common.usageDirectory };
  }
  const policy = defaultPolicy(route.model);
  policy.models = [{ id: route.model, efforts: route.efforts,
    contextWindowTokens: route.contextWindowTokens, summaryThresholdTokens: route.summaryThresholdTokens }];
  return { ...common, modelRouting, baseUrl: route.baseUrl, apiKey: route.apiKey, apiFormat: route.apiFormat,
    model: route.model, contextWindowTokens: route.contextWindowTokens, policy,
    ...(reviewModel ? { reviewModel } : {}),
    modelBaseUrls: [...new Set(modelRouting.providers.map(provider => provider.baseUrl))] };
}
