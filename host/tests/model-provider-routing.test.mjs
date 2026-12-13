import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { convertAnthropicMessages } from '../runtime/anthropic-messages.mjs';
import { loadModelConfig } from '../runtime/config.mjs';
import { contextPolicyFor } from '../runtime/context-policy.mjs';
import { createExtensionStarter, createInference } from '../runtime/host-extensions.mjs';
import { installHostNetworkBoundary } from '../runtime/host-network.mjs';
import { reasoningProviderOptions } from '../runtime/model-common.mjs';
import { catalogContextPolicy, defaultPolicy } from '../runtime/model-policy.mjs';
import {
  modelRouteForAgent, modelRouteForProfile, parseModelRouting, publicModelRouting, validateModelRouting,
} from '../runtime/model-routing.mjs';
import { createModelSession } from '../runtime/model-session.mjs';
import { convertChatMessages } from '../runtime/openai-chat.mjs';
import { Models } from '../server/models.mjs';
import { setTestEnv, tempDir } from './fixtures.mjs';
import { frames, harness, runTurn } from './model-fixtures.mjs';

const PRIMARY = 'https://primary.example/v1', BACKUP = 'https://backup.example/v1', REVIEW = 'https://review.example/v1';
const prov = (id, apiFormat, baseUrl, apiKey) => ({ id, name: id, apiFormat, baseUrl, apiKey });
const prof = (id, providerId, model, efforts, ctx = 32_000, sum = 24_000) => (
  { id, name: id, providerId, model, efforts, contextWindowTokens: ctx, summaryThresholdTokens: sum }
);
const fixture = () => ({
  version: 1,
  providers: [prov('primary', 'openai', PRIMARY, 'pk'), prov('backup', 'openai-responses', BACKUP, 'bk')],
  profiles: [prof('fast', 'primary', 'gpt-fast', ['none', 'low'], 64_000, 48_000),
    prof('careful', 'backup', 'gpt-careful', ['medium', 'high'])],
  defaultRoute: { profileId: 'fast', effort: 'low', fallbacks: [{ profileId: 'careful', effort: 'high' }] },
  botRoutes: { bot_alpha: { profileId: 'careful', effort: 'medium', fallbacks: [{ profileId: 'fast', effort: 'none' }] } },
});
const withReview = () => ({
  ...fixture(), providers: [...fixture().providers, prov('review', 'openai-responses', REVIEW, 'rk')],
  profiles: [...fixture().profiles, prof('reviewer', 'review', 'gpt-review', ['none'])],
  reviewRoute: { profileId: 'reviewer', effort: 'none' },
});
// String heartbeats (`"ping"`) and trailing null choice guard against gateway quirks.
const sse = text => new Response(frames([JSON.stringify('ping'),
  { id: 'c1', model: 'gpt-careful', choices: [{ index: 0, delta: { content: text }, finish_reason: 'stop' }, null] }, '[DONE]']),
{ headers: { 'content-type': 'text/event-stream' } });
const responsesSse = text => {
  const item = { type: 'message', id: 'm1', status: 'completed', content: [{ type: 'output_text', text }] };
  return new Response(frames([JSON.stringify('ping'),
    { type: 'response.output_text.delta', output_index: 0, item_id: 'm1', delta: text },
    { type: 'response.output_item.done', output_index: 0, item },
    { type: 'response.completed', response: { id: 'r1', model: 'gpt-careful', status: 'completed', output: [item] } }]),
  { headers: { 'content-type': 'text/event-stream' } });
};

