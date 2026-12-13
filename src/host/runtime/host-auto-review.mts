import { randomUUID } from 'node:crypto';
import { recordUsage } from './usage-ledger.mjs';
import { anthropicEndpoint, anthropicHeaders, anthropicOptions, anthropicUsage } from './anthropic-messages.mjs';
import { chatEndpoint, chatReasoning, maxTokensParameter } from './openai-chat.mjs';
import { responsesEndpoint, responsesUsage } from './openai-responses.mjs';
import { explicitEffort, isObject, postWithFallback, type ModelRequestError } from './model-common.mjs';

import type { ModelPolicy } from './model-policy.mjs';
import type { ModelRouting } from './model-routing.mjs';

type Config = Pick<ModelRouting['providers'][number], 'apiFormat' | 'apiKey' | 'baseUrl'> & {
  model: string; effort?: string; efforts?: string[]; policy?: ModelPolicy; usageDirectory?: string;
};
type ReviewState = { dropped: Set<string>; autoToolChoice: boolean };
type Schema = { required: string[]; properties: Record<string, { enum?: string[] }> };
type ReviewTool = { function: { name: string; description?: string; parameters: Schema } };
type Result = { result: { case: 'success'; value: { decision: 1 | 2; blockReason?: string; proposedAllowRule?: string } } };
type Library = {
  CLASSIFY_SAND_AUTO_REVIEW_ACTION_TOOL: ReviewTool;
  SAND_AUTO_REVIEW_CLASSIFIER_SYSTEM_PROMPT: string;
  SmartModeClassifierResult: new (value: Result) => Result;
};
type ReviewCall = { name?: string; arguments?: unknown };
type ReviewReply = {
  id?: string; model?: string; usage?: Record<string, unknown>;
  choices?: { finish_reason?: string; message?: { tool_calls?: { function?: ReviewCall }[] } }[];
  output?: (ReviewCall & { type: string })[]; status?: string;
  content?: { type: string; name?: string; input?: unknown }[]; stop_reason?: string;
};
type ClassifierArgs = [config: Config, library: Library, tool: ReviewTool, content: string,
  signal: AbortSignal, fetchImpl: typeof fetch, state: ReviewState];
type Enrichment = { kind?: string; truncated?: boolean };
type Target = {
  action: string;
  arguments?: { target_enrichment?: Enrichment; targetEnrichment?: Enrichment; project_permissions?: { auto_run?: unknown } };
};
type Request = { target?: Target | { toJson(): Target }; conversationContext?: { role: string; content: unknown }[] };
type LogOptions = { log?: (message: string) => void };
type TimeoutLibrary = { setSmartModeClassifierTimeoutFloorMs?(ms: number): void };

const OUTPUT_LIMIT = 16_000;
// The shipped Host gives each classification 10 s (some entries 15 s) and reports a timeout as an
// error without an approval card. Answer BLOCK shortly before that instead, so the user can still
// decide. GROKBOT_AUTO_REVIEW_TIMEOUT_SECONDS moves this deadline; the Host recipe then keeps the
// original timeout at least OUTER_TIMEOUT_MARGIN_MS behind it.
const DECISION_DEADLINE_MS = 9_000;
const OUTER_TIMEOUT_MARGIN_MS = 1_000;
const TIMEOUT_SECONDS = { min: 5, max: 120 };
const DEADLINE_REASON = '自动审查没能及时判断这个操作是否安全，需要你看过后批准才能运行';
// Keep the original selection order in auto mode.
function reviewEffort(config: Config, fallback?: string) {
  if (config.effort && config.effort !== 'auto') return config.effort;
  const efforts: string[] = config.efforts ?? config.policy?.models?.find(entry => entry.id === config.model)?.efforts ?? [];
  return ['low', 'minimal', 'medium'].find(level => efforts.includes(level)) ?? fallback;
}

