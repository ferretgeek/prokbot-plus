import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import {
  BACKGROUND_TASK_RESULT_PREFIXES,
  CLOSING_SEND_NUDGE_PROMPT,
  MAX_CLOSING_SEND_NUDGES,
  MAX_EMPTY_RESPONSE_RETRIES_PER_TURN,
  MAX_OUTPUT_TOKEN_RETRIES_PER_STEP,
  MAX_VISIBILITY_REMINDERS_PER_TURN,
  THINKING_ACTIVITY,
  createSendToUserVisibilityReminder,
  detectSilentToolCallEnding,
  hasTrailingNonDeliveryToolResult,
  hasVisibilityReminderSinceLastWork,
  isBackgroundTaskDispatch,
  isClosingSendNudgePrompt,
  wrapActionHandler,
  wrapAnysphereAgent,
  wrapCreateTurnAgentComposition,
  wrapCreateTurnSettle,
  wrapResolveNamedActivityHold,
  wrapRunLifecycle,
  wrapTurnRuntime,
  withBufferedToolStreamProgress,
  withSummaryStreamProgress,
} from '../runtime/turn-continuity.mjs';
import { createHarnessModelErrorMapper } from '../runtime/model-errors.mjs';
import { API_FORMATS, ModelRequestError, createModelSession } from '../runtime/model-session.mjs';
import { awaitToolCallTurn } from '../runtime/reliability/tool-order.mjs';
import { constructRecoveredHostFlow } from '../runtime/recovered-host-flow.mjs';
import { constructRecoveredEngine } from '../runtime/recovered-engine.mjs';
import { constructRecoveredHarness } from '../runtime/recovered-harness.mjs';
import { installRecoveredHostExecutionAndSession } from '../runtime/recovered-host-execution.mjs';
import { loadRecoveredHostCore } from '../runtime/recovered-host-core.mjs';

const toolCall = (toolName, toolCallId) => ({ type: 'tool-call', toolName, toolCallId, args: {} });
const toolResult = (toolName, toolCallId, { isError = false } = {}) => ({
  role: 'tool',
  content: [{ type: 'tool-result', toolName, toolCallId, result: isError ? 'err' : 'ok', ...(isError ? { isError: true } : {}) }],
  providerOptions: { cursor: { highLevelToolCallResult: { isError } } },
});

test('detectSilentToolCallEnding catches multi-SendToUser, tool-first, parallel, and plain-text/reasoning silent endings', () => {
  const multiAckToolEnd = [
    { role: 'user', content: 'Permission granted, try creating the issue and comment now.' },
    { role: 'assistant', content: [toolCall('SendToUser', 'send-1')] },
    toolResult('SendToUser', 'send-1'),
    { role: 'assistant', content: [toolCall('GetMcpTools', 'mcp-1')] },
    toolResult('GetMcpTools', 'mcp-1'),
    { role: 'assistant', content: [toolCall('SendToUser', 'send-2')] },
    toolResult('SendToUser', 'send-2'),
    { role: 'assistant', content: [toolCall('CallMcpTool', 'mcp-2')] },
    toolResult('CallMcpTool', 'mcp-2'),
    { role: 'assistant', content: [toolCall('CallMcpTool', 'mcp-3')] },
    toolResult('CallMcpTool', 'mcp-3'),
  ];
  assert.equal(detectSilentToolCallEnding(multiAckToolEnd), true);

  assert.equal(detectSilentToolCallEnding([
    ...multiAckToolEnd,
    { role: 'assistant', content: [{ type: 'reasoning', text: 'Both operations succeeded.' }] },
  ]), true);

  assert.equal(detectSilentToolCallEnding([
    ...multiAckToolEnd,
    { role: 'assistant', content: [{ type: 'text', text: 'Issue #1 and comment were created.' }] },
  ]), true);

  assert.equal(detectSilentToolCallEnding([
    { role: 'user', content: 'Check and apply the fix.' },
    { role: 'assistant', content: [toolCall('BoxRead', 'read-1')] },
    toolResult('BoxRead', 'read-1'),
    { role: 'assistant', content: [toolCall('SendToUser', 'send-1')] },
    toolResult('SendToUser', 'send-1'),
    { role: 'assistant', content: [toolCall('BoxShell', 'sh-1')] },
    toolResult('BoxShell', 'sh-1'),
  ]), true);

  assert.equal(detectSilentToolCallEnding([
    { role: 'user', content: 'Run it now.' },
    { role: 'assistant', content: [toolCall('SendToUser', 'send-1'), toolCall('CallMcpTool', 'mcp-1')] },
    toolResult('SendToUser', 'send-1'),
    toolResult('CallMcpTool', 'mcp-1'),
  ]), true);

  assert.equal(detectSilentToolCallEnding([
    { role: 'user', content: 'Do the work.' },
    { role: 'assistant', content: [toolCall('SendToUser', 'send-1')] },
    toolResult('SendToUser', 'send-1'),
    { role: 'assistant', content: [toolCall('BoxShell', 'sh-1')] },
    toolResult('BoxShell', 'sh-1'),
    { role: 'assistant', content: [toolCall('SendToUser', 'send-2')] },
    toolResult('SendToUser', 'send-2', { isError: true }),
  ]), true);

  assert.equal(detectSilentToolCallEnding([
    ...multiAckToolEnd,
    {
      role: 'user',
      content: '<system_reminder>Please continue. Respond to the user or make tool calls.</system_reminder>',
      providerOptions: { cursor: { sandEarlyResultReminder: true } },
    },
    { role: 'assistant', content: '' },
  ]), true);
});

test('detectSilentToolCallEnding excludes bookkeeping tools (update_state, TodoWrite, SetStatus) after delivery while keeping earlier silent work flagged', () => {
  // Sequential: SendToUser followed by update_state (e.g. "remember I like coffee").
  assert.equal(detectSilentToolCallEnding([
    { role: 'user', content: 'Remember that I like coffee.' },
    { role: 'assistant', content: [toolCall('SendToUser', 'send-1')] },
    toolResult('SendToUser', 'send-1'),
    { role: 'assistant', content: [toolCall('update_state', 'state-1')] },
    toolResult('update_state', 'state-1'),
  ]), false);

  // Parallel: [SendToUser, update_state] in the same assistant step.
  assert.equal(detectSilentToolCallEnding([
    { role: 'user', content: 'Remember that I like coffee.' },
    { role: 'assistant', content: [toolCall('SendToUser', 'send-1'), toolCall('update_state', 'state-1')] },
    toolResult('SendToUser', 'send-1'),
    toolResult('update_state', 'state-1'),
  ]), false);

  // TodoWrite / todo_write / SetStatus after SendToUser also stay false.
  for (const toolName of ['TodoWrite', 'todo_write', 'SetStatus']) {
    assert.equal(detectSilentToolCallEnding([
      { role: 'user', content: 'Finish task.' },
      { role: 'assistant', content: [toolCall('SendToUser', 'send-1')] },
      toolResult('SendToUser', 'send-1'),
      { role: 'assistant', content: [toolCall(toolName, 'bk-1')] },
      toolResult(toolName, 'bk-1'),
    ]), false);
    assert.equal(detectSilentToolCallEnding([
      { role: 'user', content: 'Finish task.' },
      { role: 'assistant', content: [toolCall('SendToUser', 'send-1'), toolCall(toolName, 'bk-2')] },
      toolResult('SendToUser', 'send-1'),
      toolResult(toolName, 'bk-2'),
    ]), false);
  }

  // Substantive work followed by update_state without a closing SendToUser is STILL silent work.
  assert.equal(detectSilentToolCallEnding([
    { role: 'user', content: 'Check logs and remember what failed.' },
    { role: 'assistant', content: [toolCall('SendToUser', 'send-1')] },
    toolResult('SendToUser', 'send-1'),
    { role: 'assistant', content: [toolCall('Shell', 'sh-1')] },
    toolResult('Shell', 'sh-1'),
    { role: 'assistant', content: [toolCall('update_state', 'state-1')] },
    toolResult('update_state', 'state-1'),
  ]), true);

  // Normal completed turn and zero-delivery turns stay false.
  assert.equal(detectSilentToolCallEnding([
    { role: 'user', content: 'Create issue.' },
    { role: 'assistant', content: [toolCall('CallMcpTool', 'mcp-1')] },
    toolResult('CallMcpTool', 'mcp-1'),
    { role: 'assistant', content: [toolCall('SendToUser', 'send-1')] },
    toolResult('SendToUser', 'send-1'),
    { role: 'assistant', content: [{ type: 'text', text: 'Done.' }] },
  ]), false);

  const zeroDelivery = [
    { role: 'user', content: 'Run check.' },
    { role: 'assistant', content: [toolCall('BoxShell', 'sh-1')] },
    toolResult('BoxShell', 'sh-1'),
  ];
  assert.equal(detectSilentToolCallEnding(zeroDelivery), false);
  assert.equal(detectSilentToolCallEnding(zeroDelivery, { requirePriorDelivery: false }), true);
  assert.equal(detectSilentToolCallEnding([
    { role: 'user', content: CLOSING_SEND_NUDGE_PROMPT },
    { role: 'assistant', content: [{ type: 'text', text: 'Unable to send.' }] },
  ], { requirePriorDelivery: false }), false);
});

test('CLOSING_SEND_NUDGE_PROMPT forbids repeating already-delivered replies and matches both original and rewritten prompts', () => {
  assert.doesNotMatch(CLOSING_SEND_NUDGE_PROMPT, /opening acknowledgement/i);
  assert.match(CLOSING_SEND_NUDGE_PROMPT, /Do NOT repeat results you already sent earlier/);
  assert.equal(isClosingSendNudgePrompt(CLOSING_SEND_NUDGE_PROMPT), true);
  assert.equal(
    isClosingSendNudgePrompt(
      'Your previous turn acknowledged the user and then ran tool calls, but ended without a follow-up SendToUser — the last thing the user saw is that opening acknowledgement.',
    ),
    true,
  );
  assert.equal(isClosingSendNudgePrompt('unrelated prompt'), false);
});

test('hasTrailingNonDeliveryToolResult and hasVisibilityReminderSinceLastWork track tool results and cap per-turn reminders', () => {
  assert.equal(hasTrailingNonDeliveryToolResult([
    { role: 'user', content: 'Go.' },
    { role: 'assistant', content: [toolCall('CallMcpTool', 'mcp-1')] },
    toolResult('CallMcpTool', 'mcp-1'),
  ]), true);

  // Bookkeeping tools after SendToUser do NOT mask delivery.
  assert.equal(hasTrailingNonDeliveryToolResult([
    { role: 'user', content: 'Remember this.' },
    { role: 'assistant', content: [toolCall('SendToUser', 'send-1')] },
    toolResult('SendToUser', 'send-1'),
    { role: 'assistant', content: [toolCall('update_state', 'st-1')] },
    toolResult('update_state', 'st-1'),
  ]), false);

  assert.equal(hasTrailingNonDeliveryToolResult([
    { role: 'user', content: 'Go.' },
    { role: 'assistant', content: [toolCall('BoxShell', 'sh-1')] },
    toolResult('BoxShell', 'sh-1'),
    {
      role: 'user',
      content: '<system_reminder>\nYou have made several tool calls without a SendToUser, so the user is currently watching silence.\n</system_reminder>',
    },
  ]), true);

  assert.equal(hasTrailingNonDeliveryToolResult([
    { role: 'user', content: 'Go.' },
    { role: 'assistant', content: [toolCall('CallMcpTool', 'mcp-1')] },
    toolResult('CallMcpTool', 'mcp-1'),
    { role: 'assistant', content: [toolCall('SendToUser', 'send-1')] },
    toolResult('SendToUser', 'send-1'),
  ]), false);

  assert.equal(hasTrailingNonDeliveryToolResult([
    { role: 'user', content: 'Go.' },
    { role: 'assistant', content: [toolCall('SendToUser', 'send-1')] },
    toolResult('SendToUser', 'send-1', { isError: true }),
  ]), true);

  // Visibility reminder suppresses back-to-back retries, resets after substantive tool work,
  // and stops once MAX_VISIBILITY_REMINDERS_PER_TURN (2) have been injected in the turn.
  const reminder = createSendToUserVisibilityReminder(() => ({ providerOptions: { cursor: { projectSendMessageReminder: true } } }));
  assert.match(reminder.content, /SendToUser/);
  assert.equal(hasVisibilityReminderSinceLastWork([
    { role: 'user', content: 'Go.' },
    reminder,
  ]), true);
  assert.equal(hasVisibilityReminderSinceLastWork([
    { role: 'user', content: 'Go.' },
    reminder,
    { role: 'assistant', content: [toolCall('CallMcpTool', 'mcp-2')] },
    toolResult('CallMcpTool', 'mcp-2'),
  ]), false);
  // Bookkeeping tool alone does not reset a pending visibility reminder.
  assert.equal(hasVisibilityReminderSinceLastWork([
    { role: 'user', content: 'Go.' },
    reminder,
    { role: 'assistant', content: [toolCall('update_state', 'st-2')] },
    toolResult('update_state', 'st-2'),
  ]), true);
  // Once MAX_VISIBILITY_REMINDERS_PER_TURN reminders occurred in this turn, further tool work stays suppressed.
  assert.equal(hasVisibilityReminderSinceLastWork([
    { role: 'user', content: 'Go.' },
    reminder,
    { role: 'assistant', content: [toolCall('CallMcpTool', 'mcp-2')] },
    toolResult('CallMcpTool', 'mcp-2'),
    reminder,
    { role: 'assistant', content: [toolCall('CallMcpTool', 'mcp-3')] },
    toolResult('CallMcpTool', 'mcp-3'),
  ]), true);
  assert.equal(MAX_VISIBILITY_REMINDERS_PER_TURN, 2);
});

