import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { errorFromResponse, readSse } from '../runtime/model-common.mjs';
import { createHarnessModelErrorMapper } from '../runtime/model-errors.mjs';
import { API_FORMATS, createModelSession } from '../runtime/model-session.mjs';
import { awaitToolCallTurn } from '../runtime/reliability/tool-order.mjs';
import { frame, frames, harness, loopback, resetAfter } from './model-fixtures.mjs';

const history = [{ role: 'user', content: 'Synthetic stream check.' }];
const tools = [{ name: 'record', parameters: { type: 'object', properties: { value: { type: 'integer' } } } }];
const slots = ['response', 'usage', 'extendedUsage', 'providerMetadata', 'invocationId'];
const choice = (delta, finish_reason = null) => ({ choices: [{ index: 0, delta, finish_reason }] });
const completed = response => ({ type: 'response.completed', response: { status: 'completed', ...response } });
const fnItem = (id, i, args = JSON.stringify({ value: i })) => (
  { type: 'function_call', id: `item_${i}`, call_id: id, name: 'record', arguments: args }
);
const rItem = (kind, i, item) => ({ type: `response.output_item.${kind}`, output_index: i, item });
function toolEvents(format, ids = ['one'], name = 'record', argsFor = i => JSON.stringify({ value: i })) {
  if (format === 'openai') {
    return ids.map((id, i) => choice({ tool_calls: [{ index: i, id, function: { name, arguments: argsFor(i) } }] }));
  }
  if (format === 'openai-responses') return ids.map((id, i) => rItem('done', i, { ...fnItem(id, i, argsFor(i)), name }));
  return [{ type: 'message_start', message: { id: 'msg', usage: { input_tokens: 2 } } }, ...ids.flatMap((id, i) => [
    { type: 'content_block_start', index: i, content_block: { type: 'tool_use', id, name, input: {} } },
    { type: 'content_block_delta', index: i, delta: { type: 'input_json_delta', partial_json: argsFor(i) } },
    { type: 'content_block_stop', index: i },
  ])];
}
function ending(format) {
  if (format === 'openai') {
    return [choice({}, 'tool_calls'), { choices: [], usage: { prompt_tokens: 2, completion_tokens: 3 } }, '[DONE]'];
  }
  if (format === 'openai-responses') return [completed({ usage: { input_tokens: 2, output_tokens: 3 } })];
  return [{ type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 3 } }, { type: 'message_stop' }];
}
const sentHistory = args => [...history,
  { role: 'assistant', id: 'r1', content: [{ type: 'tool-call', toolName: 'SendToUser', toolCallId: 'first-reply', args }] },
  { role: 'tool', id: 'first-reply',
    content: [{ type: 'tool-result', toolName: 'SendToUser', toolCallId: 'first-reply', result: 'Sent.' }],
    providerOptions: { cursor: { highLevelToolCallResult: { isError: false } } } }];
const stream = (apiFormat, baseUrl, config, signal, msgs = history, activeTools = tools) => createModelSession({
  model: 'fixture', apiFormat, baseUrl, ...config,
}).getExecutor(msgs).stream({ signal }, 'turn', activeTools);
const wireRes = (format, wire, config, signal, msgs, activeTools) => stream(
  format, 'http://127.0.0.1', { fetchImpl: async () => new Response(wire), ...config }, signal, msgs, activeTools,
);
const partsOf = (format, evs, ...rest) => Array.fromAsync(wireRes(format, frames(evs), ...rest).fullStream);
async function rejectedTurn(result, expected) {
  const emitted = [];
  let reason;
  try { for await (const part of result.fullStream) emitted.push(part.type); } catch (e) { reason = e; }
  assert.ok(reason, `Unexpected success: ${emitted.join(', ')}`);
  if (expected instanceof RegExp) assert.match(reason.message, expected); else expected(reason);
  assert.ok(!emitted.some(t => t === 'finish' || t.startsWith('tool-call')), `Leaked: ${emitted.join(', ')}`);
  for (const key of slots) await assert.rejects(result[key], e => e === reason, key);
  return emitted;
}
const rejectWire = (format, evs, pat, ...rest) => rejectedTurn(wireRes(format, frames(evs), ...rest), pat);

