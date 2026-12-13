// Versioned model-provider configuration and deterministic Bot route resolution.
// Credentials stay in model.env; callers of publicModelRouting never receive them.
import type { Effort } from './model-reasoning.mjs';
import { type ContextPolicy, validateContextPolicy } from './context-policy.mjs';
import { EFFORTS, effortLevels } from './model-policy.mjs';

export const API_FORMATS = Object.freeze(['openai', 'openai-responses', 'anthropic'] as const);
export const CONTEXT_MODES = Object.freeze(['auto', 'manual'] as const);
export const EFFORTS_MODES = CONTEXT_MODES;
export const MODEL_ROUTING_ENV = 'GROKBOT_MODEL_ROUTING';

const MAX_PROVIDERS = 32;
const MAX_PROFILES = 128;
const MAX_BOT_ROUTES = 512;
const MAX_FALLBACKS = 8;
const ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const AGENT_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

type Fields = Record<string, unknown>;
type Mode = typeof CONTEXT_MODES[number];
type Provider = {
  id: string; name: string; apiFormat: typeof API_FORMATS[number]; baseUrl: string; apiKey: string;
};
type Profile = ContextPolicy & {
  id: string; name: string; providerId: string; model: string; efforts: Effort[];
  contextMode: Mode; effortsMode: Mode;
};
type Target = { profileId: string; effort: Effort | 'default' };
type Route = Target & { fallbacks: (Target & { order: number })[] };
export type ModelRouting = {
  version: 1;
  providers: Provider[];
  profiles: Profile[];
  defaultRoute: Route | null;
  botRoutes: Record<string, Route>;
  reviewRoute: { profileId: string; effort: Target['effort'] | 'auto' } | null;
};
type LegacyConfig = {
  apiFormat?: string; baseUrl?: string; apiKey?: string; model?: string; contextWindowTokens?: number;
  policy?: { models?: (Partial<ContextPolicy> & { id: string; efforts?: Effort[] })[]; effort?: Target['effort'] } | null;
};