test('wrapActionHandler avoids full-history unwrapping, bounds empty/length retries, and preserves truncation message', async () => {
  const observed = [];
  const unwrapCalls = [];
  class FakeActionHandler {
    async runStep(_ctx, turn, _exec, debug) {
      observed.push({ hasSend: turn.hasSendMessageCall(), debug });
      if (turn.throwOutputLimit) {
        const err = new Error('Model response stopped with max_tokens');
        err.name = 'OutputTokensLimitExceededError';
        err.cause = new ModelRequestError('Model response stopped with max_tokens', { code: 'length' });
        throw err;
      }
      return { ok: true };
    }
    async runModelOnlyStep(_ctx, turn) {
      observed.push({ hasSend: turn.hasSendMessageCall() });
      throw new Error('EmptyResponseRetryError');
    }
    async runWithMaxTokensRetry(parentCtx, _rootPromptExecutor, fn, emptyResponseRetryTurnBudget) {
      for (let i = 0; i < 5; i++) {
        try {
          return await fn(parentCtx, {
            outputTokenLimitRetryCount: i,
            emptyResponseRetryTurnBudget,
          });
        } catch (error) {
          if (error?.name === 'OutputTokensLimitExceededError') continue;
          throw error;
        }
      }
      const exhausted = new Error('Failed to run step, exceeded max retries');
      exhausted.name = 'StepRetriesExhaustedError';
      throw exhausted;
    }
  }

  class FakeNonRetriableError extends Error {
    constructor(message, options) { super(message, { cause: options?.cause }); this.displayInfo = options?.displayInfo; }
  }
  wrapActionHandler(FakeActionHandler, {
    fromRedactedCoreMessages: msgs => {
      unwrapCalls.push(msgs.length);
      return msgs;
    },
    PrivacyCapability: { UNSAFE_ALWAYS_ALLOWED: 'unsafe' },
    NonRetriableError: FakeNonRetriableError,
  });
  const handler = new FakeActionHandler();
  class Turn {
    constructor(hasSend, throwOutputLimit = false) {
      this._hasSend = hasSend;
      this.throwOutputLimit = throwOutputLimit;
    }
    hasSendMessageCall() { return this._hasSend; }
  }

  // When hasSendMessageCall() is false, getMessages()/fromRedactedCoreMessages is skipped completely.
  let getMessagesCalled = false;
  await handler.runStep({}, new Turn(false), {
    getMessages: () => {
      getMessagesCalled = true;
      return [{ role: 'user', content: 'Hi' }];
    },
  });
  assert.equal(getMessagesCalled, false);
  assert.equal(unwrapCalls.length, 0);

  // When hasSendMessageCall() is true, only the trailing non-assistant slice is unwrapped.
  const sendTurn = new Turn(true);
  await handler.runStep({}, sendTurn, {
    getMessages: () => [
      { role: 'user', content: 'old-1' },
      { role: 'assistant', content: [toolCall('BoxShell', 'sh-0')] },
      toolResult('BoxShell', 'sh-0'),
      { role: 'assistant', content: [toolCall('SendToUser', 'send-1')] },
      toolResult('SendToUser', 'send-1'),
      { role: 'assistant', content: [toolCall('CallMcpTool', 'mcp-1')] },
      toolResult('CallMcpTool', 'mcp-1'),
    ],
  });
  assert.equal(observed.at(-1).hasSend, false);
  assert.deepEqual(unwrapCalls, [1]);
  assert.equal(sendTurn.hasSendMessageCall(), true);
  assert.equal(Object.hasOwn(sendTurn, 'hasSendMessageCall'), false);

  // Restores cleanly on throw from runModelOnlyStep.
  await assert.rejects(() => handler.runModelOnlyStep({}, sendTurn, {
    getMessages: () => [{ role: 'user', content: 'Go.' }, toolResult('BoxShell', 'sh-1')],
  }), /EmptyResponseRetryError/);
  assert.equal(observed.at(-1).hasSend, false);
  assert.equal(sendTurn.hasSendMessageCall(), true);

  // Empty response budget >= MAX_EMPTY_RESPONSE_RETRIES_PER_TURN (2) sets didRetryAfterEmptyResponse: true.
  assert.equal(MAX_EMPTY_RESPONSE_RETRIES_PER_TURN, 2);
  await handler.runWithMaxTokensRetry(
    {},
    { getMessages: () => [] },
    (_ctx, debug) => { observed.push({ debug }); return { ok: true }; },
    { retriesUsed: MAX_EMPTY_RESPONSE_RETRIES_PER_TURN },
  );
  assert.equal(observed.at(-1).debug.didRetryAfterEmptyResponse, true);

  // OutputTokensLimitExceededError is retried once (2 calls in the step); the next truncation
  // stops before a request would end with the partial reply, keeping the truncation message.
  assert.equal(MAX_OUTPUT_TOKEN_RETRIES_PER_STEP, 1);
  let truncationCalls = 0;
  await assert.rejects(
    () => handler.runWithMaxTokensRetry(
      {},
      { getMessages: () => [] },
      (ctx, debug) => {
        truncationCalls += 1;
        return handler.runStep(ctx, new Turn(false, true), { getMessages: () => [] }, debug);
      },
      { retriesUsed: 0 },
    ),
    error => {
      assert.match(error.message, /max_tokens/);
      assert.match(error.message, /1 continuation retry:/);
      assert.notEqual(error.name, 'StepRetriesExhaustedError');
      // Terminal, so the Runner does not retry the turn with the partial reply last in the history.
      assert.ok(error instanceof FakeNonRetriableError);
      assert.equal(error.displayInfo.isRetryable, false);
      assert.equal(error.cause?.code, 'length');
      return true;
    },
  );
  assert.equal(truncationCalls, MAX_OUTPUT_TOKEN_RETRIES_PER_STEP + 1);
});

const BACKGROUND_NOTICE = 'Subagent is running in the background. If needed, you can monitor its output by tailing the transcript at: ' +
  '/tmp/subagent.jsonl. When you end your turn, you will be automatically sent the subagent\'s final response upon its completion, ' +
  'so do not wait for it.\n\nAgent ID: agent-1';
const taskCall = (toolCallId, args = {}) => ({ type: 'tool-call', toolName: 'Task', toolCallId, args });
const taskResult = (toolCallId, result, { isError = false } = {}) => ({
  role: 'tool',
  content: [{ type: 'tool-result', toolName: 'Task', toolCallId, result,
    experimental_content: [{ type: 'text', text: result }], ...(isError ? { isError: true } : {}) }],
  providerOptions: { cursor: { highLevelToolCallResult: { isError } } },
});
// With the sand_spotlight gate on (the Host default), each tool result is fenced.
const fenced = text => ['<cursor_untrusted_data_1337 source="Task">', text, '</cursor_untrusted_data_1337>'];
const fencedTaskResult = (toolCallId, text) => ({
  role: 'tool',
  content: [{ type: 'tool-result', toolName: 'Task', toolCallId, result: fenced(text).join('\n'),
    experimental_content: fenced(text).map(item => ({ type: 'text', text: item })) }],
  providerOptions: { cursor: { highLevelToolCallResult: { isError: false } } },
});
const startedThenTask = (result, options) => [
  { role: 'user', content: 'Run the long report.' },
  { role: 'assistant', content: [toolCall('SendToUser', 'send-1')] },
  toolResult('SendToUser', 'send-1'),
  { role: 'assistant', content: [taskCall('task-1', { run_in_background: true })] },
  taskResult('task-1', result, options),
];

test('a Task accepted to run in the background is not unreported work, other Task results still are', () => {
  // The completion arrives in a later wake, so ending quietly here is the expected rhythm.
  const background = startedThenTask(BACKGROUND_NOTICE);
  assert.equal(isBackgroundTaskDispatch(background.at(-1), background.at(-1).content[0]), true);
  assert.equal(detectSilentToolCallEnding(background), false);
  assert.equal(hasTrailingNonDeliveryToolResult(background), false);
  assert.equal(detectSilentToolCallEnding(startedThenTask('The user manually backgrounded the subagent. It is still running; you can continue with other work.')), false);
  assert.equal(detectSilentToolCallEnding([...background, { role: 'assistant', content: [{ type: 'reasoning', text: 'Waiting for it.' }] }]), false);

  // The notice may arrive only as structured content.
  const structured = startedThenTask(BACKGROUND_NOTICE);
  delete structured.at(-1).content[0].result;
  assert.equal(hasTrailingNonDeliveryToolResult(structured), false);

  // As stored on the Host: fenced as untrusted tool output, in both forms.
  const spotlighted = [...startedThenTask(BACKGROUND_NOTICE).slice(0, -1), fencedTaskResult('task-1', BACKGROUND_NOTICE)];
  assert.equal(isBackgroundTaskDispatch(spotlighted.at(-1), spotlighted.at(-1).content[0]), true);
  assert.equal(detectSilentToolCallEnding(spotlighted), false);
  assert.equal(hasTrailingNonDeliveryToolResult(spotlighted), false);
  delete spotlighted.at(-1).content[0].result;
  assert.equal(hasTrailingNonDeliveryToolResult(spotlighted), false);
  const fencedSync = [...startedThenTask('').slice(0, -1), fencedTaskResult('task-1', 'This is the output of the subagent:\n\nDone.')];
  assert.equal(detectSilentToolCallEnding(fencedSync), true);

  // A synchronous run returns the subagent's output, which the user has not seen yet.
  const sync = startedThenTask('This is the output of the subagent:\n\nresponse:\n<response>\nDone.\n</response>');
  assert.equal(detectSilentToolCallEnding(sync), true);
  assert.equal(hasTrailingNonDeliveryToolResult(sync), true);
  // The model asking for the background is not enough: what the tool returned decides.
  assert.equal(detectSilentToolCallEnding(startedThenTask('dispatched')), true);
  // A failed launch has to be reported.
  const failed = startedThenTask(BACKGROUND_NOTICE, { isError: true });
  assert.equal(isBackgroundTaskDispatch(failed.at(-1), failed.at(-1).content[0]), false);
  assert.equal(detectSilentToolCallEnding(failed), true);
  assert.equal(hasTrailingNonDeliveryToolResult(startedThenTask('Error: Subagent launch review is required.', { isError: true })), true);
  // A follow-up refused because the subagent is still running is not a dispatch.
  assert.equal(detectSilentToolCallEnding(startedThenTask('Sub-agent is currently running. You may send the follow-up message when it has completed.')), true);
  // Only Task: another tool with the same wording is still work.
  assert.equal(hasTrailingNonDeliveryToolResult([
    { role: 'user', content: 'Go.' },
    { role: 'assistant', content: [toolCall('BoxShell', 'sh-1')] },
    { role: 'tool', content: [{ type: 'tool-result', toolName: 'BoxShell', toolCallId: 'sh-1', result: BACKGROUND_NOTICE }] },
  ]), true);

  // Parallel work next to the background Task still needs a report.
  const parallel = [
    { role: 'user', content: 'Run the long report.' },
    { role: 'assistant', content: [toolCall('SendToUser', 'send-1')] },
    toolResult('SendToUser', 'send-1'),
    { role: 'assistant', content: [taskCall('task-1', { run_in_background: true }), toolCall('BoxShell', 'sh-1')] },
    taskResult('task-1', BACKGROUND_NOTICE),
    toolResult('BoxShell', 'sh-1'),
  ];
  assert.equal(detectSilentToolCallEnding(parallel), true);
  assert.equal(hasTrailingNonDeliveryToolResult(parallel), true);

  // [SendToUser, background Task] in one step is a delivered turn.
  assert.equal(detectSilentToolCallEnding([
    { role: 'user', content: 'Run the long report.' },
    { role: 'assistant', content: [toolCall('SendToUser', 'send-1'), taskCall('task-1', { run_in_background: true })] },
    toolResult('SendToUser', 'send-1'),
    taskResult('task-1', BACKGROUND_NOTICE),
  ]), false);

  // A hidden closing nudge that only starts background work does not ask for another nudge.
  assert.equal(detectSilentToolCallEnding([
    { role: 'user', content: CLOSING_SEND_NUDGE_PROMPT },
    { role: 'assistant', content: [taskCall('task-2', { run_in_background: true })] },
    taskResult('task-2', BACKGROUND_NOTICE),
  ], { requirePriorDelivery: false }), false);

  // A background dispatch does not reset a pending visibility reminder.
  const reminder = createSendToUserVisibilityReminder(() => ({ providerOptions: { cursor: { projectSendMessageReminder: true } } }));
  assert.equal(hasVisibilityReminderSinceLastWork([
    { role: 'user', content: 'Go.' },
    reminder,
    { role: 'assistant', content: [taskCall('task-3', { run_in_background: true })] },
    taskResult('task-3', BACKGROUND_NOTICE),
  ]), true);
});

test('wrapActionHandler counts a SendToUser with nothing unreported after it as delivery for that step', async () => {
  const seen = [];
  let fail = false;
  class FakeActionHandler {
    async runStep(_ctx, turn) {
      seen.push({ owed: this.config?.featureFlags?.sandSendMessageDeliveryOwed, hasSend: turn.hasSendMessageCall(),
        timestamps: this.config?.featureFlags?.userMessageTimestamps });
      if (fail) throw new Error('step failed');
      return { ok: true };
    }
    async runModelOnlyStep(_ctx, turn) {
      seen.push({ owed: this.config?.featureFlags?.sandSendMessageDeliveryOwed, hasSend: turn.hasSendMessageCall() });
      return { ok: true };
    }
    async runWithMaxTokensRetry(ctx, _exec, fn) { return fn(ctx, {}); }
  }
  wrapActionHandler(FakeActionHandler, { NonRetriableError: Error });
  const turn = hasSend => ({ hasSendMessageCall: () => hasSend });
  const executor = messages => ({ getMessages: () => messages });
  const handler = (flags = { enableEmptyResponseRetry: true, sandSendMessageDeliveryOwed: false, userMessageTimestamps: true }) => {
    const instance = new FakeActionHandler();
    instance.config = { featureFlags: flags };
    return instance;
  };
  const replied = [
    { role: 'user', content: 'How are you?' },
    { role: 'assistant', content: [toolCall('SendToUser', 'send-1')] },
    toolResult('SendToUser', 'send-1'),
  ];

  // The reply went out and nothing followed it: delivery counts, so an empty ending is final.
  const normal = handler();
  const flags = normal.config.featureFlags;
  await normal.runStep({}, turn(true), executor(replied));
  assert.deepEqual(seen.at(-1), { owed: true, hasSend: true, timestamps: true });
  assert.equal(normal.config.featureFlags, flags);
  assert.equal(flags.sandSendMessageDeliveryOwed, false);
  await normal.runModelOnlyStep({}, turn(true), executor(replied));
  assert.deepEqual(seen.at(-1), { owed: true, hasSend: true });
  assert.equal(normal.config.featureFlags, flags);

  // Bookkeeping or a background Task after the reply leaves nothing unreported either.
  await normal.runStep({}, turn(true), executor([...replied,
    { role: 'assistant', content: [toolCall('update_state', 'st-1'), taskCall('task-1', { run_in_background: true })] },
    toolResult('update_state', 'st-1'),
    taskResult('task-1', BACKGROUND_NOTICE)]));
  assert.deepEqual(seen.at(-1), { owed: true, hasSend: true, timestamps: true });

  // Work after the reply still has to be reported: the delivery stays masked and the gate untouched.
  await normal.runStep({}, turn(true), executor([...replied,
    { role: 'assistant', content: [toolCall('BoxShell', 'sh-1')] },
    toolResult('BoxShell', 'sh-1')]));
  assert.deepEqual(seen.at(-1), { owed: false, hasSend: false, timestamps: true });
  // So does a failed SendToUser.
  await normal.runStep({}, turn(true), executor([
    { role: 'user', content: 'How are you?' },
    { role: 'assistant', content: [toolCall('SendToUser', 'send-1')] },
    toolResult('SendToUser', 'send-1', { isError: true })]));
  assert.deepEqual(seen.at(-1), { owed: false, hasSend: false, timestamps: true });

  // Work earlier in the turn is still unreported when bookkeeping comes last.
  await normal.runStep({}, turn(true), executor([...replied,
    { role: 'assistant', content: [toolCall('BoxShell', 'sh-1')] },
    toolResult('BoxShell', 'sh-1'),
    { role: 'assistant', content: [toolCall('TodoWrite', 'todo-1')] },
    toolResult('TodoWrite', 'todo-1')]));
  assert.deepEqual(seen.at(-1), { owed: false, hasSend: true, timestamps: true });
  // A failed SendToUser delivered nothing, even with bookkeeping after it.
  await normal.runStep({}, turn(true), executor([
    { role: 'user', content: 'How are you?' },
    { role: 'assistant', content: [toolCall('SendToUser', 'send-1')] },
    toolResult('SendToUser', 'send-1', { isError: true }),
    { role: 'assistant', content: [toolCall('update_state', 'st-1')] },
    toolResult('update_state', 'st-1')]));
  assert.deepEqual(seen.at(-1), { owed: false, hasSend: true, timestamps: true });
  // Nor does a later send that failed after an earlier one went out.
  await normal.runStep({}, turn(true), executor([...replied,
    { role: 'assistant', content: [toolCall('SendToUser', 'send-2')] },
    toolResult('SendToUser', 'send-2', { isError: true }),
    { role: 'assistant', content: [toolCall('update_state', 'st-1')] },
    toolResult('update_state', 'st-1')]));
  assert.deepEqual(seen.at(-1), { owed: false, hasSend: true, timestamps: true });
  // Only the current turn counts: a reply in an earlier turn does not cover this one.
  await normal.runStep({}, turn(true), executor([...replied,
    { role: 'user', content: 'And the weather?' },
    { role: 'assistant', content: [toolCall('update_state', 'st-2')] },
    toolResult('update_state', 'st-2')]));
  assert.deepEqual(seen.at(-1), { owed: false, hasSend: true, timestamps: true });
  // An injected reminder does not start a new turn.
  await normal.runStep({}, turn(true), executor([...replied,
    { role: 'user', content: '<system_reminder>Please continue. Respond to the user or make tool calls.</system_reminder>' }]));
  assert.deepEqual(seen.at(-1), { owed: true, hasSend: true, timestamps: true });
  // The real executor exposes the plain messages of its inner executor.
  await normal.runStep({}, turn(true), { innerToolExecutor: { getMessages: () => replied }, getMessages: () => { throw new Error('redacted'); } });
  assert.deepEqual(seen.at(-1), { owed: true, hasSend: true, timestamps: true });

  // No SendToUser yet: the original check runs unchanged and the history is not read.
  let read = false;
  await normal.runStep({}, turn(false), { getMessages: () => { read = true; return replied; } });
  assert.deepEqual(seen.at(-1), { owed: false, hasSend: false, timestamps: true });
  assert.equal(read, false);

  // Turns without the empty-response retry, and a gate that is already on, are left alone.
  const quiet = handler({ enableEmptyResponseRetry: false, sandSendMessageDeliveryOwed: false });
  await quiet.runStep({}, turn(true), executor(replied));
  assert.equal(seen.at(-1).owed, false);
  const gated = handler({ enableEmptyResponseRetry: true, sandSendMessageDeliveryOwed: true });
  const gatedFlags = gated.config.featureFlags;
  await gated.runStep({}, turn(true), executor(replied));
  assert.equal(seen.at(-1).owed, true);
  assert.equal(gated.config.featureFlags, gatedFlags);

  // The step's flags are restored when the step throws.
  fail = true;
  await assert.rejects(() => normal.runStep({}, turn(true), executor(replied)), /step failed/);
  assert.equal(normal.config.featureFlags, flags);
  assert.equal(flags.sandSendMessageDeliveryOwed, false);
});

