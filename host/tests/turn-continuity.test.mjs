import assert from 'node:assert/strict';
import { cp, readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { tempDir } from './fixtures.mjs';
import { frame, harness as modelHarness, loopback } from './model-fixtures.mjs';
import {
  BACKGROUND_TASK_RESULT_PREFIXES, CLOSING_SEND_NUDGE_PROMPT, MAX_CLOSING_SEND_NUDGES,
  MAX_EMPTY_RESPONSE_RETRIES_PER_TURN, MAX_OUTPUT_TOKEN_RETRIES_PER_STEP, MAX_VISIBILITY_REMINDERS_PER_TURN,
  createSendToUserVisibilityReminder, detectSilentToolCallEnding, hasTrailingNonDeliveryToolResult,
  hasVisibilityReminderSinceLastWork, isBackgroundTaskDispatch, isClosingSendNudgePrompt,
  withBufferedToolStreamProgress, withSummaryStreamProgress, wrapActionHandler, wrapAnysphereAgent,
  wrapCreateTurnAgentComposition, wrapCreateTurnSettle, wrapTurnRuntime,
} from '../runtime/turn-continuity.mjs';
import { createHarnessModelErrorMapper } from '../runtime/model-errors.mjs';
import { API_FORMATS, ModelRequestError, createModelSession } from '../runtime/model-session.mjs';
import { awaitToolCallTurn } from '../runtime/reliability/tool-order.mjs';
import { loadRecoveredHostCore } from '../runtime/recovered-host-core.mjs';

const toolCall = (toolName, toolCallId) => ({
  type: 'tool-call', toolName, toolCallId, args: toolName === 'Task' ? { run_in_background: true } : {},
});
const toolResult = (toolName, toolCallId, { isError = false, omitResult = false, result, experimental_content } = {}) => ({
  role: 'tool',
  content: [{
    type: 'tool-result', toolName, toolCallId,
    ...(omitResult ? {} : { result: result ?? (isError ? 'err' : 'ok') }),
    ...(experimental_content ? { experimental_content } : {}),
    ...(isError ? { isError: true } : {}),
  }],
  providerOptions: { cursor: { highLevelToolCallResult: { isError } } },
});
const user = content => ({ role: 'user', content });
const assistant = (...content) => ({ role: 'assistant', content });
const send = (id = 's1', opts) => toolResult('SendToUser', id, opts);
const failedSend = (id = 's1') => send(id, { isError: true });
const shell = () => toolResult('BoxShell', 'sh-1');
const update = (id = 'st-1') => toolResult('update_state', id);
const mcp = (id = 'm1') => toolResult('CallMcpTool', id);
const continuePrompt = '<system_reminder>Please continue. Respond to the user or make tool calls.</system_reminder>';
const silenceReminder = '<system_reminder>\nYou have made several tool calls without a SendToUser, ' +
  'so the user is currently watching silence.\n</system_reminder>';
const toolStep = step => {
  const res = Array.isArray(step) ? step : [step];
  return [assistant(...res.map(({ content: [p] }) => toolCall(p.toolName, p.toolCallId))), ...res];
};
const history = (prompt, ...steps) => [user(prompt), ...steps.flatMap(toolStep)];
const BG_NOTICE = 'Subagent is running in the background. When you end your turn, you will be automatically sent ' +
  'the subagent\'s final response upon its completion.\n\nAgent ID: agent-1';
const taskRes = (id, text, { isError = false, spotlight = false, omitResult = false } = {}) => {
  const parts = spotlight ? ['<cursor_untrusted_data_1337 source="Task">', text, '</cursor_untrusted_data_1337>'] : [text];
  return toolResult('Task', id, {
    isError, omitResult, result: parts.join('\n'), experimental_content: parts.map(t => ({ type: 'text', text: t })),
  });
};
const bgTask = (id = 't1') => taskRes(id, BG_NOTICE);

test('silent ending detection, bookkeeping/background-Task exclusions, and visibility reminder caps', () => {
  const multi = history('Issue.', send(), toolResult('GetMcpTools', 'm1'), send('s2'), mcp('m2'), mcp('m3'));
  const early = { ...user(continuePrompt), providerOptions: { cursor: { sandEarlyResultReminder: true } } };
  for (const messages of [
    multi, [...multi, assistant({ type: 'reasoning', text: 'Done.' })], [...multi, assistant({ type: 'text', text: 'Done.' })],
    history('Fix.', toolResult('BoxRead', 'r1'), send(), shell()), history('Run.', [send(), mcp()]),
    history('Work.', send(), shell(), failedSend('s2')), [...multi, early, { role: 'assistant', content: '' }],
    history('Logs.', send(), toolResult('Shell', 'sh-1'), update()),
    history('Report.', send(), taskRes('t1', 'This is the output of the subagent:\n\nDone.', { spotlight: true })),
    history('Report.', send(), taskRes('t1', 'dispatched')),
    history('Report.', send(), taskRes('t1', BG_NOTICE, { isError: true })),
    history('Report.', send(), taskRes('t1', 'Sub-agent is currently running. Send follow-up when completed.')),
    history('Report.', send(), [bgTask(), shell()]),
  ]) assert.equal(detectSilentToolCallEnding(messages), true);

  for (const name of ['update_state', 'TodoWrite', 'todo_write', 'SetStatus']) {
    assert.equal(detectSilentToolCallEnding(history('Finish.', send(), toolResult(name, 'b1'))), false, name);
    assert.equal(detectSilentToolCallEnding(history('Finish.', [send(), toolResult(name, 'b2')])), false, name);
  }
  for (const messages of [
    [...history('Create.', mcp(), send()), assistant({ type: 'text', text: 'Done.' })],
    history('Report.', send(), bgTask()), history('Report.', [send(), bgTask()]),
    history('Report.', send(), taskRes('t1', 'The user manually backgrounded the subagent. It is still running.')),
    history('Report.', send(), taskRes('t1', BG_NOTICE, { spotlight: true })),
  ]) assert.equal(detectSilentToolCallEnding(messages), false);

  const zero = history('Check.', shell());
  assert.deepEqual([detectSilentToolCallEnding(zero), detectSilentToolCallEnding(zero, { requirePriorDelivery: false })],
    [false, true]);
  assert.equal(detectSilentToolCallEnding(history(CLOSING_SEND_NUDGE_PROMPT, bgTask('t2')),
    { requirePriorDelivery: false }), false);

  for (const [messages, expected] of [
    [history('Go.', mcp()), true], [history('Remember.', send(), update()), false],
    [[...history('Go.', shell()), user(silenceReminder)], true],
    [history('Go.', mcp(), send()), false], [history('Go.', failedSend()), true],
    [history('Go.', send(), taskRes('t1', BG_NOTICE, { omitResult: true })), false],
    [history('Go.', send(), taskRes('t1', BG_NOTICE, { spotlight: true, omitResult: true })), false],
    [[user('Go.'), assistant(toolCall('BoxShell', 'sh-1')), toolResult('BoxShell', 'sh-1', { result: BG_NOTICE })], true],
  ]) assert.equal(hasTrailingNonDeliveryToolResult(messages), expected);

  const reminder = createSendToUserVisibilityReminder(() => ({
    providerOptions: { cursor: { projectSendMessageReminder: true } },
  }));
  const pending = [user('Go.'), reminder], worked = [...pending, ...toolStep(mcp('m2'))];
  assert.match(reminder.content, /SendToUser/);
  assert.deepEqual([
    hasVisibilityReminderSinceLastWork(pending), hasVisibilityReminderSinceLastWork(worked),
    hasVisibilityReminderSinceLastWork([...pending, ...toolStep(update('st-2'))]),
    hasVisibilityReminderSinceLastWork([...pending, ...toolStep(bgTask('t3'))]),
    hasVisibilityReminderSinceLastWork([...worked, reminder, ...toolStep(mcp('m3'))]),
    MAX_VISIBILITY_REMINDERS_PER_TURN,
  ], [true, false, true, true, true, 2]);
});

test('wrapActionHandler bounds unwrapping, delivery-owed gating, empty/length retries, and restores on throw', async () => {
  const seen = [], unwrapCalls = [];
  let failStep = false;
  class Turn {
    constructor(hasSend, extra = {}) { this._hasSend = hasSend; Object.assign(this, extra); }
    hasSendMessageCall() { return this._hasSend; }
  }
  class FakeActionHandler {
    async runStep(_c, turn, _e, debug) {
      seen.push({ owed: this.config?.featureFlags?.sandSendMessageDeliveryOwed, hasSend: turn.hasSendMessageCall(), debug });
      if (failStep) throw new Error('step failed');
      if (turn.throwOutputLimit) {
        throw Object.assign(new Error('Model response stopped with max_tokens'), {
          name: 'OutputTokensLimitExceededError',
          cause: new ModelRequestError('Model response stopped with max_tokens', { code: 'length' }),
        });
      }
      return { ok: true };
    }
    async runModelOnlyStep(_c, turn) {
      seen.push({ hasSend: turn.hasSendMessageCall() });
      throw new Error('EmptyResponseRetryError');
    }
    async runWithMaxTokensRetry(ctx, _e, fn, budget) {
      for (let i = 0; i < 5; i++) {
        try { return await fn(ctx, { outputTokenLimitRetryCount: i, emptyResponseRetryTurnBudget: budget }); }
        catch (err) { if (err?.name === 'OutputTokensLimitExceededError') continue; throw err; }
      }
      throw Object.assign(new Error('exceeded max retries'), { name: 'StepRetriesExhaustedError' });
    }
  }
  wrapActionHandler(FakeActionHandler, {
    fromRedactedCoreMessages: msgs => (unwrapCalls.push(msgs.length), msgs),
    PrivacyCapability: { UNSAFE_ALWAYS_ALLOWED: 'unsafe' }, NonRetriableError: modelHarness.NonRetriableError,
  });
  const makeHandler = (flags = { enableEmptyResponseRetry: true, sandSendMessageDeliveryOwed: false }) =>
    Object.assign(new FakeActionHandler(), { config: { featureFlags: flags } });
  const exec = messages => ({ getMessages: () => messages });
  const replied = history('How are you?', send()), handler = makeHandler(), flags = handler.config.featureFlags;

  let read = false;
  await handler.runStep({}, new Turn(false), { getMessages: () => ((read = true), replied) });
  assert.deepEqual([read, unwrapCalls], [false, []]);
  const sendTurn = new Turn(true);
  await handler.runStep({}, sendTurn, exec(history('old', toolResult('BoxShell', 'sh-0'), send(), mcp())));
  assert.deepEqual([seen.at(-1).hasSend, unwrapCalls, sendTurn.hasSendMessageCall(),
    Object.hasOwn(sendTurn, 'hasSendMessageCall')], [false, [1], true, false]);
  await assert.rejects(() => handler.runModelOnlyStep({}, sendTurn, exec([user('Go.'), shell()])), /EmptyResponseRetryError/);
  assert.deepEqual([seen.at(-1).hasSend, sendTurn.hasSendMessageCall()], [false, true]);

  for (const [messages, owed, hasSend] of [
    [replied, true, true], [history('Hi', send(), [update(), bgTask()]), true, true],
    [history('Hi', send(), shell()), false, false], [history('Hi', failedSend()), false, false],
    [[...replied, ...history('Weather?', update('st-2'))], false, true],
  ]) {
    await handler.runStep({}, new Turn(true), exec(messages));
    assert.deepEqual([seen.at(-1).owed, seen.at(-1).hasSend], [owed, hasSend]);
  }
  failStep = true;
  await assert.rejects(() => handler.runStep({}, new Turn(true), exec(replied)), /step failed/);
  assert.deepEqual([handler.config.featureFlags === flags, flags.sandSendMessageDeliveryOwed], [true, false]);
  failStep = false;

  assert.deepEqual([MAX_EMPTY_RESPONSE_RETRIES_PER_TURN, MAX_OUTPUT_TOKEN_RETRIES_PER_STEP], [2, 1]);
  await handler.runWithMaxTokensRetry({}, exec([]), (_c, debug) => (seen.push({ debug }), { ok: true }),
    { retriesUsed: MAX_EMPTY_RESPONSE_RETRIES_PER_TURN });
  assert.equal(seen.at(-1).debug.didRetryAfterEmptyResponse, true);
  let truncCalls = 0;
  await assert.rejects(
    () => handler.runWithMaxTokensRetry({}, exec([]), (ctx, debug) => {
      truncCalls += 1;
      return handler.runStep(ctx, new Turn(false, { throwOutputLimit: true }), exec([]), debug);
    }, { retriesUsed: 0 }),
    err => err instanceof modelHarness.NonRetriableError && err.displayInfo.isRetryable === false &&
      err.cause?.code === 'length' && err.name !== 'StepRetriesExhaustedError' && /max_tokens/.test(err.message),
  );
  assert.equal(truncCalls, MAX_OUTPUT_TOKEN_RETRIES_PER_STEP + 1);
});

const libCtx = () => ({ canceled: false, signal: new AbortController().signal });
function fakeWatchdog() {
  let produced = false;
  return {
    resets: 0, resetDeadline() { this.resets += 1; },
    getStreamOutputProduced: () => produced, setStreamOutputProduced(v) { produced = v; },
  };
}
function fakeSummarySession(parts, { gapMs = 0 } = {}) {
  const exec = () => ({
    stream: ctx => ({
      fullStream: (async function* () {
        for (const p of parts) { if (gapMs) await delay(gapMs); ctx?.signal?.throwIfAborted?.(); yield p; }
      })(),
    }),
  });
  return { getExecutor: exec, getExecutorWithoutResolvedModelTracking: exec };
}

test('wrapCreateTurnAgentComposition + withSummaryStreamProgress scope retries and re-arm summary watchdogs', async () => {
  class FakeAgent { constructor(config) { this.config = config; } }
  const ScopedAgent = wrapAnysphereAgent(FakeAgent);
  assert.equal(new ScopedAgent({ featureFlags: {} }).config.featureFlags.enableEmptyResponseRetry, undefined);
  let received;
  const createComp = wrapCreateTurnAgentComposition(() => ({
    buildAgentForRun(sessions, _box, scope) {
      received = sessions;
      return new ScopedAgent({ featureFlags: scope?.explicit !== undefined ? { enableEmptyResponseRetry: scope.explicit } : {} });
    },
  }));
  let source = 'voice-call';
  const normal = { isSilenceAllowed: false, isGroupMemberTurn: false };
  for (const [host, scope, expected] of [
    [{ isSubagentRunner: false }, normal, true], [{ isSubagentRunner: true }, normal, false],
    [{ isSubagentRunner: false }, { ...normal, isSilenceAllowed: true }, false],
    [{ isSubagentRunner: false }, { ...normal, isGroupMemberTurn: true }, false],
    [{ isSubagentRunner: false }, { explicit: false }, false],
    [{ isSubagentRunner: false, activeTurnRequestSource: () => source }, normal, false],
  ]) {
    assert.equal(createComp(host).buildAgentForRun({}, {}, scope).config.featureFlags.enableEmptyResponseRetry, expected);
  }
  source = 'turn';
  const voiceComp = createComp({ isSubagentRunner: false, activeTurnRequestSource: () => source });
  assert.equal(voiceComp.buildAgentForRun({}, {}, normal).config.featureFlags.enableEmptyResponseRetry, true);

  const parts = [
    { type: 'reasoning', textDelta: 'thinking' }, { type: 'text-delta', textDelta: '' },
    { type: 'text-delta', textDelta: 'summary ' }, { type: 'reasoning-signature', signature: 'sig' },
    { type: 'tool-call-delta', toolCallId: 'x', toolName: 'y', argsTextDelta: '{' },
    { type: 'text-delta', textDelta: 'text' }, { type: 'finish', finishReason: 'stop' },
  ];
  const wd = fakeWatchdog(), summarization = fakeSummarySession(parts), agent = { getModelId: () => 'main' };
  voiceComp.buildAgentForRun({ agent, summarization }, {}, { streamWatchdog: wd });
  assert.ok(received.agent === agent && received.summarization !== summarization);
  await Array.fromAsync(received.summarization.getExecutor([]).stream(libCtx()).fullStream);
  assert.equal(wd.resets, 1);

  const wd2 = fakeWatchdog(), tapped = withSummaryStreamProgress(summarization, wd2, { intervalMs: 0 });
  assert.deepEqual(await Array.fromAsync(tapped.getExecutor([]).stream(libCtx()).fullStream), parts);
  wd2.setStreamOutputProduced(true);
  await Array.fromAsync(tapped.getExecutor([]).stream(libCtx()).fullStream);
  wd2.setStreamOutputProduced(false);
  await Array.fromAsync(tapped.getExecutor([]).stream({ signal: { aborted: true } }).fullStream);
  assert.equal(wd2.resets, 3);
  const failStream = (async function* () { yield { type: 'text-delta', textDelta: 'a' }; throw new Error('upstream broke'); })();
  const failing = withSummaryStreamProgress({ getExecutor: () => ({ stream: () => ({ fullStream: failStream }) }) },
    wd2, { intervalMs: 0 });
  await assert.rejects(Array.fromAsync(failing.getExecutor([]).stream(libCtx()).fullStream), /upstream broke/);
});

const toolCallHistory = [user('Send a tool reply.')];
const sendToUserTools = [{
  name: 'SendToUser',
  parameters: {
    type: 'object', properties: { type: { type: 'string' }, content: { type: 'string' } }, required: ['type', 'content'],
  },
}];
const chatChunk = (delta, finish = null, id = 'c1') => ({
  id, model: 'fixture', choices: [{ index: 0, delta, finish_reason: finish }],
});
const chatTool = (index, args, { id, name } = {}) => chatChunk({
  tool_calls: [{ index, ...(id !== undefined ? { id } : {}),
    function: { ...(name !== undefined ? { name } : {}), arguments: args } }],
});
const chatSeq = (...evs) => [...evs, chatChunk({}, 'tool_calls'), '[DONE]'];
const respCreated = (id = 'r1') => ({ type: 'response.created', response: { id, model: 'fixture', status: 'in_progress' } });
const respAdded = (output_index, id, item) => ({
  type: 'response.output_item.added', output_index, item: { type: 'function_call', id, ...item },
});
const respDelta = (output_index, item_id, delta) => ({
  type: 'response.function_call_arguments.delta', output_index, item_id, delta,
});
const respDone = (id = 'r1') => ({
  type: 'response.completed',
  response: { id, model: 'fixture', status: 'completed', usage: { input_tokens: 10, output_tokens: 20 } },
});
const anthStart = (id = 'm1') => ({ type: 'message_start', message: { id, model: 'fixture', usage: { input_tokens: 10 } } });
const anthBlock = (index, content_block) => ({ type: 'content_block_start', index, content_block });
const anthTool = (index, id, input = {}) => anthBlock(index, { type: 'tool_use', id, name: 'SendToUser', input });
const anthDelta = (index, partial_json) => ({
  type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json },
});
const anthSeq = (...evs) => [
  anthStart(), ...evs, { type: 'content_block_stop', index: 0 },
  { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 20 } }, { type: 'message_stop' },
];
const hbFrame = (format, step) => (format === 'openai-responses'
  ? { type: step % 2 ? 'response.in_progress' : 'response.queued', response: { id: 'hb', status: 'in_progress' } }
  : format === 'openai'
    ? { id: 'hb', model: 'fixture', choices: step % 2 ? [] : [{ index: 0, delta: {}, finish_reason: null }] }
    : { type: 'ping' });

