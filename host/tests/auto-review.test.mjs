import assert from 'node:assert/strict';
import test from 'node:test';
import {
  configureAutoReviewDeadline, createLocalClassifier, readAutoReviewTimeoutMs, startLocalAutoReview,
} from '../runtime/host-auto-review.mjs';
import { tempDir } from './fixtures.mjs';

const library = {
  CLASSIFY_SAND_AUTO_REVIEW_ACTION_TOOL: { type: 'function', function: { name: 'classify', parameters: {
    type: 'object', required: ['decision', 'reason', 'blocked_effect'],
    properties: { decision: { enum: ['ALLOW', 'BLOCK'] }, reason: { type: 'string' }, blocked_effect: { enum: ['none'] } },
  } } },
  SAND_AUTO_REVIEW_CLASSIFIER_SYSTEM_PROMPT: 'Review.',
  SmartModeClassifierResult: class { constructor(v) { Object.assign(this, v); } },
};
const allow = { decision: 'ALLOW', reason: 'Read-only', blocked_effect: 'none' };
const aReply = content => Response.json({
  id: 'm1', model: 'm', stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 }, content,
});
const textOnly = () => aReply([{ type: 'text', text: 'Looks fine.' }]);
const valid = () => aReply([{ type: 'tool_use', id: 't1', name: 'classify', input: allow }]);
const args = { target: { action: 'run', arguments: { command: 'ver' } }, conversationContext: [{ role: 'user', content: 'Hi' }] };

async function classifier(t, replies, options = {}) {
  const logs = [], requests = [];
  const cfg = { apiFormat: 'anthropic', baseUrl: 'https://api.example.com', apiKey: 'k', model: 'm',
    usageDirectory: await tempDir(t, 'rev-') };
  const instance = createLocalClassifier(cfg, library, {
    log: m => logs.push(m), fetchImpl: async (url, init) => (requests.push(url), replies.shift()(init)), ...options,
  });
  return { instance, logs, requests };
}
const silent = t => ({ signal }) => new Promise((_, reject) => {
  let aborted = false;
  t.after(() => assert.ok(aborted, 'classifier must cancel pending request'));
  const stalled = setTimeout(() => reject(new Error('not aborted')), 2_000);
  signal.addEventListener('abort', () => { aborted = true; clearTimeout(stalled); reject(signal.reason); }, { once: true });
});

test('retries malformed reply once, blocks binary/truncated and timeouts locally, fails on cancel/529', async t => {
  const ok = await classifier(t, [textOnly, valid]);
  assert.deepEqual([(await ok.instance.execute(undefined, args)).result.value.decision, ok.requests.length], [1, 2]);
  const bad = await classifier(t, [textOnly, textOnly]);
  await assert.rejects(bad.instance.execute(undefined, args), /did not return one complete classification/);
  const err = await classifier(t, [() => new Response('{"error":{"message":"overloaded"}}', { status: 529 })]);
  await assert.rejects(err.instance.execute(undefined, args));
  assert.deepEqual([bad.requests.length, err.requests.length], [2, 1]);

  for (const enr of [
    { kind: 'binary_executable', path: '/bin/d', format: 'elf', size_bytes: 1024,
      definition_hash: 'a'.repeat(64), truncated: true },
    { kind: 'executable', path: '/big.py', definition: 'print(1)', definition_hash: 'b'.repeat(64), truncated: true },
  ]) {
    const local = await classifier(t, [valid]);
    const res = await local.instance.execute(undefined, {
      target: { action: 'run', arguments: { command: enr.path, target_enrichment: enr } },
      conversationContext: [{ role: 'user', content: 'Run it' }],
    });
    assert.deepEqual([local.requests.length, res.result.value.decision, res.result.value.proposedAllowRule], [0, 2, undefined]);
  }

  const timedOut = await classifier(t, [silent(t)], { decisionDeadlineMs: 50 });
  const blocked = await timedOut.instance.execute(undefined, args);
  assert.deepEqual([timedOut.requests.length, blocked.result.value.decision, blocked.result.value.proposedAllowRule],
    [1, 2, undefined]);
  assert.match(timedOut.logs.at(-1), /reason=no-decision-within-50ms/);

  const cancelled = await classifier(t, [silent(t)], { decisionDeadlineMs: 60_000 }), ac = new AbortController();
  const pending = cancelled.instance.execute({ signal: ac.signal }, args);
  setTimeout(() => ac.abort(new Error('turn cancelled')), 20);
  await assert.rejects(pending, /turn cancelled/);
  assert.equal(cancelled.requests.length, 1);
});