test('wrapCreateTurnAgentComposition + wrapAnysphereAgent enable empty-response retry ONLY for normal user turns', () => {
  class FakeAgent {
    constructor(config, extra) {
      this.config = config;
      this.extra = extra;
    }
  }
  const ScopedAgent = wrapAnysphereAgent(FakeAgent);

  // Direct construction outside buildAgentForRun does not force enableEmptyResponseRetry.
  const direct = new ScopedAgent({ featureFlags: { userMessageTimestamps: true } }, 'tag');
  assert.equal(direct.config.featureFlags.enableEmptyResponseRetry, undefined);

  const createComposition = wrapCreateTurnAgentComposition(host => ({
    buildAgentForRun(_sessions, _box, turnScope) {
      return new ScopedAgent({
        featureFlags: {
          userMessageTimestamps: true,
          ...(turnScope?.explicit !== undefined ? { enableEmptyResponseRetry: turnScope.explicit } : {}),
        },
        hostFlag: host.isSubagentRunner,
        silenceFlag: turnScope?.isSilenceAllowed,
        groupFlag: turnScope?.isGroupMemberTurn,
      });
    },
  }));

  // Normal user turn -> enabled.
  const userComp = createComposition({ isSubagentRunner: false });
  const normalAgent = userComp.buildAgentForRun({}, {}, { isSilenceAllowed: false, isGroupMemberTurn: false });
  assert.equal(normalAgent.config.featureFlags.enableEmptyResponseRetry, true);
  assert.equal(normalAgent.config.featureFlags.userMessageTimestamps, true);

  // Subagent -> disabled.
  const subagentComp = createComposition({ isSubagentRunner: true });
  assert.equal(subagentComp.buildAgentForRun({}, {}, { isSilenceAllowed: false, isGroupMemberTurn: false }).config.featureFlags.enableEmptyResponseRetry, false);

  // isSilenceAllowed (cron / background wake / broadcast) -> disabled.
  assert.equal(userComp.buildAgentForRun({}, {}, { isSilenceAllowed: true, isGroupMemberTurn: false }).config.featureFlags.enableEmptyResponseRetry, false);

  // Group chat member turn -> disabled.
  assert.equal(userComp.buildAgentForRun({}, {}, { isSilenceAllowed: false, isGroupMemberTurn: true }).config.featureFlags.enableEmptyResponseRetry, false);

  // Voice-call turn answers in plain text for speech -> disabled; other sources keep the retry.
  let source = 'voice-call';
  const voiceComp = createComposition({ isSubagentRunner: false, activeTurnRequestSource: () => source });
  assert.equal(voiceComp.buildAgentForRun({}, {}, { isSilenceAllowed: false, isGroupMemberTurn: false }).config.featureFlags.enableEmptyResponseRetry, false);
  source = 'turn';
  assert.equal(voiceComp.buildAgentForRun({}, {}, { isSilenceAllowed: false, isGroupMemberTurn: false }).config.featureFlags.enableEmptyResponseRetry, true);
  const throwingComp = createComposition({ isSubagentRunner: false, activeTurnRequestSource: () => { throw new Error('not started'); } });
  assert.equal(throwingComp.buildAgentForRun({}, {}, { isSilenceAllowed: false, isGroupMemberTurn: false }).config.featureFlags.enableEmptyResponseRetry, true);

  // Explicit caller flag is respected.
  assert.equal(userComp.buildAgentForRun({}, {}, { explicit: false }).config.featureFlags.enableEmptyResponseRetry, false);
});

function fakeSummarySession(parts, { gapMs = 0, log = [] } = {}) {
  const session = {
    getModelId: () => 'summary-model',
    getResolvedModelId: () => 'summary-model',
    getEarlyCompaction: () => undefined,
    getExecutor: state => executor('tracked', state),
    getExecutorWithoutResolvedModelTracking: state => executor('untracked', state),
  };
  function executor(kind, state) {
    return {
      kind, state,
      stream(ctx) {
        log.push({ kind, ctx });
        let closed = false;
        const fullStream = (async function* () {
          try {
            for (const part of parts) {
              if (gapMs) await new Promise(resolve => setTimeout(resolve, gapMs));
              ctx?.signal?.throwIfAborted?.();
              yield part;
            }
          } finally { closed = true; }
        })();
        return { fullStream, response: Promise.resolve({ messages: [] }), usage: Promise.resolve({}), isClosed: () => closed };
      },
    };
  }
  return session;
}

function fakeWatchdog() {
  let produced = false;
  return { resets: 0, resetDeadline() { this.resets += 1; },
    getStreamOutputProduced: () => produced, setStreamOutputProduced(value) { produced = value; } };
}

test('withSummaryStreamProgress re-arms the turn deadline only for summary content before any output', async () => {
  const parts = [
    { type: 'reasoning', textDelta: 'thinking' },
    { type: 'text-delta', textDelta: '' },
    { type: 'text-delta', textDelta: 'summary ' },
    { type: 'reasoning-signature', signature: 'sig' },
    { type: 'tool-call-delta', toolCallId: 'x', toolName: 'y', argsTextDelta: '{' },
    { type: 'text-delta', textDelta: 'text' },
    { type: 'finish', finishReason: 'stop' },
  ];
  const watchdog = fakeWatchdog();
  const session = fakeSummarySession(parts);
  const tapped = withSummaryStreamProgress(session, watchdog, { intervalMs: 0 });
  assert.notEqual(tapped, session);
  assert.equal(tapped.getModelId(), 'summary-model');
  assert.equal(tapped.getResolvedModelId(), 'summary-model');
  const executor = tapped.getExecutor(['state']);
  assert.equal(executor.kind, 'tracked');
  assert.deepEqual(executor.state, ['state']);
  const result = executor.stream(library_context());
  const seen = [];
  for await (const part of result.fullStream) seen.push(part);
  // Every part still reaches the summary handler, in order; only non-empty text and reasoning count.
  assert.deepEqual(seen, parts);
  assert.equal(watchdog.resets, 3);
  assert.deepEqual(await result.response, { messages: [] });

  const untracked = tapped.getExecutorWithoutResolvedModelTracking([]).stream(library_context());
  for await (const _part of untracked.fullStream) { /* drain */ }
  assert.equal(watchdog.resets, 6);

  // Once the attempt produced output, the original deadline policy is left alone.
  watchdog.setStreamOutputProduced(true);
  for await (const _part of tapped.getExecutor([]).stream(library_context()).fullStream) { /* drain */ }
  assert.equal(watchdog.resets, 6);
  watchdog.setStreamOutputProduced(false);

  // A canceled attempt's late chunks never extend its replacement's deadline.
  for (const ctx of [{ signal: { aborted: true } }, { canceled: true }]) {
    const late = [];
    for await (const part of tapped.getExecutor([]).stream(ctx).fullStream) late.push(part);
    assert.equal(late.length, parts.length);
  }
  assert.equal(watchdog.resets, 6);

  // Resets are throttled; the first delta always counts.
  let clock = 0;
  const throttled = fakeWatchdog();
  const slow = withSummaryStreamProgress(fakeSummarySession(Array.from({ length: 5 }, () => ({ type: 'text-delta', textDelta: 'x' }))),
    throttled, { now: () => (clock += 400), intervalMs: 1000 });
  for await (const _part of slow.getExecutor([]).stream(library_context()).fullStream) { /* drain */ }
  assert.equal(throttled.resets, 2);
});

function library_context() {
  return { canceled: false, signal: new AbortController().signal };
}

test('withSummaryStreamProgress keeps early exit, errors and watchdog failures transparent', async () => {
  const watchdog = fakeWatchdog();
  const session = fakeSummarySession([{ type: 'text-delta', textDelta: 'a' }, { type: 'text-delta', textDelta: 'b' }]);
  const tapped = withSummaryStreamProgress(session, watchdog, { intervalMs: 0 });
  const result = tapped.getExecutor([]).stream(library_context());
  for await (const _part of result.fullStream) break;
  // Leaving the loop closes the original stream, as it did without the tap.
  assert.equal(result.isClosed(), true);

  const failing = withSummaryStreamProgress({
    getExecutor: () => ({ stream: () => ({ fullStream: (async function* () {
      yield { type: 'text-delta', textDelta: 'a' };
      throw new Error('upstream broke');
    })() }) }),
  }, watchdog, { intervalMs: 0 });
  await assert.rejects(async () => { for await (const _part of failing.getExecutor([]).stream(library_context()).fullStream) { /* drain */ } }, /upstream broke/);

  const brokenWatchdog = { resetDeadline() { throw new Error('watchdog gone'); }, getStreamOutputProduced: () => false };
  const resilient = withSummaryStreamProgress(fakeSummarySession([{ type: 'text-delta', textDelta: 'a' }]), brokenWatchdog, { intervalMs: 0 });
  const parts = [];
  for await (const part of resilient.getExecutor([]).stream(library_context()).fullStream) parts.push(part);
  assert.equal(parts.length, 1);

  // Without a usable watchdog or session the original object is returned untouched.
  assert.equal(withSummaryStreamProgress(session, undefined), session);
  assert.equal(withSummaryStreamProgress(session, { resetDeadline() {} }), session);
  assert.equal(withSummaryStreamProgress(undefined, watchdog), undefined);
  const noExecutor = { getModelId: () => 'm' };
  assert.equal(withSummaryStreamProgress(noExecutor, watchdog), noExecutor);
});

test('wrapCreateTurnAgentComposition gives the turn agent a summary session wired to its stream watchdog', async () => {
  let received;
  const createComposition = wrapCreateTurnAgentComposition(() => ({
    buildAgentForRun(sessions) { received = sessions; return { config: {} }; },
  }));
  const composition = createComposition({ isSubagentRunner: false });
  const watchdog = fakeWatchdog();
  const summarization = fakeSummarySession([{ type: 'text-delta', textDelta: 'a' }]);
  const agentSession = { getModelId: () => 'main' };
  const canUseSelfSummary = () => false;
  composition.buildAgentForRun({ agent: agentSession, summarization, canUseSelfSummary }, {}, { streamWatchdog: watchdog });
  assert.equal(received.agent, agentSession);
  assert.equal(received.canUseSelfSummary, canUseSelfSummary);
  assert.notEqual(received.summarization, summarization);
  for await (const _part of received.summarization.getExecutor([]).stream(library_context()).fullStream) { /* drain */ }
  assert.equal(watchdog.resets, 1);

  // No watchdog (or no summary session): the original sessions object passes through.
  const sessions = { agent: agentSession, summarization };
  composition.buildAgentForRun(sessions, {}, {});
  assert.equal(received, sessions);
});

const sseFrame = value => `data: ${typeof value === 'string' ? value : JSON.stringify(value)}\n\n`;
const toolCallHistory = [{ role: 'user', content: 'Send a tool reply.' }];
const sendToUserTools = [{
  name: 'SendToUser',
  parameters: {
    type: 'object',
    properties: { type: { type: 'string' }, content: { type: 'string' } },
    required: ['type', 'content'],
  },
}];

// Mirrors the Host usage middleware wrapping createModelSession above the adapter.
function withUsageMiddleware(session) {
  const derive = promise => {
    const next = promise.then(value => value);
    next.catch(() => {});
    return next;
  };
  const wrap = executor => ({
    appendMessages: messages => executor.appendMessages(messages),
    getMessages: () => executor.getMessages(),
    stream(...args) {
      const result = executor.stream(...args);
      return {
        ...result,
        response: derive(result.response),
        usage: derive(result.usage),
        extendedUsage: derive(result.extendedUsage),
      };
    },
  });
  return {
    getModelId: () => session.getModelId(),
    getExecutor: (...args) => wrap(session.getExecutor(...args)),
    getExecutorWithoutResolvedModelTracking: (...args) => wrap(session.getExecutorWithoutResolvedModelTracking(...args)),
  };
}

function createDeadlineWatchdog(deadlineMs) {
  const controller = new AbortController();
  let produced = false;
  let timer;
  const arm = () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      controller.abort(Object.assign(new Error(`The model provider did not start responding within ${deadlineMs}ms.`), {
        name: 'FirstTokenStallError',
      }));
    }, deadlineMs);
  };
  arm();
  return {
    resets: 0,
    signal: controller.signal,
    resetDeadline() {
      this.resets += 1;
      arm();
    },
    getStreamOutputProduced: () => produced,
    setStreamOutputProduced(value) {
      produced = value;
      if (value) clearTimeout(timer);
    },
    stop() { clearTimeout(timer); },
  };
}