const spreadMiddleware = session => {
  const wrap = exec => ({ ...exec, stream: (...a) => ({ ...exec.stream(...a) }) });
  return {
    getModelId: () => session.getModelId(),
    getExecutor: (...a) => wrap(session.getExecutor(...a)),
    getExecutorWithoutResolvedModelTracking: (...a) => wrap(session.getExecutorWithoutResolvedModelTracking(...a)),
  };
};
function createDeadlineWatchdog(deadlineMs) {
  const controller = new AbortController();
  let produced = false, timer;
  const arm = () => {
    clearTimeout(timer);
    timer = setTimeout(() => controller.abort(Object.assign(new Error('stalled'), { name: 'FirstTokenStallError' })), deadlineMs);
  };
  arm();
  return {
    resets: 0, signal: controller.signal, resetDeadline() { this.resets += 1; arm(); },
    getStreamOutputProduced: () => produced, setStreamOutputProduced(v) { produced = v; if (v) clearTimeout(timer); },
    stop() { clearTimeout(timer); },
  };
}
function usageAgent(sessionOrOpts, watchdog) {
  let received;
  const base = sessionOrOpts.getExecutor ? sessionOrOpts : createModelSession({ model: 'fixture', ...sessionOrOpts });
  const comp = wrapCreateTurnAgentComposition(() => ({ buildAgentForRun(s) { received = s; return { config: {} }; } }));
  comp({ isSubagentRunner: false }).buildAgentForRun({ agent: spreadMiddleware(base) }, {}, { streamWatchdog: watchdog });
  return received.agent;
}
async function writeChunkedToolStream(res, format, { id, chunks, initialDelayMs = 0, chunkGapMs = 0, finish = true }) {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  const write = payload => !res.writableEnded && !res.destroyed && (res.write(payload), true);
  const emitChunks = async makeEv => {
    for (let i = 0; i < chunks.length; i++) {
      if (!write(frame(makeEv(chunks[i], i)))) return false;
      if (chunkGapMs) await delay(chunkGapMs);
    }
    if (finish === 'destroy') { res.socket.destroy(); return false; }
    if (!finish) { res.end(); return false; }
    return true;
  };
  if (format === 'openai-responses') {
    write(frame(respCreated(`resp_${id}`)));
    if (initialDelayMs) await delay(initialDelayMs);
    if (!write(frame(respAdded(0, `fc_${id}`, { call_id: id, name: 'SendToUser', arguments: '' })))) return;
    if (!await emitChunks(d => respDelta(0, `fc_${id}`, d))) return;
    write(frame({ type: 'response.output_item.done', output_index: 0, item: {
      type: 'function_call', id: `fc_${id}`, call_id: id, name: 'SendToUser', arguments: chunks.join(''), status: 'completed',
    } }));
    write(frame(respDone(`resp_${id}`)));
  } else if (format === 'openai') {
    if (initialDelayMs) await delay(initialDelayMs);
    if (!await emitChunks((d, i) => chatTool(0, d, i === 0 ? { id, name: 'SendToUser' } : {}))) return;
    write(frame(chatChunk({}, 'tool_calls', `chat_${id}`)));
    write(frame('[DONE]'));
  } else {
    write(frame(anthStart(`msg_${id}`)));
    if (initialDelayMs) await delay(initialDelayMs);
    if (!write(frame(anthTool(0, id)))) return;
    if (!await emitChunks(d => anthDelta(0, d))) return;
    for (const ev of anthSeq().slice(1)) write(frame(ev));
  }
  res.end();
}
const streamTools = (exec, turn, ctx = libCtx()) => exec.stream(ctx, turn, sendToUserTools);
const chunkedLoop = (t, format, opts) => loopback(t, (res, n) =>
  writeChunkedToolStream(res, format, typeof opts === 'function' ? opts(n) : opts));

