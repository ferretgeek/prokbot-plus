import assert from 'node:assert/strict';
import test from 'node:test';
import { anthropicEndpoint, anthropicOptions, convertAnthropicMessages } from '../runtime/anthropic-messages.mjs';
import { deletePath, reasoningProviderOptions, rejectedOption } from '../runtime/model-common.mjs';
import { effortLevels } from '../runtime/model-policy.mjs';
import { createModelSession } from '../runtime/model-session.mjs';
import { convertChatMessages, maxTokensParameter } from '../runtime/openai-chat.mjs';
import { convertResponsesInput, responsesOptions } from '../runtime/openai-responses.mjs';
import { frames } from './model-fixtures.mjs';

const tag = (format, model, extra = {}) => ({ providerOptions: reasoningProviderOptions({ format, model, ...extra }) });
const sse = (events, done = false) => new Response(frames(done ? [...events, '[DONE]'] : events), {
  status: 200, headers: { 'content-type': 'text/event-stream', 'x-request-id': 'req_1' },
});
const fail400 = error => Response.json({ error }, { status: 400 });
const weather = [{
  name: 'get_weather', description: 'Weather', parameters: { type: 'object', properties: { city: { type: 'string' } } },
}];
const u = content => ({ role: 'user', content }), asst = content => ({ role: 'assistant', content });
const toolRes = (toolCallId, result, exp) => ({ role: 'tool', content: [{
  type: 'tool-result', toolCallId, toolName: 'shot', result, ...(exp ? { experimental_content: exp } : {}),
}] });
const asstReason = (fmt, m, signature, extra = {}) => [
  u('a'), asst([{ type: 'reasoning', text: 'x', signature, ...tag(fmt, m, extra) }, { type: 'text', text: 'b' }]), u('c'),
];
async function turn(apiFormat, replies, { model = 'm', effort, messages, tools = [], maxTokens } = {}) {
  const requests = [];
  const session = createModelSession({
    apiFormat, baseUrl: 'https://api.example.com/v1', apiKey: 'k', model,
    fetchImpl: async (url, o) => (requests.push({ url, headers: o.headers, body: JSON.parse(o.body) }), replies.shift()()),
    selectRequest: async () => ({ model, effort }),
  });
  const res = session.getExecutor(messages ?? [u('Weather?')]).stream({}, 'inv', tools, maxTokens ? { maxTokens } : undefined);
  return { parts: await Array.fromAsync(res.fullStream), response: await res.response, usage: await res.usage, requests };
}
const aSse = (blocks, stop_reason = 'end_turn', extra = {}) => sse([
  { type: 'message_start', message: { id: 'm1', model: 'claude-opus-5-5', usage: extra.in ?? {} } }, ...blocks,
  { type: 'message_delta', delta: { stop_reason, ...(extra.details ? { stop_details: extra.details } : {}) },
    usage: { output_tokens: extra.out ?? 1 } }, { type: 'message_stop' },
]);
const aBlk = (index, content_block) => ({ type: 'content_block_start', index, content_block });
const aDlt = (index, delta) => ({ type: 'content_block_delta', index, delta });
const rItem = (type, i, item) => ({ type: `response.output_item.${type}`, output_index: i, item });
const rMsg = (i, text) => rItem('done', i, { type: 'message', content: [{ type: 'output_text', text }] });
const rEnd = (usage, id = 'r') => ({
  type: 'response.completed', response: { id, model: 'gpt-5.5', status: 'completed', usage },
});