function plainObject(value: unknown): value is Fields {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function fail(message: string): never {
  throw new TypeError(message);
}

function isMode(mode: unknown): mode is Mode {
  return mode === 'auto' || mode === 'manual';
}

function text(value: unknown, label: string, maximum = 256) {
  if (typeof value !== 'string' || !value.trim() || value.length > maximum || /[\r\n\0]/.test(value))
    fail(`Invalid ${label}`);
  return value.trim();
}

function identifier(value: unknown, label = 'ID') {
  const id = text(value, label, 64);
  if (!ID.test(id)) fail(`Invalid ${label}`);
  return id;
}

function endpoint(value: unknown) {
  let url: URL;
  try { url = new URL(text(value, 'Base URL', 2048)); }
  catch { fail('Invalid Base URL'); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash)
    fail('Invalid Base URL');
  return url.href.replace(/\/$/, '');
}

function levels(value: unknown, model: string) {
  if (value === undefined) return effortLevels(model);
  if (!Array.isArray(value) || value.some(item => !EFFORTS.includes(item))) fail('Invalid effort levels');
  return EFFORTS.filter(level => value.includes(level));
}

function contextForProfile(value: Fields, previous?: Profile) {
  const hasContext = Object.hasOwn(value, 'contextWindowTokens') && value.contextWindowTokens !== undefined;
  const hasThreshold = Object.hasOwn(value, 'summaryThresholdTokens') && value.summaryThresholdTokens !== undefined;
  const hasMode = Object.hasOwn(value, 'contextMode') && value.contextMode !== undefined;
  // A provider catalog is optional. Never invent a capacity: it would make the
  // Harness defer compaction past the actual context limit of an unknown model.
  const defaults: Partial<Profile> = previous ?? {};
  const policy = validateContextPolicy({
    contextWindowTokens: hasContext ? value.contextWindowTokens : (defaults.contextWindowTokens ?? 0),
    summaryThresholdTokens: hasThreshold ? value.summaryThresholdTokens : (defaults.summaryThresholdTokens ?? 0),
  });
  let contextMode: Mode;
  if (hasMode) {
    if (!isMode(value.contextMode)) fail('Invalid context mode');
    contextMode = value.contextMode;
  } else if ((hasContext && policy.contextWindowTokens > 0) || (hasThreshold && policy.summaryThresholdTokens > 0)) {
    contextMode = 'manual';
  } else if (isMode(defaults.contextMode)) {
    contextMode = defaults.contextMode;
  } else {
    contextMode = 'manual';
  }
  return { ...policy, contextMode };
}

function effortsModeForProfile(value: Fields, previous?: Profile): Mode {
  const hasMode = Object.hasOwn(value, 'effortsMode') && value.effortsMode !== undefined;
  if (hasMode) {
    if (!isMode(value.effortsMode)) fail('Invalid efforts mode');
    return value.effortsMode;
  }
  if (Object.hasOwn(value, 'efforts') && value.efforts !== undefined) return 'manual';
  if (isMode(previous?.effortsMode)) return previous.effortsMode;
  return 'manual';
}

function routeEffort(value: unknown, profile: Profile): Target['effort'] {
  const effort = value ?? 'default';
  if (effort === 'default') return effort;
  return profile.efforts.find(level => level === effort) ?? fail(`Unsupported effort for ${profile.id}`);
}

function normalizeProvider(value: unknown, previousProviders: Map<string, Provider>): Provider {
  if (!plainObject(value)) fail('Invalid provider');
  const id = identifier(value.id, 'provider ID');
  const apiFormat = API_FORMATS.find(format => format === value.apiFormat);
  if (!apiFormat) fail('Invalid API format');
  const supplied = typeof value.apiKey === 'string' && value.apiKey.trim() ? text(value.apiKey, 'API Key', 8192) : undefined;
  const apiKey = supplied ?? previousProviders.get(id)?.apiKey;
  if (!apiKey) fail(`API Key is required for ${id}`);
  return { id, name: text(value.name, 'provider name', 120), apiFormat, baseUrl: endpoint(value.baseUrl), apiKey };
}

/** Validate one provider draft, retaining its existing credential when its stable ID is unchanged. */
export function validateModelProvider(input: unknown, { previous }: { previous?: ModelRouting } = {}) {
  const previousProviders = new Map((previous?.providers ?? []).map(item => [item.id, item]));
  return normalizeProvider(input, previousProviders);
}

function normalizeRoute(value: unknown, profiles: Map<string, Profile>, label: string): Route {
  if (!plainObject(value)) fail(`Invalid ${label}`);
  const profileId = identifier(value.profileId, `${label} profile ID`);
  const primary = profiles.get(profileId);
  if (!primary) fail(`Unknown profile: ${profileId}`);
  const effort = routeEffort(value.effort, primary);
  const rawFallbacks = value.fallbacks ?? [];
  if (!Array.isArray(rawFallbacks) || rawFallbacks.length > MAX_FALLBACKS) fail(`Invalid ${label} fallbacks`);
  const seen = new Set([profileId]);
  const fallbacks = rawFallbacks.map((item: unknown, index) => {
    if (!plainObject(item)) fail(`Invalid ${label} fallback`);
    const fallbackProfileId = identifier(item.profileId, `${label} fallback profile ID`);
    if (seen.has(fallbackProfileId)) fail(`Duplicate ${label} fallback profile`);
    seen.add(fallbackProfileId);
    const profile = profiles.get(fallbackProfileId);
    if (!profile) fail(`Unknown profile: ${fallbackProfileId}`);
    return { profileId: fallbackProfileId, effort: routeEffort(item.effort, profile), order: index };
  });
  return { profileId, effort, fallbacks };
}

function normalizeReviewRoute(value: unknown, profiles: Map<string, Profile>): ModelRouting['reviewRoute'] {
  if (value === undefined || value === null) return null;
  if (!plainObject(value)) fail('Invalid review route');
  const profileId = identifier(value.profileId, 'review route profile ID');
  const profile = profiles.get(profileId);
  if (!profile) fail(`Unknown profile: ${profileId}`);
  const effort = value.effort === undefined || value.effort === null || value.effort === 'auto'
    ? 'auto'
    : routeEffort(value.effort, profile);
  return { profileId, effort };
}

/** A usable empty draft for a new installation. It is intentionally not a persisted config. */
export function emptyModelRouting(): ModelRouting {
  return { version: 1, providers: [], profiles: [], defaultRoute: null, botRoutes: {}, reviewRoute: null };
}

/** Convert the old, single-provider environment shape into an editable draft. */
export function legacyModelRouting(legacy: LegacyConfig = {}): ModelRouting {
  const apiFormat = API_FORMATS.find(format => format === legacy.apiFormat) ?? 'openai';
  const baseUrl = typeof legacy.baseUrl === 'string' ? legacy.baseUrl : '';
  const apiKey = typeof legacy.apiKey === 'string' ? legacy.apiKey : '';
  const model = typeof legacy.model === 'string' ? legacy.model : '';
  if (!baseUrl && !apiKey && !model) return emptyModelRouting();
  const models = legacy.policy?.models;
  const previous = Array.isArray(models) ? models.find(item => item?.id === model) : undefined;
  const profile: Profile | null = model ? {
    id: 'default', name: '默认模型', providerId: 'default', model,
    efforts: Array.isArray(previous?.efforts) ? previous.efforts.filter(level => EFFORTS.includes(level)) : effortLevels(model),
    effortsMode: 'manual',
    ...validateContextPolicy({ contextWindowTokens: previous?.contextWindowTokens ?? legacy.contextWindowTokens ?? 0,
      summaryThresholdTokens: previous?.summaryThresholdTokens ?? 0 }),
    contextMode: 'manual',
  } : null;
  const provider = (baseUrl || apiKey || profile) ? { id: 'default', name: '默认服务', apiFormat, baseUrl, apiKey } : null;
  return { version: 1, providers: provider ? [provider] : [], profiles: profile ? [profile] : [],
    defaultRoute: provider && profile ? { profileId: profile.id, effort: legacy.policy?.effort ?? 'default', fallbacks: [] } : null,
    botRoutes: {}, reviewRoute: null };
}

/** Parse a persisted JSON routing configuration. Missing JSON means legacy configuration. */
export function parseModelRouting(value?: string, legacy?: LegacyConfig) {
  if (!value) return { config: legacyModelRouting(legacy), migrated: true };
  let parsed: unknown;
  try { parsed = JSON.parse(value); }
  catch { fail('Invalid multi-provider model configuration'); }
  return { config: validateModelRouting(parsed), migrated: false };
}

/**
 * Validate a configuration received from the admin API. Empty API key fields retain
 * the credential for a provider with the same stable ID; a newly added provider needs one.
 */
export function validateModelRouting(input: unknown, { previous }: { previous?: ModelRouting } = {}): ModelRouting & { defaultRoute: Route } {
  if (!plainObject(input) || input.version !== 1) fail('Unsupported model routing configuration');
  if (!Array.isArray(input.providers) || !input.providers.length || input.providers.length > MAX_PROVIDERS)
    fail('Invalid providers');
  if (!Array.isArray(input.profiles) || !input.profiles.length || input.profiles.length > MAX_PROFILES)
    fail('Invalid model profiles');
  const previousProviders = new Map((previous?.providers ?? []).map(item => [item.id, item]));
  const providerIds = new Set<string>();
  const providers = input.providers.map((item: unknown) => {
    const provider = normalizeProvider(item, previousProviders);
    const { id } = provider;
    if (providerIds.has(id)) fail('Duplicate provider ID');
    providerIds.add(id);
    return provider;
  });
  const previousProfiles = new Map((previous?.profiles ?? []).map(item => [item.id, item]));
  const profileIds = new Set<string>();
  const profiles = input.profiles.map((item: unknown): Profile => {
    if (!plainObject(item)) fail('Invalid model profile');
    const id = identifier(item.id, 'profile ID');
    if (profileIds.has(id)) fail('Duplicate profile ID');
    profileIds.add(id);
    const providerId = identifier(item.providerId, 'provider ID');
    if (!providerIds.has(providerId)) fail(`Unknown provider: ${providerId}`);
    const model = text(item.model, 'model ID');
    const previousProfile = previousProfiles.get(id);
    const profileEfforts = levels(item.efforts, model);
    const effortsMode = effortsModeForProfile(item, previousProfile);
    const context = contextForProfile(item, previousProfile);
    return { id, name: text(item.name, 'profile name', 120), providerId, model, efforts: profileEfforts, effortsMode, ...context };
  });
  const profilesById = new Map(profiles.map(item => [item.id, item]));
  const defaultRoute = normalizeRoute(input.defaultRoute, profilesById, 'default route');
  if (input.botRoutes !== undefined && !plainObject(input.botRoutes)) fail('Invalid Bot routes');
  const entries = Object.entries(input.botRoutes ?? {});
  if (entries.length > MAX_BOT_ROUTES) fail('Too many Bot routes');
  const botRoutes: Record<string, Route> = {};
  for (const [agentId, route] of entries) {
    if (!AGENT_ID.test(agentId)) fail('Invalid Bot ID');
    botRoutes[agentId] = normalizeRoute(route, profilesById, `Bot route ${agentId}`);
  }
  const reviewRoute = normalizeReviewRoute(input.reviewRoute, profilesById);
  return { version: 1, providers, profiles, defaultRoute, botRoutes, reviewRoute };
}

/** Safe form for administration API responses. */
export function publicModelRouting(config: ModelRouting) {
  return {
    version: 1,
    providers: (config.providers ?? []).map(({ apiKey, ...provider }) => ({ ...provider, hasApiKey: Boolean(apiKey) })),
    profiles: (config.profiles ?? []).map(profile => ({ ...profile, efforts: [...profile.efforts] })),
    defaultRoute: config.defaultRoute ? structuredClone(config.defaultRoute) : null,
    botRoutes: structuredClone(config.botRoutes ?? {}),
    reviewRoute: config.reviewRoute ? structuredClone(config.reviewRoute) : null,
  };
}

function candidate(profile: Profile, provider: Provider, route: Target) {
  return {
    profileId: profile.id, profileName: profile.name, providerId: provider.id, providerName: provider.name,
    apiFormat: provider.apiFormat, baseUrl: provider.baseUrl, apiKey: provider.apiKey,
    model: profile.model, efforts: [...profile.efforts], effort: route.effort,
    effortsMode: profile.effortsMode ?? 'manual',
    contextWindowTokens: profile.contextWindowTokens, summaryThresholdTokens: profile.summaryThresholdTokens,
    contextMode: profile.contextMode ?? 'manual',
  };
}

function routeContext(candidates: ReturnType<typeof candidate>[]) {
  const capacities = candidates.map(item => item.contextWindowTokens).filter(value => value > 0);
  const contextWindowTokens = capacities.length ? Math.min(...capacities) : 0;
  const thresholds = candidates.map(item => item.summaryThresholdTokens)
    .filter(value => value > 0 && (!contextWindowTokens || value < contextWindowTokens));
  return { contextWindowTokens, summaryThresholdTokens: thresholds.length ? Math.min(...thresholds) : 0 };
}

/** Resolve the configured direct route for a Bot. The returned values include private transport details. */
export function modelRouteForAgent(config: ModelRouting, agentId?: string) {
  const profiles = new Map(config.profiles.map(item => [item.id, item]));
  const providers = new Map(config.providers.map(item => [item.id, item]));
  const botRoute = agentId && config.botRoutes?.[agentId];
  const route = botRoute ?? config.defaultRoute;
  if (!route) fail('No default model route');
  const resolve = (item: Target) => {
    const profile = profiles.get(item.profileId);
    const provider = profile ? providers.get(profile.providerId) : undefined;
    if (!profile || !provider) fail(`Invalid configured profile: ${item.profileId}`);
    return candidate(profile, provider, item);
  };
  const primary = resolve(route);
  const fallbacks = route.fallbacks.map(resolve);
  return { ...primary, fallbacks, routeSource: botRoute ? 'bot' as const : 'default' as const, agentId: agentId || undefined,
    ...routeContext([primary, ...fallbacks]) };
}

/** Resolve one profile for catalog and connection tests without its route fallback chain. */
export function modelRouteForProfile(config: ModelRouting, profileId: string, { effort = 'default' } = {}) {
  const profiles = new Map(config.profiles.map(item => [item.id, item]));
  const providers = new Map(config.providers.map(item => [item.id, item]));
  const id = identifier(profileId, 'profile ID');
  const profile = profiles.get(id);
  const provider = profile ? providers.get(profile.providerId) : undefined;
  if (!profile || !provider) fail(`Unknown profile: ${id}`);
  const selected = candidate(profile, provider, { profileId: id, effort: routeEffort(effort, profile) });
  return { ...selected, fallbacks: [], routeSource: 'profile' as const, ...routeContext([selected]) };
}

export function isConfiguredModelRouting(config: ModelRouting) {
  try {
    const route = modelRouteForAgent(config);
    return Boolean(route.baseUrl && route.apiKey && route.model);
  } catch {
    return false;
  }
}