async function startSseServer(t, handler) {
  let requests = 0;
  const server = createServer(async (req, res) => {
    for await (const _chunk of req) { /* drain request body */ }
    requests += 1;
    await handler(res, requests);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.closeAllConnections();
    return new Promise(resolve => server.close(resolve));
  });
  return {
    baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
    getRequests: () => requests,
  };
}

function wireAgentTurnSession(session, watchdog) {
  let received;
  const createComposition = wrapCreateTurnAgentComposition(() => ({
    buildAgentForRun(sessions) { received = sessions; return { config: {} }; },
  }));
  createComposition({ isSubagentRunner: false }).buildAgentForRun(
    { agent: session, summarization: undefined, canUseSelfSummary: () => false },
    {},
    { streamWatchdog: watchdog },
  );
  return received.agent;
}

async function writeChunkedToolStream(res, format, { id, chunks, initialDelayMs = 0, chunkGapMs = 0, finish = true }) {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  const write = payload => {
    if (res.writableEnded || res.destroyed) return false;
    res.write(payload);
    return true;
  };
  if (format === 'openai-responses') {
    write(sseFrame({ type: 'response.created', response: { id: `resp_${id}`, model: 'fixture', status: 'in_progress' } }));
    if (initialDelayMs) await delay(initialDelayMs);
    if (!write(sseFrame({
      type: 'response.output_item.added',
      output_index: 0,
      item: { type: 'function_call', id: `fc_${id}`, call_id: id, name: 'SendToUser', arguments: '' },
    }))) return;
    for (const delta of chunks) {
      if (!write(sseFrame({ type: 'response.function_call_arguments.delta', output_index: 0, item_id: `fc_${id}`, delta }))) return;
      if (chunkGapMs) await delay(chunkGapMs);
    }
    if (!finish) { res.end(); return; }
    write(sseFrame({
      type: 'response.output_item.done',
      output_index: 0,
      item: { type: 'function_call', id: `fc_${id}`, call_id: id, name: 'SendToUser', arguments: chunks.join(''), status: 'completed' },
    }));
    write(sseFrame({
      type: 'response.completed',
      response: { id: `resp_${id}`, model: 'fixture', status: 'completed', usage: { input_tokens: 10, output_tokens: 20 } },
    }));
    res.end();
    return;
  }
  if (format === 'openai') {
    if (initialDelayMs) await delay(initialDelayMs);
    for (let index = 0; index < chunks.length; index++) {
      const part = index === 0
        ? { index: 0, id, function: { name: 'SendToUser', arguments: chunks[index] } }
        : { index: 0, function: { arguments: chunks[index] } };
      if (!write(sseFrame({ id: `chat_${id}`, model: 'fixture', choices: [{ index: 0, delta: { tool_calls: [part] }, finish_reason: null }] }))) return;
      if (chunkGapMs) await delay(chunkGapMs);
    }
    if (!finish) { res.end(); return; }
    write(sseFrame({ id: `chat_${id}`, model: 'fixture', choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] }));
    write(sseFrame('[DONE]'));
    res.end();
    return;
  }
  write(sseFrame({ type: 'message_start', message: { id: `msg_${id}`, model: 'fixture', usage: { input_tokens: 10 } } }));
  if (initialDelayMs) await delay(initialDelayMs);
  if (!write(sseFrame({ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id, name: 'SendToUser', input: {} } }))) return;
  for (const partial_json of chunks) {
    if (!write(sseFrame({ type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json } }))) return;
    if (chunkGapMs) await delay(chunkGapMs);
  }
  if (!finish) { res.end(); return; }
  write(sseFrame({ type: 'content_block_stop', index: 0 }));
  write(sseFrame({ type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 20 } }));
  write(sseFrame({ type: 'message_stop' }));
  res.end();
}

for (const format of API_FORMATS) {
  test(`${format}: active buffered tool-call streaming keeps the first-token watchdog alive across middleware`, async t => {
    const args = { type: 'text', content: 'Streamed tool reply kept alive without premature handoff.' };
    const raw = JSON.stringify(args);
    const chunks = [raw.slice(0, 18), raw.slice(18, 38), raw.slice(38, 58), raw.slice(58)];
    const callId = `alive-${format}`;
    let finishedWriting = false;
    const { baseUrl } = await startSseServer(t, async res => {
      await writeChunkedToolStream(res, format, { id: callId, chunks, initialDelayMs: 90, chunkGapMs: 45, finish: true });
      finishedWriting = true;
    });
    const watchdog = createDeadlineWatchdog(220);
    t.after(() => watchdog.stop());
    const session = withUsageMiddleware(createModelSession({ model: 'fixture', apiFormat: format, baseUrl }));
    const agent = wireAgentTurnSession(session, watchdog);
    const result = agent.getExecutor(toolCallHistory).stream({ canceled: false, signal: watchdog.signal }, 'turn-alive', sendToUserTools);

    const emitted = [];
    let toolCallBeforeTerminal = false;
    try {
      for await (const part of result.fullStream) {
        if (part.type.startsWith('tool-call') && !finishedWriting) toolCallBeforeTerminal = true;
        emitted.push(part);
      }
    } finally {
      (await awaitToolCallTurn(callId))();
    }

    const calls = emitted.filter(part => part.type === 'tool-call');
    assert.equal(toolCallBeforeTerminal, false, 'tool calls must still wait for the terminal marker');
    assert.deepEqual(calls.map(part => [part.toolCallId, part.toolName, part.args]), [[callId, 'SendToUser', args]]);
    assert.ok(watchdog.resets >= 1, `expected watchdog reset during buffered tool streaming, got ${watchdog.resets}`);
    assert.equal(watchdog.getStreamOutputProduced(), false, 'buffered progress must not mark streamOutputProduced');
  });

  test(`${format}: silence, heartbeats, metadata, and whitespace-only tool deltas still trip the first-token watchdog`, async t => {
    const cases = [
      ['true silence', async res => {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        if (format === 'openai-responses') res.write(sseFrame({ type: 'response.created', response: { id: 'silent', model: 'fixture', status: 'in_progress' } }));
        if (format === 'anthropic') res.write(sseFrame({ type: 'message_start', message: { id: 'silent', model: 'fixture', usage: { input_tokens: 10 } } }));
        await delay(260);
        res.end();
      }],
      ['heartbeats and empty metadata', async res => {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        for (let step = 0; step < 7; step++) {
          if (res.writableEnded || res.destroyed) return;
          res.write(': keep-alive\n\n');
          if (format === 'openai-responses') {
            res.write(sseFrame({ type: step % 2 ? 'response.in_progress' : 'response.queued', response: { id: 'hb', model: 'fixture', status: 'in_progress' } }));
          } else if (format === 'openai') {
            res.write(sseFrame({ id: 'hb', model: 'fixture', choices: step % 2 ? [] : [{ index: 0, delta: {}, finish_reason: null }] }));
          } else {
            res.write(sseFrame({ type: 'ping' }));
          }
          await delay(35);
        }
        res.end();
      }],
      ['empty and whitespace-only tool argument deltas', async res => {
        await writeChunkedToolStream(res, format, {
          id: `ws-${format}`,
          chunks: ['', ' ', '   ', '\n\t', '  ', '\r\n', ' '],
          initialDelayMs: 25,
          chunkGapMs: 35,
          finish: false,
        });
      }],
    ];

    for (const [label, handler] of cases) {
      const { baseUrl } = await startSseServer(t, handler);
      const watchdog = createDeadlineWatchdog(150);
      try {
        const session = withUsageMiddleware(createModelSession({ model: 'fixture', apiFormat: format, baseUrl }));
        const agent = wireAgentTurnSession(session, watchdog);
        const result = agent.getExecutor(toolCallHistory).stream({ canceled: false, signal: watchdog.signal }, `stall-${label}`, sendToUserTools);
        const leaked = [];
        await assert.rejects(
          async () => {
            for await (const part of result.fullStream) leaked.push(part.type);
          },
          error => error?.name === 'FirstTokenStallError',
          `${format} ${label} must time out`,
        );
        assert.equal(watchdog.resets, 0, `${format} ${label} must not reset watchdog`);
        assert.deepEqual(leaked, [], `${format} ${label} must not leak stream parts`);
      } finally {
        watchdog.stop();
      }
    }
  });

  test(`${format}: stalling after initial tool progress still times out, mid-stream socket reset falls back once, and premature EOF rejects without leaking tools`, async t => {
    // 1. Mid-stream stall after real progress still hits FirstTokenStallError and leaks nothing.
    const { baseUrl: stallUrl } = await startSseServer(t, async res => {
      await writeChunkedToolStream(res, format, {
        id: `mid-stall-${format}`,
        chunks: ['{"type":"text",'],
        initialDelayMs: 40,
        chunkGapMs: 240,
        finish: false,
      });
    });
    const stallWatchdog = createDeadlineWatchdog(140);
    try {
      const session = withUsageMiddleware(createModelSession({ model: 'fixture', apiFormat: format, baseUrl: stallUrl }));
      const agent = wireAgentTurnSession(session, stallWatchdog);
      const result = agent.getExecutor(toolCallHistory).stream({ canceled: false, signal: stallWatchdog.signal }, 'mid-stall', sendToUserTools);
      const leaked = [];
      await assert.rejects(
        async () => { for await (const part of result.fullStream) leaked.push(part.type); },
        error => error?.name === 'FirstTokenStallError',
      );
      assert.equal(stallWatchdog.resets, 1);
      assert.deepEqual(leaked, []);
    } finally {
      stallWatchdog.stop();
    }

    // 2. Retryable transport failure mid-tool-arguments leaks 0 tools and cleanly falls back to backup once.
    const fallbackArgs = { type: 'text', content: 'Delivered cleanly from fallback.' };
    const fallbackId = `fb-${format}`;
    let primaryHits = 0;
    let fallbackHits = 0;
    const primarySrv = await startSseServer(t, async res => {
      primaryHits += 1;
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      if (format === 'openai-responses') {
        res.write(sseFrame({ type: 'response.created', response: { id: 'p1', model: 'primary', status: 'in_progress' } }));
        res.write(sseFrame({ type: 'response.output_item.added', output_index: 0, item: { type: 'function_call', id: 'fc_p', call_id: 'primary-call', name: 'SendToUser', arguments: '' } }));
        res.write(sseFrame({ type: 'response.function_call_arguments.delta', output_index: 0, item_id: 'fc_p', delta: '{"type":"text","content":"partial' }));
      } else if (format === 'openai') {
        res.write(sseFrame({ id: 'p1', model: 'primary', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'primary-call', function: { name: 'SendToUser', arguments: '{"type":"text","content":"partial' } }] }, finish_reason: null }] }));
      } else {
        res.write(sseFrame({ type: 'message_start', message: { id: 'p1', model: 'primary', usage: { input_tokens: 10 } } }));
        res.write(sseFrame({ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'primary-call', name: 'SendToUser', input: {} } }));
        res.write(sseFrame({ type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"type":"text","content":"partial' } }));
      }
      await delay(20);
      res.socket.destroy();
    });
    const fallbackSrv = await startSseServer(t, async res => {
      fallbackHits += 1;
      const raw = JSON.stringify(fallbackArgs);
      await writeChunkedToolStream(res, format, { id: fallbackId, chunks: [raw.slice(0, 20), raw.slice(20)], finish: true });
    });

    const fbWatchdog = fakeWatchdog();
    const session = withUsageMiddleware(createModelSession({
      model: 'primary',
      apiFormat: format,
      baseUrl: primarySrv.baseUrl,
      selectRequest: async () => ({
        model: 'primary',
        apiFormat: format,
        baseUrl: primarySrv.baseUrl,
        fallbacks: [{ model: 'backup', apiFormat: format, baseUrl: fallbackSrv.baseUrl }],
      }),
    }));
    const agent = wireAgentTurnSession(session, fbWatchdog);
    const result = agent.getExecutor(toolCallHistory).stream(library_context(), 'fallback-after-tool-delta', sendToUserTools);
    let parts;
    try {
      parts = await Array.fromAsync(result.fullStream);
    } finally {
      (await awaitToolCallTurn(fallbackId))();
    }
    const calls = parts.filter(part => part.type === 'tool-call');
    assert.equal(primaryHits, 1);
    assert.equal(fallbackHits, 1);
    assert.deepEqual(calls.map(part => [part.toolCallId, part.args]), [[fallbackId, fallbackArgs]]);
    assert.equal((await result.response).modelId, 'fixture');

    // 3. Clean premature EOF mid-tool-arguments rejects cleanly without leaking partial tools.
    const { baseUrl: eofUrl } = await startSseServer(t, async res => {
      await writeChunkedToolStream(res, format, {
        id: `eof-${format}`,
        chunks: ['{"type":"text","content":"truncated'],
        finish: false,
      });
    });
    const eofWatchdog = fakeWatchdog();
    const eofAgent = wireAgentTurnSession(
      withUsageMiddleware(createModelSession({ model: 'fixture', apiFormat: format, baseUrl: eofUrl })),
      eofWatchdog,
    );
    const eofLeaked = [];
    await assert.rejects(
      async () => {
        for await (const part of eofAgent.getExecutor(toolCallHistory).stream(library_context(), 'premature-eof', sendToUserTools).fullStream) {
          eofLeaked.push(part.type);
        }
      },
      /before a completion marker/,
    );
    assert.equal(eofWatchdog.resets, 1);
    assert.deepEqual(eofLeaked, []);
  });
}

test('buffered tool progress respects streamOutputProduced, cancellation, untracked executors, and broken watchdogs', async t => {
  const args = { type: 'text', content: 'Guardrail check.' };
  const raw = JSON.stringify(args);
  const { baseUrl } = await startSseServer(t, async res => {
    await writeChunkedToolStream(res, 'openai-responses', {
      id: `guard-${Math.random().toString(36).slice(2)}`,
      chunks: [raw.slice(0, 12), raw.slice(12)],
      finish: true,
    });
  });

  // 1. Once streamOutputProduced is true, watchdog is untouched.
  const watchdog = fakeWatchdog();
  watchdog.setStreamOutputProduced(true);
  const session = withUsageMiddleware(createModelSession({ model: 'fixture', apiFormat: 'openai-responses', baseUrl }));
  const agent = wireAgentTurnSession(session, watchdog);
  const r1 = await Array.fromAsync(agent.getExecutor(toolCallHistory).stream(library_context(), 't-1', sendToUserTools).fullStream);
  for (const call of r1.filter(p => p.type === 'tool-call')) (await awaitToolCallTurn(call.toolCallId))();
  assert.equal(watchdog.resets, 0);

  // 2. Canceled context never extends watchdog.
  watchdog.setStreamOutputProduced(false);
  const r2 = await Array.fromAsync(agent.getExecutor(toolCallHistory).stream({ canceled: true }, 't-2', sendToUserTools).fullStream);
  for (const call of r2.filter(p => p.type === 'tool-call')) (await awaitToolCallTurn(call.toolCallId))();
  assert.equal(watchdog.resets, 0);

  // 3. The untracked executor serves self-summary, which can run in the background beside a
  // silent main stream, so its tool deltas never extend the main attempt's deadline.
  const r3 = await Array.fromAsync(agent.getExecutorWithoutResolvedModelTracking(toolCallHistory).stream(library_context(), 't-3', sendToUserTools).fullStream);
  for (const call of r3.filter(p => p.type === 'tool-call')) (await awaitToolCallTurn(call.toolCallId))();
  assert.equal(watchdog.resets, 0);

  // 4. Throwing watchdog never breaks the model stream.
  const broken = { resetDeadline() { throw new Error('watchdog failed'); }, getStreamOutputProduced: () => false };
  const resilient = wireAgentTurnSession(withUsageMiddleware(createModelSession({ model: 'fixture', apiFormat: 'openai-responses', baseUrl })), broken);
  const r4 = await Array.fromAsync(resilient.getExecutor(toolCallHistory).stream(library_context(), 't-4', sendToUserTools).fullStream);
  const calls = r4.filter(p => p.type === 'tool-call');
  for (const call of calls) (await awaitToolCallTurn(call.toolCallId))();
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].args, args);
});

