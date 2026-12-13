import { type ContextPolicy, validateContextPolicy } from './context-policy.mjs';
import { chatReasoning, claudeTraits, EFFORT_ORDER, explicitEffort, type Effort } from './model-reasoning.mjs';
import { normalizeModelId, parseReportedCapacity, referenceContextWindow } from './model-specs.mjs';
export const TIERS = ['routine', 'reasoning', 'expert'] as const;
export const EFFORTS = EFFORT_ORDER;

type Budget = { apiFormat?: string; model?: string; maxTokens?: number; outputReserve?: number };

/** Compute a compaction threshold (75% of input budget after output reserve) for a context window. */
export function summaryThresholdFor(contextWindowTokens: number, { apiFormat, model, maxTokens = 0, outputReserve = 0 }: Budget = {}) {
  if (!Number.isSafeInteger(contextWindowTokens) || contextWindowTokens < 2) return 0;
  let reserve = 0;
  if (Number.isSafeInteger(outputReserve) && outputReserve > 0) {
    reserve = outputReserve;
  } else if (apiFormat === 'anthropic') {
    const traits = claudeTraits(model || '');
    reserve = Number.isSafeInteger(maxTokens) && maxTokens > 0
      ? Math.min(maxTokens, traits.maxOutput)
      : Math.min(64_000, traits.maxOutput);
  } else if (Number.isSafeInteger(maxTokens) && maxTokens > 0) {
    reserve = maxTokens;
  }
  let budget = contextWindowTokens;
  if (reserve > 0 && contextWindowTokens > reserve) {
    budget = contextWindowTokens - reserve;
  } else if (reserve > 0) {
    // Context window is at or below the default output cap; fall back to half the window.
    budget = Math.max(2, Math.floor(contextWindowTokens * 0.5));
    return budget < 2_000 ? Math.max(1, budget) : Math.max(1, Math.floor(budget / 1_000) * 1_000);
  }
  if (budget < 2_000) return Math.max(1, Math.floor(budget * 0.75));
  return Math.max(1, Math.floor(budget * 0.75 / 1_000) * 1_000);
}

/** Clamp an explicit reasoning effort to the closest supported level in the catalog list. */
export function clampSupportedEffort(effort: string | undefined, supportedEfforts?: string[]) {
  if (!effort || effort === 'default' || effort === 'auto' || !Array.isArray(supportedEfforts) || !supportedEfforts.length) {
    return effort;
  }
  // Never downgrade an active reasoning effort to 'none'; fall back to model default instead.
  const candidates = effort === 'none' ? supportedEfforts : supportedEfforts.filter(level => level !== 'none');
  if (!candidates.length) return 'default';
  if (candidates.includes(effort)) return effort;
  let index = EFFORTS.findIndex(level => level === effort);
  if (index < 0) return candidates[0];
  while (index >= 0) {
    if (candidates.includes(EFFORTS[index])) return EFFORTS[index];
    index--;
  }
  return candidates[0];
}

/** Recommended compaction settings for a model: provider-reported first, then curated reference spec. */
export function catalogContextPolicy(model: string, reportedCapacity?: unknown): ContextPolicy & {
  contextSource: 'provider' | 'reference' | 'unknown'; matchedFamily?: string;
} {
  const capacity = parseReportedCapacity(reportedCapacity);
  if (capacity) {
    return {
      contextWindowTokens: capacity,
      summaryThresholdTokens: summaryThresholdFor(capacity),
      contextSource: 'provider',
    };
  }
  const ref = referenceContextWindow(model);
  if (ref) {
    return {
      contextWindowTokens: ref.contextWindowTokens,
      summaryThresholdTokens: summaryThresholdFor(ref.contextWindowTokens),
      contextSource: 'reference',
      matchedFamily: ref.family,
    };
  }
  return { contextWindowTokens: 0, summaryThresholdTokens: 0, contextSource: 'unknown' };
}

/** Reference levels for well-known model families; a provider catalog overrides them. */
export function effortLevels(model: string): Effort[] {
  const id = normalizeModelId(model) || String(model).toLowerCase();
  if (/deepseek-v4/.test(id)) return ['none', 'low', 'high', 'max'];
  if (/^claude-/.test(id)) {
    const traits = claudeTraits(id);
    if (!traits.known) return [];
    // 'none' turns thinking off where the model allows it.
    return [...(traits.disable === 'never' ? [] : ['none' as const]), ...traits.efforts, ...(traits.budget && !traits.efforts.length ? ['low', 'medium', 'high'] as const : [])];
  }
  if (/^o[134](?:-|$)/.test(id)) return ['low', 'medium', 'high'];
  if (/^gpt-5(?:-mini|-nano)?$/.test(id)) return ['minimal', 'low', 'medium', 'high'];
  if (/^gpt-5\.1/.test(id)) return ['none', 'low', 'medium', 'high'];
  if (/^gpt-5\.[2-9]/.test(id)) return ['none', 'low', 'medium', 'high', 'xhigh'];
  if (/^grok-4/.test(id)) return ['minimal', 'low', 'medium', 'high', 'xhigh'];
  return [];
}