async function collectCalls(result, callId) {
  try {
    const calls = (await Array.fromAsync(result.fullStream)).filter(p => p.type === 'tool-call');
    if (!callId) for (const call of calls) (await awaitToolCallTurn(call.toolCallId))();
    return calls;
  } finally { if (callId) (await awaitToolCallTurn(callId))(); }
}
async function assertNoOutput(result, error, label) {
  const leaked = [];
  await assert.rejects(async () => { for await (const p of result.fullStream) leaked.push(p.type); }, error, label);
  assert.deepEqual(leaked, [], label);
}
async function assertStall(t, format, handler, label, deadlineMs, resets) {
  const { baseUrl } = await loopback(t, handler);
  const wd = createDeadlineWatchdog(deadlineMs);
  try {
    const exec = usageAgent({ apiFormat: format, baseUrl }, wd).getExecutor(toolCallHistory);
    await assertNoOutput(streamTools(exec, label, { canceled: false, signal: wd.signal }),
      { name: 'FirstTokenStallError' }, label);
    assert.equal(wd.resets, resets, label);
  } finally { wd.stop(); }
}
async function frameStream(t, apiFormat, turn, evs) {
  const { baseUrl } = await loopback(t, res => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    for (const ev of evs) res.write(frame(ev));
    res.end();
  });
  const wd = fakeWatchdog(), base = createModelSession({ model: 'fixture', apiFormat, baseUrl });
  const tapped = withBufferedToolStreamProgress(base, wd, { intervalMs: 0 });
  return { watchdog: wd, result: streamTools(tapped.getExecutor(toolCallHistory), turn) };
}