test('withBufferedToolStreamProgress throttles resets, sustains multi-interval streaming, ignores duplicate snapshots, and preserves incomplete/length integrity', async t => {
  const args = { type: 'text', content: 'Long streamed tool reply across multiple watchdog intervals.' };
  const raw = JSON.stringify(args);
  const tenChunks = Array.from({ length: 10 }, (_, idx) => {
    const start = Math.floor((idx * raw.length) / 10);
    const end = Math.floor(((idx + 1) * raw.length) / 10);
    return raw.slice(start, end);
  });

  // 1. Multi-interval sustained tool-call streaming survives past 2.5x firstTokenDeadlineMs.
  const multiId = 'multi-interval-call';
  const { baseUrl: multiUrl } = await startSseServer(t, async res => {
    await writeChunkedToolStream(res, 'openai-responses', {
      id: multiId,
      chunks: tenChunks,
      initialDelayMs: 60,
      chunkGapMs: 28,
      finish: true,
    });
  });
  const multiWatchdog = createDeadlineWatchdog(120);
  t.after(() => multiWatchdog.stop());
  const multiSession = withBufferedToolStreamProgress(
    withUsageMiddleware(createModelSession({ model: 'fixture', apiFormat: 'openai-responses', baseUrl: multiUrl })),
    multiWatchdog,
    { intervalMs: 25 },
  );
  let multiParts;
  try {
    multiParts = await Array.fromAsync(
      multiSession.getExecutor(toolCallHistory).stream({ canceled: false, signal: multiWatchdog.signal }, 'multi', sendToUserTools).fullStream,
    );
  } finally {
    (await awaitToolCallTurn(multiId))();
  }
  assert.deepEqual(multiParts.filter(p => p.type === 'tool-call').map(p => p.args), [args]);
  assert.ok(multiWatchdog.resets >= 3, `expected >=3 resets across intervals, got ${multiWatchdog.resets}`);
  assert.equal(multiWatchdog.getStreamOutputProduced(), false);

  // 2. Deterministic throttling + unthrottled verification that duplicate output_item.done snapshot adds 0 resets.
  let clock = 0;
  const throttleId = 'throttle-call';
  const unthrottledId = 'unthrottled-call';
  let snapshotHits = 0;
  const { baseUrl: throttleUrl } = await startSseServer(t, async res => {
    snapshotHits += 1;
    await writeChunkedToolStream(res, 'openai-responses', {
      id: snapshotHits === 1 ? throttleId : unthrottledId,
      chunks: ['{"type":', '"text",', '"content":', '"a', 'b"}'],
      finish: true,
    });
  });
  const throttledWatchdog = fakeWatchdog();
  const throttled = withBufferedToolStreamProgress(
    createModelSession({ model: 'fixture', apiFormat: 'openai-responses', baseUrl: throttleUrl }),
    throttledWatchdog,
    { now: () => (clock += 400), intervalMs: 1000 },
  );
  try {
    await Array.fromAsync(throttled.getExecutor(toolCallHistory).stream(library_context(), 'throttled', sendToUserTools).fullStream);
  } finally {
    (await awaitToolCallTurn(throttleId))();
  }
  // 5 non-whitespace deltas at clock=400,800,1200,1600,2000 -> resets at 400 and 1600 only.
  assert.equal(throttledWatchdog.resets, 2);

  const unthrottledWatchdog = fakeWatchdog();
  const unthrottled = withBufferedToolStreamProgress(
    createModelSession({ model: 'fixture', apiFormat: 'openai-responses', baseUrl: throttleUrl }),
    unthrottledWatchdog,
    { intervalMs: 0 },
  );
  try {
    await Array.fromAsync(unthrottled.getExecutor(toolCallHistory).stream(library_context(), 'unthrottled', sendToUserTools).fullStream);
  } finally {
    (await awaitToolCallTurn(unthrottledId))();
  }
  // With intervalMs=0, exactly 5 deltas fire resets and identical output_item.done adds 0.
  assert.equal(unthrottledWatchdog.resets, 5);

  // 3. Responses incomplete (max_output_tokens) after buffered progress still rejects with code 'length' and leaks 0 tools.
  const { baseUrl: incompleteUrl } = await startSseServer(t, async res => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(sseFrame({ type: 'response.created', response: { id: 'inc', model: 'fixture', status: 'in_progress' } }));
    res.write(sseFrame({ type: 'response.output_item.added', output_index: 0, item: { type: 'function_call', id: 'fc_inc', call_id: 'inc-call', name: 'SendToUser', arguments: '' } }));
    res.write(sseFrame({ type: 'response.function_call_arguments.delta', output_index: 0, item_id: 'fc_inc', delta: '{"type":"text","content":"cut' }));
    res.write(sseFrame({ type: 'response.incomplete', response: { id: 'inc', model: 'fixture', status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' } } }));
    res.end();
  });
  const incWatchdog = fakeWatchdog();
  const incSession = withBufferedToolStreamProgress(
    createModelSession({ model: 'fixture', apiFormat: 'openai-responses', baseUrl: incompleteUrl }),
    incWatchdog,
    { intervalMs: 0 },
  );
  const incLeaked = [];
  await assert.rejects(
    async () => {
      for await (const part of incSession.getExecutor(toolCallHistory).stream(library_context(), 'inc', sendToUserTools).fullStream) {
        incLeaked.push(part.type);
      }
    },
    error => error?.code === 'length',
  );
  assert.equal(incWatchdog.resets, 1);
  assert.deepEqual(incLeaked, []);

  // 4. Unusable session or watchdog passes through untouched.
  const dummy = { getModelId: () => 'm', getExecutor: () => ({ stream: () => ({}) }) };
  assert.equal(withBufferedToolStreamProgress(dummy, undefined), dummy);
  assert.equal(withBufferedToolStreamProgress(dummy, { resetDeadline() {} }), dummy);
  assert.equal(withBufferedToolStreamProgress(undefined, throttledWatchdog), undefined);
  const noExec = { getModelId: () => 'm' };
  assert.equal(withBufferedToolStreamProgress(noExec, throttledWatchdog), noExec);
});

test('buffered tool progress keeps numeric Chat call IDs and reused Anthropic indexes working, and rejects conflicting Responses arguments', async t => {
  const args = { type: 'text', content: 'Compatible stream shapes.' };
  const raw = JSON.stringify(args);
  async function run(format, frames) {
    const { baseUrl } = await startSseServer(t, async res => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      for (const frame of frames) res.write(sseFrame(frame));
      res.end();
    });
    const watchdog = fakeWatchdog();
    const session = withBufferedToolStreamProgress(createModelSession({ model: 'fixture', apiFormat: format, baseUrl }), watchdog, { intervalMs: 0 });
    const parts = await Array.fromAsync(session.getExecutor(toolCallHistory).stream(library_context(), `compat-${format}`, sendToUserTools).fullStream);
    const calls = parts.filter(part => part.type === 'tool-call');
    for (const call of calls) (await awaitToolCallTurn(call.toolCallId))();
    return { calls: calls.map(call => [call.toolCallId, call.args]), resets: watchdog.resets };
  }

  // Some OpenAI-compatible services number their call IDs.
  const chat = await run('openai', [
    { id: 'n1', model: 'fixture', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 7, function: { name: 'SendToUser', arguments: raw.slice(0, 10) } }] }, finish_reason: null }] },
    { id: 'n1', model: 'fixture', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: raw.slice(10) } }] }, finish_reason: null }] },
    { id: 'n1', model: 'fixture', choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] },
    '[DONE]',
  ]);
  assert.deepEqual(chat.calls, [['7', args]]);
  assert.equal(chat.resets, 2);

  // A gateway that reuses a finished text block's index for the tool call still works.
  const anthropic = await run('anthropic', [
    { type: 'message_start', message: { id: 'reuse', model: 'fixture', usage: { input_tokens: 10 } } },
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    { type: 'content_block_stop', index: 0 },
    { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'anth-reuse', name: 'SendToUser', input: {} } },
    { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: raw } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 5 } },
    { type: 'message_stop' },
  ]);
  assert.deepEqual(anthropic.calls, [['anth-reuse', args]]);
  assert.equal(anthropic.resets, 1);

  // Starting arguments that contradict deltas already received are rejected, not overwritten.
  await assert.rejects(run('openai-responses', [
    { type: 'response.created', response: { id: 'conflict', model: 'fixture', status: 'in_progress' } },
    { type: 'response.function_call_arguments.delta', output_index: 0, item_id: 'fc_c', delta: '{"type":"text",' },
    { type: 'response.output_item.added', output_index: 0, item: { type: 'function_call', id: 'fc_c', call_id: 'conflict-call', name: 'SendToUser', arguments: '{"type":"image",' } },
    { type: 'response.completed', response: { id: 'conflict', model: 'fixture', status: 'completed', usage: { input_tokens: 5, output_tokens: 5 } } },
  ]), /Conflicting model tool arguments/);
});

