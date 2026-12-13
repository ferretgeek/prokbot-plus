import assert from 'node:assert/strict';
import test from 'node:test';
import { summarizeAgent } from '../runtime/host-summarize.mjs';

function fixture({ running = false, runResult = {}, runError } = {}) {
  const agentId = '7bbf2710-6f8d-4393-a952-7c6392719ff6', session = { id: agentId }, calls = [];
  const original = async () => ({ action: 'original' });
  const runner = {
    promptGlue: { assembleTurnAction: original },
    async run(prompt, options) {
      calls.push({ type: 'run', prompt, options, action: await this.promptGlue.assembleTurnAction({}) });
      if (runError) throw runError;
      return runResult;
    },
  };
  const lifecycle = {
    inFlightRunCounts: new Map(running ? [[session, 1]] : []),
    runningAgentIds() { return new Set([...this.inFlightRunCounts.keys()].map(i => i.id)); },
    beginSessionRun(v) { calls.push({ type: 'begin' }); this.inFlightRunCounts.set(v, 1); },
    endSessionRun(v) { calls.push({ type: 'end' }); this.inFlightRunCounts.delete(v); },
    async enqueueExclusiveRun(_id, task, options) { calls.push({ type: 'enqueue', options }); return task(); },
  };
  const host = { transcript: {
    listAgentsSync: () => [{ id: agentId, name: '测试 Bot', isGroup: false }],
    sessions: { resolveBackgroundSession: async () => session },
    runnerRegistry: { getRunner: () => (calls.push({ type: 'runner' }), runner) },
    runLifecycle: lifecycle, roster: { emitAgentUpdate: async () => calls.push({ type: 'update' }) },
  } };
  return { agentId, host, runner, original, lifecycle, calls };
}

test('summarizeAgent runs native summarizeAction, rejects active/aborted runs, and restores state', async () => {
  const ok = fixture();
  assert.deepEqual(await summarizeAgent(ok.host, {}, ok.agentId), { ok: true, agentId: ok.agentId, status: 'completed' });
  const run = ok.calls.find(c => c.type === 'run');
  assert.match(run.prompt, /conversation summary/);
  assert.deepEqual(run.options, { hidden: true, requestSource: 'event', advanceChainOnDelivery: false });
  assert.deepEqual([run.action.action.action.case, ok.runner.promptGlue.assembleTurnAction, ok.lifecycle.inFlightRunCounts.size], ['summarizeAction', ok.original, 0]);
  assert.deepEqual(ok.calls.find(c => c.type === 'enqueue').options, { lane: 'background', source: 'manual-summary' });

  const busy = fixture({ running: true }), err = new Error('unavailable'), failed = fixture({ runError: err }), aborted = fixture({ runResult: { aborted: true } });
  await assert.rejects(summarizeAgent(busy.host, {}, busy.agentId), e => e.status === 409);
  assert.equal(busy.calls.some(c => c.type === 'runner' || c.type === 'begin'), false);
  await assert.rejects(summarizeAgent(failed.host, {}, failed.agentId), err);
  assert.deepEqual([failed.runner.promptGlue.assembleTurnAction, failed.lifecycle.inFlightRunCounts.size, failed.calls.filter(c => c.type === 'end').length], [failed.original, 0, 1]);
  await assert.rejects(summarizeAgent(aborted.host, {}, aborted.agentId), e => e.status === 409);
  assert.deepEqual([aborted.runner.promptGlue.assembleTurnAction, aborted.lifecycle.inFlightRunCounts.size], [aborted.original, 0]);
});