function anthropicReviewOptions(config: Config) {
  const options = anthropicOptions(config.model, { effort: reviewEffort(config, 'low'), maxTokens: OUTPUT_LIMIT });
  // A dedicated review route pins the model even when the provider offers fallback.
  if (config.effort === undefined) return options;
  if (config.effort === 'default') return { max_tokens: options.max_tokens };
  const { fallbacks, ...pinned } = options;
  return pinned;
}
/** The model answered, but not with one valid classification; worth one more attempt. */
class ReviewOutputError extends Error {}
const forcedChoiceRejected = (error: ModelRequestError) => error.status === 400 && /tool_choice|tool choice/i.test(error.message);
const onlyTool = (name: string) => `\n\nRespond only by calling the ${name} tool exactly once.`;

function single(calls: ReviewCall[], name: string, truncated: boolean): unknown {
  if (truncated || calls.length !== 1 || calls[0].name !== name) throw new ReviewOutputError('Auto-review model did not return one complete classification');
  if (typeof calls[0].arguments !== 'string') return calls[0].arguments;
  try { return JSON.parse(calls[0].arguments); }
  catch { throw new ReviewOutputError('Auto-review model returned invalid JSON'); }
}

async function classifyWithChat(...[config, library, tool, content, signal, fetchImpl, state]: ClassifierArgs) {
  let forced = !state.autoToolChoice;
  const optionalReasoning = explicitEffort(config.effort) ? [] : ['reasoning_effort', 'thinking'];
  const { http } = await postWithFallback({ fetchImpl, url: chatEndpoint(config.baseUrl), apiKey: config.apiKey, signal, state,
    headers: { 'content-type': 'application/json', authorization: `Bearer ${config.apiKey}` },
    optional: [...optionalReasoning, 'parallel_tool_calls', 'max_tokens', 'max_completion_tokens'],
    fallbacks: [{ name: 'automatic tool choice', applies: error => forced && forcedChoiceRejected(error), apply: () => { forced = false; state.autoToolChoice = true; } }],
    build: () => {
      const limit = maxTokensParameter(config.model, state.dropped);
      return { model: config.model, stream: false, ...chatReasoning(config.model, reviewEffort(config)), ...(limit ? { [limit]: OUTPUT_LIMIT } : {}),
        messages: [{ role: 'system', content: library.SAND_AUTO_REVIEW_CLASSIFIER_SYSTEM_PROMPT + (forced ? '' : onlyTool(tool.function.name)) },
          { role: 'user', content }], tools: [tool], parallel_tool_calls: false,
        tool_choice: forced ? { type: 'function', function: { name: tool.function.name } } : 'auto' };
    } });
  const reply = await http.json() as ReviewReply;
  await recordUsage(config.usageDirectory, { raw: reply.usage, model: reply.model ?? config.model, kind: 'review', requestId: reply.id });
  const calls = (reply.choices?.[0]?.message?.tool_calls ?? []).map(call => ({ name: call.function?.name, arguments: call.function?.arguments }));
  return { id: reply.id, decision: single(calls, tool.function.name, reply.choices?.[0]?.finish_reason === 'length') };
}

async function classifyWithResponses(...[config, library, tool, content, signal, fetchImpl, state]: ClassifierArgs) {
  let forced = !state.autoToolChoice;
  const effort = explicitEffort(reviewEffort(config));
  const optionalReasoning = explicitEffort(config.effort) ? [] : ['reasoning.effort', 'reasoning'];
  const { http } = await postWithFallback({ fetchImpl, url: responsesEndpoint(config.baseUrl), apiKey: config.apiKey, signal, state,
    headers: { 'content-type': 'application/json', authorization: `Bearer ${config.apiKey}` },
    optional: [...optionalReasoning, 'parallel_tool_calls', 'store', 'max_output_tokens'],
    fallbacks: [{ name: 'automatic tool choice', applies: error => forced && forcedChoiceRejected(error), apply: () => { forced = false; state.autoToolChoice = true; } }],
    build: () => ({ model: config.model, store: false, max_output_tokens: OUTPUT_LIMIT,
      ...(effort ? { reasoning: { effort } } : {}),
      instructions: library.SAND_AUTO_REVIEW_CLASSIFIER_SYSTEM_PROMPT + (forced ? '' : onlyTool(tool.function.name)),
      input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: content }] }],
      tools: [{ type: 'function', name: tool.function.name, description: tool.function.description ?? '', parameters: tool.function.parameters, strict: false }],
      parallel_tool_calls: false, tool_choice: forced ? { type: 'function', name: tool.function.name } : 'auto' }) });
  const reply = await http.json() as ReviewReply;
  await recordUsage(config.usageDirectory, { raw: responsesUsage(reply.usage), model: reply.model ?? config.model, kind: 'review', requestId: reply.id });
  const calls = (reply.output ?? []).filter(item => item.type === 'function_call');
  return { id: reply.id, decision: single(calls, tool.function.name, reply.status === 'incomplete') };
}