for (const format of API_FORMATS) {
  test(`${format}: buffered tool streaming keeps watchdog alive, rejects stalls/EOF, and falls back on reset`, async t => {
    const args = { type: 'text', content: 'Streamed tool reply kept alive without premature handoff.' };
    const raw = JSON.stringify(args), callId = `alive-${format}`;
    let finishedWriting = false;
    const { baseUrl } = await loopback(t, async res => {
      const chunks = [raw.slice(0, 18), raw.slice(18, 38), raw.slice(38, 58), raw.slice(58)];
      await writeChunkedToolStream(res, format, { id: callId, chunks, initialDelayMs: 90, chunkGapMs: 45 });
      finishedWriting = true;
    });
    const wd = createDeadlineWatchdog(220);
    t.after(() => wd.stop());
    const result = streamTools(usageAgent({ apiFormat: format, baseUrl }, wd).getExecutor(toolCallHistory),
      'alive', { canceled: false, signal: wd.signal });
    const calls = [];
    let toolBeforeTerminal = false;
    try {
      for await (const p of result.fullStream) {
        if (p.type.startsWith('tool-call') && !finishedWriting) toolBeforeTerminal = true;
        if (p.type === 'tool-call') calls.push([p.toolCallId, p.toolName, p.args]);
      }
    } finally { (await awaitToolCallTurn(callId))(); }
    assert.deepEqual([toolBeforeTerminal, calls, wd.resets >= 1, wd.getStreamOutputProduced()],
      [false, [[callId, 'SendToUser', args]], true, false]);

    for (const [label, deadlineMs, resets, handler] of [
      ['heartbeats', 150, 0, async res => {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        for (let step = 0; step < 7 && !res.writableEnded && !res.destroyed; step++) {
          res.write(': keep-alive\n\n'); res.write(frame(hbFrame(format, step))); await delay(35);
        }
        res.end();
      }],
      ['whitespace', 150, 0, res => writeChunkedToolStream(res, format, {
        id: `ws-${format}`, chunks: ['', ' ', '   ', '\n\t', '  ', '\r\n', ' '],
        initialDelayMs: 25, chunkGapMs: 35, finish: false,
      })],
      ['mid-stall', 140, 1, res => writeChunkedToolStream(res, format, {
        id: `mid-${format}`, chunks: ['{"type":"text",'], initialDelayMs: 40, chunkGapMs: 240, finish: false,
      })],
    ]) await assertStall(t, format, handler, `${format}-${label}`, deadlineMs, resets);

    const fbArgs = { type: 'text', content: 'Delivered from fallback.' }, fbRaw = JSON.stringify(fbArgs), fbId = `fb-${format}`;
    const cut = ['{"type":"text","content":"cut'];
    const primarySrv = await chunkedLoop(t, format, { id: 'p-call', chunks: cut, chunkGapMs: 20, finish: 'destroy' });
    const fallbackSrv = await chunkedLoop(t, format, { id: fbId, chunks: [fbRaw.slice(0, 20), fbRaw.slice(20)] });
    const primary = { model: 'primary', apiFormat: format, baseUrl: primarySrv.baseUrl };
    const fallbacks = [{ model: 'backup', apiFormat: format, baseUrl: fallbackSrv.baseUrl }];
    const session = createModelSession({ ...primary, selectRequest: async () => ({ ...primary, fallbacks }) });
    const fbRes = streamTools(usageAgent(session, fakeWatchdog()).getExecutor(toolCallHistory), 'fb');
    assert.deepEqual((await collectCalls(fbRes, fbId)).map(p => [p.toolCallId, p.args]), [[fbId, fbArgs]]);
    const { modelId } = await fbRes.response;
    assert.deepEqual([primarySrv.requests.length, fallbackSrv.requests.length, modelId], [1, 1, 'fixture']);

    const { baseUrl: eofUrl } = await chunkedLoop(t, format, { id: `eof-${format}`, chunks: cut, finish: false });
    const eofWd = fakeWatchdog();
    const eofExec = usageAgent({ apiFormat: format, baseUrl: eofUrl }, eofWd).getExecutor(toolCallHistory);
    await assertNoOutput(streamTools(eofExec, 'eof'), /before a completion marker/);
    assert.equal(eofWd.resets, 1);
  });
}