test('routing, per-Bot HTTP inference with string heartbeats, compaction, replay isolation, and network boundary', async t => {
  const cfg = validateModelRouting(fixture()), pub = publicModelRouting(cfg);
  const def = modelRouteForAgent(cfg), bot = modelRouteForAgent(cfg, 'bot_alpha');
  const leg = parseModelRouting(undefined, {
    apiFormat: 'openai', baseUrl: 'https://legacy.example/v1', apiKey: 'k', model: 'lm',
    contextWindowTokens: 16_000, policy: { effort: 'high', models: [{ id: 'lm', efforts: ['low', 'high'] }] },
  });
  const noMeta = validateModelRouting({
    ...fixture(), profiles: [{ id: 'n', name: 'N', providerId: 'primary', model: 'nm', efforts: [] }],
    defaultRoute: { profileId: 'n', effort: 'default', fallbacks: [] }, botRoutes: {},
  }).profiles[0];
  assert.deepEqual([def.providerId, def.model, def.effort, def.contextWindowTokens, bot.providerId, bot.model, bot.effort,
    !JSON.stringify(pub).includes('"pk"') && pub.providers[0].hasApiKey, leg.migrated, modelRouteForAgent(leg.config).model,
    catalogContextPolicy('p', 128_000).summaryThresholdTokens, catalogContextPolicy('unknown').contextWindowTokens,
    noMeta.contextWindowTokens, noMeta.summaryThresholdTokens],
  ['primary', 'gpt-fast', 'low', 32_000, 'backup', 'gpt-careful', 'medium', true, true, 'lm', 96_000, 0, 0, 0]);

  const ctx = contextPolicyFor(
    { policy: { models: [{ id: 'lc', contextWindowTokens: 128_000, summaryThresholdTokens: 96_000 }] } }, 'lc',
  );
  const sess = createModelSession({ apiFormat: 'openai', baseUrl: PRIMARY, apiKey: 'k', model: 'lc', ...ctx,
    fetchImpl: async () => sse('OK'), selectRequest: async () => ({ model: 'lc', ...ctx, fallbacks: [] }) });
  const resp = await (await runTurn(sess, 'compaction', 'Hello')).response;
  const rHist = (format, model, extra = {}) => [{ role: 'user', content: 'S' }, { role: 'assistant', content: [
    { type: 'reasoning', text: 'Priv', ...extra,
      providerOptions: reasoningProviderOptions({ format, model, providerId: 'one' }) }, { type: 'text', text: 'Done' },
  ] }];
  const aH = rHist('anthropic', 'claude-one', { signature: 's' });
  assert.deepEqual([resp.supportsSelfSummary, resp.earlyCompactionContextTokenThreshold, sess.getEarlyCompaction().threshold,
    convertChatMessages(rHist('openai', 'm'), { model: 'm', providerId: 'one' })[1].reasoning_content,
    convertChatMessages(rHist('openai', 'm'), { model: 'm', providerId: 'two' })[1].reasoning_content,
    convertAnthropicMessages(aH, { model: 'claude-one-2026-01-01', providerId: 'one' }).messages[1].content[0].type,
    convertAnthropicMessages(aH, { model: 'claude-one', providerId: 'two' }).messages[1].content[0].type],
  [true, 96_000, 96_000, 'Priv', undefined, 'thinking', 'text']);
  const dir = await tempDir(t), reqs = [];
  const inf = createInference({
    apiFormat: 'openai', baseUrl: PRIMARY, apiKey: 'pk', model: 'gpt-fast', modelRouting: cfg,
    policy: defaultPolicy('gpt-fast'), usageDirectory: join(dir, 'u'), routingDirectory: join(dir, 'r'),
    modelBaseUrls: cfg.providers.map(p => p.baseUrl),
  }, harness, {}, { fetchImpl: async (url, opts) => {
    const b = JSON.parse(opts.body); reqs.push([url, b.model, b.reasoning_effort ?? b.reasoning?.effort]);
    return b.model === 'gpt-careful' ? responsesSse('OK') : sse('OK');
  } });
  for (const opts of [{ agentId: 'bot_alpha' }, { getAgentId: () => 'bot_alpha' }, {}]) {
    await (await runTurn(inf.port.createSession(() => {}, opts), 'route', 'Hello')).response;
  }
  const origFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = origFetch; });
  globalThis.fetch = async () => new Response('ok');
  installHostNetworkBoundary([PRIMARY, BACKUP]);
  assert.deepEqual([reqs, (await globalThis.fetch(`${BACKUP}/models`)).status], [[
    [`${BACKUP}/responses`, 'gpt-careful', 'medium'], [`${BACKUP}/responses`, 'gpt-careful', 'medium'],
    [`${PRIMARY}/chat/completions`, 'gpt-fast', 'low'],
  ], 200]);
  await assert.rejects(globalThis.fetch('https://blocked.example/v1/models'), /Host network capability unavailable/);
});