test('buffered tool progress rejects unidentified/duplicate/malformed frames and survives executor reuse and fullStream wrapping', async t => {
  // 1. Anthropic: content_block_start (even with non-empty input) never resets; duplicate index rejects; unidentified delta never resets.
  const { baseUrl: anthDupUrl } = await startSseServer(t, async res => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(sseFrame({ type: 'message_start', message: { id: 'm1', model: 'fixture', usage: { input_tokens: 10 } } }));
    res.write(sseFrame({ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'a1', name: 'SendToUser', input: { '': '' } } }));
    res.write(sseFrame({ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'a1', name: 'SendToUser', input: { a: '  ' } } }));
    res.end();
  });
  const anthDupWatchdog = fakeWatchdog();
  const anthDupSession = withBufferedToolStreamProgress(
    createModelSession({ model: 'fixture', apiFormat: 'anthropic', baseUrl: anthDupUrl }),
    anthDupWatchdog,
    { intervalMs: 0 },
  );
  await assert.rejects(
    async () => Array.fromAsync(anthDupSession.getExecutor(toolCallHistory).stream(library_context(), 'anth-dup', sendToUserTools).fullStream),
    /Duplicate model content block/,
  );
  assert.equal(anthDupWatchdog.resets, 0);

  const { baseUrl: anthNoIdUrl } = await startSseServer(t, async res => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(sseFrame({ type: 'message_start', message: { id: 'm2', model: 'fixture', usage: { input_tokens: 10 } } }));
    res.write(sseFrame({ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: '', name: 'SendToUser', input: { k: 'v' } } }));
    res.write(sseFrame({ type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"type":"text"}' } }));
    res.write(sseFrame({ type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: {}, name: 42, input: {} } }));
    res.write(sseFrame({ type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"type":"text"}' } }));
    res.write(sseFrame({ type: 'content_block_stop', index: 0 }));
    res.write(sseFrame({ type: 'content_block_stop', index: 1 }));
    res.write(sseFrame({ type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 5 } }));
    res.write(sseFrame({ type: 'message_stop' }));
    res.end();
  });
  const anthNoIdWatchdog = fakeWatchdog();
  const anthNoIdSession = withBufferedToolStreamProgress(
    createModelSession({ model: 'fixture', apiFormat: 'anthropic', baseUrl: anthNoIdUrl }),
    anthNoIdWatchdog,
    { intervalMs: 0 },
  );
  await assert.rejects(
    async () => Array.fromAsync(anthNoIdSession.getExecutor(toolCallHistory).stream(library_context(), 'anth-noid', sendToUserTools).fullStream),
    /Incomplete model tool call identity/,
  );
  assert.equal(anthNoIdWatchdog.resets, 0);

  // 2. OpenAI Chat: unidentified tool_calls deltas (missing/non-string id or name, or overlong name) produce 0 resets.
  const { baseUrl: chatNoIdUrl } = await startSseServer(t, async res => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(sseFrame({ id: 'c1', model: 'fixture', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: '{"x":1}' } }] }, finish_reason: null }] }));
    res.write(sseFrame({ id: 'c1', model: 'fixture', choices: [{ index: 0, delta: { tool_calls: [{ index: 1, id: 'call_bad', function: { name: 'x'.repeat(129), arguments: '{"x":2}' } }] }, finish_reason: null }] }));
    res.write(sseFrame({ id: 'c1', model: 'fixture', choices: [{ index: 0, delta: { tool_calls: [{ index: 2, id: {}, function: { name: 42, arguments: '{"x":3}' } }] }, finish_reason: null }] }));
    res.write(sseFrame({ id: 'c1', model: 'fixture', choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] }));
    res.write(sseFrame('[DONE]'));
    res.end();
  });
  const chatNoIdWatchdog = fakeWatchdog();
  const chatNoIdSession = withBufferedToolStreamProgress(
    createModelSession({ model: 'fixture', apiFormat: 'openai', baseUrl: chatNoIdUrl }),
    chatNoIdWatchdog,
    { intervalMs: 0 },
  );
  await assert.rejects(
    async () => Array.fromAsync(chatNoIdSession.getExecutor(toolCallHistory).stream(library_context(), 'chat-noid', sendToUserTools).fullStream),
    /invalid function name/,
  );
  assert.equal(chatNoIdWatchdog.resets, 0);

  // 3. OpenAI Responses: orphan delta before .added, .added repeating prior prefix, and missing/non-string identity produce 0 resets.
  const { baseUrl: respEdgeUrl } = await startSseServer(t, async res => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(sseFrame({ type: 'response.created', response: { id: 'r1', model: 'fixture', status: 'in_progress' } }));
    // Orphan delta with no prior output_item.added -> 0 resets; then .added repeating same prefix -> 0 resets.
    res.write(sseFrame({ type: 'response.function_call_arguments.delta', output_index: 0, item_id: 'fc_0', delta: '{"a":1}' }));
    res.write(sseFrame({ type: 'response.output_item.added', output_index: 0, item: { type: 'function_call', id: 'fc_0', call_id: 'resp-edge-call', name: 'SendToUser', arguments: '{"a":1}' } }));
    // Unidentified output_item.added (missing call_id, and non-string call_id) + deltas -> 0 resets.
    res.write(sseFrame({ type: 'response.output_item.added', output_index: 1, item: { type: 'function_call', id: 'fc_1', name: 'SendToUser', arguments: '' } }));
    res.write(sseFrame({ type: 'response.function_call_arguments.delta', output_index: 1, item_id: 'fc_1', delta: '{"b":2}' }));
    res.write(sseFrame({ type: 'response.output_item.added', output_index: 2, item: { type: 'function_call', id: 'fc_2', call_id: {}, name: 'SendToUser', arguments: '' } }));
    res.write(sseFrame({ type: 'response.function_call_arguments.delta', output_index: 2, item_id: 'fc_2', delta: '{"c":3}' }));
    res.write(sseFrame({ type: 'response.completed', response: { id: 'r1', model: 'fixture', status: 'completed', usage: { input_tokens: 5, output_tokens: 5 } } }));
    res.end();
  });
  const respEdgeWatchdog = fakeWatchdog();
  const respEdgeSession = withBufferedToolStreamProgress(
    createModelSession({ model: 'fixture', apiFormat: 'openai-responses', baseUrl: respEdgeUrl }),
    respEdgeWatchdog,
    { intervalMs: 0 },
  );
  await assert.rejects(
    async () => Array.fromAsync(respEdgeSession.getExecutor(toolCallHistory).stream(library_context(), 'resp-edge', sendToUserTools).fullStream),
    /invalid function name/,
  );
  assert.equal(respEdgeWatchdog.resets, 0);

  // 3b. Across all three formats, a non-string tool argument delta after valid JSON arguments rejects and never delivers a tool call.
  for (const format of API_FORMATS) {
    const { baseUrl: malformedUrl } = await startSseServer(t, async res => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      if (format === 'openai') {
        res.write(sseFrame({ id: 'm1', model: 'fixture', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: `mal-${format}`, function: { name: 'SendToUser', arguments: '{"type":"text","content":"ok"}' } }] }, finish_reason: null }] }));
        res.write(sseFrame({ id: 'm1', model: 'fixture', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: { bad: true } } }] }, finish_reason: null }] }));
        res.write(sseFrame({ id: 'm1', model: 'fixture', choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] }));
        res.write(sseFrame('[DONE]'));
      } else if (format === 'openai-responses') {
        res.write(sseFrame({ type: 'response.created', response: { id: 'm1', model: 'fixture', status: 'in_progress' } }));
        res.write(sseFrame({ type: 'response.output_item.added', output_index: 0, item: { type: 'function_call', id: 'fc_m', call_id: `mal-${format}`, name: 'SendToUser', arguments: '' } }));
        res.write(sseFrame({ type: 'response.function_call_arguments.delta', output_index: 0, item_id: 'fc_m', delta: '{"type":"text","content":"ok"}' }));
        res.write(sseFrame({ type: 'response.function_call_arguments.delta', output_index: 0, item_id: 'fc_m', delta: { bad: true } }));
        res.write(sseFrame({ type: 'response.completed', response: { id: 'm1', model: 'fixture', status: 'completed', usage: { input_tokens: 5, output_tokens: 5 } } }));
      } else {
        res.write(sseFrame({ type: 'message_start', message: { id: 'm1', model: 'fixture', usage: { input_tokens: 10 } } }));
        res.write(sseFrame({ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: `mal-${format}`, name: 'SendToUser', input: {} } }));
        res.write(sseFrame({ type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"type":"text","content":"ok"}' } }));
        res.write(sseFrame({ type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: { bad: true } } }));
        res.write(sseFrame({ type: 'content_block_stop', index: 0 }));
        res.write(sseFrame({ type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 5 } }));
        res.write(sseFrame({ type: 'message_stop' }));
      }
      res.end();
    });
    const malWatchdog = fakeWatchdog();
    const malSession = withBufferedToolStreamProgress(
      createModelSession({ model: 'fixture', apiFormat: format, baseUrl: malformedUrl }),
      malWatchdog,
      { intervalMs: 0 },
    );
    const leaked = [];
    await assert.rejects(
      async () => {
        for await (const part of malSession.getExecutor(toolCallHistory).stream(library_context(), `mal-${format}`, sendToUserTools).fullStream) {
          leaked.push(part.type);
        }
      },
      /Invalid model tool arguments/,
    );
    assert.deepEqual(leaked, [], `${format}: malformed non-string argument delta must never deliver a tool call`);
  }

  // 4. Shared/reused executor never cross-wires watchdogs across turns, and wrapping fullStream preserves the hook.
  const args = { type: 'text', content: 'Isolated across reused executor and wrapped stream.' };
  const raw = JSON.stringify(args);
  let reuseHits = 0;
  const { baseUrl: reuseUrl } = await startSseServer(t, async res => {
    reuseHits += 1;
    await writeChunkedToolStream(res, 'openai-responses', {
      id: `reuse-call-${reuseHits}`,
      chunks: [raw.slice(0, 15), raw.slice(15)],
      finish: true,
    });
  });
  const baseSession = createModelSession({ model: 'fixture', apiFormat: 'openai-responses', baseUrl: reuseUrl });
  const sharedExecutor = baseSession.getExecutor(toolCallHistory);
  const fullStreamWrappingSession = {
    getExecutor() {
      return {
        stream(...streamArgs) {
          const result = sharedExecutor.stream(...streamArgs);
          const original = result.fullStream;
          return {
            ...result,
            fullStream: (async function* () { yield* original; })(),
          };
        },
      };
    },
  };
  const reusedExecutorSession = { getExecutor: () => sharedExecutor };

  const w1 = fakeWatchdog();
  const w2 = fakeWatchdog();
  const s1 = withBufferedToolStreamProgress(reusedExecutorSession, w1, { intervalMs: 0 });
  const s2 = withBufferedToolStreamProgress(reusedExecutorSession, w2, { intervalMs: 0 });
  const e1 = s1.getExecutor(toolCallHistory);
  const e2 = s2.getExecutor(toolCallHistory);
  try {
    await Array.fromAsync(e1.stream(library_context(), 'reuse-1', sendToUserTools).fullStream);
  } finally {
    (await awaitToolCallTurn('reuse-call-1'))();
  }
  assert.equal(w1.resets, 2);
  assert.equal(w2.resets, 0);
  try {
    await Array.fromAsync(e2.stream(library_context(), 'reuse-2', sendToUserTools).fullStream);
  } finally {
    (await awaitToolCallTurn('reuse-call-2'))();
  }
  assert.equal(w1.resets, 2);
  assert.equal(w2.resets, 2);

  const wWrapped = fakeWatchdog();
  const wrappedSession = withBufferedToolStreamProgress(fullStreamWrappingSession, wWrapped, { intervalMs: 0 });
  try {
    await Array.fromAsync(wrappedSession.getExecutor(toolCallHistory).stream(library_context(), 'wrapped-stream', sendToUserTools).fullStream);
  } finally {
    (await awaitToolCallTurn('reuse-call-3'))();
  }
  assert.equal(wWrapped.resets, 2);
});

test('wrapCreateTurnSettle and wrapTurnRuntime bound closing nudges, rewrite prompt, and stamp sand.closing_send_nudge', async () => {
  const createSettle = wrapCreateTurnSettle((host) => {
    let endedOnSilentToolCalls = false;
    return {
      async settleCompletedTurn(args) {
        if (!host.isSubagentRunner && !args.hidden) {
          endedOnSilentToolCalls = detectSilentToolCallEnding(host.latestPromptMessages());
        }
      },
      buildResult(flags) {
        return {
          sentMessageCount: 0,
          reacted: false,
          aborted: Boolean(flags.aborted),
          ...(endedOnSilentToolCalls ? { endedOnSilentToolCalls: true } : {}),
        };
      },
    };
  });

  const nudgeSettle = createSettle({
    isSubagentRunner: false,
    latestPromptMessages: () => [
      { role: 'user', content: CLOSING_SEND_NUDGE_PROMPT },
      { role: 'assistant', content: [toolCall('CallMcpTool', 'mcp-verify')] },
      toolResult('CallMcpTool', 'mcp-verify'),
    ],
  }, {});
  await nudgeSettle.settleCompletedTurn({ hidden: true, trimmedPrompt: CLOSING_SEND_NUDGE_PROMPT });
  assert.equal(nudgeSettle.buildResult({ aborted: false }).endedOnSilentToolCalls, true);

  const bgSettle = createSettle({
    isSubagentRunner: false,
    latestPromptMessages: () => [
      { role: 'user', content: 'Run scheduled maintenance.' },
      { role: 'assistant', content: [toolCall('SendToUser', 's-1')] },
      toolResult('SendToUser', 's-1'),
      { role: 'assistant', content: [toolCall('BoxShell', 'sh-1')] },
      toolResult('BoxShell', 'sh-1'),
    ],
  }, {});
  await bgSettle.settleCompletedTurn({ hidden: true, trimmedPrompt: 'Run scheduled maintenance.' });
  assert.equal(bgSettle.buildResult({ aborted: false }).endedOnSilentToolCalls, undefined);

  const ORIGINAL_CLOSING_PROMPT =
    'Your previous turn acknowledged the user and then ran tool calls, but ended without a follow-up SendToUser — the last thing the user saw is that opening acknowledgement.';
  const REPLY_NUDGE_PROMPT = 'You never called SendToUser that turn.';
  const traceCalls = [];
  const setTurnTraceAttributes = (trace, attrs) => traceCalls.push({ trace, attrs });

  class FakeTurnRuntime {
    constructor(tm) { this.tm = tm; }
    async ensureUserReply(runner, result, _session, _epoch, _ackToken, _traceCtx, turnTrace) {
      let latest = result;
      let attempts = 0;
      while (latest.sentMessageCount === 0 && !latest.reacted && attempts < 2) {
        attempts += 1;
        latest = await runner.run(REPLY_NUDGE_PROMPT, { hidden: true });
      }
      if (latest.endedOnSilentToolCalls === true) {
        setTurnTraceAttributes(turnTrace, { 'sand.closing_send_nudge': true });
        latest = await runner.run(ORIGINAL_CLOSING_PROMPT, { hidden: true });
      }
      return { result: latest, replyNudgeAttempts: attempts, deliveryOwed: false, streamOutputProduced: true };
    }
  }
  wrapTurnRuntime(FakeTurnRuntime, { setTurnTraceAttributes });

  const telemetryCalls = [];
  const runtime = new FakeTurnRuntime({
    sendPipeline: { currentTurnEpoch: () => 7 },
    telemetry: { reportClosingSendNudge: evt => telemetryCalls.push(evt) },
  });

  // Recovers on 2nd closing nudge; both closing nudges use rewritten prompt and stamp trace attribute.
  const seenPrompts = [];
  const runs = [
    { sentMessageCount: 0, reacted: false, aborted: false, endedOnSilentToolCalls: true, streamOutputProduced: true },
    { sentMessageCount: 1, reacted: false, aborted: false, streamOutputProduced: true },
  ];
  const turnTrace = { id: 'trace-1' };
  const settled = await runtime.ensureUserReply(
    {
      run: async prompt => {
        seenPrompts.push(prompt);
        return runs.shift();
      },
    },
    { sentMessageCount: 2, reacted: false, aborted: false, endedOnSilentToolCalls: true, streamOutputProduced: true },
    { id: 'bot-1' },
    7,
    undefined,
    undefined,
    turnTrace,
  );
  assert.deepEqual(seenPrompts, [CLOSING_SEND_NUDGE_PROMPT, CLOSING_SEND_NUDGE_PROMPT]);
  assert.equal(settled.result.sentMessageCount, 1);
  assert.equal(telemetryCalls.length, 1);
  assert.equal(traceCalls.length, 2);
  assert.deepEqual(traceCalls.map(c => c.attrs), [
    { 'sand.closing_send_nudge': true },
    { 'sand.closing_send_nudge': true },
  ]);

  // Never exceeds MAX_CLOSING_SEND_NUDGES (2) even if every nudge ends silently.
  assert.equal(MAX_CLOSING_SEND_NUDGES, 2);
  let capCalls = 0;
  const capped = await runtime.ensureUserReply(
    {
      run: async () => {
        capCalls += 1;
        return { sentMessageCount: 0, reacted: false, aborted: false, endedOnSilentToolCalls: true };
      },
    },
    { sentMessageCount: 1, reacted: false, aborted: false, endedOnSilentToolCalls: true },
    { id: 'bot-1' },
    7,
  );
  assert.equal(capCalls, MAX_CLOSING_SEND_NUDGES);
  assert.equal(capped.result.endedOnSilentToolCalls, true);
});

test('RunLifecycle and resolveNamedActivityHold keep thinking activity visible at start and across mid-turn SendToUser', () => {
  const initialHold = { heldActivity: undefined, heldSinceMs: 0 };
  const originalResolve = (update, state) => {
    if (update.type === 'send-message' || update.type === 'turn-ended') {
      return { transition: { type: 'clear' }, state: initialHold };
    }
    return { transition: { type: 'keep' }, state };
  };
  const resolveHold = wrapResolveNamedActivityHold(originalResolve, initialHold);

  const midTurn = resolveHold({ type: 'send-message' }, { heldActivity: { kind: 'tool', tool: 'CallMcpTool' }, heldSinceMs: 10 }, 20, 2500);
  assert.deepEqual(midTurn, { transition: { type: 'set', activity: THINKING_ACTIVITY }, state: initialHold });

  const ended = resolveHold({ type: 'turn-ended' }, initialHold, 30, 2500);
  assert.deepEqual(ended, { transition: { type: 'clear' }, state: initialHold });

  const emittedActivities = [];
  class FakeRunLifecycle {
    inFlightRunCounts = new Map();
    sessionActivities = new Map();
    beginSessionRun(session) {
      const count = this.inFlightRunCounts.get(session) ?? 0;
      this.inFlightRunCounts.set(session, count + 1);
      emittedActivities.push(this.sessionActivities.get(session.id));
    }
  }
  wrapRunLifecycle(FakeRunLifecycle);
  const lifecycle = new FakeRunLifecycle();
  const session = { id: 'bot-a' };

  lifecycle.beginSessionRun(session);
  assert.deepEqual(emittedActivities, [THINKING_ACTIVITY]);

  const toolActivity = { kind: 'tool', tool: 'CallMcpTool', callId: 'c-1' };
  lifecycle.sessionActivities.set('bot-a', toolActivity);
  lifecycle.beginSessionRun(session);
  assert.deepEqual(emittedActivities[1], toolActivity);
});

test('createHarnessModelErrorMapper maps length truncation to OutputTokensLimitExceededError when available', () => {
  class ConnectError extends Error {}
  class ActionRequiredError extends Error {}
  class NonRetriableError extends Error {}
  class OutputTokensLimitExceededError extends Error {
    constructor(message) { super(message); this.name = 'OutputTokensLimitExceededError'; }
  }
  const Code = { ResourceExhausted: 8, Unavailable: 14, Internal: 13 };

  const viaEngineBindings = createHarnessModelErrorMapper({
    ConnectError,
    ActionRequiredError,
    NonRetriableError,
    Code,
    getEngineRecoveryBindings: () => ({ OutputTokensLimitExceededError }),
  });
  const sourceError = new ModelRequestError('Model response stopped with max_tokens', { code: 'length' });
  const mapped = viaEngineBindings(sourceError);
  assert.ok(mapped instanceof OutputTokensLimitExceededError);
  assert.equal(mapped.cause, sourceError);

  const fallback = createHarnessModelErrorMapper({ ConnectError, ActionRequiredError, NonRetriableError, Code });
  assert.ok(fallback(sourceError) instanceof NonRetriableError);
});