test('withBufferedToolStreamProgress enforces throttling, guardrails, compat shapes, and frame validation', async t => {
  const args = { type: 'text', content: 'Compatible stream shapes.' }, raw = JSON.stringify(args);
  let clock = 0;
  const { baseUrl } = await chunkedLoop(t, 'openai-responses', n => ({
    id: `th-${n}`, chunks: ['{"type":', '"text",', '"content":', '"a', 'b"}'],
  }));

  // Untracked executor must not reset main deadline; throttling & duplicate output_item.done snapshot suppression.
  const guardWd = fakeWatchdog(), guardAgent = usageAgent({ apiFormat: 'openai-responses', baseUrl }, guardWd);
  await collectCalls(streamTools(guardAgent.getExecutorWithoutResolvedModelTracking(toolCallHistory), 'g1'), 'th-1');
  assert.equal(guardWd.resets, 0);

  for (const [turn, options, expected, id] of [
    ['throttled', { now: () => (clock += 400), intervalMs: 1000 }, 2, 'th-2'],
    ['unthrottled', { intervalMs: 0 }, 5, 'th-3'],
  ]) {
    const wd = fakeWatchdog(), base = createModelSession({ model: 'fixture', apiFormat: 'openai-responses', baseUrl });
    await collectCalls(streamTools(withBufferedToolStreamProgress(base, wd, options).getExecutor(toolCallHistory), turn), id);
    assert.equal(wd.resets, expected, turn);
  }

  // Compat shapes (numeric Chat ID, reused Anthropic index) & incomplete/malformed/unidentified frame rejections.
  const runCompat = async (format, evs) => {
    const { result, watchdog } = await frameStream(t, format, `compat-${format}`, evs);
    return { calls: (await collectCalls(result)).map(c => [c.toolCallId, c.args]), resets: watchdog.resets };
  };
  assert.deepEqual(await runCompat('openai', chatSeq(
    chatTool(0, raw.slice(0, 10), { id: 7, name: 'SendToUser' }), chatTool(0, raw.slice(10)),
  )), { calls: [['7', args]], resets: 2 });
  assert.deepEqual(await runCompat('anthropic', anthSeq(
    anthBlock(0, { type: 'text', text: '' }), { type: 'content_block_stop', index: 0 },
    anthTool(0, 'anth-reuse'), anthDelta(0, raw),
  )), { calls: [['anth-reuse', args]], resets: 1 });

  const respFc = (idx, id, item) => respAdded(idx, id, { name: 'SendToUser', arguments: '', ...item });
  const rejections = [
    ['openai-responses', 'inc', [respCreated('inc'), respFc(0, 'fc_i', { call_id: 'inc' }),
      respDelta(0, 'fc_i', '{"type":"text","content":"cut'),
      { type: 'response.incomplete', response: { id: 'inc', status: 'incomplete',
        incomplete_details: { reason: 'max_output_tokens' } } }], { code: 'length' }, 1],
    ['openai-responses', 'conflict', [respCreated('c'), respDelta(0, 'fc_c', '{"type":"text",'),
      respFc(0, 'fc_c', { call_id: 'c', arguments: '{"type":"image",' }), respDone('c')], /Conflicting model tool arguments/],
    ['anthropic', 'anth-dup', [anthStart(), anthTool(0, 'a1', { '': '' }), anthTool(0, 'a1', { a: ' ' })],
      /Duplicate model content block/, 0],
    ['anthropic', 'anth-noid', anthSeq(anthTool(0, '', { k: 'v' }), anthDelta(0, '{"type":"text"}')),
      /Incomplete model tool call identity/, 0],
    ['openai', 'chat-noid', chatSeq(chatTool(0, '{"x":1}'), chatTool(1, '{"x":2}', { id: 'bad', name: 'x'.repeat(129) })),
      /invalid function name/, 0],
    ['openai-responses', 'resp-edge', [respCreated(), respDelta(0, 'fc_0', '{"a":1}'),
      respFc(0, 'fc_0', { call_id: 'c0', arguments: '{"a":1}' }), respFc(1, 'fc_1', {}),
      respDelta(1, 'fc_1', '{"b":2}'), respDone()], /invalid function name/, 0],
    ['openai', 'mal-openai', chatSeq(chatTool(0, '{"type":"text","content":"ok"}', { id: 'm1', name: 'SendToUser' }),
      chatTool(0, { bad: true })), /Invalid model tool arguments/],
    ['openai-responses', 'mal-resp', [respCreated(), respFc(0, 'fc_m', { call_id: 'm1' }),
      respDelta(0, 'fc_m', '{"type":"text","content":"ok"}'), respDelta(0, 'fc_m', { bad: true }), respDone()],
    /Invalid model tool arguments/],
    ['anthropic', 'mal-anth', anthSeq(anthTool(0, 'm1'), anthDelta(0, '{"type":"text","content":"ok"}'),
      anthDelta(0, { bad: true })), /Invalid model tool arguments/],
  ];
  for (const [format, turn, evs, err, resets] of rejections) {
    const { result, watchdog } = await frameStream(t, format, turn, evs);
    await assertNoOutput(result, err, turn);
    if (resets !== undefined) assert.equal(watchdog.resets, resets, turn);
  }
});

