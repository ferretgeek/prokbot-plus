export const EFFORT_ORDER = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;
export type Effort = typeof EFFORT_ORDER[number];

/** An explicit level from the policy or router; 'default' and 'auto' mean the model default. */
export function explicitEffort(effort: unknown) {
  return EFFORT_ORDER.find(level => level === effort);
}

/** Chat reasoning parameters: reasoning_effort, plus DeepSeek's thinking switch. */
export function chatReasoning(model: string, effort: unknown): {
  reasoning_effort?: Effort;
  thinking?: { type: 'disabled' | 'enabled' };
} {
  const level = explicitEffort(effort);
  if (!level) return {};
  return { reasoning_effort: level, ...(/deepseek/i.test(model) ? { thinking: { type: level === 'none' ? 'disabled' : 'enabled' } } : {}) };
}

/**
 * Thinking controls differ by generation: Claude 4.6 and later think adaptively and take
 * an effort level; Claude 3.7 to 4.5 take a thinking budget (Opus 4.5 also takes effort).
 */
export function claudeTraits(model: string) {
  const id = String(model).toLowerCase();
  const modern = /claude-(opus|sonnet|haiku|fable|mythos)-(\d+)(?:-(\d{1,2}))?(?![\d.])/.exec(id);
  const old = /claude-(\d)-(\d)-(opus|sonnet|haiku)/.exec(id);
  const family = modern?.[1] ?? old?.[3];
  const version = modern ? Number(modern[2]) + Number(modern[3] ?? 0) / 10 : old ? Number(old[1]) + Number(old[2]) / 10 : Number.NaN;
  if (!family || !Number.isFinite(version)) return { known: false, adaptive: true, efforts: ['low', 'medium', 'high', 'xhigh', 'max'] satisfies Effort[], disable: 'disabled', budget: false, maxOutput: 64_000 };
  const adaptive = version >= 4.6;
  const efforts: Effort[] = adaptive ? ['low', 'medium', 'high', ...(version >= 4.7 ? ['xhigh' as const] : []), 'max']
    : family === 'opus' && version === 4.5 ? ['low', 'medium', 'high'] : [];
  // How "no thinking" is expressed: never for always-thinking models.
  const disable = ['fable', 'mythos'].includes(family) || (family === 'opus' && version >= 5.5) ? 'never'
    : family === 'sonnet' && version >= 5.5 ? 'between_tools' : adaptive ? 'disabled' : 'omit';
  return { known: true, family, version, adaptive, efforts, disable, budget: !adaptive && version >= 3.7,
    maxOutput: adaptive ? 128_000 : family === 'opus' && version < 4.5 ? 32_000 : 64_000,
    fallbacks: /^claude-(?:opus-5-5|opus-5|fable-5-1|sonnet-5-5)$/.test(id) };
}