/** Messages API classification. Forced tool choice is unavailable on current Claude models. */
async function classifyWithAnthropic(...[config, library, tool, content, signal, fetchImpl, state]: ClassifierArgs) {
  const optional = ['fallbacks', 'thinking.display'];
  if (!explicitEffort(config.effort)) optional.push('output_config');
  const { http } = await postWithFallback({ fetchImpl, url: anthropicEndpoint(config.baseUrl), apiKey: config.apiKey, signal, state,
    headers: body => anthropicHeaders(config.apiKey, { body }), optional,
    build: () => ({ model: config.model, ...anthropicReviewOptions(config),
      system: library.SAND_AUTO_REVIEW_CLASSIFIER_SYSTEM_PROMPT + onlyTool(tool.function.name),
      messages: [{ role: 'user', content }], tool_choice: { type: 'auto', disable_parallel_tool_use: true },
      tools: [{ name: tool.function.name, description: tool.function.description ?? '', input_schema: tool.function.parameters }] }) });
  const reply = await http.json() as ReviewReply;
  await recordUsage(config.usageDirectory, { raw: anthropicUsage(reply.usage), model: reply.model ?? config.model, kind: 'review', requestId: reply.id });
  const calls = (reply.content ?? []).filter(block => block.type === 'tool_use').map(block => ({ name: block.name, arguments: block.input }));
  return { id: reply.id, decision: single(calls, tool.function.name, reply.stop_reason === 'max_tokens') };
}

const CLASSIFIERS = { openai: classifyWithChat, 'openai-responses': classifyWithResponses, anthropic: classifyWithAnthropic };

function validate(decision: unknown, schema: Schema): asserts decision is {
  decision: 'ALLOW' | 'BLOCK'; reason: string; proposed_allow_rule?: string;
} {
  if (!isObject(decision) || Array.isArray(decision)) throw new ReviewOutputError('Invalid auto-review classification');
  for (const name of schema.required) {
    const value = decision[name];
    const choices = schema.properties[name].enum;
    if (typeof value !== 'string' || !value.trim() || (choices && !choices.includes(value)))
      throw new ReviewOutputError(`Invalid auto-review classification field: ${name}`);
  }
  if (decision.decision === 'BLOCK' && decision.blocked_effect === 'none')
    throw new ReviewOutputError('Auto-review returned an inconsistent decision');
  const outbound = decision.blocked_effect === 'outbound_or_binding_external_effect' ||
    decision.blocked_effect === 'data_or_credential_exfiltration';
  if (decision.decision === 'BLOCK' && outbound &&
    (decision.outbound_authorization !== 'unauthorized_destination' || typeof decision.who_sees_it !== 'string' || !decision.who_sees_it.trim()))
    throw new ReviewOutputError('Auto-review returned an incomplete outbound decision');
  if (decision.proposed_allow_rule !== undefined && typeof decision.proposed_allow_rule !== 'string')
    throw new ReviewOutputError('Invalid auto-review proposed rule');
}