test('errorFromResponse bounds oversized bodies, redacts at exact limit, and handles broken bodies', async () => {
  let pulled = 0, cancelled = false;
  const chunk = new Uint8Array(8192).fill(32), body = new ReadableStream(
    { pull(c) { ++pulled <= 12 ? c.enqueue(chunk) : c.close(); }, cancel() { cancelled = true; } }, { highWaterMark: 0 },
  );
  const e1 = await errorFromResponse(new Response(body, { status: 429, headers: { 'content-length': '1', 'retry-after': '2' } }));
  const cred = 'synthetic-private-token', exact = Buffer.from(JSON.stringify({
    error: { message: `Bad. ${cred}`, param: 'effort', code: 'invalid_request_error' },
  }).padEnd(64 * 1024));
  const exactBody = new ReadableStream({
    start(c) { c.enqueue(exact.subarray(0, 31)); c.enqueue(exact.subarray(31)); c.close(); },
  });
  const e2 = await errorFromResponse(new Response(exactBody, { status: 400 }), cred);
  const cause = new Error('interrupted'), broken = new ReadableStream({ start(c) { c.error(cause); } });
  await assert.rejects(errorFromResponse(new Response(broken, { status: 502 })), e => e === cause);
  assert.deepEqual([e1.status, e1.retryAfterMs, pulled <= 9 && cancelled && !body.locked && /429.*64 KiB/.test(e1.message),
    e2.code, e2.param, e2.message, exactBody.locked, broken.locked,
    (await errorFromResponse(new Response('<html>bad', { status: 502 }))).message],
  [429, 2000, true, 'invalid_request_error', 'effort', 'Bad. [redacted]', false, false, 'Model request failed (HTTP 502)']);
});

for (const format of API_FORMATS) {
  test(`${format}: repeated delivery block, batch integrity, pause-abort, and socket reset`, async () => {
    const args = { type: 'text', content: 'Synthetic reply.' }, usage = [];
    const sendEvs = id => [...toolEvents(format, [id], 'SendToUser', () => JSON.stringify(args)), ...ending(format)];
    await rejectWire(format, sendEvs(`${format}-resend`), e => {
      assert.ok(e instanceof harness.NonRetriableError && e.cause.code === 'repeated_user_delivery');
      assert.ok(!e.displayInfo.isRetryable && /already delivered/i.test(e.message) && !e.message.includes(args.content));
    }, { mapError: createHarnessModelErrorMapper(harness), onUsage: u => usage.push(u) }, undefined, sentHistory(args), []);
    const okMsgs = [...sentHistory(args), { role: 'user', content: 'Repeat.' }], okId = `${format}-ok`;
    try {
      const ids = (await partsOf(format, sendEvs(okId), {}, undefined, okMsgs, []))
        .filter(p => p.type === 'tool-call').map(p => p.toolCallId);
      assert.deepEqual([usage.length, ids], [1, [okId]]);
    } finally { (await awaitToolCallTurn(okId))(); }
    const cut = format === 'openai' ? ending(format).slice(1, -1) : ending(format).slice(0, -1);
    await rejectWire(format, [...toolEvents(format), ...cut], /completion marker/i);
    await rejectWire(format, [...toolEvents(format, ['same', 'same']), ...ending(format)], /duplicate.*tool/i);
    const okWire = frames([...toolEvents(format, ['first', 'second']), ...ending(format)]);
    const valid = wireRes(format, okWire), parts = await Array.fromAsync(valid.fullStream);
    assert.deepEqual([parts.filter(p => p.type === 'tool-call').map(p => [p.toolCallId, p.args]),
      parts.at(-1).finishReason, (await valid.usage).totalTokens],
    [[['first', { value: 0 }], ['second', { value: 1 }]], 'tool-calls', 5]);
    const ac = new AbortController(), reason = new Error('caller canceled'), paused = wireRes(format, okWire, {}, ac.signal);
    assert.equal((await paused.fullStream.next()).value.type, 'tool-call-streaming-start');
    ac.abort(reason);
    await assert.rejects(paused.fullStream.next(), e => e === reason);
    for (const key of slots) await assert.rejects(paused[key], e => e === reason, key);
    const text = format === 'openai' ? choice({ content: 'visible' }) : format === 'openai-responses'
      ? { type: 'response.output_text.delta', output_index: 1, delta: 'visible' }
      : { type: 'content_block_start', index: 1, content_block: { type: 'text', text: 'visible' } };
    const drop = stream(format, 'http://127.0.0.1', {
      fetchImpl: async () => resetAfter(frames([...toolEvents(format), text]), new Error('ECONNRESET')),
    });
    assert.equal((await drop.fullStream.next()).value.textDelta, 'visible');
    await rejectedTurn(drop, /ECONNRESET/);
  });
}