test('shared option rejection, effort levels, endpoints, and format options', () => {
  for (const [err, opts, exp] of [
    [{ status: 400, message: "Unsupported parameter: 'max_tokens'" }, ['max_tokens'], 'max_tokens'],
    [{ status: 400, message: 'bad', param: 'reasoning.summary' }, ['reasoning.summary'], 'reasoning.summary'],
    [{ status: 400, message: 'fallbacks: Extra inputs are not permitted' }, ['fallbacks'], 'fallbacks'],
    [{ status: 429, message: 'max_tokens' }, ['max_tokens'], undefined],
  ]) assert.equal(rejectedOption(err, opts), exp);
  const body = { reasoning: { summary: 'auto' }, include: [] };
  deletePath(body, 'reasoning.summary');
  const leg = anthropicOptions('claude-sonnet-4-5-20250929', { effort: 'high' });
  assert.deepEqual([body, effortLevels('gpt-5'), effortLevels('claude-opus-5-5'), effortLevels('claude-sonnet-5-5'),
    anthropicEndpoint('https://llm.example.com'), anthropicEndpoint('https://llm.example.com/v1/messages'),
    anthropicEndpoint('https://llm.example.com/v1', 'models'), anthropicOptions('claude-opus-5-5', { effort: 'high' }),
    anthropicOptions('claude-opus-5-5', { effort: 'none' }).output_config,
    anthropicOptions('claude-sonnet-5-5', { effort: 'none' }).thinking,
    anthropicOptions('claude-opus-4-7', { effort: 'none' }).thinking,
    anthropicOptions('claude-haiku-4-5', {}).thinking,
    anthropicOptions('claude-opus-5-5', { maxTokens: 500_000 }).max_tokens,
    leg.thinking.type === 'enabled' && leg.thinking.budget_tokens < leg.max_tokens,
    responsesOptions('gpt-5.5', { effort: 'high' }), responsesOptions('gpt-5.5', { effort: 'none' }).reasoning,
    responsesOptions('gpt-4.1-mini', { efforts: ['none'] }).reasoning,
    responsesOptions('grok-4.7', { effort: 'minimal', maxTokens: 900 }).max_output_tokens,
    maxTokensParameter('gpt-5.5'), maxTokensParameter('deepseek-v4.1-flash'),
    maxTokensParameter('deepseek-v4.1-flash', new Set(['max_tokens']))],
  [{ include: [] }, ['minimal', 'low', 'medium', 'high'], ['low', 'medium', 'high', 'xhigh', 'max'],
    ['none', 'low', 'medium', 'high', 'xhigh', 'max'], 'https://llm.example.com/v1/messages',
    'https://llm.example.com/v1/messages', 'https://llm.example.com/v1/models',
    { max_tokens: 64000, thinking: { type: 'adaptive', display: 'summarized' }, output_config: { effort: 'high' },
      fallbacks: 'default' }, { effort: 'low' }, { type: 'between_tools' }, { type: 'disabled' }, undefined, 128000, true,
    { store: false, parallel_tool_calls: true, reasoning: { effort: 'high', summary: 'auto' },
      include: ['reasoning.encrypted_content'] }, { effort: 'none' }, undefined, 900,
    'max_completion_tokens', 'max_tokens', 'max_completion_tokens']);
});

test('history conversion across Anthropic, Responses, and Chat isolates reasoning and filters malformed tools', () => {
  const rTag = (m, itemId) => tag('openai-responses', m, { summarized: true, itemId });
  const aTag = tag('anthropic', 'claude-opus-5-5'), img = { type: 'image', data: 'AAAA', mimeType: 'image/png' };
  const aConv = convertAnthropicMessages([
    { role: 'system', content: 'Be helpful.' },
    u([{ type: 'text', text: 'Read' }, { type: 'file', data: 'JVBERg==', mimeType: 'application/pdf', filename: 'a.pdf' }]),
    asst([{ type: 'reasoning', text: 'Plan', signature: 'sig-1', ...aTag },
      { type: 'reasoning', text: 'GPT', signature: 'enc', ...rTag('gpt-5.5', 'rs_1') },
      { type: 'text', text: 'Checking.' }, { type: 'tool-call', toolCallId: 'toolu_1', toolName: 'shot', args: {} }]),
    toolRes('toolu_1', undefined, [{ type: 'text', text: 'ok' }, img]), u('Thanks'),
  ]);
  const stripped = convertAnthropicMessages([
    u('a'), asst([{ type: 'reasoning', text: 'x', signature: 's', ...aTag }]),
    u('c'), asst([{ type: 'reasoning', text: 'y', ...aTag }, { type: 'text', text: 'd' }]), u('e'),
  ]);
  const rConv = convertResponsesInput([
    { role: 'system', content: 'Be helpful.' },
    u([{ type: 'text', text: 'Look' }, { type: 'image', image: 'QUJD', mimeType: 'image/png' }]),
    asst([{ type: 'reasoning', text: 'Plan', signature: 'enc-1', ...rTag('gpt-5.5', 'rs_1') },
      { type: 'tool-call', toolCallId: 'call_1', toolName: 'shot', args: {} },
      { type: 'reasoning', text: 'Other', signature: 'enc-2', ...rTag('gpt-6-sol', 'rs_2') },
      { type: 'text', text: 'Done', providerOptions: { grokbot: { phase: 'final_answer' } } }]),
    toolRes('call_1', 'ok', [img]), { role: 'system', content: 'Mid note' },
  ], { model: 'gpt-5.5' });
  const calls = [{ toolCallId: 'e', toolName: '' }, { toolCallId: 'b', toolName: 'x'.repeat(129) },
    { toolCallId: 'ok', toolName: 'get_weather' }];
  const badHist = [asst(calls.map(c => ({ type: 'tool-call', ...c, args: {} }))),
    { role: 'tool', content: calls.map(c => ({ type: 'tool-result', ...c, result: c.toolCallId === 'ok' ? 'kept' : 'drop' })) }];
  assert.deepEqual([aConv.system[0].cache_control, aConv.replayedThinking, aConv.messages[0].content[1].type,
    aConv.messages[1].content.map(b => b.type), aConv.messages[2].content[0].content[1].type,
    !stripped.replayedThinking && stripped.messages.every(m => m.content.every(b => b.type !== 'thinking')),
    rConv.instructions, rConv.replayed, rConv.input[3].phase, rConv.input[4].output[1].type, rConv.input[5].role,
    convertResponsesInput([toolRes('c', 'ok', [img])], { inlineToolImages: false }).input.map(i => i.type),
    convertResponsesInput(badHist).input.map(i => i.call_id),
    convertChatMessages(badHist).map(m => m.tool_calls?.[0].id ?? m.tool_call_id)],
  [{ type: 'ephemeral' }, true, 'document', ['thinking', 'text', 'tool_use'], 'image', true,
    'Be helpful.', 1, 'final_answer', 'input_image', 'developer',
    ['function_call_output', 'message'], ['ok', 'ok'], ['ok', 'ok']]);
});