test('recovery constructors and wrappers fail fast when required anchors are missing', async () => {
  assert.throws(() => wrapActionHandler(class { runStep() {} }), /runModelOnlyStep/);
  assert.throws(() => wrapActionHandler(class { runStep() {} runModelOnlyStep() {} }), /runWithMaxTokensRetry/);
  assert.throws(() => wrapCreateTurnAgentComposition(null), /createTurnAgentComposition/);
  assert.throws(() => wrapResolveNamedActivityHold(null), /resolveNamedActivityHold/);

  assert.throws(
    () => constructRecoveredEngine({ getEngineRecoveryBindings: () => ({}) }, tmpdir()),
    /hasProjectSendMessageReminderForCurrentRequest/,
  );
  assert.throws(
    () => constructRecoveredEngine({
      getEngineRecoveryBindings: () => ({
        hasProjectSendMessageReminderForCurrentRequest: () => false,
        createProjectSendMessageVisibilityReminder: () => ({}),
        fromRedactedCoreMessages: msgs => msgs,
        PrivacyCapability: { UNSAFE_ALWAYS_ALLOWED: 'unsafe' },
      }),
    }, tmpdir()),
    /NonRetriableError/,
  );
  assert.throws(
    () => constructRecoveredHarness({ getHarnessRecoveryBindings: () => ({}) }, tmpdir()),
    /AnysphereAgent/,
  );
  await assert.rejects(
    () => installRecoveredHostExecutionAndSession({
      hostExecutionRecoveryPlan: { modules: [] },
      hostSessionRecoveryPlan: { modules: [] },
      getHostExecutionRecoveryBindings: () => ({ SandAgentRunner: class {} }),
      getHostSessionRecoveryBindings: () => ({}),
    }, tmpdir()),
    /resolveNamedActivityHold/,
  );
});