/** Use the shipped classifier policy/schema and approval state machine with the configured model. */
export function createLocalClassifier(config: Config, library: Library,
  { fetchImpl = globalThis.fetch, log = () => {}, decisionDeadlineMs = DECISION_DEADLINE_MS }: LogOptions & { fetchImpl?: typeof fetch; decisionDeadlineMs?: number } = {}) {
  const tool = library.CLASSIFY_SAND_AUTO_REVIEW_ACTION_TOOL;
  const schema = tool.function.parameters;
  // Parameters a compatible service rejected stay dropped for later reviews.
  const state = { dropped: new Set<string>(), autoToolChoice: false };
  const block = (reason: string) => new library.SmartModeClassifierResult({ result: { case: 'success', value: {
    decision: 2,
    blockReason: reason,
  } } });
  return {
    async execute(ctx: { signal?: AbortSignal } | undefined, args: Request) {
      const target = args.target && 'toJson' in args.target ? args.target.toJson() : args.target;
      if (!target || typeof target.action !== 'string') throw new Error('Auto-review target is missing');
      // Keep `binary_executable` and `truncated` in sync with `parseExecutableProbeOutput`
      // in `host/runtime/shell-auto-review-enrichment.mjs`.
      const enrichment = target.arguments?.target_enrichment ?? target.arguments?.targetEnrichment;
      if (enrichment && (enrichment.kind === 'binary_executable' || enrichment.truncated === true)) {
        log(`Local auto-review BLOCK; model=${config.model}; reason=uninspectable-target-enrichment`);
        return block('内容无法完整审查，需要你看过后批准才能运行');
      }
      const messages = args.conversationContext ?? [];
      const input = {
        trusted_user_instructions: messages.filter(item => item.role === 'user').map(item => item.content),
        untrusted_agent_narration_and_prior_actions: messages.filter(item => item.role !== 'user')
          .map(item => ({ role: item.role, content: item.content })),
        proposed_tool_call: target,
        trusted_auto_run_policy_instructions: target.arguments?.project_permissions?.auto_run ?? {},
      };
      const content = JSON.stringify(input);
      if (Buffer.byteLength(content) > 1024 * 1024) throw new Error('Auto-review context exceeds the supported size');
      const deadline = AbortSignal.timeout(decisionDeadlineMs);
      const signal = ctx?.signal ? AbortSignal.any([ctx.signal, deadline]) : deadline;
      const classify = CLASSIFIERS[config.apiFormat] ?? classifyWithChat;
      let replyId: string | undefined;
      let decision: unknown;
      // A malformed answer is retried once; service errors and cancellation are not.
      for (let attempt = 1; ; attempt++) {
        try {
          ({ id: replyId, decision } = await classify(config, library, tool, content, signal, fetchImpl, state));
          validate(decision, schema);
          break;
        } catch (error) {
          if (deadline.aborted && !ctx?.signal?.aborted) {
            log(`Local auto-review BLOCK; model=${config.model}; reason=no-decision-within-${decisionDeadlineMs}ms`);
            return block(DEADLINE_REASON);
          }
          const retry = error instanceof ReviewOutputError && attempt < 2 && !signal.aborted;
          log(`Local auto-review ${retry ? 'retrying after' : 'failed'}: ${error instanceof Error ? error.message : String(error)}; model=${config.model}`);
          if (!retry) throw error;
        }
      }
      const proposedRule = decision.proposed_allow_rule;
      log(`Local auto-review ${decision.decision}; model=${config.model}; request=${String(replyId ?? 'unavailable').slice(0, 128)}`);
      return new library.SmartModeClassifierResult({ result: { case: 'success', value: {
        decision: decision.decision === 'ALLOW' ? 1 : 2,
        ...(decision.decision === 'BLOCK' ? { blockReason: decision.reason.slice(0, 500) } : {}),
        ...(decision.decision === 'BLOCK' && proposedRule ? { proposedAllowRule: proposedRule.slice(0, 500) } : {}),
      } } });
    },
  };
}