test('format stream regressions: Messages, Chat, and Responses malformed/edge cases', async () => {
  // Messages: malformed non-string text rejected before emit, missing stop reason, initial tool input.
  const emitted = await rejectWire('anthropic', [
    { type: 'content_block_start', index: 0, content_block: { type: 'text' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: { invalid: true } } },
  ], /invalid model content string/i);
  await rejectWire('anthropic', [...toolEvents('anthropic'), ending('anthropic').at(-1)],
    /finish reason|stop reason|completion marker/i);
  const initTool = await partsOf('anthropic', [{ type: 'message_start', message: { id: 'msg' } },
    { type: 'content_block_start', index: 0,
      content_block: { type: 'tool_use', id: 'one', name: 'record', input: { value: 7 } } },
    { type: 'content_block_stop', index: 0 }, ...ending('anthropic')]);
  assert.deepEqual([emitted.includes('text-delta'), initTool.filter(p => p.type === 'tool-call').map(p => p.args)],
    [false, [{ value: 7 }]]);
  // Chat: lenient markers, in-stream error + Retry-After, corrupt UTF-8.
  const usage = { choices: [], usage: { prompt_tokens: 2, completion_tokens: 3 } };
  for (const evs of [[...toolEvents('openai'), usage, '[DONE]'], [...toolEvents('openai'), choice({}, 'tool_calls'), usage]]) {
    assert.deepEqual((await partsOf('openai', evs)).filter(p => p.type === 'tool-call').map(p => [p.toolCallId, p.args]),
      [['one', { value: 0 }]]);
  }
  await rejectedTurn(stream('openai', 'http://127.0.0.1', { fetchImpl: async () => new Response(
    frames([...toolEvents('openai'), { error: { message: 'Throttle', status: 429, code: 'rate_limit_exceeded' } }]),
    { headers: { 'retry-after': '2' } },
  ) }), e => assert.deepEqual([e.message, e.code, e.status, e.retryAfterMs], ['Throttle', 'rate_limit_exceeded', 429, 2000]));
  const badUtf8 = Buffer.from(frames([choice({
    tool_calls: [{ index: 0, id: 'one', function: { name: 'record', arguments: '{"value":"MARK"}' } }],
  }), ...ending('openai')]));
  badUtf8[badUtf8.indexOf('MARK')] = 0xff;
  await rejectedTurn(wireRes('openai', badUtf8), /UTF-8|utf-8/);
  // Chat & Responses: failed terminal states and missing required vs optional tool arguments.
  for (const [fmt, term, code] of [
    ['openai', choice({}, 'length'), 'length'], ['openai', choice({}, 'content_filter'), 'content_filter'],
    ['openai-responses', completed({ status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' } }), 'length'],
  ]) await rejectWire(fmt, [...toolEvents(fmt), term], e => assert.equal(e.code, code, fmt));
  const reqTool = [{
    name: 'record', parameters: { type: 'object', properties: { value: { type: 'integer' } }, required: ['value'] },
  }];
  for (const [fmt, item] of [
    ['openai', choice({ tool_calls: [{ index: 0, id: 'm', function: { name: 'record' } }] })],
    ['openai-responses', rItem('done', 0, fnItem('m', 0, ''))],
  ]) {
    await rejectWire(fmt, [item, ...ending(fmt)], /tool arguments/i, {}, undefined, history, reqTool);
    assert.deepEqual((await partsOf(fmt, [item, ...ending(fmt)])).filter(p => p.type === 'tool-call').map(p => p.args), [{}]);
  }
  // Responses: snapshot reconciliation, arg completion, missing/conflicting items, numeric IDs, malformed text/reasoning/sig.
  const msg = { type: 'message', id: 'msg', content: [{ type: 'output_text', text: 'partial reply' }] };
  const first = fnItem('first', 1), rParts = await partsOf('openai-responses', [
    rItem('added', 0, { type: 'message', id: 'msg' }), { type: 'response.output_text.delta', output_index: 0, delta: 'partial' },
    rItem('added', 1, { ...first, arguments: '' }),
    { type: 'response.function_call_arguments.delta', output_index: 1, delta: '{' },
    { type: 'response.function_call_arguments.done', output_index: 1, arguments: first.arguments },
    completed({ output: [msg, first, fnItem('second', 2)] }),
  ]);
  assert.deepEqual([rParts.filter(p => p.type === 'text-delta').map(p => p.textDelta).join(''),
    rParts.filter(p => p.type === 'tool-call').map(p => [p.toolCallId, p.args])],
  ['partial reply', [['first', { value: 1 }], ['second', { value: 2 }]]]);
  const rs = encrypted_content => rItem('done', 1, { type: 'reasoning', id: 'rs', encrypted_content });
  const rT = toolEvents('openai-responses'), rE = ending('openai-responses');
  const numConflict = [1, 2].map(item_id => ({ type: 'response.output_text.delta', output_index: 0, item_id, delta: 'x' }));
  for (const [events, pat] of [
    [[...rT, completed({ output: [] })], /snapshot|output item/i],
    [[...rT, completed({ output: [fnItem('different', 0)] })], /conflict/i], [[...numConflict, completed({})], /conflict/i],
    [[...rT, { type: 'response.output_text.delta', output_index: 0, delta: {} }, ...rE], /invalid model|conflict/i],
    [[...rT, { type: 'response.reasoning_summary_text.delta', output_index: 0, delta: [] }, ...rE], /invalid model|conflict/i],
    [[...rT, rs('signature'), rs({}), ...rE], /invalid model|conflict/i],
    [[...rT, rItem('added', 1, { type: 'message', id: {} }), ...rE], /invalid model|conflict/i],
    [[completed({ output: [{ type: 'reasoning', id: 'r1', summary: 'bad' }, fnItem('blocked', 1)] })], /invalid model/i],
    [[completed({ output: [{ type: 'reasoning', id: 'r2', content: 'bad' }, fnItem('blocked', 1)] })], /invalid model/i],
    [[completed({ output: [{ type: 'message', id: 'm1', content: 'bad' }, fnItem('blocked', 1)] })], /invalid model/i],
  ]) await rejectWire('openai-responses', events, pat);
});

test('HTTP 400 fallback scoping, transport timeouts/cancellation, backpressure, and SSE framing', async t => {
  const bodies = [];
  let model = 'first';
  const session = createModelSession({
    baseUrl: 'http://127.0.0.1', model, selectRequest: () => ({ model }),
    fetchImpl: async (_u, o) => (bodies.push(JSON.parse(o.body)), bodies.length === 1
      ? Response.json({ error: { param: 'stream_options', message: 'Unsupported' } }, { status: 400 })
      : new Response(frames([...toolEvents('openai'), ...ending('openai')]))),
  });
  for (model of ['first', 'other', 'first']) {
    await Array.fromAsync(session.getExecutor(history).stream({}, 't', tools).fullStream);
  }
  assert.deepEqual(bodies.map(b => [b.model, !!b.stream_options]),
    [['first', true], ['first', false], ['other', true], ['first', false]]);
  for (const phase of ['headers', 'SSE read', 'HTTP error body']) {
    const closed = Promise.withResolvers(), ac = new AbortController();
    const { baseUrl, requests } = await loopback(t, res => {
      res.on('close', closed.resolve);
      if (phase === 'headers') return;
      res.writeHead(phase === 'SSE read' ? 200 : 400); res.write(phase === 'SSE read' ? 'data: ' : '{');
    });
    await rejectedTurn(stream('openai', baseUrl, { idleTimeoutMs: 80 }, ac.signal),
      e => assert.equal(e.name, 'TimeoutError', phase));
    await closed.promise;
    assert.deepEqual([requests.length, getEventListeners(ac.signal, 'abort').length], [1, 0]);
  }
  const sent = Promise.withResolvers(), closed = Promise.withResolvers(), ac1 = new AbortController();
  const s1 = await loopback(t, res => { res.on('close', closed.resolve); res.write(': waiting\n\n'); sent.resolve(); });
  const r1 = stream('openai', s1.baseUrl, {}, ac1.signal), pend = assert.rejects(r1.fullStream.next(), { name: 'AbortError' });
  await sent.promise; await r1.fullStream.return(); await pend; await closed.promise;
  for (const key of slots) await assert.rejects(r1[key], { name: 'AbortError' });
  const bpWire = [frame(choice({ content: 'one' })), frame(choice({ content: 'two' }, 'stop')), frame('[DONE]')];
  let pulls = 0, cancels = 0;
  const bpBody = new ReadableStream(
    { pull(c) { c.enqueue(Buffer.from(bpWire[pulls++])); }, cancel() { cancels++; } }, { highWaterMark: 0 },
  );
  const bp = stream('openai', 'http://127.0.0.1', { fetchImpl: () => new Response(bpBody), idleTimeoutMs: 50 });
  t.after(() => bp.fullStream.return());
  const firstDelta = (await bp.fullStream.next()).value.textDelta;
  await delay(90);
  const pausedPulls = pulls, rest = await Array.fromAsync(bp.fullStream);
  const big = new Response('data: 1234567890\n'.repeat(3) + '\n').body;
  await assert.rejects(Array.fromAsync(readSse(big, { maxEventChars: 32 })), /SSE event.*limit/i);
  const utf8 = Buffer.from(': ping\r\nevent: f\r\ndata: {\r\ndata: "word": "\u6d41"}\r\n\r\ndata: trailing');
  const split = new ReadableStream({ start(c) { for (const b of utf8) c.enqueue(Uint8Array.of(b)); c.close(); } });
  assert.deepEqual([getEventListeners(ac1.signal, 'abort').length, firstDelta, pausedPulls, rest[0].textDelta,
    rest.at(-1).type, cancels, bpBody.locked, big.locked,
    (await Array.fromAsync(readSse(new Response('data: abc\r\r'.repeat(50)).body, { maxEventChars: 32 }))).length,
    await Array.fromAsync(readSse(split)), await Array.fromAsync(readSse(new Response('data: {"a":1}data: [DONE]').body))],
  [0, 'one', 1, 'two', 'finish', 1, false, false, 50, ['{\n"word": "\u6d41"}'], ['{"a":1}', '[DONE]']]);
});