test('wrapCreateTurnSettle, wrapTurnRuntime closing nudge bounds, and length error mapper', async () => {
  const ORIG_CLOSING = 'Your previous turn acknowledged the user and then ran tool calls, but ended without ' +
    'a follow-up SendToUser — the last thing the user saw is that opening acknowledgement.';
  assert.deepEqual([isClosingSendNudgePrompt(CLOSING_SEND_NUDGE_PROMPT), isClosingSendNudgePrompt(ORIG_CLOSING),
    isClosingSendNudgePrompt('unrelated')], [true, true, false]);

  const createSettle = wrapCreateTurnSettle(host => {
    let silent = false;
    return {
      async settleCompletedTurn(a) {
        if (!host.isSubagentRunner && !a.hidden) silent = detectSilentToolCallEnding(host.latestPromptMessages());
      },
      buildResult: f => ({
        sentMessageCount: 0, reacted: false, aborted: Boolean(f.aborted), ...(silent ? { endedOnSilentToolCalls: true } : {}),
      }),
    };
  });
  for (const [messages, expected] of [
    [history(CLOSING_SEND_NUDGE_PROMPT, mcp('verify')), true], [history('Scheduled.', send('s1'), shell()), undefined],
  ]) {
    const settle = createSettle({ isSubagentRunner: false, latestPromptMessages: () => messages }, {});
    await settle.settleCompletedTurn({ hidden: true, trimmedPrompt: messages[0].content });
    assert.equal(settle.buildResult({ aborted: false }).endedOnSilentToolCalls, expected);
  }
  const traceCalls = [], telemetryCalls = [];
  const setTurnTraceAttributes = (trace, attrs) => traceCalls.push({ trace, attrs });
  class FakeTurnRuntime {
    constructor(tm) { this.tm = tm; }
    async ensureUserReply(runner, result, _s, _e, _a, _tc, turnTrace) {
      const latest = result.endedOnSilentToolCalls === true
        ? (setTurnTraceAttributes(turnTrace, { 'sand.closing_send_nudge': true }),
          await runner.run(ORIG_CLOSING, { hidden: true }))
        : result;
      return { result: latest, replyNudgeAttempts: 0, deliveryOwed: false, streamOutputProduced: true };
    }
  }
  wrapTurnRuntime(FakeTurnRuntime, { setTurnTraceAttributes });
  const rt = new FakeTurnRuntime({
    sendPipeline: { currentTurnEpoch: () => 7 }, telemetry: { reportClosingSendNudge: e => telemetryCalls.push(e) },
  });
  const turnRes = (sent, silent = false) => ({
    sentMessageCount: sent, reacted: false, aborted: false,
    ...(silent ? { endedOnSilentToolCalls: true } : {}), streamOutputProduced: true,
  });
  const prompts = [], runs = [turnRes(0, true), turnRes(1)];
  const settled = await rt.ensureUserReply(
    { run: async p => (prompts.push(p), runs.shift()) }, turnRes(2, true), { id: 'b1' }, 7, undefined, undefined, { id: 't1' },
  );
  assert.deepEqual(prompts, [CLOSING_SEND_NUDGE_PROMPT, CLOSING_SEND_NUDGE_PROMPT]);
  assert.deepEqual([settled.result.sentMessageCount, telemetryCalls.length, traceCalls.length], [1, 1, 2]);
  let capCalls = 0;
  const capped = await rt.ensureUserReply(
    { run: async () => (++capCalls, turnRes(0, true)) }, turnRes(1, true), { id: 'b1' }, 7,
  );
  assert.deepEqual([MAX_CLOSING_SEND_NUDGES, capCalls, capped.result.endedOnSilentToolCalls], [2, 2, true]);

  class OutputTokensLimitExceededError extends Error {
    constructor(m) { super(m); this.name = 'OutputTokensLimitExceededError'; }
  }
  const srcErr = new ModelRequestError('Model response stopped with max_tokens', { code: 'length' });
  const mapped = createHarnessModelErrorMapper({
    ...modelHarness, getEngineRecoveryBindings: () => ({ OutputTokensLimitExceededError }),
  })(srcErr);
  assert.ok(mapped instanceof OutputTokensLimitExceededError && mapped.cause === srcErr);
  assert.throws(() => wrapActionHandler(class { runStep() {} }), /runModelOnlyStep/);
});