test('Anthropic, Responses, and Chat streaming, redacted reasoning replay, retries, and errors', async () => {
  const anth = await turn('anthropic', [() => aSse([
    aBlk(0, { type: 'thinking', thinking: '', signature: '' }), aDlt(0, { type: 'thinking_delta', thinking: 'Use tool.' }),
    aDlt(0, { type: 'signature_delta', signature: 'sig' }), { type: 'content_block_stop', index: 0 },
    aBlk(1, { type: 'text', text: '' }), aDlt(1, { type: 'text_delta', text: 'Checking.' }),
    aBlk(2, { type: 'tool_use', id: 'toolu_1', name: 'get_weather', input: {} }),
    aDlt(2, { type: 'input_json_delta', partial_json: '{"city":"Paris"}' }),
  ], 'tool_use', { in: { input_tokens: 10, cache_read_input_tokens: 5 }, out: 42 })],
  { model: 'claude-opus-5-5', effort: 'high', tools: weather });
  const resp = await turn('openai-responses', [() => sse([
    { type: 'response.created', response: { id: 'resp_1', model: 'gpt-5.5' } },
    rItem('added', 0, { type: 'reasoning', id: 'rs_1' }),
    { type: 'response.reasoning_summary_text.delta', output_index: 0, summary_index: 0, delta: 'Need weather.' },
    { type: 'response.reasoning_summary_text.delta', output_index: 0, summary_index: 1, delta: 'Call tool.' },
    rItem('done', 0, { type: 'reasoning', id: 'rs_1', encrypted_content: 'enc',
      summary: [{ type: 'summary_text', text: 'Need weather.' }, { type: 'summary_text', text: 'Call tool.' }] }),
    rItem('added', 1, { type: 'message', id: 'msg_1', phase: 'commentary' }),
    { type: 'response.output_text.delta', output_index: 1, delta: 'Checking.' },
    rItem('done', 1, { type: 'message', id: 'msg_1', phase: 'commentary',
      content: [{ type: 'output_text', text: 'Checking.' }] }),
    rItem('done', 2, { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'get_weather',
      arguments: '{"city":"Paris"}' }), rEnd({ input_tokens: 20, output_tokens: 30, total_tokens: 50 }, 'resp_1'),
  ])], { model: 'gpt-5.5', effort: 'xhigh', tools: weather });
  const rc = resp.response.messages[0].content;
  const cDlt = (delta, finish_reason) => ({
    id: 'c1', choices: [{ index: 0, delta, ...(finish_reason ? { finish_reason } : {}) }],
  });
  const chat = await turn('openai', [() => sse([cDlt({ reasoning_content: 'Think. ' }), cDlt({ reasoning: 'More.' }),
    cDlt({ content: 'Answer' }), cDlt({ refusal: ' (declined)' }, 'stop')], true)],
  { model: 'deepseek-v4.1-flash', effort: 'high' });
  assert.deepEqual([anth.requests[0].url, anth.requests[0].headers.get('x-api-key'), anth.requests[0].body.output_config.effort,
    anth.parts.find(p => p.type === 'reasoning-signature').signature, anth.parts.find(p => p.type === 'tool-call').args,
    anth.usage, resp.parts.filter(p => p.type === 'reasoning').map(p => p.textDelta), rc.map(p => p.type),
    rc[0].providerOptions.grokbot.itemId, rc[1].providerOptions.grokbot.phase, resp.usage.totalTokens,
    chat.requests[0].body.reasoning_effort, chat.requests[0].body.thinking, chat.response.messages[0].content[1].text],
  ['https://api.example.com/v1/messages', 'k', 'high', 'sig', { city: 'Paris' },
    { promptTokens: 15, completionTokens: 42, totalTokens: 57 }, ['Need weather.', '\n\nCall tool.'],
    ['reasoning', 'text', 'tool-call'], 'rs_1', 'commentary', 50, 'high', { type: 'enabled' }, 'Answer (declined)']);

  // Redacted reasoning roundtrip for empty-text Anthropic thinking & empty-summary Responses encrypted reasoning.
  const aRed = (await turn('anthropic', [() => aSse([
    aBlk(0, { type: 'thinking', thinking: '', signature: '' }), aDlt(0, { type: 'signature_delta', signature: 'sig-empty' }),
    { type: 'content_block_stop', index: 0 }, aBlk(1, { type: 'text', text: 'ok' }),
  ])], { model: 'claude-opus-5-5' })).response.messages[0].content[0];
  const rRed = (await turn('openai-responses', [() => sse([
    rItem('done', 0, { type: 'reasoning', id: 'rs_9', summary: [], encrypted_content: 'enc-9' }),
    rMsg(1, 'ok'), rEnd({ input_tokens: 1, output_tokens: 1 }),
  ])], { model: 'gpt-5.5', effort: 'high' })).response.messages[0].content[0];
  assert.deepEqual([
    convertAnthropicMessages([u('a'), asst([aRed, { type: 'text', text: 'ok' }]), u('b')]).messages[1].content[0],
    convertResponsesInput([u('a'), asst([rRed, { type: 'text', text: 'ok' }])], { model: 'gpt-5.5' }).input[1],
  ], [{ type: 'thinking', thinking: '', signature: 'sig-empty' },
    { type: 'reasoning', id: 'rs_9', summary: [], encrypted_content: 'enc-9' }]);
  // Retries (fallbacks/stale thinking, stale encrypted reasoning/summary, max_completion_tokens) & error surfaces.
  const aRet = await turn('anthropic', [
    () => fail400({ type: 'invalid_request_error', message: 'fallbacks: Extra inputs are not permitted' }),
    () => fail400({ type: 'invalid_request_error', message: 'messages.1.content.0: Invalid `signature` in `thinking` block.' }),
    () => aSse([aBlk(0, { type: 'text', text: 'ok' })]),
  ], { model: 'claude-opus-5-5', messages: asstReason('anthropic', 'claude-opus-5-5', 's') });
  const rRet = await turn('openai-responses', [
    () => fail400({ message: 'The encrypted content for item rs could not be verified.', type: 'invalid_request_error' }),
    () => fail400({ message: "Unsupported parameter: 'reasoning.summary'", param: 'reasoning.summary' }),
    () => sse([rMsg(0, 'ok'), rEnd({ input_tokens: 1, output_tokens: 1 })]),
  ], { model: 'gpt-5.5', effort: 'high',
    messages: asstReason('openai-responses', 'gpt-5.5', 'enc', { summarized: true, itemId: 'rs' }) });
  const swapped = await turn('openai', [
    () => fail400({ message: "Unsupported parameter: 'max_completion_tokens'", param: 'max_completion_tokens' }),
    () => sse([cDlt({ content: 'ok' }, 'stop')], true),
  ], { model: 'gpt-5.5', maxTokens: 500 });
  assert.deepEqual([aRet.requests.length, aRet.requests[1].body.fallbacks, aRet.requests[1].headers.get('anthropic-beta'),
    aRet.requests[2].body.messages[1].content.every(b => b.type !== 'thinking'),
    rRet.requests[1].body.input.filter(i => i.type === 'reasoning').length, rRet.requests[2].body.reasoning,
    swapped.requests[0].body.max_completion_tokens, swapped.requests[1].body.max_tokens],
  [3, undefined, null, true, 0, { effort: 'high' }, 500, 500]);
  for (const [fmt, mk, pat, opts] of [
    ['anthropic', () => aSse([], 'refusal', { details: { category: 'cyber' }, out: 0 }), /declined.*cyber/],
    ['anthropic', () => aSse([], 'max_tokens', { out: 0 }), /max_tokens/],
    ['openai-responses', () => sse([{ type: 'response.failed', response: { error: { code: 'context_length_exceeded',
      message: 'Exceeds' } } }]), e => e.code === 'context_length_exceeded'],
    ['openai-responses', () => sse([rItem('done', 0, {
      type: 'function_call', call_id: 'c1', name: 'x'.repeat(129), arguments: '{}',
    }), rEnd({})]), /invalid function name/, { tools: weather }],
    ['openai', () => sse([cDlt({ tool_calls: [{ index: 0, id: 'c1',
      function: { name: 'x'.repeat(129), arguments: '{}' } }] }, 'tool_calls')], true),
    /invalid function name/, { tools: weather }],
  ]) await assert.rejects(turn(fmt, [mk], opts), pat);
});
