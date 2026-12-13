// Anthropic Messages API format for the configured model.
// The original Harness speaks AI SDK CoreMessages; this module translates them to
// POST /v1/messages and back, keeping images, documents, tool results and signed thinking.
import type { Message, ModelTurn, Part, Tool, ToolCall } from './model-common.mjs';
import { isObject, explicitEffort, fileKind, fileText, hasBufferedToolProgress, mediaUrl, messageParts, ModelRequestError, parseDataUrl, parseEvent,
  streamText, parseToolArguments, postWithFallback, providerError, readSse, reasoningOrigin, reasoningProviderOptions, replayRejected,
  streamToolCalls, textValue, toolSchema, unsupportedFileNote } from './model-common.mjs';

import { claudeTraits, type Effort } from './model-reasoning.mjs';
export { claudeTraits };

export const FORMAT = 'anthropic';
export const ANTHROPIC_VERSION = '2026-10-21';
const FALLBACK_BETA = 'server-side-fallback-2026-07-01';
const INTERLEAVED_BETA = 'interleaved-thinking-2025-05-14';
const BUDGETS = { minimal: 1024, low: 2048, medium: 8192, high: 16384, xhigh: 24576, max: 32000 };

/** Accept a host, a /v1 root or the full /v1/messages URL. */
export function anthropicEndpoint(baseUrl: string, resource = 'messages') {
  const url = new URL(baseUrl);
  if (!['http:', 'https:'].includes(url.protocol)) throw new TypeError('baseUrl must use HTTP or HTTPS');
  let path = url.pathname.replace(/\/+$/, '');
  if (path.endsWith('/messages')) path = path.slice(0, -'/messages'.length);
  if (!path.endsWith('/v1')) path += '/v1';
  url.pathname = `${path}/${resource}`;
  url.search = ''; url.hash = '';
  return url.href;
}

/** The closest supported level: minimal maps to low, unsupported upper levels step down. */
function supportedEffort(level: Effort | undefined, efforts: Effort[]) {
  if (!level || !efforts.length) return undefined;
  const order: Effort[] = ['low', 'medium', 'high', 'xhigh', 'max'];
  let index = order.indexOf(level === 'minimal' ? 'low' : level);
  while (index >= 0 && !efforts.includes(order[index])) index--;
  return index >= 0 ? order[index] : efforts[0];
}

type ThinkingOptions = {
  thinking?: { type: 'disabled' | 'between_tools' } | { type: 'adaptive'; display: 'summarized' }
    | { type: 'enabled'; budget_tokens: number };
  output_config?: { effort: Effort };
  fallbacks?: 'default';
};

/** Request parameters shared by chat, test and review requests. */
export function anthropicOptions(model: string, { effort, maxTokens }: Pick<ModelTurn, 'effort' | 'maxTokens'> = {}) {
  const traits = claudeTraits(model);
  const level = explicitEffort(effort);
  let limit = maxTokens !== undefined && Number.isSafeInteger(maxTokens) && maxTokens > 0 ? Math.min(maxTokens, traits.maxOutput) : Math.min(64_000, traits.maxOutput);
  const options: ThinkingOptions = {};
  if (level === 'none' && traits.disable !== 'never') {
    if (traits.disable === 'disabled' || traits.disable === 'between_tools') options.thinking = { type: traits.disable };
  } else if (traits.adaptive) {
    options.thinking = { type: 'adaptive', display: 'summarized' };
    const supported = supportedEffort(level === 'none' ? 'low' : level, traits.efforts);
    if (supported) options.output_config = { effort: supported };
  } else if (traits.budget && level && level !== 'none') {
    limit = Math.max(limit, Math.min(traits.maxOutput, BUDGETS[level] + 4096));
    options.thinking = { type: 'enabled', budget_tokens: Math.max(1024, Math.min(BUDGETS[level], limit - 2048)) };
    const supported = supportedEffort(level, traits.efforts);
    if (supported) options.output_config = { effort: supported };
  }
  if (traits.fallbacks) options.fallbacks = 'default';
  return { max_tokens: limit, ...options };
}

export function anthropicHeaders(apiKey?: string, { stream = false, body = {} }: {
  stream?: boolean; body?: ThinkingOptions;
} = {}) {
  const headers = new Headers({ 'content-type': 'application/json', 'anthropic-version': ANTHROPIC_VERSION });
  if (stream) headers.set('accept', 'text/event-stream');
  if (apiKey) headers.set('x-api-key', apiKey);
  const betas = [...(body.fallbacks ? [FALLBACK_BETA] : []), ...(body.thinking?.type === 'enabled' ? [INTERLEAVED_BETA] : [])];
  if (betas.length) headers.set('anthropic-beta', betas.join(','));
  return headers;
}

