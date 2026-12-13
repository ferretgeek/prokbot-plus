type ContextInput = {
  contextWindowTokens?: unknown;
  summaryThresholdTokens?: unknown;
};

function tokenCount(raw: unknown) {
  const value = raw ?? 0;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0 || value > 100_000_000)
    throw new TypeError('Context limits must be integers between 0 and 100000000');
  return value;
}

export function validateContextPolicy(value: ContextInput = {}) {
  const contextWindowTokens = tokenCount(value.contextWindowTokens);
  const summaryThresholdTokens = tokenCount(value.summaryThresholdTokens);
  if (summaryThresholdTokens && (!contextWindowTokens || summaryThresholdTokens >= contextWindowTokens))
    throw new TypeError('Summary threshold must be below the configured context capacity');
  return { contextWindowTokens, summaryThresholdTokens };
}

export type ContextPolicy = ReturnType<typeof validateContextPolicy>;

type ContextConfig = {
  model: string;
  contextWindowTokens?: number;
  policy?: { models?: ({ id: string } & Partial<ContextPolicy>)[] };
};

export function contextPolicyFor(config: ContextConfig, model: string) {
  const entry = config.policy?.models?.find(item => item.id === model);
  return validateContextPolicy({
    contextWindowTokens: entry?.contextWindowTokens ?? (model === config.model ? config.contextWindowTokens : 0) ?? 0,
    summaryThresholdTokens: entry?.summaryThresholdTokens ?? 0,
  });
}