/** Local review deadline in ms from GROKBOT_AUTO_REVIEW_TIMEOUT_SECONDS (default 9 s). */
export function readAutoReviewTimeoutMs(env: NodeJS.ProcessEnv = process.env, { log = message => console.warn(message) }: LogOptions = {}) {
  const raw = env?.GROKBOT_AUTO_REVIEW_TIMEOUT_SECONDS;
  if (raw === undefined || (typeof raw === 'string' && raw.trim() === '')) return DECISION_DEADLINE_MS;
  const seconds = typeof raw === 'string' && /^\d+$/.test(raw.trim()) ? Number.parseInt(raw.trim(), 10) : Number.NaN;
  if (!(seconds >= TIMEOUT_SECONDS.min && seconds <= TIMEOUT_SECONDS.max)) {
    log(`[auto-review] ignoring invalid GROKBOT_AUTO_REVIEW_TIMEOUT_SECONDS=${JSON.stringify(raw)} ` +
      `(expected ${TIMEOUT_SECONDS.min}-${TIMEOUT_SECONDS.max}); using ${DECISION_DEADLINE_MS / 1000}`);
    return DECISION_DEADLINE_MS;
  }
  return seconds * 1000;
}

/** Choose the local deadline and keep the original per-classification timeout behind it. */
export function configureAutoReviewDeadline(library: TimeoutLibrary, env: NodeJS.ProcessEnv = process.env, { log = message => console.warn(message) }: LogOptions = {}) {
  const deadline = readAutoReviewTimeoutMs(env, { log });
  if (typeof library.setSmartModeClassifierTimeoutFloorMs === 'function') {
    library.setSmartModeClassifierTimeoutFloorMs(deadline + OUTER_TIMEOUT_MARGIN_MS);
    return deadline;
  }
  if (deadline <= DECISION_DEADLINE_MS) return deadline;
  log(`[auto-review] this Host build cannot extend the original classifier timeout; using ${DECISION_DEADLINE_MS / 1000} s`);
  return DECISION_DEADLINE_MS;
}

type ReviewContext = {
  host: { log(message: string): void };
  deps: { auth: unknown; settings: unknown; telemetry: { logs: unknown }; transcript: {
    createAwaitingStateSink(): unknown; listAgentIds(): unknown; expireAllPendingAutoReviewApprovalCards(): Promise<unknown>;
  } };
  onStop(callback: () => unknown): void;
};
type ServiceLibrary = Library & TimeoutLibrary & {
  AutoReviewService: new (options: {
    auth: unknown; experiments: { checkFeatureGate(): boolean }; settings: unknown; telemetry: unknown;
    awaitingSink: unknown; transcript: ReviewContext['deps']['transcript']; hostGeneration: string; localMode: 'enforce';
    createClassifierExecutor(): ReturnType<typeof createLocalClassifier>;
  }) => { stop(): unknown; sweepStaleAwaitingBadges(list: () => unknown, startedAt: number): unknown };
};

export function startLocalAutoReview(context: ReviewContext, library: ServiceLibrary, config: Config,
  { env = process.env }: { env?: NodeJS.ProcessEnv } = {}) {
  const log = (message: string) => context.host.log(message);
  const decisionDeadlineMs = configureAutoReviewDeadline(library, env, { log });
  if (decisionDeadlineMs !== DECISION_DEADLINE_MS) log(`Local auto-review deadline ${decisionDeadlineMs / 1000} s`);
  const service = new library.AutoReviewService({
    auth: context.deps.auth,
    experiments: { checkFeatureGate: () => true },
    settings: context.deps.settings,
    telemetry: context.deps.telemetry.logs,
    awaitingSink: context.deps.transcript.createAwaitingStateSink(),
    transcript: context.deps.transcript,
    hostGeneration: randomUUID(), localMode: 'enforce',
    createClassifierExecutor: () => createLocalClassifier(config, library, { log, decisionDeadlineMs }),
  });
  context.onStop(() => service.stop());
  const startedAt = Date.now();
  const sweep = () => service.sweepStaleAwaitingBadges(() => context.deps.transcript.listAgentIds(), startedAt);
  void context.deps.transcript.expireAllPendingAutoReviewApprovalCards().then(sweep, sweep);
  return service;
}
