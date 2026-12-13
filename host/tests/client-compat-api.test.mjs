import assert from 'node:assert/strict';
import test from 'node:test';
import { clientCompatMethods, handleClientCompatRpc } from '../server/client-compat-api.mjs';
import { HttpError } from '../server/security.mjs';

function createOfficialTranscriptHost(length, text) {
  const rows = Array.from({ length }, (_, i) => ({
    seq: i + 1,
    entry: { id: `entry-${i + 1}`, role: i % 2 === 0 ? 'user' : 'assistant', timestampMs: 1_700_000_000_000 + i * 1000, text: text(i + 1) },
  }));
  return async (method, args) => {
    assert.equal(method, 'getAgentTranscriptWindow');
    const upper = typeof args.beforeSeq === 'number' ? args.beforeSeq : Number.POSITIVE_INFINITY;
    const slice = rows.filter(r => r.seq < upper).slice(-args.limit);
    const oldest = slice[0]?.seq;
    return { entries: slice.map(r => r.entry), ...(oldest !== undefined && rows.some(r => r.seq < oldest) ? { nextBeforeSeq: oldest } : {}), threadCounts: {} };
  };
}

test('client-compat-api enforces RPC registry, validation, cron-only reruns, and search pagination', async () => {
  assert.deepEqual([...clientCompatMethods].sort(), ['rerunAutomationFromCard', 'resolveSkillPublishTargets', 'runAutomationWebhook', 'searchConversation']);
  const calls = [];
  const automations = [
    { id: 'cron-on', name: 'Hourly', isEnabled: true, trigger: { type: 'cron', schedule: '0 * * * *' } },
    { id: 'cron-off', name: 'Paused', isEnabled: false, trigger: { type: 'cron', schedule: '0 * * * *' } },
    { id: 'hook-on', name: 'Hook', isEnabled: true, trigger: { type: 'webhook' } },
  ];
  const fakeHost = async (method, args) => {
    calls.push({ method, args });
    if (method === 'getAgentAutomations') return automations;
    if (method === 'runAgentAutomationNow') return { ok: true };
    if (method === 'getAgentTranscriptWindow') {
      return args.beforeSeq === 100
        ? { entries: [{ id: 'e0', role: 'user', timestampMs: 500, text: 'Older ProkBot hit' }], threadCounts: {} }
        : { nextBeforeSeq: 100, threadCounts: {}, entries: [
          { id: 'e1', role: 'user', timestampMs: 1000, text: 'hello' },
          { id: 'e2', role: 'assistant', timestampMs: 2000, parts: [{ text: 'ProkBot status ok' }] },
          { id: 'e3', kind: 'send-message', timestampMs: 3000, message: { type: 'text', content: 'ProkBot nested ok' } },
        ] };
    }
    throw new Error(`unexpected: ${method}`);
  };

  assert.deepEqual(await handleClientCompatRpc('resolveSkillPublishTargets', {}, fakeHost), { targets: [] });
  for (const [method, args, status] of [
    ['searchConversation', { agentId: '../etc/passwd', query: 'x' }, 400], ['rerunAutomationFromCard', { id: 'a1', automationId: '' }, 400],
    ['runAutomationWebhook', { id: '../bad', automationId: 'cron-on' }, 400], ['runAutomationWebhook', { id: 'a1', automationId: 'cron-on', context: 'ctx' }, 501],
  ]) await assert.rejects(() => handleClientCompatRpc(method, args, fakeHost), e => e instanceof HttpError && e.status === status);

  for (const id of ['cron-on', 'cron-off']) {
    assert.deepEqual(await handleClientCompatRpc('rerunAutomationFromCard', { id: 'a1', automationId: id }, fakeHost), { ok: true, result: 'started', id: 'a1', automationId: id });
  }
  for (const id of ['hook-on', 'missing']) {
    assert.deepEqual(await handleClientCompatRpc('rerunAutomationFromCard', { id: 'a1', automationId: id }, fakeHost), { ok: false, result: 'not_offered', id: 'a1', automationId: id });
  }
  assert.equal(calls.filter(c => c.method === 'runAgentAutomationNow').length, 2);

  const p1 = await handleClientCompatRpc('searchConversation', { agentId: 'a1', query: 'prokbot', limit: 1 }, fakeHost);
  const p2 = await handleClientCompatRpc('searchConversation', { agentId: 'a1', query: 'prokbot', limit: 1, beforeSeq: p1.nextBeforeSeq }, fakeHost);
  assert.deepEqual([p1.isComplete, p1.nextBeforeSeq, p1.matches.map(m => m.entryId), p2.isComplete, p2.matches.map(m => m.entryId)], [false, 100, ['e3', 'e2'], true, ['e0']]);

  const multiHost = createOfficialTranscriptHost(450, s => (s % 50 === 0 ? `needle ${s}` : `line ${s}`)), collected = [];
  let beforeSeq, pages = 0;
  while (true) {
    pages++;
    const page = await handleClientCompatRpc('searchConversation', { agentId: 'a1', query: 'needle', limit: 2, ...(beforeSeq !== undefined ? { beforeSeq } : {}) }, multiHost);
    collected.push(...page.matches.map(m => m.entryId));
    if (page.isComplete) break;
    beforeSeq = page.nextBeforeSeq;
  }
  assert.deepEqual([pages, collected], [3, [450, 400, 350, 300, 250, 200, 150, 100, 50].map(n => `entry-${n}`)]);
  await assert.rejects(() => handleClientCompatRpc('searchConversation', { agentId: 'a1', query: 'x' }, async () => { throw new HttpError(503, 'down'); }),
    e => e instanceof HttpError && e.status === 503);
});