type MediaSource = { type: 'base64'; media_type: string; data: string } | { type: 'url'; url: string };
type TextBlock = { type: 'text'; text: string };
type ImageBlock = { type: 'image'; source: MediaSource };
type Cacheable = { cache_control?: { type: 'ephemeral' } };
type RequestBlock = Cacheable & (
  | TextBlock | ImageBlock
  | { type: 'document'; title?: string; source: MediaSource | { type: 'text'; media_type: 'text/plain'; data: string } }
  | { type: 'thinking'; thinking: string; signature?: string }
  | { type: 'redacted_thinking'; data: string }
  | { type: 'tool_use'; id: ToolCall['toolCallId']; name: string; input: unknown }
  | { type: 'tool_result'; tool_use_id: ToolCall['toolCallId']; content: (TextBlock | ImageBlock)[]; is_error?: true }
);
type RequestMessage = { role: 'user' | 'assistant'; content: RequestBlock[] };
type ReasoningPart = Extract<Part, { type: 'reasoning' | 'redacted-reasoning' }>;

function source(url: string): MediaSource {
  const parsed = parseDataUrl(url);
  if (parsed) return { type: 'base64', media_type: parsed.mediaType, data: parsed.data };
  if (/^https?:\/\//i.test(url)) return { type: 'url', url };
  throw new TypeError('Unsupported media URL');
}

function userBlock(part: Part): RequestBlock | null {
  if (part.type === 'text') return part.text ? { type: 'text', text: part.text } : null;
  if (part.type === 'image') return { type: 'image', source: source(mediaUrl(part)) };
  if (part.type === 'file') {
    const kind = fileKind(part);
    if (kind === 'image') return { type: 'image', source: source(mediaUrl(part, part.mimeType)) };
    if (kind === 'pdf') return { type: 'document', source: source(mediaUrl(part, part.mimeType)), ...(part.filename ? { title: part.filename } : {}) };
    if (kind === 'text') return { type: 'document', source: { type: 'text', media_type: 'text/plain', data: fileText(part) }, ...(part.filename ? { title: part.filename } : {}) };
    return { type: 'text', text: unsupportedFileNote(part) };
  }
  throw new TypeError(`Unsupported user content type: ${part.type}`);
}

/** Thinking that Anthropic wrote; other formats' reasoning is not replayed here. */
function anthropicReasoning(part: ReasoningPart, providerId?: string) {
  const origin = reasoningOrigin(part);
  // Response model IDs can differ from configured aliases (date snapshots or
  // gateways rewriting the name), but signed Anthropic thinking is still valid
  // for the same provider. API format and provider identity remain isolation
  // boundaries.
  if (origin.providerId && providerId && origin.providerId !== providerId) return false;
  if (origin.format) return origin.format === FORMAT;
  if (part.type === 'reasoning') return Boolean(part.signature) && !origin.summarized;
  return !origin.model || /claude/i.test(origin.model);
}

/**
 * Convert CoreMessages. Signed thinking is replayed only when every Anthropic reasoning
 * part still carries its signature; otherwise all thinking is stripped, which the API
 * accepts, instead of sending a history with blocks missing from the middle.
 */
export function convertAnthropicMessages(messages: Message[], { providerId, stripThinking = false }: {
  model?: string; providerId?: string; stripThinking?: boolean;
} = {}) {
  const reasoningParts = messages.flatMap(message => message.role === 'assistant' && Array.isArray(message.content)
    ? message.content.filter((part): part is ReasoningPart =>
      (part.type === 'reasoning' || part.type === 'redacted-reasoning') && anthropicReasoning(part, providerId))
    : []);
  const replayThinking = !stripThinking && reasoningParts.every(part =>
    part.type === 'redacted-reasoning' ? typeof part.data === 'string' && part.data : typeof part.signature === 'string' && part.signature);
  const system: (TextBlock & Cacheable)[] = [];
  const output: RequestMessage[] = [];
  let leading = true;
  const push = (role: RequestMessage['role'], content: (RequestBlock | null)[]) => {
    const blocks = content.filter(block => block !== null);
    if (!blocks.length) return;
    const previous = output.at(-1);
    if (previous?.role === role) previous.content.push(...blocks);
    else output.push({ role, content: blocks });
  };
  for (const message of messages) {
    const parts = messageParts(message);
    if (message.role === 'system' || message.role === 'developer') {
      const text = parts.filter(part => part.type === 'text').map(part => part.text).join('');
      if (!text) continue;
      if (leading) system.push({ type: 'text', text });
      // Later operator text stays in order as user-visible context.
      else push('user', [{ type: 'text', text: `<system-message>\n${text}\n</system-message>` }]);
      continue;
    }
    leading = false;
    if (message.role === 'user') {
      push('user', parts.map(userBlock));
    } else if (message.role === 'assistant') {
      push('assistant', parts.map((part): RequestBlock | null => {
        if (part.type === 'text') return part.text ? { type: 'text', text: part.text } : null;
        if (part.type === 'reasoning') return replayThinking && anthropicReasoning(part, providerId) ? { type: 'thinking', thinking: part.text ?? '', signature: part.signature } : null;
        if (part.type === 'redacted-reasoning') {
          if (!replayThinking || !anthropicReasoning(part, providerId)) return null;
          return reasoningOrigin(part).emptyThinking ? { type: 'thinking', thinking: '', signature: part.data } : { type: 'redacted_thinking', data: part.data };
        }
        if (part.type === 'tool-call') return { type: 'tool_use', id: part.toolCallId, name: part.toolName,
          input: typeof part.args === 'string' ? JSON.parse(part.args || '{}') : part.args ?? {} };
        return null;
      }));
    } else if (message.role === 'tool') {
      push('user', parts.map((part): RequestBlock | null => {
        if (part.type !== 'tool-result' || !part.toolCallId) throw new TypeError('Tool messages require tool-result parts and toolCallId');
        const extra = part.experimental_content ?? [];
        const text = part.result === undefined
          ? extra.filter(item => item.type === 'text').map(item => item.text).join('\n') : textValue(part.result);
        const content: (TextBlock | ImageBlock)[] = [];
        if (text) content.push({ type: 'text', text });
        for (const item of extra) {
          if (item.type === 'image') content.push({ type: 'image', source: source(mediaUrl(item)) });
        }
        return { type: 'tool_result', tool_use_id: part.toolCallId, content: content.length ? content : [{ type: 'text', text: '(empty)' }],
          ...(part.isError ? { is_error: true } : {}) };
      }));
    } else {
      throw new TypeError(`Unsupported message role: ${message.role}`);
    }
  }
  // Tool results must lead the user turn that answers a tool call.
  for (const message of output) {
    if (message.role === 'user') message.content.sort((a, b) => (a.type === 'tool_result' ? 0 : 1) - (b.type === 'tool_result' ? 0 : 1));
  }
  if (output[0]?.role === 'assistant') output.unshift({ role: 'user', content: [{ type: 'text', text: '(conversation start)' }] });
  // Two cache breakpoints: tools + system, and the whole history for the next turn.
  const lastSystem = system.at(-1);
  if (lastSystem) lastSystem.cache_control = { type: 'ephemeral' };
  const lastBlock = output.at(-1)?.content.at(-1);
  if (lastBlock && ['text', 'image', 'document', 'tool_result'].includes(lastBlock.type)) lastBlock.cache_control = { type: 'ephemeral' };
  return { system, messages: output, replayedThinking: replayThinking && reasoningParts.length > 0 };
}

export function convertAnthropicTools(tools: Tool[] = []) {
  return tools.map(tool => {
    const { name, description, parameters } = toolSchema(tool);
    return { name, description, input_schema: parameters };
  });
}

/** Normalize Anthropic usage to the OpenAI-style fields the usage ledger records. */
export function anthropicUsage(raw: Record<string, unknown> = {}) {
  const count = (value: unknown) => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0;
  const uncached = count(raw.input_tokens);
  const cacheRead = count(raw.cache_read_input_tokens);
  const cacheWrite = count(raw.cache_creation_input_tokens);
  const output = count(raw.output_tokens);
  const input = uncached + cacheRead + cacheWrite;
  return { prompt_tokens: input, completion_tokens: output, total_tokens: input + output,
    prompt_tokens_details: { cached_tokens: cacheRead }, cache_creation_input_tokens: cacheWrite,
    completion_tokens_details: { reasoning_tokens: count(isObject(raw.output_tokens_details) ? raw.output_tokens_details.thinking_tokens : undefined) } };
}

/** True for a 400 caused by thinking blocks that no longer match their conversation. */
export function isThinkingReplayError(status: number, message: string) {
  return replayRejected({ status, message });
}

const OPTIONAL = ['fallbacks', 'thinking.display', 'output_config'];

type StreamBlock =
  | TextBlock
  | { type: 'reasoning'; text: string; signature: string }
  | { type: 'redacted-reasoning'; data: string }
  | { type: 'tool-use'; id: ToolCall['toolCallId']; name: string; input: unknown; json: string };

/** One streamed Messages API turn; yields Harness stream parts and returns the assembled message. */
export async function* anthropicTurn(context: ModelTurn) {
  const { fetchImpl, endpoint, apiKey, headers, model, messages, tools, effort, maxTokens, signal, waitForIO, state,
    providerId, notifyRequest, onModel, onId, onUsage, onToolProgress } = context;
  const anthropicTools = convertAnthropicTools(tools);
  let replayed = false;
  const { http } = await postWithFallback({ fetchImpl, url: endpoint, apiKey, signal, waitForIO, state, optional: OPTIONAL,
    headers: body => {
      const value = anthropicHeaders(apiKey, { stream: true, body });
      for (const [key, entry] of new Headers(headers)) value.set(key, entry);
      return value;
    },
    // Signed thinking from an edited or summarized history: retry without it.
    fallbacks: [{ name: 'retry without replayed thinking', applies: error => replayed && replayRejected(error), apply: () => { state.stripReasoning = true; } }],
    build: () => {
      const converted = convertAnthropicMessages(messages, { model, providerId, stripThinking: state.stripReasoning });
      replayed = converted.replayedThinking;
      return { model, ...anthropicOptions(model, { effort, maxTokens }), stream: true,
        ...(converted.system.length ? { system: converted.system } : {}), messages: converted.messages,
        ...(anthropicTools.length ? { tools: anthropicTools } : {}) };
    } });
  notifyRequest(http.headers.get('request-id') ?? http.headers.get('x-request-id'));
  let id: string | number | undefined;
  let responseModel = model;
  let stopped = false;
  let stopReason: unknown;
  let stopDetails: unknown;
  const rawUsage: Record<string, unknown> = {};
  const blocks = new Map<unknown, StreamBlock>();
  const reasoningOptions = () => ({ providerOptions: reasoningProviderOptions({ format: FORMAT, model: responseModel, providerId }) });
  const emptyOptions = () => ({ providerOptions: reasoningProviderOptions({ format: FORMAT, model: responseModel, providerId, emptyThinking: true }) });
  const mergeUsage = (usage: unknown) => {
    if (!usage) return;
    for (const [key, value] of Object.entries(usage)) if (value !== null && value !== undefined) rawUsage[key] = value;
    onUsage(anthropicUsage(rawUsage));
  };
  for await (const data of readSse(http.body, { waitForIO })) {
    signal.throwIfAborted();
    const event = parseEvent(data);
    if (typeof event === 'string') continue;
    if (!isObject(event)) throw new ModelRequestError('Invalid model stream event');
    if (event.type === 'error') throw providerError(event, undefined, http.headers, apiKey);
    if (event.type === 'message_start') {
      const message = isObject(event.message) ? event.message : {};
      if (message.id && (typeof message.id === 'string' || typeof message.id === 'number')) { id = message.id; onId(id); notifyRequest(id); }
      if (typeof message.model === 'string' && message.model) { responseModel = message.model; onModel(responseModel); }
      mergeUsage(message.usage);
    } else if (event.type === 'content_block_start') {
      const block = event.content_block;
      if (!isObject(block)) continue;
      if (block.type === 'text') {
        const text = streamText(block.text);
        blocks.set(event.index, { type: 'text', text });
        if (text) yield { type: 'text-delta' as const, textDelta: text };
      } else if (block.type === 'thinking') {
        const text = streamText(block.thinking);
        blocks.set(event.index, { type: 'reasoning', text, signature: streamText(block.signature) });
        if (text) yield { type: 'reasoning' as const, textDelta: text, ...reasoningOptions() };
      } else if (block.type === 'redacted_thinking') {
        const redacted = streamText(block.data);
        blocks.set(event.index, { type: 'redacted-reasoning', data: redacted });
        if (redacted) yield { type: 'redacted-reasoning' as const, data: redacted, ...reasoningOptions() };
      } else if (block.type === 'tool_use') {
        // A second start for a pending tool call would silently replace it; other reused indexes keep working as before.
        if (blocks.get(event.index)?.type === 'tool-use') throw new ModelRequestError('Duplicate model content block');
        blocks.set(event.index, { type: 'tool-use', id: typeof block.id === 'number' || typeof block.id === 'string' ? block.id : '',
          name: typeof block.name === 'string' ? block.name : '', input: block.input, json: '' });
      }
    } else if (event.type === 'content_block_delta') {
      const block = blocks.get(event.index);
      const delta = event.delta;
      if (!block || !isObject(delta)) continue;
      if (delta.type === 'text_delta' && block.type === 'text') {
        const text = streamText(delta.text);
        if (!text) continue;
        block.text += text;
        yield { type: 'text-delta' as const, textDelta: text };
      } else if (delta.type === 'thinking_delta' && block.type === 'reasoning') {
        const text = streamText(delta.thinking);
        if (!text) continue;
        block.text += text;
        yield { type: 'reasoning' as const, textDelta: text, ...reasoningOptions() };
      } else if (delta.type === 'signature_delta' && block.type === 'reasoning') {
        block.signature += streamText(delta.signature);
      } else if (delta.type === 'input_json_delta' && block.type === 'tool-use') {
        if (delta.partial_json !== undefined && delta.partial_json !== null && typeof delta.partial_json !== 'string') {
          throw new ModelRequestError('Invalid model tool arguments');
        }
        const chunk = delta.partial_json ?? '';
        block.json += chunk;
        if (typeof block.id === 'string' && block.id.length > 0 && typeof block.name === 'string' && block.name.length > 0 &&
            hasBufferedToolProgress(chunk)) {
          onToolProgress?.();
        }
      }
    } else if (event.type === 'content_block_stop') {
      const block = blocks.get(event.index);
      // The Harness keeps reasoning only with readable text; a signed block without text
      // travels as a redacted part holding its signature and is restored on replay.
      if (block?.type === 'reasoning' && block.signature) {
        if (block.text) yield { type: 'reasoning-signature' as const, signature: block.signature };
        else yield { type: 'redacted-reasoning' as const, data: block.signature, ...emptyOptions() };
      }
    } else if (event.type === 'message_delta') {
      const delta = isObject(event.delta) ? event.delta : {};
      if (delta.stop_reason) stopReason = delta.stop_reason;
      if (delta.stop_details) stopDetails = delta.stop_details;
      mergeUsage(event.usage);
    } else if (event.type === 'message_stop') {
      stopped = true;
      break;
    }
  }
  signal.throwIfAborted();
  if (stopReason === 'max_tokens') throw new ModelRequestError('Model response stopped with max_tokens', { code: 'length' });
  if (stopReason === 'model_context_window_exceeded') throw new ModelRequestError('Model context window exceeded', { code: 'context_length_exceeded' });
  if (stopReason === 'refusal') {
    const category = isObject(stopDetails) && stopDetails.category ? ` (${stopDetails.category})` : '';
    throw new ModelRequestError(`Model declined this request${category}`, { code: 'content_filter' });
  }
  if (!stopped || !stopReason) throw new ModelRequestError('Model SSE stream ended before a completion marker');
  if (stopReason !== 'end_turn' && stopReason !== 'stop_sequence' && stopReason !== 'tool_use') throw new ModelRequestError(`Unsupported model stop reason: ${stopReason}`);
  const content: Part[] = [];
  const calls: ToolCall[] = [];
  for (const [, block] of [...blocks.entries()].sort(([a], [b]) => Number(a) - Number(b))) {
    if (block.type === 'text') { if (block.text) content.push(block); continue; }
    if (block.type === 'reasoning' && !block.text) {
      if (block.signature) content.push({ type: 'redacted-reasoning', data: block.signature, ...emptyOptions() });
      continue;
    }
    if (block.type === 'reasoning' || block.type === 'redacted-reasoning') { content.push({ ...block, ...reasoningOptions() }); continue; }
    if (!block.id || !block.name) throw new ModelRequestError('Incomplete model tool call identity');
    const call: ToolCall = { type: 'tool-call', toolCallId: block.id, toolName: block.name,
      args: parseToolArguments(block.name, block.json || JSON.stringify(block.input)) };
    calls.push(call); content.push(call);
  }
  if ((stopReason === 'tool_use') !== Boolean(calls.length)) throw new ModelRequestError('Model tool calls do not match the stop reason');
  yield* streamToolCalls(calls, messages, signal);
  return { id, model: responseModel, content, toolCalls: calls.length, usage: anthropicUsage(rawUsage) };
}