/** Resolve both thinking efforts and context-window specs for one model ID. */
export function resolveModelCapabilities(model: string, { reportedEfforts, reportedCapacity }: {
  reportedEfforts?: unknown; reportedCapacity?: unknown;
} = {}) {
  const levels = Array.isArray(reportedEfforts)
    ? EFFORTS.filter(level => reportedEfforts.includes(level))
    : null;
  const fallbackEfforts = effortLevels(model);
  const source = levels ? 'provider' : fallbackEfforts.length ? 'reference' : 'manual';
  return {
    id: String(model ?? '').trim(),
    efforts: levels ?? fallbackEfforts,
    source,
    ...catalogContextPolicy(model, reportedCapacity),
  };
}

type TierRoute = { model: string; effort: Effort | 'default' | 'auto' };
export type ModelPolicy = {
  mode: 'manual' | 'adaptive';
  effort: Effort | 'default';
  classifierModel: string;
  models: ({ id: string; efforts: Effort[] } & Partial<ContextPolicy>)[];
  routes: Record<typeof TIERS[number], TierRoute>;
};

function tierRoutes(resolve: (tier: typeof TIERS[number]) => TierRoute) {
  return { routine: resolve('routine'), reasoning: resolve('reasoning'), expert: resolve('expert') };
}

export function defaultPolicy(model = 'deepseek-v4.1-flash'): ModelPolicy {
  return {
    mode: 'manual', effort: 'default', classifierModel: 'jev-latest',
    models: [{ id: model, efforts: effortLevels(model) }],
    routes: tierRoutes(() => ({ model, effort: 'auto' })),
  };
}

export function parseModelPolicy(value?: string, model?: string): unknown {
  return value ? JSON.parse(value) : defaultPolicy(model);
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

export function validatePolicy(value: unknown, model: string): ModelPolicy {
  const policy = value ?? defaultPolicy(model);
  if (!isObject(policy) || (policy.mode !== 'manual' && policy.mode !== 'adaptive'))
    throw new TypeError('Invalid routing mode');
  if (!Array.isArray(policy.models) || policy.models.length > 100) throw new TypeError('Invalid model catalog');
  const models = policy.models.map((item: unknown) => {
    if (!isObject(item) || typeof item.id !== 'string' || !item.id.trim() || item.id.length > 256 || /[\r\n\0]/.test(item.id))
      throw new TypeError('Invalid model ID');
    const levels: unknown = item.efforts;
    if (!Array.isArray(levels) || levels.some(level => !explicitEffort(level))) throw new TypeError('Invalid effort levels');
    const context = validateContextPolicy(item);
    return { id: item.id.trim(), efforts: EFFORTS.filter(level => levels.includes(level)),
      ...(item.contextWindowTokens !== undefined || item.summaryThresholdTokens !== undefined ? context : {}) };
  });
  if (new Set(models.map(item => item.id)).size !== models.length) throw new TypeError('Duplicate model ID');
  if (!models.some(item => item.id === model)) models.unshift({ id: model, efforts: effortLevels(model) });
  function validEffort(id: unknown, effort: unknown): ModelPolicy['effort'] {
    const entry = models.find(item => item.id === id);
    if (entry) {
      if (effort === 'default') return effort;
      const level = entry.efforts.find(level => level === effort);
      if (level) return level;
    }
    throw new TypeError(`Unsupported effort for ${id}`);
  }
  const effort = validEffort(model, policy.effort ?? 'default');
  const routes = tierRoutes(tier => {
    const route = isObject(policy.routes) && policy.routes[tier];
    if (!isObject(route)) throw new TypeError('Missing task tier');
    const entry = models.find(item => item.id === route.model);
    if (!entry) throw new TypeError(`Unsupported effort for ${route.model}`);
    return { model: entry.id, effort: route.effort === 'auto' ? 'auto' : validEffort(entry.id, route.effort) };
  });
  const classifierModel = policy.classifierModel ?? 'jev-latest';
  if (typeof classifierModel !== 'string' || !/^jev-[a-zA-Z0-9._-]{1,80}$/.test(classifierModel))
    throw new TypeError('Invalid classifier model');
  return { mode: policy.mode, effort, models, routes, classifierModel };
}

export { chatReasoning as reasoningOptions };