test('review effort payloads follow auto, default, and explicit rules and stay intact on 400', async t => {
  const usageDirectory = await tempDir(t, 'review-wire-');
  const eps = {
    chat: ['openai', 'https://chat.example/v1', m => Response.json({ id: 'c1', model: m,
      usage: { prompt_tokens: 1, completion_tokens: 1 }, choices: [{ finish_reason: 'tool_calls',
        message: { tool_calls: [{ function: { name: 'classify', arguments: JSON.stringify(allow) } }] } }] })],
    responses: ['openai-responses', 'https://resp.example/v1', m => Response.json({ id: 'r1', model: m, status: 'completed',
      usage: { input_tokens: 1, output_tokens: 1 },
      output: [{ type: 'function_call', name: 'classify', arguments: JSON.stringify(allow) }] })],
    anthropic: ['anthropic', 'https://anthropic.example', valid],
  };
  const capture = async (target, model, opts) => {
    const [apiFormat, baseUrl, makeReply] = eps[target];
    let req;
    const inst = createLocalClassifier({ apiFormat, baseUrl, model, apiKey: 'k',
      ...(opts.policy ? opts : { efforts: ['none', 'low', 'high'], ...opts }), usageDirectory }, library, {
      fetchImpl: async (_u, i) => (req = { headers: new Headers(i.headers), body: JSON.parse(i.body) }, makeReply(model)),
    });
    assert.equal((await inst.execute(undefined, args)).result.value.decision, 1);
    return req;
  };
  for (const [target, model, opts, check] of [
    ['chat', 'gpt-5.1', { effort: 'auto' }, r => assert.equal(r.body.reasoning_effort, 'low')],
    ['chat', 'gpt-5.1', { efforts: ['high', 'max'], effort: 'auto' }, r => assert.ok(!('reasoning_effort' in r.body))],
    ['chat', 'deepseek-v4.1-flash', { effort: 'default' },
      r => assert.ok(!('reasoning_effort' in r.body) && !('thinking' in r.body))],
    ['chat', 'deepseek-v4.1-flash', { effort: 'none' },
      r => assert.deepEqual([r.body.reasoning_effort, r.body.thinking], ['none', { type: 'disabled' }])],
    ['responses', 'gpt-5', { efforts: ['minimal', 'high'], effort: 'auto' },
      r => assert.deepEqual(r.body.reasoning, { effort: 'minimal' })],
    ['responses', 'gpt-5.1', { efforts: ['none'], effort: 'none' }, r => assert.deepEqual(r.body.reasoning, { effort: 'none' })],
    ['anthropic', 'claude-opus-5-5', { policy: { models: [{ id: 'claude-opus-5-5', efforts: ['high', 'max'] }] } },
      r => assert.deepEqual([r.body.max_tokens, r.body.output_config, r.body.fallbacks, r.headers.get('anthropic-beta')],
        [16_000, { effort: 'low' }, 'default', 'server-side-fallback-2026-07-01'])],
    ['anthropic', 'claude-opus-5-5', { efforts: ['low', 'high'], effort: 'default' },
      r => assert.ok(r.body.max_tokens === 16_000 && !('thinking' in r.body) && !('output_config' in r.body))],
  ]) check(await capture(target, model, opts));
  for (const [apiFormat, model, effort, param] of [
    ['openai', 'deepseek-v4.1-flash', 'none', 'thinking'],
    ['openai-responses', 'gpt-5.1', 'none', 'reasoning.effort'],
    ['anthropic', 'claude-opus-4-6', 'high', 'output_config.effort'],
  ]) {
    let reqs = 0;
    const inst = createLocalClassifier({ apiFormat, baseUrl: 'https://review.example/v1', apiKey: 'k', model, effort }, library, {
      fetchImpl: async () => (reqs++, Response.json({ error: { message: `Unsupported ${param}`, param } }, { status: 400 })),
    });
    await assert.rejects(inst.execute(undefined, args), { status: 400 });
    assert.equal(reqs, 1, apiFormat);
  }
});

test('timeout validation, classifier floor (+1s), and startLocalAutoReview wiring', async t => {
  const warnings = [], log = m => warnings.push(m);
  for (const [val, exp] of [[undefined, 9_000], [' ', 9_000], [' 5 ', 5_000], ['120', 120_000],
    ['4', 9_000], ['121', 9_000], ['0', 9_000], ['9.5', 9_000], ['30s', 9_000]]) {
    assert.equal(readAutoReviewTimeoutMs(val === undefined ? {} : { GROKBOT_AUTO_REVIEW_TIMEOUT_SECONDS: val }, { log }), exp);
  }
  const floors = [], floorWarn = [], patched = { setSmartModeClassifierTimeoutFloorMs: v => floors.push(v) };
  const noHook = { log: m => floorWarn.push(m) };
  assert.deepEqual([warnings.length, configureAutoReviewDeadline(patched, {}),
    configureAutoReviewDeadline(patched, { GROKBOT_AUTO_REVIEW_TIMEOUT_SECONDS: '30' }), floors,
    configureAutoReviewDeadline({}, { GROKBOT_AUTO_REVIEW_TIMEOUT_SECONDS: '30' }, noHook),
    configureAutoReviewDeadline({}, { GROKBOT_AUTO_REVIEW_TIMEOUT_SECONDS: '6' }, noHook), floorWarn.length],
  [5, 9_000, 30_000, [10_000, 31_000], 9_000, 6_000, 1]);

  let options;
  const svcFloors = [], timeouts = [];
  const svcLib = { ...library, setSmartModeClassifierTimeoutFloorMs: v => svcFloors.push(v),
    AutoReviewService: class { constructor(v) { options = v; } stop() {} sweepStaleAwaitingBadges() {} } };
  const ctx = { host: { log() {} }, onStop() {}, deps: { auth: {}, settings: {}, telemetry: { logs: {} },
    transcript: { createAwaitingStateSink() {}, listAgentIds: () => [],
      expireAllPendingAutoReviewApprovalCards: async () => {} } } };
  startLocalAutoReview(ctx, svcLib, { apiFormat: 'anthropic', baseUrl: 'https://api.example.com', apiKey: 'k', model: 'm',
    usageDirectory: await tempDir(t, 'review-start-') }, { env: { GROKBOT_AUTO_REVIEW_TIMEOUT_SECONDS: '45' } });
  const origTimeout = AbortSignal.timeout;
  t.mock.method(AbortSignal, 'timeout', ms => (timeouts.push(ms), origTimeout.call(AbortSignal, ms)));
  t.mock.method(globalThis, 'fetch', async () => valid());
  const dec = (await options.createClassifierExecutor().execute(undefined, args)).result.value.decision;
  assert.deepEqual([svcFloors, dec, timeouts], [[46_000], 1, [45_000]]);
});
