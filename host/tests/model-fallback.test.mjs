import assert from 'node:assert/strict';
import test from 'node:test';
import { ModelRequestError } from '../runtime/model-common.mjs';
import { createHarnessModelErrorMapper } from '../runtime/model-errors.mjs';
import { createModelSession } from '../runtime/model-session.mjs';
import { frames, harness, resetAfter } from './model-fixtures.mjs';

const sse = (fmt, evs) => fmt === 'anthropic'
  ? evs.map(e => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join('') : frames(evs);
const done = text => new Response(frames([{ choices: [{ delta: { content: text }, finish_reason: 'stop' }] }, '[DONE]']));
const toolCall = () => new Response(frames([{ choices: [{ delta: {
  tool_calls: [{ index: 0, id: 'call_1', function: { name: 'record', arguments: '{}' } }],
}, finish_reason: 'tool_calls' }] }, '[DONE]']));
const fail = (status, message = `HTTP ${status}`, code) => Response.json(
  { error: { message, ...(code ? { code } : {}) } }, { status },
);
const exhausted = () => fail(429, 'API key quota exhausted', 'API_KEY_QUOTA_EXHAUSTED');
const primary = { baseUrl: 'https://primary.example/v1', apiKey: 'primary-key', model: 'primary' };
const backup = { baseUrl: 'https://backup.example/v1', apiKey: 'backup-key', apiFormat: 'openai', model: 'backup' };
const sameKey = { baseUrl: 'https://same-key.example/v1', apiKey: 'primary-key', apiFormat: 'openai', model: 'other' };
const session = (fetchImpl, fallbacks = [backup], options = {}) => createModelSession({
  ...primary, idleTimeoutMs: 1_000, fetchImpl, selectRequest: () => ({ model: 'primary', fallbacks }), ...options,
});
const run = (model, signal) => Array.fromAsync(
  model.getExecutor([{ role: 'user', content: 'hello' }]).stream({ signal }, 't', []).fullStream,
);

async function recover(errors, ...routes) {
  const requests = [], fallbacks = [];
  const model = session(async (url, opts) => {
    requests.push([url, JSON.parse(opts.body).model, opts.headers.get('authorization')]);
    return errors.shift() ?? done('recovered');
  }, routes, { onFallback: e => fallbacks.push(e) });
  const parts = await run(model);
  assert.deepEqual(parts.filter(p => p.type === 'text-delta').map(p => p.textDelta), ['recovered']);
  return { requests, fallbacks };
}

test('fallback selection enforces credential isolation on quota/balance vs transient errors', async () => {
  const ind = await recover([exhausted()], { ...backup, providerId: 'backup' });
  let reqs = 0;
  const fbs = [];
  const skipModel = session(async () => (reqs++, exhausted()),
    [{ ...sameKey, baseUrl: 'https://another.example/v1' }], { onFallback: e => fbs.push(e) });
  await assert.rejects(run(skipModel), { status: 429, code: 'API_KEY_QUOTA_EXHAUSTED' });
  const chained = await recover([fail(503), fail(402, 'Insufficient balance')],
    { ...primary, apiFormat: 'openai', model: 'same-key' },
    { baseUrl: 'https://other.example/v1', apiKey: 'other-key', apiFormat: 'openai', model: 'other-key-model' });
  assert.deepEqual([ind.requests, ind.fallbacks[0].reason, reqs, fbs[0].reason, fbs[0].skipped[0].model,
    JSON.stringify(fbs).includes('primary-key'), chained.requests.map(([, m]) => m),
    (await recover([fail(429, 'temporary quota exceeded; retry later')], sameKey)).requests.map(([, m]) => m)],
  [[['https://primary.example/v1/chat/completions', 'primary', 'Bearer primary-key'],
    ['https://backup.example/v1/chat/completions', 'backup', 'Bearer backup-key']], 'HTTP 429', 1, 'quota', 'other', false,
  ['primary', 'same-key', 'other-key-model'], ['primary', 'other']]);
});

test('caller timeout, cancel during logging, sticky tool loop, attribution, and 429 mapping', async () => {
  let r1 = 0, r2 = 0, n = 0;
  const ac1 = new AbortController(), started = Promise.withResolvers();
  const p1 = assert.rejects(run(session(async () => (r1++, started.resolve(), new Promise(() => {}))), ac1.signal),
    { name: 'TimeoutError', message: 'caller deadline' });
  await started.promise; ac1.abort(new DOMException('caller deadline', 'TimeoutError')); await p1;
  const ac2 = new AbortController(), fbStart = Promise.withResolvers(), fbEnd = Promise.withResolvers();
  const m2 = session(async () => (r2++, fail(503)), [backup], { onFallback: async () => (fbStart.resolve(), fbEnd.promise) });
  const p2 = assert.rejects(run(m2, ac2.signal), { name: 'AbortError' });
  await fbStart.promise; ac2.abort(new DOMException('canceled', 'AbortError')); fbEnd.resolve(); await p2;
  const loopReqs = [], exec = session(async (_u, o) => {
    const m = JSON.parse(o.body).model; loopReqs.push(m);
    return m === 'primary' ? fail(503) : loopReqs.length === 2 ? toolCall() : done('complete');
  }).getExecutor([{ role: 'user', content: 'hello' }]);
  await Array.fromAsync(exec.stream({}, 's1', []).fullStream);
  await Array.fromAsync(exec.stream({}, 's2', []).fullStream);
  const profileBackup = { ...backup, profileId: 'backup-profile', providerId: 'backup-provider' };
  const ids = [], usages = [], pUsages = [];
  const pFail = new Response('{"error":{"message":"503"}}', { status: 503, headers: { 'x-request-id': 'failed-id' } });
  const bOk = new Response(frames([{ id: 'backup-id', model: 'backup',
    choices: [{ delta: { content: 'ok' }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 2, completion_tokens: 3 } }, '[DONE]']));
  await run(session(async () => n++ === 0 ? pFail : bOk, [profileBackup],
    { onRequestId: id => ids.push(id), onUsage: u => usages.push(u) }));
  const partial = new Response(frames([{ id: 'p-req', model: 'p-ret',
    choices: [{ delta: { reasoning_content: 'part' }, finish_reason: null }],
    usage: { prompt_tokens: 7, completion_tokens: 2 } }]));
  await assert.rejects(run(session(async () => pUsages.length ? done('ok') : partial, [profileBackup], {
    onUsage: u => pUsages.push(u),
    selectRequest: () => ({ model: 'primary', profileId: 'p-prof', providerId: 'p-prov', fallbacks: [profileBackup] }),
  })), /completion marker/);
  const map = createHarnessModelErrorMapper(harness);
  const byCode = map(new ModelRequestError('API key quota exhausted', { status: 429, code: 'API_KEY_QUOTA_EXHAUSTED' }));
  assert.deepEqual([r1, r2, loopReqs, ids, usages[0].model, usages[0].requestId, usages[0].profileId, usages[0].providerId,
    pUsages[0].model, pUsages[0].requestId, pUsages[0].profileId, pUsages[0].raw.prompt_tokens,
    byCode instanceof harness.NonRetriableError && !byCode.displayInfo.isRetryable,
    map(new ModelRequestError('429 API key quota exhausted', { status: 429 })) instanceof harness.NonRetriableError,
    map(new ModelRequestError('temporarily over quota; retry later.', { status: 429 })) instanceof harness.ConnectError],
  [1, 1, ['primary', 'backup', 'backup'], ['backup-id'], 'backup', 'backup-id', 'backup-profile', 'backup-provider',
    'p-ret', 'p-req', 'p-prof', 7, true, true, true]);
});

test('malformed Chat choices/tools and dropped streams fall back only before visible output', async () => {
  for (const choices of [[null], [{ delta: { tool_calls: [null] } }]]) {
    assert.deepEqual((await recover([new Response(sse('openai', [{ choices }]))], backup)).requests.map(([, m]) => m),
      ['primary', 'backup']);
  }
  const replies = [new Response(sse('openai',
    [{ choices: [{ delta: { content: 'Shown' } }] }, { choices: [null] }])), done('no')];
  await assert.rejects(run(session(async () => replies.shift())), /invalid model choice/i);
  assert.equal(replies.length, 1);

  const drop = body => resetAfter(body, new TypeError('terminated',
    { cause: Object.assign(new Error('reset'), { code: 'ECONNRESET' }) }));
  const aStart = { type: 'message_start', message: { id: 'm1', model: 'primary', usage: { input_tokens: 1, output_tokens: 0 } } };
  const aBlk = content_block => ({ type: 'content_block_start', index: 0, content_block });
  const aDlt = delta => ({ type: 'content_block_delta', index: 0, delta });
  const rStart = id => ({ type: 'response.created', response: { id, model: 'primary' } });
  const enc = s => ({ type: 'response.output_item.done', output_index: 0, item: { type: 'reasoning', id: 'rs_1',
    status: 'completed', summary: s ? [{ type: 'summary_text', text: s }] : [], encrypted_content: 'enc' } });
  const wire = {
    anthropic: sse('anthropic', [aStart, aBlk({ type: 'text', text: '' }), aDlt({ type: 'text_delta', text: 'recovered' }),
      { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 1 } }, { type: 'message_stop' }]),
    'openai-responses': sse('openai-responses', [rStart('rb'),
      { type: 'response.output_text.delta', output_index: 0, item_id: 'm', delta: 'recovered' },
      { type: 'response.completed', response: { id: 'rb', model: 'backup', status: 'completed',
        output: [{ type: 'message', id: 'm', status: 'completed', content: [{ type: 'output_text', text: 'recovered' }] }],
        usage: { input_tokens: 1, output_tokens: 1 } } }]),
  };
  const dropAfter = async (format, events) => {
    const reqs = [], fbs = [], parts = [];
    const res = createModelSession({
      ...primary, apiFormat: format, idleTimeoutMs: 1_000, onFallback: e => fbs.push(e),
      fetchImpl: async u => (reqs.push(u), reqs.length === 1 ? drop(sse(format, events)) : new Response(wire[format])),
      selectRequest: () => ({ model: 'primary', apiFormat: format, fallbacks: [{ ...backup, apiFormat: format }] }),
    }).getExecutor([{ role: 'user', content: 'hello' }]).stream({}, 't', []);
    let error;
    try { for await (const p of res.fullStream) parts.push(p); } catch (e) { error = e; }
    return { requests: reqs.length, fallbacks: fbs.length, parts, error, response: error ? undefined : await res.response };
  };
  for (const [format, events] of [
    ['anthropic', [aStart, aBlk({ type: 'redacted_thinking', data: 'enc' })]],
    ['anthropic', [aStart, aBlk({ type: 'thinking', thinking: '' }), aDlt({ type: 'thinking_delta', thinking: 'think' }),
      aDlt({ type: 'signature_delta', signature: 'sig' }), { type: 'content_block_stop', index: 0 }]],
    ['openai-responses', [rStart('r1'), enc()]],
    ['openai-responses', [rStart('r1'),
      { type: 'response.reasoning_summary_text.delta', output_index: 0, item_id: 'rs_1', summary_index: 0, delta: 'think' },
      enc('think')]],
  ]) {
    const out = await dropAfter(format, events);
    assert.deepEqual([out.error, out.requests, out.fallbacks, out.response.messages[0].content],
      [undefined, 2, 1, [{ type: 'text', text: 'recovered' }]], format);
    assert.ok(out.parts.some(p => p.type === 'redacted-reasoning' || p.type === 'reasoning-signature'), format);
  }
  const shown = await dropAfter('anthropic',
    [aStart, aBlk({ type: 'text', text: '' }), aDlt({ type: 'text_delta', text: 'partial' })]);
  assert.ok(/terminated/.test(shown.error?.message ?? '') && shown.requests === 1 && shown.fallbacks === 0);
});