test('Models persistence, legacy Jev migration, reviewRoute schema/probes, and Host extension wiring', async t => {
  const om = validateModelRouting({ ...fixture(), reviewRoute: { profileId: 'fast', fallbacks: [{ profileId: 'careful' }] } });
  const autoRoute = { profileId: 'fast', effort: 'auto', fallbacks: [] };
  assert.deepEqual([validateModelRouting(fixture()).reviewRoute, om.reviewRoute, 'fallbacks' in om.reviewRoute],
    [null, { profileId: 'fast', effort: 'auto' }, false]);
  for (const fn of [
    ...['fast', {}, { profileId: 'missing' }, { profileId: 'fast', effort: 'high' }].map(
      bad => () => validateModelRouting({ ...fixture(), reviewRoute: bad }),
    ),
    () => validateModelRouting({ ...fixture(), defaultRoute: autoRoute }),
    () => validateModelRouting({ ...fixture(), botRoutes: { b: autoRoute } }),
    () => modelRouteForProfile(validateModelRouting(fixture()), 'fast', { effort: 'auto' }),
  ]) assert.throws(fn, TypeError);
  const dJev = await tempDir(t), mJev = new Models(dJev);
  await mJev.save({ apiFormat: 'openai', baseUrl: 'https://legacy.example/v1', apiKey: 'k', model: 'lm',
    contextWindowTokens: 16_000, policy: { ...defaultPolicy('lm'), mode: 'adaptive' }, jevApiKey: 'jev-k' });
  const jev = await loadModelConfig({ env: { GROKBOT_MODEL_ENV: join(dJev, 'model.env'), GROKBOT_DATA_DIR: dJev } });
  await assert.rejects(mJev.save(fixture()), { status: 409, message: /旧版模型配置/ });
  const mig = await mJev.save({ ...fixture(), migrateLegacyRouting: true });
  assert.deepEqual([jev.policy.mode, jev.jevApiKey, mig.routingMigrated, mig.legacyAdaptiveRouting],
    ['adaptive', 'jev-k', false, false]);
  const dir = await tempDir(t), models = new Models(dir), origFetch = globalThis.fetch;
  const env = { GROKBOT_MODEL_ENV: join(dir, 'model.env'), GROKBOT_DATA_DIR: dir };
  setTestEnv(t, { GROKBOT_DATA_DIR: dir });
  t.after(() => { globalThis.fetch = origFetch; });
  const input = { ...withReview(), botRoutes: {} }, saved = await models.save({ ...input, migrateLegacyRouting: true });
  await models.save({ ...input, providers: input.providers.map(({ apiKey, ...rest }) => rest) });
  const loaded = await loadModelConfig({ env }), pReqs = [], draft = { baseUrl: PRIMARY, model: 'custom-m' };
  globalThis.fetch = async (url, opts) => (pReqs.push(url), url === `${PRIMARY}/models`
    ? Response.json({ data: [{ id: draft.model }] }) : (assert.equal(JSON.parse(opts.body).model, draft.model), sse('OK')));
  assert.deepEqual([saved.reviewRoute, !JSON.stringify(saved).includes('"pk"') && !JSON.stringify(saved).includes('"rk"'),
    typeof JSON.parse(await readFile(join(dir, 'model-reload-request.json'), 'utf8')).revision,
    (await models.current()).routing.providers.map(p => p.apiKey), 'effort' in loaded,
    loaded.modelBaseUrls, loaded.reviewModel.model, loaded.reviewModel.effort,
    (await models.catalog(draft, { persist: false })).models[0].id, (await models.test(draft)).model,
    pReqs, (await models.publicConfig()).reviewRoute],
  [{ profileId: 'reviewer', effort: 'none' }, true, 'string', ['pk', 'bk', 'rk'], false,
    [PRIMARY, BACKUP, REVIEW], 'gpt-review', 'none', draft.model, draft.model,
    [`${PRIMARY}/models`, `${PRIMARY}/chat/completions`], { profileId: 'reviewer', effort: 'none' }]);
  await assert.rejects(models.save({ reviewRoute: { profileId: 'reviewer', effort: 'auto' } }), { status: 400 });
  await models.save({ ...input, reviewRoute: null });
  assert.equal('reviewModel' in await loadModelConfig({ env }), false);

  // Host extensions wire dedicated reviewModel only to auto-review; without it auto-review uses primary with auto effort.
  const classify = { name: 'classify', arguments: JSON.stringify({ decision: 'ALLOW', reason: 'RO', blocked_effect: 'none' }) };
  let captured;
  const toolSpec = { type: 'function', function: { name: 'classify', parameters: { type: 'object',
    required: ['decision', 'reason', 'blocked_effect'],
    properties: { decision: { enum: ['ALLOW', 'BLOCK'] }, reason: { type: 'string' }, blocked_effect: { enum: ['none'] } },
  } } };
  const tr = { createAwaitingStateSink: () => ({}), listAgentIds: () => [],
    expireAllPendingAutoReviewApprovalCards: async () => {} };
  const lib = { SAND_AUTO_REVIEW_CLASSIFIER_SYSTEM_PROMPT: 'Review.', CLASSIFY_SAND_AUTO_REVIEW_ACTION_TOOL: toolSpec,
    SmartModeClassifierResult: class { constructor(v) { Object.assign(this, v); } },
    AutoReviewService: class {
      constructor(o) { captured = o.createClassifierExecutor; } stop() {} sweepStaleAwaitingBadges() {}
    },
    hostExtensionRegistry: [{ id: 'auto-review', start() {} }],
    startHostExtensions: async ({ extensions, host }) => {
      for (const ext of extensions) await ext.start({ host, onStop() {},
        deps: { auth: {}, settings: {}, telemetry: { logs: {} }, transcript: tr } });
      return { order: [] };
    } };
  const runReview = async (cfg, reply, key, expected) => {
    const reqs = [];
    globalThis.fetch = async (u, i) => {
      const b = JSON.parse(i.body); reqs.push([u, i.headers.authorization, b.model, b[key]]); return Response.json(reply);
    };
    await createExtensionStarter(lib, cfg)({ host: { log() {} } });
    const res = await captured().execute(undefined, {
      target: { action: 'run', arguments: { command: 'ls' } }, conversationContext: [{ role: 'user', content: 'List' }],
    });
    assert.deepEqual([res.result.value.decision, reqs], [1, [expected]]);
  };
  await runReview(loaded, { id: 'r1', model: 'gpt-review', status: 'completed', usage: { input_tokens: 1, output_tokens: 1 },
    output: [{ type: 'function_call', ...classify }] }, 'reasoning',
  [`${REVIEW}/responses`, 'Bearer rk', 'gpt-review', { effort: 'none' }]);
  const chatReqs = [], inf = createInference(loaded, harness, {}, {
    fetchImpl: async (u, o) => (chatReqs.push([u, JSON.parse(o.body).model]), sse('OK')),
  });
  await (await runTurn(inf.port.createSession(() => {}, { isSummarizationSession: true }), 'iso', 'Hi')).response;
  assert.deepEqual(chatReqs, [[`${PRIMARY}/chat/completions`, 'gpt-fast']]);
  const noRev = fixture();
  noRev.profiles[0].efforts = ['none', 'low', 'high']; noRev.defaultRoute.effort = 'high';
  await writeFile(env.GROKBOT_MODEL_ENV, `GROKBOT_MODEL_ROUTING=${JSON.stringify(noRev)}\n`);
  await runReview(await loadModelConfig({ env }), {
    id: 'c1', model: 'gpt-fast', usage: { prompt_tokens: 1, completion_tokens: 1 },
    choices: [{ finish_reason: 'tool_calls', message: { tool_calls: [{ function: classify }] } }],
  }, 'reasoning_effort', [`${PRIMARY}/chat/completions`, 'Bearer pk', 'gpt-fast', 'low']);
});