const hostSeedDir = process.env.PROKBOT_TEST_HOST_SEED ?? '';
const seedSkip = { skip: !hostSeedDir && 'set PROKBOT_TEST_HOST_SEED to run the generated Host integration check' };
const loadSeedLib = (dir = join(hostSeedDir, 'release-reliability')) =>
  createRequire(import.meta.url)(join(dir, 'host-library-reliable.cjs'));

async function runSeedAttempt(library, deadlineMs, runBody) {
  const { createStreamAttempt, createStreamWatchdog } = library.getHarnessRecoveryBindings();
  const wd = createStreamWatchdog();
  let starts = 0;
  const attempt = createStreamAttempt({
    ctx: library.createContext(), hidden: true, persistCheckpoint: async () => {},
    streamTuning: {
      deadlineOverrides: { firstTokenDeadlineMs: deadlineMs },
      overloadRetry: { maxAttempts: 1, baseDelayMs: 0, maxDelayMs: 0 },
    },
    startStream: ctx => ((starts += 1), runBody(ctx, wd)),
    getStreamOutputProduced: wd.getStreamOutputProduced, setStreamOutputProduced: wd.setStreamOutputProduced,
    streamDeadlineConfig: () => ({}), setDeadlineHooks: wd.setDeadlineHooks, clearDeadlineHooksIf: wd.clearDeadlineHooksIf,
    setTraceAttributes() {}, reportTurnRetry() {}, emitRetrying() {},
  });
  try { return { state: await attempt.run(), starts, produced: wd.getStreamOutputProduced() }; }
  catch (error) { return { error, starts }; }
}

test('pinned d0a4baa Host core installs wrappers and handles update_state / retry caps', seedSkip, async t => {
  const state = await tempDir(t, 'prokbot-seed-'), relDir = join(state, 'reliable-core', 'test');
  await cp(hostSeedDir, state, { recursive: true });
  await cp(join(state, 'release-reliability'), relDir, { recursive: true });
  const library = loadSeedLib(relDir);
  assert.equal((await loadRecoveredHostCore(library, relDir)).mode, 'recovered');

  const settle = library.getHarnessRecoveryBindings().createTurnSettle({
    isSubagentRunner: false, isRunSuperseded: () => false,
    latestPromptMessages: () => history('Coffee.', [send('s-1'), update('u-1')]),
  }, {});
  await settle.settleCompletedTurn({
    finalState: { turnTimings: [] }, turnStartedAtMs: Date.now(), hidden: false, trimmedPrompt: 'Coffee.', skipLabeling: true,
  });
  assert.equal(settle.buildResult({ aborted: false }).endedOnSilentToolCalls, undefined);

  const { TurnRuntime } = library.getHostExecutionRecoveryBindings();
  let nudgeCount = 0;
  const tr = new TurnRuntime({ sendPipeline: { currentTurnEpoch: () => 42 }, telemetry: { reportClosingSendNudge: () => {} } });
  const silent = { sentMessageCount: 0, reacted: false, aborted: false, endedOnSilentToolCalls: true };
  const settled = await tr.ensureUserReply({
    run: async p => ((nudgeCount += 1), assert.equal(p, CLOSING_SEND_NUDGE_PROMPT), silent),
  }, { ...silent, sentMessageCount: 1 }, { id: 'bot-real' }, 42);
  assert.deepEqual([nudgeCount, settled.result.endedOnSilentToolCalls], [MAX_CLOSING_SEND_NUDGES, true]);

  const { AbstractUserMessageActionHandler } = library.getEngineRecoveryBindings();
  const mapError = createHarnessModelErrorMapper(library), appended = [];
  const proto = Object.assign(Object.create(AbstractUserMessageActionHandler.prototype), { config: {} });
  let attempts = 0;
  await assert.rejects(() => proto.runWithMaxTokensRetry(library.createContext(), { appendMessages: m => appended.push(...m) },
    async () => {
      attempts += 1;
      throw mapError(new ModelRequestError('Model response stopped with max_tokens', { code: 'length' }));
    }, { retriesUsed: 0 }), err => err instanceof library.NonRetriableError && /max_tokens/.test(err.message));
  assert.deepEqual([attempts, appended.length], [MAX_OUTPUT_TOKEN_RETRIES_PER_STEP + 1, 1]);
});