test('recovered host-flow, engine, and harness constructors apply turn-continuity overrides end to end', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'prokbot-continuity-'));
  try {
    await writeFile(join(dir, 'flow.mjs'), `
      export function createRecoveredModule({ turnEndedOnSilentToolCalls }) {
        return {
          createTurnSettle(host) {
            let endedOnSilentToolCalls = false;
            return {
              async settleCompletedTurn(args) {
                if (!host.isSubagentRunner && !args.hidden) endedOnSilentToolCalls = turnEndedOnSilentToolCalls(host.latestPromptMessages());
              },
              buildResult() { return { endedOnSilentToolCalls }; },
            };
          },
        };
      }
    `);
    await writeFile(join(dir, 'engine.mjs'), `
      export function createRecoveredModule({ hasProjectSendMessageReminderForCurrentRequest, createProjectSendMessageVisibilityReminder }) {
        class AbstractUserMessageActionHandler {
          async runStep(_ctx, turn, executor) {
            return {
              hasSend: turn.hasSendMessageCall(),
              reminded: hasProjectSendMessageReminderForCurrentRequest(executor.getMessages()),
              reminderText: createProjectSendMessageVisibilityReminder().content,
            };
          }
          async runModelOnlyStep() { return {}; }
          async runWithMaxTokensRetry(_ctx, _exec, fn, budget) { return fn({}, { outputTokenLimitRetryCount: 0, emptyResponseRetryTurnBudget: budget }); }
        }
        return { AbstractUserMessageActionHandler };
      }
    `);
    await writeFile(join(dir, 'harness.mjs'), `
      export function createRecoveredModule({ AnysphereAgent }) {
        return {
          createTurnAgentComposition(host) {
            return {
              buildAgentForRun(_s, _b, turnScope) {
                return new AnysphereAgent({ featureFlags: { userMessageTimestamps: true } }, { host, turnScope });
              },
            };
          },
        };
      }
    `);

    const flow = await constructRecoveredHostFlow({
      hostFlowRecoveryPlan: {
        modules: [{ name: 'flow.mjs', dependencies: ['turnEndedOnSilentToolCalls'], recoveredDependencies: [], originalDependencies: ['turnEndedOnSilentToolCalls'], exports: ['createTurnSettle'] }],
      },
      getHostFlowRecoveryBindings: () => ({
        runTurnMemory: () => {},
        turnEndedOnSilentToolCalls: () => false,
      }),
    }, dir);
    const settle = flow.bindings.createTurnSettle({
      isSubagentRunner: false,
      latestPromptMessages: () => [
        { role: 'user', content: 'Write issue and comment.' },
        { role: 'assistant', content: [toolCall('SendToUser', 's1')] },
        toolResult('SendToUser', 's1'),
        { role: 'assistant', content: [toolCall('SendToUser', 's2')] },
        toolResult('SendToUser', 's2'),
        { role: 'assistant', content: [toolCall('CallMcpTool', 'm1')] },
        toolResult('CallMcpTool', 'm1'),
      ],
    }, {});
    await settle.settleCompletedTurn({ hidden: false, trimmedPrompt: 'Write issue and comment.' });
    assert.equal(settle.buildResult().endedOnSilentToolCalls, true);

    const engine = await constructRecoveredEngine({
      NonRetriableError: class extends Error {},
      engineRecoveryPlan: {
        modules: [{
          name: 'engine.mjs',
          dependencies: ['hasProjectSendMessageReminderForCurrentRequest', 'createProjectSendMessageVisibilityReminder'],
          recoveredDependencies: [],
          originalDependencies: ['hasProjectSendMessageReminderForCurrentRequest', 'createProjectSendMessageVisibilityReminder'],
          exports: ['AbstractUserMessageActionHandler'],
        }],
      },
      getEngineRecoveryBindings: () => ({
        fromRedactedCoreMessages: msgs => msgs,
        PrivacyCapability: { UNSAFE_ALWAYS_ALLOWED: 'unsafe' },
        hasProjectSendMessageReminderForCurrentRequest: () => true,
        createProjectSendMessageVisibilityReminder: () => ({
          role: 'user',
          content: 'legacy SendMessage',
          providerOptions: { cursor: { projectSendMessageReminder: true } },
        }),
      }),
    }, dir);
    const handler = new engine.bindings.AbstractUserMessageActionHandler();
    const step = await handler.runStep({}, { hasSendMessageCall: () => true }, {
      getMessages: () => [
        { role: 'user', content: 'old', providerOptions: { cursor: { projectSendMessageReminder: true } } },
        toolResult('CallMcpTool', 'm2'),
      ],
    });
    assert.equal(step.hasSend, false);
    assert.equal(step.reminded, false);
    assert.match(step.reminderText, /SendToUser/);

    class BaseAgent { constructor(config) { this.config = config; } }
    const harness = await constructRecoveredHarness({
      harnessRecoveryPlan: {
        modules: [{ name: 'harness.mjs', dependencies: ['AnysphereAgent'], recoveredDependencies: [], originalDependencies: ['AnysphereAgent'], exports: ['createTurnAgentComposition'] }],
      },
      getHarnessRecoveryBindings: () => ({ AnysphereAgent: BaseAgent }),
    }, dir);
    const userBuilt = harness.bindings.createTurnAgentComposition({ isSubagentRunner: false }).buildAgentForRun({}, {}, {});
    assert.ok(userBuilt instanceof BaseAgent);
    assert.equal(userBuilt.config.featureFlags.enableEmptyResponseRetry, true);
    const quietBuilt = harness.bindings.createTurnAgentComposition({ isSubagentRunner: false }).buildAgentForRun({}, {}, { isSilenceAllowed: true });
    assert.equal(quietBuilt.config.featureFlags.enableEmptyResponseRetry, false);

    await writeFile(join(dir, 'exec.mjs'), `
      export function createRecoveredModule({ resolveNamedActivityHold, INITIAL_NAMED_ACTIVITY_HOLD_STATE }) {
        class RunLifecycle {
          inFlightRunCounts = new Map();
          sessionActivities = new Map();
          beginSessionRun(session) {
            this.inFlightRunCounts.set(session, (this.inFlightRunCounts.get(session) ?? 0) + 1);
            return this.sessionActivities.get(session.id);
          }
          checkSendMessage() {
            return resolveNamedActivityHold({ type: 'send-message' }, INITIAL_NAMED_ACTIVITY_HOLD_STATE, 100, 2500);
          }
        }
        class TurnRuntime {
          constructor(tm) { this.tm = tm; }
          async ensureUserReply(runner, result) {
            const latest = result.endedOnSilentToolCalls ? await runner.run('first without a follow-up SendToUser', { hidden: true }) : result;
            return { result: latest, replyNudgeAttempts: 0, deliveryOwed: false, streamOutputProduced: true };
          }
        }
        return { RunLifecycle, TurnRuntime };
      }
    `);
    await writeFile(join(dir, 'session.mjs'), `
      export function createRecoveredModule() {
        return { sessionMarker() { return 'ok'; } };
      }
    `);
    let installedExecution;
    const initialHold = { heldActivity: undefined, heldSinceMs: 0 };
    await installRecoveredHostExecutionAndSession({
      hostExecutionRecoveryPlan: {
        modules: [{
          name: 'exec.mjs',
          dependencies: ['resolveNamedActivityHold', 'INITIAL_NAMED_ACTIVITY_HOLD_STATE'],
          recoveredDependencies: [],
          originalDependencies: ['resolveNamedActivityHold', 'INITIAL_NAMED_ACTIVITY_HOLD_STATE'],
          exports: ['RunLifecycle', 'TurnRuntime'],
        }],
      },
      hostSessionRecoveryPlan: {
        modules: [{
          name: 'session.mjs',
          dependencies: [],
          recoveredDependencies: [],
          originalDependencies: [],
          exports: ['sessionMarker'],
        }],
      },
      getHostExecutionRecoveryBindings: () => ({
        SandAgentRunner: class {},
        INITIAL_NAMED_ACTIVITY_HOLD_STATE: initialHold,
        setTurnTraceAttributes: () => {},
        resolveNamedActivityHold: (update) => ({ transition: { type: update.type === 'turn-ended' ? 'clear' : 'keep' }, state: initialHold }),
      }),
      getHostSessionRecoveryBindings: () => ({}),
      installRecoveredHostSession: () => ['sessionMarker'],
      installRecoveredHostExecution: bindings => { installedExecution = bindings; return ['RunLifecycle', 'TurnRuntime']; },
    }, dir);
    const lifecycle = new installedExecution.RunLifecycle();
    assert.deepEqual(lifecycle.beginSessionRun({ id: 'bot-1' }), THINKING_ACTIVITY);
    assert.deepEqual(lifecycle.checkSendMessage().transition, { type: 'set', activity: THINKING_ACTIVITY });
    let execRuns = 0;
    const tr = new installedExecution.TurnRuntime({
      sendPipeline: { currentTurnEpoch: () => 1 },
      telemetry: { reportClosingSendNudge: () => {} },
    });
    const execSettled = await tr.ensureUserReply(
      {
        run: async () => {
          execRuns += 1;
          return execRuns === 1
            ? { sentMessageCount: 0, reacted: false, aborted: false, endedOnSilentToolCalls: true }
            : { sentMessageCount: 1, reacted: false, aborted: false };
        },
      },
      { sentMessageCount: 2, reacted: false, aborted: false, endedOnSilentToolCalls: true },
      { id: 'bot-1' },
      1,
    );
    assert.equal(execRuns, 2);
    assert.equal(execSettled.result.sentMessageCount, 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

const hostSeedDir = process.env.PROKBOT_TEST_HOST_SEED ?? '';

test('pinned d0a4baa Host core installs turn-continuity wrappers cleanly and handles update_state / retry caps', { skip: !hostSeedDir && 'set PROKBOT_TEST_HOST_SEED to run the generated Host integration check' }, async () => {
  const relDir = join(hostSeedDir, 'release-reliability');
  const require = createRequire(import.meta.url);
  const library = require(join(relDir, 'host-library-reliable.cjs'));
  const core = await loadRecoveredHostCore(library, relDir);
  assert.equal(core.mode, 'recovered');

  // Verify real createTurnSettle ignores update_state after SendToUser.
  const { createTurnSettle } = library.getHarnessRecoveryBindings();
  const settle = createTurnSettle({
    isSubagentRunner: false,
    isRunSuperseded: () => false,
    latestPromptMessages: () => [
      { role: 'user', content: 'Remember that I like coffee.' },
      { role: 'assistant', content: [toolCall('SendToUser', 's-1'), toolCall('update_state', 'u-1')] },
      toolResult('SendToUser', 's-1'),
      toolResult('update_state', 'u-1'),
    ],
  }, {});
  await settle.settleCompletedTurn({
    finalState: { turnTimings: [] },
    turnStartedAtMs: Date.now(),
    hidden: false,
    trimmedPrompt: 'Remember that I like coffee.',
    skipLabeling: true,
  });
  assert.equal(settle.buildResult({ aborted: false }).endedOnSilentToolCalls, undefined);

  // Verify real TurnRuntime.ensureUserReply caps closing nudges at MAX_CLOSING_SEND_NUDGES (2).
  const { TurnRuntime } = library.getHostExecutionRecoveryBindings();
  let nudgeCount = 0;
  const tr = new TurnRuntime({
    sendPipeline: { currentTurnEpoch: () => 42 },
    telemetry: { reportClosingSendNudge: () => {} },
  });
  const settled = await tr.ensureUserReply(
    {
      run: async prompt => {
        nudgeCount += 1;
        assert.equal(prompt, CLOSING_SEND_NUDGE_PROMPT);
        return { sentMessageCount: 0, reacted: false, aborted: false, endedOnSilentToolCalls: true };
      },
    },
    { sentMessageCount: 1, reacted: false, aborted: false, endedOnSilentToolCalls: true },
    { id: 'bot-real' },
    42,
  );
  assert.equal(nudgeCount, MAX_CLOSING_SEND_NUDGES);
  assert.equal(settled.result.endedOnSilentToolCalls, true);

  // Verify real AbstractUserMessageActionHandler.runWithMaxTokensRetry stops after MAX_OUTPUT_TOKEN_RETRIES_PER_STEP
  // with an error the Runner treats as terminal.
  const { AbstractUserMessageActionHandler } = library.getEngineRecoveryBindings();
  const mapError = createHarnessModelErrorMapper(library);
  const protoHandler = Object.create(AbstractUserMessageActionHandler.prototype);
  protoHandler.config = {};
  const appended = [];
  let tokenLimitAttempts = 0;
  await assert.rejects(
    () => protoHandler.runWithMaxTokensRetry(
      library.createContext(),
      { appendMessages: msgs => appended.push(...msgs) },
      async () => {
        tokenLimitAttempts += 1;
        throw mapError(new ModelRequestError('Model response stopped with max_tokens', { code: 'length' }));
      },
      { retriesUsed: 0 },
    ),
    error => error instanceof library.NonRetriableError && /max_tokens/.test(error.message),
  );
  assert.equal(tokenLimitAttempts, MAX_OUTPUT_TOKEN_RETRIES_PER_STEP + 1);
  assert.equal(appended.length, 1);

  // The voice-call exemption reads the request source that the original turn shell
  // records before it builds the agent; the original voice runtime tags its turns.
  const runShell = await readFile(join(relDir, 'harness-turn-run-shell.mjs'), 'utf8');
  const recorded = runShell.indexOf('host.setActiveTurnRequestSource(turnRequestSource)');
  assert.ok(recorded >= 0 && recorded < runShell.indexOf('host.turnAgentComposition.buildAgentForRun('));
  const runner = await readFile(join(relDir, 'harness-sand-agent-runner.mjs'), 'utf8');
  const composition = runner.slice(runner.indexOf('this.turnAgentComposition = createTurnAgentComposition({'),
    runner.indexOf('this.runShell = createTurnRunShell({'));
  assert.match(composition, /activeTurnRequestSource: \(\) => this\.activeTurnRequestSource/);
  assert.match(await readFile(join(relDir, 'host-library-reliable.cjs'), 'utf8'),
    /hidden: true,\s*requestSource: "voice-call"/);
});

test('pinned d0a4baa engine reads SendToUser delivery only where the step wrapper controls it', { skip: !hostSeedDir && 'set PROKBOT_TEST_HOST_SEED to run the generated Host integration check' }, async () => {
  const relDir = join(hostSeedDir, 'release-reliability');
  const methods = [];
  for (let index = 1; index <= 6; index++) {
    methods.push(await readFile(join(relDir, `engine-abstract-user-message-action-handler-methods-${index}.mjs`), 'utf8'));
  }
  const engine = methods.join('\n');
  // Exactly two readers, both behind the rollout gate: the missing-SendToUser retry and the
  // empty-response retry. wrapActionHandler sets both inputs for the step.
  assert.equal(engine.match(/\.hasSendMessageCall\(\)/g)?.length, 2);
  assert.match(engine, /this\.config\.featureFlags\?\.sandSendMessageDeliveryOwed === false \|\| args\.isSimulatedUserMessage \|\| args\.turn\.hasSendMessageCall\(\)/);
  assert.match(engine, /const sendMessageCallRequirementSatisfied = hasSendMessageCapability && this\.config\.featureFlags\?\.sandSendMessageDeliveryOwed !== false && \(turn\.hasSendMessageCall\(\)/);
  assert.match(engine, /const shouldRetry = isRetryEnabled && .*!sendMessageCallRequirementSatisfied/);
  // The turn agent takes the gate from the Host experiments, where it is off by default.
  const composition = await readFile(join(relDir, 'harness-turn-agent-composition.mjs'), 'utf8');
  assert.match(composition, /sandSendMessageDeliveryOwed: host\.gates\.sendMessageDeliveryOwed\(\)/);
  const library = await readFile(join(relDir, 'host-library-reliable.cjs'), 'utf8');
  assert.match(library, /sand_send_message_delivery_owed: \{\s*client: true,\s*default: false\s*\}/);
  assert.match(library, /sendMessageDeliveryOwed: gate\("sand_send_message_delivery_owed"\)/);

  // The Bot's subagent tool is named Task, and a background run answers with these notices.
  assert.match(library, /function createSandPromptModelInfo\(modelName\) \{\s*return \{\s*vendor: "openai",\s*modelName,\s*promptVersion: "latest"/);
  assert.match(library, /if \(isCodexPromptVersion\(parentModelInfo\.promptVersion\)\) \{\s*return "Subagent";\s*\}\s*return "Task";/);
  const notices = library.slice(library.indexOf('function formatSubagentBackgroundMessage('), library.indexOf('function buildClientContinuationConfig('));
  for (const prefix of BACKGROUND_TASK_RESULT_PREFIXES) assert.ok(notices.includes(`intro = "${prefix}`), prefix);
  assert.match(library, /if \(taskSuccess\.backgroundReason !== SubagentBackgroundReason\.UNSPECIFIED\) \{\s*const statusText = formatSubagentBackgroundMessage\(/);
  assert.match(library, /return createStringResult\(fullText, taskResult\.result\.case === "error"\);/);

  // The Host fences every turn tool's result by default; the notice is recognized through the real fence.
  assert.match(library, /sand_spotlight: \{\s*client: true,\s*default: true\s*\}/);
  assert.match(library, /spotlight: \(\) => resolveSpotlightEnabled\(env\.SAND_SPOTLIGHT, gate\("sand_spotlight"\)\)/);
  assert.match(library, /const contextHintedTools = [^\n]+\n\s*return fencedToolSet\(/);
  const require = createRequire(import.meta.url);
  const { spotlightToolResultContent } = require(join(relDir, 'host-library-reliable.cjs')).getPromptToolsRecoveryBindings();
  for (const notice of [`${BACKGROUND_TASK_RESULT_PREFIXES[0]} It continues on its own.\n\nAgent ID: agent-1`,
    `${BACKGROUND_TASK_RESULT_PREFIXES[1]} It is still running; you can continue with other work.`]) {
    const content = spotlightToolResultContent('Task', [{ type: 'text', text: notice }]);
    assert.match(content[0].text, /^<cursor_untrusted_data_1337 source="Task">$/);
    // The engine stores the joined text as the result and the parts as experimental content.
    const part = { type: 'tool-result', toolName: 'Task', toolCallId: 'task-1',
      result: content.filter(item => item.type === 'text').map(item => item.text).join('\n'), experimental_content: content };
    const message = { role: 'tool', content: [part], providerOptions: { cursor: { highLevelToolCallResult: { isError: false } } } };
    assert.equal(isBackgroundTaskDispatch(message, part), true);
    assert.equal(isBackgroundTaskDispatch(message, { ...part, result: undefined }), true);
  }
  const output = spotlightToolResultContent('Task', [{ type: 'text', text: 'This is the output of the subagent:\n\nDone.' }]);
  assert.equal(isBackgroundTaskDispatch(undefined, { type: 'tool-result', toolName: 'Task', toolCallId: 'task-2',
    result: output.map(item => item.text).join('\n') }), false);
});

test('pinned d0a4baa stream attempt keeps a streaming summary alive past the first-token deadline', { skip: !hostSeedDir && 'set PROKBOT_TEST_HOST_SEED to run the generated Host integration check' }, async () => {
  const require = createRequire(import.meta.url);
  const library = require(join(hostSeedDir, 'release-reliability', 'host-library-reliable.cjs'));
  const { createStreamAttempt, createStreamWatchdog } = library.getHarnessRecoveryBindings();
  // Scaled down: a 150 ms first-token deadline and a summary that streams for ~400 ms.
  const deadlineMs = 150;
  async function runSummaryTurn({ tap, parts, gapMs }) {
    const watchdog = createStreamWatchdog();
    let starts = 0;
    const attempt = createStreamAttempt({
      ctx: library.createContext(),
      streamTuning: { deadlineOverrides: { firstTokenDeadlineMs: deadlineMs },
        overloadRetry: { maxAttempts: 1, baseDelayMs: 0, maxDelayMs: 0 } },
      hidden: true,
      startStream: async attemptCtx => {
        starts += 1;
        const session = fakeSummarySession(parts, { gapMs });
        const summarization = tap ? withSummaryStreamProgress(session, watchdog, { intervalMs: 10 }) : session;
        watchdog.resetDeadline(); // summaryStarted, as the original lifecycle listener does
        const result = summarization.getExecutor([]).stream(attemptCtx);
        for await (const _part of result.fullStream) { /* the original handler ignores chunks */ }
        watchdog.resetDeadline(); // summaryCompleted
        return { summarized: true };
      },
      persistCheckpoint: async () => {},
      getStreamOutputProduced: watchdog.getStreamOutputProduced,
      setStreamOutputProduced: watchdog.setStreamOutputProduced,
      streamDeadlineConfig: () => ({}),
      setDeadlineHooks: watchdog.setDeadlineHooks,
      clearDeadlineHooksIf: watchdog.clearDeadlineHooksIf,
      setTraceAttributes() {}, reportTurnRetry() {}, emitRetrying() {},
    });
    try { return { state: await attempt.run(), starts, produced: watchdog.getStreamOutputProduced() }; }
    catch (error) { return { error, starts }; }
  }
  const streaming = Array.from({ length: 8 }, (_, index) => ({ type: index % 2 ? 'text-delta' : 'reasoning', textDelta: `chunk ${index}` }));

  // Original behavior: the summary keeps streaming but is cut as a first-token stall.
  const original = await runSummaryTurn({ tap: false, parts: streaming, gapMs: 50 });
  assert.equal(original.error?.name, 'FirstTokenStallError');

  // With summary progress the same attempt completes, and stream-output state is untouched.
  const fixed = await runSummaryTurn({ tap: true, parts: streaming, gapMs: 50 });
  assert.equal(fixed.error, undefined);
  assert.deepEqual(fixed.state, { summarized: true });
  assert.equal(fixed.starts, 1);
  assert.equal(fixed.produced, false);

  // A summary that really stops still hits the original deadline.
  const stalled = await runSummaryTurn({ tap: true, parts: [{ type: 'text-delta', textDelta: 'one' }, { type: 'text-delta', textDelta: 'late' }], gapMs: 400 });
  assert.equal(stalled.error?.name, 'FirstTokenStallError');

  // The wrapper relies on these original shapes: the turn shell hands the summary session and the
  // per-run watchdog to buildAgentForRun, and the summary handler drains getExecutor(...).stream().fullStream.
  const relDir = join(hostSeedDir, 'release-reliability');
  const runShell = await readFile(join(relDir, 'harness-turn-run-shell.mjs'), 'utf8');
  const build = runShell.slice(runShell.indexOf('host.turnAgentComposition.buildAgentForRun('));
  assert.match(build.slice(0, build.indexOf('boxConnection,')), /summarization: summarizationSession\s*\},\s*$/);
  assert.match(build.slice(0, build.indexOf('performanceObservation,')), /\n\s*streamWatchdog,\n/);
  const composition = await readFile(join(relDir, 'harness-turn-agent-composition.mjs'), 'utf8');
  assert.match(composition, /const \{ agent: session, summarization: summarizationSession, canUseSelfSummary \} = sessions;/);
  assert.match(composition, /onSummaryLifecycle: \(\) => streamWatchdog\.resetDeadline\(\)/);
  const reliable = await readFile(join(relDir, 'host-library-reliable.cjs'), 'utf8');
  const drain = reliable.slice(reliable.indexOf('function executeSummarizationStream('), reliable.indexOf('function formatGuardedToolPart('));
  assert.match(drain, /const executor = promptSession\.getExecutor\(\[/);
  assert.match(drain, /const result = executor\.stream\(ctx, void 0, void 0, streamOptions\);/);
  assert.match(drain, /__asyncValues\d*\(result\.fullStream\)/);
});

test('pinned d0a4baa stream attempt keeps a streaming tool call alive through the official usage wrapper', { skip: !hostSeedDir && 'set PROKBOT_TEST_HOST_SEED to run the generated Host integration check' }, async t => {
  const require = createRequire(import.meta.url);
  const relDir = join(hostSeedDir, 'release-reliability');
  const library = require(join(relDir, 'host-library-reliable.cjs'));
  const { createStreamAttempt, createStreamWatchdog, sanitizePromptSessionUsage } = library.getHarnessRecoveryBindings();
  // Scaled down: a 150 ms first-token deadline and a tool call whose arguments stream for ~400 ms.
  const deadlineMs = 150;
  const args = { type: 'text', content: 'A long reply whose arguments keep streaming past the first-token deadline.' };
  const raw = JSON.stringify(args);
  const chunks = Array.from({ length: 8 }, (_, index) => raw.slice(Math.floor(index * raw.length / 8), Math.floor((index + 1) * raw.length / 8)));
  let runs = 0;
  async function runToolTurn(format, { tap, chunks, gapMs }) {
    const callId = `seed-${format}-${runs += 1}`;
    const { baseUrl } = await startSseServer(t, res => writeChunkedToolStream(res, format, { id: callId, chunks, chunkGapMs: gapMs, finish: true }));
    const watchdog = createStreamWatchdog();
    let starts = 0, producedBeforeToolCall;
    const calls = [];
    const attempt = createStreamAttempt({
      ctx: library.createContext(),
      streamTuning: { deadlineOverrides: { firstTokenDeadlineMs: deadlineMs },
        overloadRetry: { maxAttempts: 1, baseDelayMs: 0, maxDelayMs: 0 } },
      hidden: true,
      startStream: async attemptCtx => {
        starts += 1;
        // Production order: the turn shell wraps our model session with the official usage
        // wrapper, and buildAgentForRun receives that wrapped session as sessions.agent.
        const session = sanitizePromptSessionUsage(createModelSession({ model: 'fixture', apiFormat: format, baseUrl }));
        const agent = tap ? withBufferedToolStreamProgress(session, watchdog, { intervalMs: 10 }) : session;
        const result = agent.getExecutor(toolCallHistory).stream(attemptCtx, 'seed-tool-turn', sendToUserTools);
        for (const key of ['response', 'usage', 'extendedUsage', 'providerMetadata', 'invocationId']) result[key]?.catch?.(() => {});
        try {
          for await (const part of result.fullStream) {
            if (part.type !== 'tool-call') continue;
            producedBeforeToolCall = watchdog.getStreamOutputProduced();
            calls.push([part.toolCallId, part.args]);
            watchdog.noteUpdate({ type: 'tool-call', id: part.toolCallId, status: 'pending' });
          }
        } finally {
          (await awaitToolCallTurn(callId))();
        }
        return { delivered: calls.length };
      },
      persistCheckpoint: async () => {},
      getStreamOutputProduced: watchdog.getStreamOutputProduced,
      setStreamOutputProduced: watchdog.setStreamOutputProduced,
      streamDeadlineConfig: () => ({}),
      setDeadlineHooks: watchdog.setDeadlineHooks,
      clearDeadlineHooksIf: watchdog.clearDeadlineHooksIf,
      setTraceAttributes() {}, reportTurnRetry() {}, emitRetrying() {},
    });
    try { return { state: await attempt.run(), starts, calls, producedBeforeToolCall }; }
    catch (error) { return { error, starts, calls }; }
  }

  for (const format of API_FORMATS) {
    // Original behavior: the tool call keeps streaming but is cut as a first-token stall.
    const original = await runToolTurn(format, { tap: false, chunks, gapMs: 50 });
    assert.equal(original.error?.name, 'FirstTokenStallError', format);
    assert.deepEqual(original.calls, [], format);

    // With buffered tool progress the same attempt completes once, the call is still released
    // only after the terminal marker, and stream-output state is left to the real tool-call update.
    const fixed = await runToolTurn(format, { tap: true, chunks, gapMs: 50 });
    assert.equal(fixed.error, undefined, format);
    assert.deepEqual(fixed.state, { delivered: 1 }, format);
    assert.equal(fixed.starts, 1, format);
    assert.equal(fixed.producedBeforeToolCall, false, format);
    assert.deepEqual(fixed.calls.map(([, value]) => value), [args], format);

    // Arguments that really stop still hit the original deadline.
    const stalled = await runToolTurn(format, { tap: true, chunks: [raw.slice(0, 20), raw.slice(20)], gapMs: 400 });
    assert.equal(stalled.error?.name, 'FirstTokenStallError', format);
    assert.deepEqual(stalled.calls, [], format);
  }

  // The wrapper relies on these original shapes: the turn shell passes the usage-wrapped main
  // session as sessions.agent, and the usage wrapper copies the model stream result with a spread.
  const runShell = await readFile(join(relDir, 'harness-turn-run-shell.mjs'), 'utf8');
  assert.match(runShell, /const session = sanitizePromptSessionUsage\(\s*await traceSendPhase\(/);
  const build = runShell.slice(runShell.indexOf('host.turnAgentComposition.buildAgentForRun('));
  assert.match(build.slice(0, build.indexOf('boxConnection,')), /\{\s*agent: turnSession,/);
  const reliable = await readFile(join(relDir, 'host-library-reliable.cjs'), 'utf8');
  const sanitize = reliable.slice(reliable.indexOf('function sanitizeStreamResult('), reliable.indexOf('function createSandResolvedModelTracker('));
  assert.match(sanitize, /return \{\s*\.\.\.result,\s*fullStream: sanitizeFullStream\(/);
});