test('pinned d0a4baa engine reads SendToUser delivery only where the step wrapper controls it', seedSkip, async () => {
  const relDir = join(hostSeedDir, 'release-reliability');
  const engine = (await Promise.all([1, 2, 3, 4, 5, 6].map(i =>
    readFile(join(relDir, `engine-abstract-user-message-action-handler-methods-${i}.mjs`), 'utf8')))).join('\n');
  assert.equal(engine.match(/\.hasSendMessageCall\(\)/g)?.length, 2);
  const libSrc = await readFile(join(relDir, 'host-library-reliable.cjs'), 'utf8');
  const notices = libSrc.slice(libSrc.indexOf('function formatSubagentBackgroundMessage('),
    libSrc.indexOf('function buildClientContinuationConfig('));
  for (const prefix of BACKGROUND_TASK_RESULT_PREFIXES) assert.ok(notices.includes(`intro = "${prefix}`), prefix);

  const { spotlightToolResultContent } = loadSeedLib(relDir).getPromptToolsRecoveryBindings();
  const wrapTask = text => {
    const content = spotlightToolResultContent('Task', [{ type: 'text', text }]);
    const part = { type: 'tool-result', toolName: 'Task', toolCallId: 't1',
      result: content.filter(i => i.type === 'text').map(i => i.text).join('\n'), experimental_content: content };
    const msg = { role: 'tool', content: [part], providerOptions: { cursor: { highLevelToolCallResult: { isError: false } } } };
    return [msg, part];
  };
  for (const n of [`${BACKGROUND_TASK_RESULT_PREFIXES[0]} Agent ID: a1`, `${BACKGROUND_TASK_RESULT_PREFIXES[1]} Go.`]) {
    const [msg, part] = wrapTask(n);
    assert.deepEqual([isBackgroundTaskDispatch(msg, part),
      isBackgroundTaskDispatch(msg, { ...part, result: undefined })], [true, true]);
  }
  const [syncMsg, syncPart] = wrapTask('This is the output of the subagent:\n\nDone.');
  assert.equal(isBackgroundTaskDispatch(syncMsg, syncPart), false);
});

test('pinned d0a4baa stream attempt keeps a streaming summary alive past first-token deadline', seedSkip, async () => {
  const library = loadSeedLib();
  const runSummary = ({ tap, parts, gapMs }) => runSeedAttempt(library, 150, async (ctx, wd) => {
    const base = fakeSummarySession(parts, { gapMs });
    const sum = tap ? withSummaryStreamProgress(base, wd, { intervalMs: 10 }) : base;
    wd.resetDeadline();
    await Array.fromAsync(sum.getExecutor([]).stream(ctx).fullStream);
    wd.resetDeadline();
    return { summarized: true };
  });
  const streaming = Array.from({ length: 8 }, (_, i) => ({ type: i % 2 ? 'text-delta' : 'reasoning', textDelta: `c${i}` }));
  assert.equal((await runSummary({ tap: false, parts: streaming, gapMs: 50 })).error?.name, 'FirstTokenStallError');
  assert.deepEqual(await runSummary({ tap: true, parts: streaming, gapMs: 50 }),
    { state: { summarized: true }, starts: 1, produced: false });
  const two = [{ type: 'text-delta', textDelta: 'one' }, { type: 'text-delta', textDelta: 'late' }];
  assert.equal((await runSummary({ tap: true, parts: two, gapMs: 400 })).error?.name, 'FirstTokenStallError');
});

test('pinned d0a4baa stream attempt keeps a streaming tool call alive through usage wrapper', seedSkip, async t => {
  const library = loadSeedLib();
  const { sanitizePromptSessionUsage } = library.getHarnessRecoveryBindings();
  const args = { type: 'text', content: 'A long reply whose arguments keep streaming past the first-token deadline.' };
  const raw = JSON.stringify(args);
  const chunks = Array.from({ length: 8 }, (_, i) =>
    raw.slice(Math.floor(i * raw.length / 8), Math.floor((i + 1) * raw.length / 8)));
  let runs = 0;
  async function runToolTurn(format, { tap, parts, gapMs }) {
    const callId = `seed-${format}-${++runs}`, calls = [];
    const { baseUrl } = await chunkedLoop(t, format, { id: callId, chunks: parts, chunkGapMs: gapMs });
    let producedBeforeToolCall;
    const outcome = await runSeedAttempt(library, 150, async (ctx, wd) => {
      const base = sanitizePromptSessionUsage(createModelSession({ model: 'fixture', apiFormat: format, baseUrl }));
      const agent = tap ? withBufferedToolStreamProgress(base, wd, { intervalMs: 10 }) : base;
      const result = streamTools(agent.getExecutor(toolCallHistory), 'seed-tool-turn', ctx);
      for (const k of ['response', 'usage', 'extendedUsage', 'providerMetadata', 'invocationId']) result[k]?.catch?.(() => {});
      try {
        for await (const p of result.fullStream) {
          if (p.type !== 'tool-call') continue;
          producedBeforeToolCall = wd.getStreamOutputProduced();
          calls.push([p.toolCallId, p.args]);
          wd.noteUpdate({ type: 'tool-call', id: p.toolCallId, status: 'pending' });
        }
      } finally { (await awaitToolCallTurn(callId))(); }
      return { delivered: calls.length };
    });
    return { ...outcome, calls, producedBeforeToolCall };
  }
  for (const format of API_FORMATS) {
    assert.deepEqual([(await runToolTurn(format, { tap: false, parts: chunks, gapMs: 50 })).error?.name],
      ['FirstTokenStallError'], format);
    const fixed = await runToolTurn(format, { tap: true, parts: chunks, gapMs: 50 });
    assert.deepEqual([fixed.error, fixed.state, fixed.starts, fixed.producedBeforeToolCall, fixed.calls.map(([, v]) => v)],
      [undefined, { delivered: 1 }, 1, false, [args]], format);
    assert.equal((await runToolTurn(format, { tap: true, parts: [raw.slice(0, 20), raw.slice(20)], gapMs: 400 })).error?.name,
      'FirstTokenStallError', format);
  }
});
