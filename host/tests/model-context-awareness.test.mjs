import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { hasMcp as dependencies, startAdminHost, tempDir } from './fixtures.mjs';
import { frames, harness, runTurn } from './model-fixtures.mjs';
import { loadModelConfig } from '../runtime/config.mjs';
import { createInference } from '../runtime/host-extensions.mjs';
import { ModelRequestError } from '../runtime/model-common.mjs';
import {
  clearObservedCache, contextCacheFilePath, contextEntryKey, invalidateContextCache, observedCacheFilePath,
  persistObservedCeiling, readContextCache, readContextCacheSync, recordCatalogSync, resolveEffectiveContext,
  updateContextCache,
} from '../runtime/model-context-cache.mjs';
import {
  createHarnessModelErrorMapper, isInputTokenLimitError, parseContextLimitDetailsFromError,
  parseContextLimitFromError,
} from '../runtime/model-errors.mjs';
import {
  catalogContextPolicy, clampSupportedEffort, effortLevels, resolveModelCapabilities, summaryThresholdFor,
} from '../runtime/model-policy.mjs';
import { validateModelRouting } from '../runtime/model-routing.mjs';
import { MAX_OBSERVED_CEILINGS, OBSERVED_CEILING_TTL_MS, createModelSession } from '../runtime/model-session.mjs';
import {
  extractProviderContextWindow, normalizeModelId, parseReportedCapacity, referenceContextWindow,
} from '../runtime/model-specs.mjs';
import { Models } from '../server/models.mjs';

const hostOptions = { skip: !dependencies && 'run npm ci --prefix host/server' };
const relay = { baseUrl: 'https://relay.example/v1', apiKey: 'test-key' };
const relayProvider = { id: 'p1', name: 'Relay', apiFormat: 'openai', ...relay };
const anthProvider = { id: 'a1', name: 'Anthropic', apiFormat: 'anthropic', baseUrl: 'https://api.anthropic.com', apiKey: 'k' };
const policy = (contextWindowTokens, summaryThresholdTokens) => ({ contextWindowTokens, summaryThresholdTokens });
const tooLong = message => ({ code: 'context_length_exceeded', message });
const invalid = message => ({ type: 'invalid_request_error', message });
const prov = (id, baseUrl, extra = {}) => ({ id, name: id, apiFormat: 'openai', baseUrl, apiKey: 'sk-1', ...extra });
const prof = (id, providerId, model, extra = {}) => ({
  id, name: id, providerId, model, efforts: [], effortsMode: 'auto', contextMode: 'auto', ...policy(0, 0), ...extra,
});
const routing = (providers, profiles, profileId = profiles[0].id, extra = {}) => ({
  version: 1, providers, profiles, defaultRoute: { profileId, effort: 'default', fallbacks: [] }, botRoutes: {}, ...extra,
});
const sseOk = (text = 'OK') => new Response(frames([
  { id: 'c1', model: 'demo', choices: [{ index: 0, delta: { content: text }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 } }, '[DONE]',
]), { status: 200, headers: { 'content-type': 'text/event-stream' } });

async function catalog(dir, fetchImpl, provider = relayProvider) {
  const models = new Models(dir, { fetchImpl });
  try { return await models.catalog({ provider }); } finally { await models.close(); }
}
function overflowConfig(error, options, recovery) {
  let failed = false;
  return {
    ...relay, observedCeilings: new Map(), ...options,
    fetchImpl: async () => (failed && recovery ? sseOk(recovery) : ((failed = true), Response.json({ error }, { status: 400 }))),
  };
}
async function checkTurn(session, turn, content, window, threshold) {
  const result = await runTurn(session, turn, content);
  const res = await result.response;
  assert.deepEqual([(await result.extendedUsage).maxTokens, res.supportsSelfSummary,
    res.earlyCompactionContextTokenThreshold], [window, true, threshold]);
}
async function waitForObservedCache(cachePath, key) {
  const deadline = performance.now() + 2_000;
  do {
    const cache = await readContextCache(cachePath);
    if (Object.hasOwn(cache.observed, key)) return cache;
    await delay(10);
  } while (performance.now() < deadline);
  assert.fail('Observed context ceiling was not persisted within 2 seconds');
}

test('Layer 1: extractProviderContextWindow, parseReportedCapacity, and Models.catalog schemas & resilience', async t => {
  for (const [input, expected] of [
    [{ context_window: 200_000 }, 200_000], [{ max_input_tokens: 1_000_000 }, 1_000_000],
    [{ context_length: '128000' }, 128_000], [{ top_provider: { context_length: 262_144 } }, 262_144],
    [{ max_model_len: 65_536 }, 65_536], [{ inputTokenLimit: 1_048_576 }, 1_048_576],
    [{ input_token_limit: '1048576' }, 1_048_576], [{ limits: { max_context_window_tokens: 400_000 } }, 400_000],
    [{ capabilities: { limits: { max_context_window_tokens: 131_072 } } }, 131_072],
    [{ max_context_length: 32_768 }, 32_768], [{ contextWindow: 16_384 }, 16_384],
    [{ context_length: 'bad' }, undefined], [{ context_length: 0 }, undefined],
  ]) assert.equal(extractProviderContextWindow(input), expected);
  assert.deepEqual([1, 1_023, 1_024, 100_000_001].map(parseReportedCapacity), [undefined, undefined, 1_024, undefined]);

  const dir = await tempDir(t);
  const many = [
    { id: 'openai/gpt-4.1-2025-04-14' }, { id: 'deepseek-chat' }, { id: 'private-finetune-v9' },
    { id: 'anthropic/claude-sonnet-4-6', top_provider: { context_length: '200000' } },
    ...Array.from({ length: 260 }, (_, i) => ({ id: `custom/model-${i}`, max_model_len: 32_768 })),
  ];
  const res = await catalog(dir, async () => Response.json({ data: many }));
  assert.equal(res.models.length, 264);
  const byId = new Map(res.models.map(m => [m.id, m]));
  for (const [id, win, thr, src] of [
    ['openai/gpt-4.1-2025-04-14', 1_047_576, 785_000, 'reference'],
    ['anthropic/claude-sonnet-4-6', 200_000, 150_000, 'provider'], ['deepseek-chat', 128_000, 96_000, 'reference'],
    ['private-finetune-v9', 0, 0, 'unknown'], ['custom/model-259', 32_768, 24_000, 'provider'],
  ]) {
    const m = byId.get(id);
    assert.deepEqual([m.contextWindowTokens, m.summaryThresholdTokens, m.contextSource], [win, thr, src], id);
  }

  // Anthropic pagination, Gemini models[], HTML 502, body cancel / 16 MiB cap, 2000-item cap, cursor cycle.
  const anthCalls = [];
  const anthRes = await catalog(dir, async url => {
    anthCalls.push(url);
    return Response.json(url.includes('after_id=')
      ? { data: [{ id: 'claude-opus-4-6', max_input_tokens: 1_000_000 }], has_more: false }
      : { data: [{ id: 'claude-sonnet-4-5-20250929', max_input_tokens: 200_000 }], has_more: true, last_id: 'c-45' });
  }, anthProvider);
  assert.match(anthCalls[1], /after_id=c-45/);
  assert.deepEqual([anthRes.models.length, anthRes.models[1].contextWindowTokens], [2, 1_000_000]);

  const gem = await catalog(dir, async () => Response.json({
    models: [{ name: 'models/gemini-2.5-pro', inputTokenLimit: 1_048_576 }],
  }), { ...relayProvider, id: 'g1', baseUrl: 'https://gem.example/v1' });
  assert.deepEqual([gem.models[0].id, gem.models[0].contextWindowTokens, gem.models[0].contextSource],
    ['gemini-2.5-pro', 1_048_576, 'provider']);
  await assert.rejects(catalog(dir, async () => new Response('<html>login</html>')), { status: 502 });

  const expectCanceled = async (init, source) => {
    let canceled = false;
    await assert.rejects(catalog(dir, async () => new Response(new ReadableStream({
      ...source, cancel() { canceled = true; },
    }), init)), { status: 502 });
    assert.equal(canceled, true);
  };
  await expectCanceled({ status: 500 }, { start(c) { c.enqueue(new TextEncoder().encode('err')); } });
  let chunksSent = 0;
  const chunk1MiB = new Uint8Array(1024 * 1024);
  await expectCanceled({}, { pull(c) { chunksSent++; c.enqueue(chunk1MiB); } });
  assert.ok(chunksSent <= 18);
  const huge = await catalog(dir, async () => Response.json({
    data: Array.from({ length: 150_000 }, (_, i) => ({ id: `m${i}` })),
  }));
  assert.deepEqual([huge.models.length, huge.models[0].id, huge.models[1999].id], [2000, 'm0', 'm1999']);
  const cursorCalls = [];
  const cycle = await catalog(dir, async url => {
    cursorCalls.push(url);
    const after = new URL(url).searchParams.get('after_id') ?? '';
    const id = after === '' ? 'claude-a' : after === 'cursor-A' ? 'claude-b' : 'claude-c';
    return Response.json({ data: [{ id }], has_more: true, last_id: after === 'cursor-A' ? 'cursor-B' : 'cursor-A' });
  }, anthProvider);
  assert.deepEqual([cursorCalls.length, cycle.models.map(m => m.id)], [3, ['claude-a', 'claude-b', 'claude-c']]);
});

test('Layer 2: normalizeModelId, reference specs, snapshot stripping, reserves, overrides, and efforts', () => {
  assert.equal(normalizeModelId('openrouter/anthropic/claude-sonnet-4-6:thinking'), 'claude-sonnet-4-6');
  assert.equal(normalizeModelId('us.anthropic.claude-sonnet-4-5-20250929-v1:0'), 'claude-sonnet-4-5-20250929');
  for (const [id, expected] of [
    ['gpt-4.1', 1_047_576], ['o1-preview-2024-09-12', 128_000], ['openai/o1-mini-2024-09-12', 128_000],
    ['o1-2024-12-17', 200_000], ['gpt-5.2', 400_000], ['gpt-5-chat-latest', 128_000], ['gpt-5.4', 1_050_000],
    ['gpt-5.4-mini', 400_000], ['claude-sonnet-4-5-20250929', 200_000], ['anthropic/claude-sonnet-4-7:extended', 1_000_000],
    ['google/gemini-2.5-pro-preview-06-05', 1_048_576], ['gemini-2.0-flash-thinking-exp-1219', 32_768],
    ['deepseek-ai/DeepSeek-R1-0528', 128_000], ['x-ai/grok-4-fast-reasoning', 2_000_000], ['qwen/qwen3-coder-plus', 1_000_000],
    ['doubao-1.5-pro-32k', 32_768], ['doubao-1.5-pro-256k', 256_000], ['doubao-1.5-thinking-pro', 128_000],
  ]) {
    const p = catalogContextPolicy(id);
    assert.deepEqual([p.contextWindowTokens, p.summaryThresholdTokens, p.contextSource],
      [expected, summaryThresholdFor(expected), 'reference'], id);
  }
  for (const unknown of ['claude-sonnet-4-5-1m', 'doubao-1.5-pro', 'doubao-1.5-lite', 'gpt-5.6-terra', '']) {
    assert.equal(referenceContextWindow(unknown), null, unknown);
    assert.deepEqual(catalogContextPolicy(unknown), { ...policy(0, 0), contextSource: 'unknown' });
  }
  assert.equal(summaryThresholdFor(200_000, { apiFormat: 'anthropic', model: 'claude-sonnet-4-6' }), 102_000);
  assert.equal(summaryThresholdFor(1_000_000, { apiFormat: 'anthropic', model: 'claude-opus-4-6' }), 702_000);
  const anthFb = resolveEffectiveContext({
    apiFormat: 'anthropic', baseUrl: 'https://anth.example/v1', model: 'claude-sonnet-4-5',
    contextMode: 'auto', ...policy(200_000, 150_000),
  }, { cache: undefined });
  assert.deepEqual([anthFb.contextWindowTokens, anthFb.summaryThresholdTokens, anthFb.contextSource],
    [200_000, 102_000, 'configured']);
  assert.deepEqual(catalogContextPolicy('claude-opus-4-6', 200_000), { ...policy(200_000, 150_000), contextSource: 'provider' });
  assert.deepEqual(effortLevels('openai/gpt-5.2'), ['none', 'low', 'medium', 'high', 'xhigh']);
  assert.deepEqual(effortLevels('anthropic/claude-opus-4-6'), ['none', 'low', 'medium', 'high', 'max']);
  const r = resolveModelCapabilities('openai/gpt-5.2');
  assert.deepEqual([r.contextWindowTokens, r.summaryThresholdTokens, r.source], [400_000, 300_000, 'reference']);
});

test('Layer 4: overflow parsing, output-token & TPM exclusions, grouped commas, and tightened patterns', () => {
  const mapError = createHarnessModelErrorMapper(harness);
  const chinese = '请求失败：当前模型最大上下文长度为 65536';
  for (const [msg, limit] of [
    ["This model's maximum context length is 128000 tokens. Messages had 135420 tokens.", 128_000],
    ['prompt is too long: 215432 tokens > 200000 maximum', 200_000],
    ['input length and max_tokens exceed context limit: 190000 + 20000 > 200000', 200_000],
    ['The input token count (1050000) exceeds the maximum number of tokens allowed (1048576).', 1_048_576],
    ['ValueError: max_model_len is 32768', 32_768], [chinese, 65_536],
    ['max_model_len=1,048,576', 1_048_576], ['max_model_len=4096, requested=5000', 4_096],
    ['max_model_len=4096,128', undefined], ['max_model_len=12,3456', undefined],
    ['Request exceeds context window: 135000 tokens', undefined],
    ['Request exceeds context window: max 128000 tokens', 128_000],
    ['Request exceeds context window (135000 > 128000)', 128_000], ['HTTP 400 bad request with 42 messages', undefined],
  ]) assert.equal(parseContextLimitFromError(msg), limit, msg);
  for (const msg of [
    chinese, "Your request exceeded the model's context window", 'Request exceeds context window: 135000 tokens',
  ]) assert.equal(isInputTokenLimitError({ status: 400, message: msg }), true, msg);
  const mapped = mapError(new ModelRequestError(
    'input length and max_tokens exceed context limit: 190000 + 20000 > 200000', { status: 400, code: 'invalid_request_error' },
  ));
  assert.ok(mapped instanceof harness.InputTokenLimitError && mapped.observedContextLimit === 200_000);
  assert.deepEqual(
    parseContextLimitDetailsFromError('input length and max_tokens exceed context limit: 140000 + 64000 > 200000'),
    { limit: 200_000, reserve: 64_000, isComparison: true },
  );
  for (const [msg, status] of [
    ['Requested max_tokens (32768) exceeds the maximum number of tokens allowed (8192).', 400],
    ['Context window limit of 8192 output tokens exceeded for request (prompt 120000 tokens).', 400],
    ['Your input exceeds the maximum tokens per minute', 413],
  ]) {
    const err = new ModelRequestError(msg, { status, code: 'invalid_request_error' });
    assert.deepEqual([isInputTokenLimitError(err), parseContextLimitFromError(msg)], [false, undefined], msg);
    assert.ok(mapError(err) instanceof harness.NonRetriableError, msg);
  }
  const err = msg => new ModelRequestError(msg, { status: 400 });
  assert.equal(isInputTokenLimitError(err('Rate limit reached for TPM: max context')), false);
  assert.equal(isInputTokenLimitError(new ModelRequestError('maximum context length is 128000 tokens', { status: 429 })), false);
  const incidental = err("This model's maximum context length is 128000 tokens (not TPM).");
  assert.equal(isInputTokenLimitError(incidental), true);
  assert.deepEqual(parseContextLimitDetailsFromError(incidental.message), { limit: 128_000, reserve: 0, isComparison: false });
});

test('Layer 4: createModelSession self-heals ceilings, isolates keys, clamps reserves, expires TTL, and evicts cap', async () => {
  const base = { providerId: 'relay', contextMode: 'auto' };
  const unknown = overflowConfig(tooLong("This model's maximum context length is 65536 tokens. Messages had 70123 tokens."),
    { ...base, model: 'relay-model', profileId: 'relay-prof', ...policy(0, 0) }, 'Recovered');
  const s1 = createModelSession(unknown);
  await assert.rejects(runTurn(s1, 't-1', 'huge'), /maximum context length is 65536/);
  assert.deepEqual(s1.getLocalContextPolicy(), policy(65_536, 49_000));
  await checkTurn(createModelSession(unknown), 't-2', 'compacted', 65_536, 49_000);

  const over = createModelSession(overflowConfig({ message: 'prompt is too long: 215432 tokens > 200000 maximum' },
    { ...base, profileId: 'claude-relay', model: 'claude-opus-4-6', ...policy(1_000_000, 750_000) }, 'Clamped'));
  await assert.rejects(runTurn(over, 'b-1', 'huge'), /200000 maximum/);
  await checkTurn(over, 'b-2', 'compacted', 200_000, 150_000);

  const outCfg = overflowConfig(invalid('Requested max_tokens (32768) exceeds the maximum number of tokens allowed (8192).'),
    { model: 'claude-opus-4-6', ...policy(1_000_000, 750_000) });
  const outSess = createModelSession(outCfg);
  await assert.rejects(runTurn(outSess, 'out-1', 'hi'));
  assert.deepEqual([outCfg.observedCeilings.size, outSess.getLocalContextPolicy()], [0, policy(1_000_000, 750_000)]);

  // Key isolation (SHA-256 hash, no raw profile/URL) + TTL expiry.
  const err32k = tooLong('maximum context length is 32768 tokens'), ceilings = new Map();
  const small = { ...relay, apiFormat: 'openai', baseUrl: 'https://relay-a.example/v1', model: 'small-32k',
    observedCeilings: ceilings };
  const shared = { ...small, profileId: 'shared-profile-id' };
  await assert.rejects(runTurn(createModelSession(overflowConfig(err32k, { ...shared, contextMode: 'auto', ...policy(0, 0) })),
    'i1', 'x'));
  const [storedKey] = ceilings.keys();
  assert.match(storedKey, /^[0-9a-f]{64}$/);
  assert.ok(!storedKey.includes('shared-profile-id') && !storedKey.includes('relay-a.example'));
  const checkUnclamped = (opts, turn, win, thr) =>
    checkTurn(createModelSession({ ...opts, ...policy(win, thr), fetchImpl: async () => sseOk() }), turn, 'hi', win, thr);
  await checkUnclamped({ ...shared, model: 'large-1m-model' }, 'iso-2', 1_000_000, 750_000);
  await checkUnclamped({ ...shared, baseUrl: 'https://relay-b.example/v1' }, 'iso-3', 128_000, 96_000);
  ceilings.get(storedKey).observedAt = Date.now() - OBSERVED_CEILING_TTL_MS - 1_000;
  await checkUnclamped(small, 'ttl-1', 128_000, 96_000);
  assert.equal(ceilings.has(storedKey), false);

  // Equal-window reserve clamping + MAX_OBSERVED_CEILINGS (256) eviction.
  const promptErr = { message: 'prompt is too long: 201000 tokens > 200000 maximum' };
  for (const [turn, initial, expected, failure, recovery, baseUrl] of [
    ['eq-1', 0, 135_000, invalid('input length and max_tokens exceed context limit: 190000 + 20000 > 200000'),
      'Compacted', 'https://api.anthropic.com'],
    ['res-1', 150_000, 102_000, invalid('input length and max_tokens exceed context limit: 140000 + 64000 > 200000')],
    ['st-1', 100_000, 100_000, promptErr],
  ]) {
    const cfg = overflowConfig(failure, {
      apiFormat: 'openai', baseUrl: baseUrl ?? relay.baseUrl, model: 'claude-sonnet-4-5',
      contextMode: 'auto', ...policy(200_000, initial),
    }, recovery);
    const s = createModelSession(cfg);
    await assert.rejects(runTurn(s, turn, 'huge'));
    assert.deepEqual(s.getLocalContextPolicy(), policy(200_000, expected), turn);
    if (initial === expected) assert.equal(cfg.observedCeilings.size, 0);
    if (turn === 'eq-1') await checkTurn(s, 'eq-2', 'compacted', 200_000, expected);
  }
  const capped = new Map(Array.from({ length: MAX_OBSERVED_CEILINGS }, (_, i) => [
    `k-${i}`, { ...policy(65_536, 49_000), observedAt: Date.now() },
  ]));
  const capCfg = overflowConfig(err32k, {
    baseUrl: 'https://cap.example/v1', apiFormat: 'openai', model: 'cap-model',
    contextMode: 'auto', ...policy(0, 0), observedCeilings: capped,
  });
  await assert.rejects(runTurn(createModelSession(capCfg), 'cap-1', 'huge'));
  assert.deepEqual([capped.size, capped.has('k-0'), capped.has('k-1')], [MAX_OBSERVED_CEILINGS, false, true]);
});

test('Auto-sync: privacy, no auto guesses, dynamic reload, 2-strike & comparison persistence, and clearing', async t => {
  const dir = await tempDir(t);
  let upstreamWindow = 512_000;
  const fakeFetch = async url => {
    if (String(url).startsWith('https://relay-a.example/v1/models')) {
      return Response.json({ data: [{ id: 'custom-private-x', context_window: upstreamWindow }] });
    }
    throw new Error('ECONNREFUSED');
  };
  const validated = validateModelRouting(routing(
    [prov('p-a', 'https://relay-a.example/v1', { apiKey: 'sk-secret-a' }), prov('p-b', 'https://offline-b.example/v1')],
    [
      prof('auto-custom', 'p-a', 'custom-private-x'), prof('auto-cmp', 'p-a', 'cmp-model'),
      { id: 'manual-lock', name: 'M', providerId: 'p-a', model: 'custom-private-x', efforts: [], ...policy(128_000, 96_000) },
      prof('offline-auto', 'p-b', 'deepseek-chat'),
      { id: 'legacy-zero', name: 'L', providerId: 'p-b', model: 'deepseek-chat', efforts: [], ...policy(0, 0) },
    ],
    'auto-custom',
  ));
  assert.deepEqual(['manual-lock', 'legacy-zero'].map(id => validated.profiles.find(p => p.id === id).contextMode),
    ['manual', 'manual']);

  const models = new Models(dir, { fetchImpl: fakeFetch, autoSync: true });
  t.after(() => models.close());
  await models.save({ ...validated, migrateLegacyRouting: true });
  await models.syncAllProviders({ force: true });

  const cachePath = contextCacheFilePath(dir), rawCache = await readFile(cachePath, 'utf8');
  assert.equal(rawCache.includes('sk-secret-a') || rawCache.includes('relay-a.example'), false);
  const pub = await models.publicConfig(), eff = (cfg, id) => cfg.profiles.find(p => p.id === id).effectiveContext;
  assert.deepEqual([eff(pub, 'auto-custom').contextWindowTokens, eff(pub, 'auto-custom').summaryThresholdTokens,
    eff(pub, 'auto-custom').contextSource, eff(pub, 'manual-lock').contextWindowTokens, eff(pub, 'manual-lock').contextSource,
    eff(pub, 'offline-auto').contextWindowTokens, eff(pub, 'offline-auto').contextSource,
    pub.contextSync.providers['p-a'].status, pub.contextSync.providers['p-b'].status],
  [512_000, 384_000, 'provider', 128_000, 'manual', 0, 'unknown', 'ok', 'error']);

  upstreamWindow = 640_000;
  const resolved = await models.resolve({
    profiles: [{ id: 'auto-custom', providerId: 'p-a', model: 'custom-private-x' },
      { id: 'offline-auto', providerId: 'p-b', model: 'deepseek-chat' }],
    preferUpstream: true,
  });
  assert.deepEqual(resolved.models.map(m => [m.contextWindowTokens, m.contextSource]),
    [[640_000, 'provider'], [128_000, 'reference']]);

  // Dynamic reload reads 640K/480K; 2-strike non-comparison overflow persists across restart.
  const loaded = await loadModelConfig({ env: { GROKBOT_MODEL_ENV: join(dir, 'model.env'), GROKBOT_DATA_DIR: dir } });
  let overflowMsg = null;
  const inference = createInference(loaded, harness, {}, {
    fetchImpl: async () => (overflowMsg ? Response.json({ error: tooLong(overflowMsg) }, { status: 400 }) : sseOk()),
  });
  const r1 = await (await runTurn(inference.port.createSession(() => {}, {}), 't1', 'hi')).response;
  assert.deepEqual([r1.supportsSelfSummary, r1.earlyCompactionContextTokenThreshold], [true, 480_000]);

  overflowMsg = 'This model maximum context length is 200000 tokens.';
  const s2a = inference.port.createSession(() => {}, {});
  await assert.rejects(runTurn(s2a, 't2a', 'huge'));
  await delay(40);
  assert.deepEqual([s2a.getLocalContextPolicy(), Object.keys((await readContextCache(cachePath)).observed).length],
    [policy(200_000, 150_000), 0]);
  await assert.rejects(runTurn(inference.port.createSession(() => {}, {}), 't2b', 'huge'));
  const entry = { apiFormat: 'openai', baseUrl: 'https://relay-a.example/v1', model: 'custom-private-x' };
  const diskObs = await waitForObservedCache(cachePath, contextEntryKey(entry));
  assert.equal(Object.values(diskObs.observed)[0].contextWindowTokens, 200_000);
  const restarted = createModelSession({
    ...entry, apiKey: 'sk-secret-a', contextMode: 'auto', ...policy(0, 0),
    observedCeilings: new Map(), contextCachePath: cachePath, fetchImpl: async () => sseOk(),
  });
  assert.equal((await (await runTurn(restarted, 't3', 'hi')).response).earlyCompactionContextTokenThreshold, 150_000);

  // Periodic sync preserves observed ceiling; manual sync (clearObserved: true) clears it.
  await recordCatalogSync(cachePath, { id: 'p-a', apiFormat: 'openai', baseUrl: entry.baseUrl },
    [{ id: 'custom-private-x', contextWindowTokens: 1_000_000, contextSource: 'provider', efforts: [] }],
    { now: Date.now() + 10_000 });
  const clamped = resolveEffectiveContext({ ...entry, contextMode: 'auto', ...policy(0, 0) },
    { cache: await readContextCache(cachePath), observedCeilings: new Map() });
  assert.deepEqual([clamped.contextWindowTokens, clamped.contextSource], [200_000, 'observed']);
  await models.syncAllProviders({ force: true, clearObserved: true });
  const cleared = eff(await models.publicConfig(), 'auto-custom');
  assert.deepEqual([cleared.contextWindowTokens, cleared.contextSource, cleared.observed], [640_000, 'provider', undefined]);

  // Comparison-form error persists on 1st hit; clearObserved clears disk + in-memory.
  const cmpCeilings = new Map();
  const cmp = { apiFormat: 'openai', baseUrl: entry.baseUrl, apiKey: 'sk-1', model: 'cmp-model', contextMode: 'auto',
    ...policy(0, 0), contextCachePath: cachePath };
  await assert.rejects(runTurn(createModelSession(overflowConfig(
    { message: 'prompt is too long: 40000 tokens > 32768 maximum' }, { ...cmp, observedCeilings: cmpCeilings },
  )), 'cmp-1', 'x'));
  await waitForObservedCache(cachePath, contextEntryKey(cmp));
  assert.equal(eff(await models.publicConfig(), 'auto-cmp').contextWindowTokens, 32_768);
  await models.clearObserved({ profileId: 'auto-cmp' });
  const afterClr = eff(await models.publicConfig(), 'auto-cmp');
  const resolvedClr = resolveEffectiveContext(cmp, { cache: await readContextCache(cachePath), observedCeilings: cmpCeilings });
  assert.deepEqual([afterClr.contextWindowTokens, afterClr.observed, resolvedClr.contextWindowTokens], [0, undefined, 0]);
  await models.syncInFlight;
});

test('Manual mode immunity, legacy model.env, manual-only sync skip, and per-provider re-save clearing', async t => {
  const dir = await tempDir(t), hosts = [];
  const models = new Models(dir, {
    autoSync: true,
    fetchImpl: async url => (hosts.push(new URL(url).host), Response.json({ data: [{ id: 'm1', context_window: 500_000 }] })),
  });
  t.after(async () => { await models.syncInFlight; await models.close(); });
  const p1 = prov('p1', 'https://manual-only.example/v1'), p2 = prov('p2', 'https://has-auto.example/v1');
  const manualProf = prof('m-prof', 'p1', 'm1', { effortsMode: 'manual', contextMode: 'manual', ...policy(128_000, 96_000) });
  await models.save(routing([p1, p2], [manualProf], 'm-prof', { migrateLegacyRouting: true }));
  await delay(40);
  assert.deepEqual([hosts, (await models.syncAllProviders()).synced], [[], 0]);
  assert.equal((await models.syncAllProviders({ force: true })).synced, 2);

  // Manual mode ignores live overflow and a 28-day-old disk observed ceiling (while reporting .observed).
  const cachePath = contextCacheFilePath(dir), mCeilings = new Map();
  const mSess = createModelSession(overflowConfig({ message: 'prompt is too long: 10000 tokens > 8192 maximum' }, {
    apiFormat: 'openai', baseUrl: p1.baseUrl, apiKey: 'sk-1', model: 'm1', contextMode: 'manual',
    ...policy(128_000, 96_000), contextCachePath: cachePath, observedCeilings: mCeilings,
  }));
  await assert.rejects(runTurn(mSess, 'm-1', 'x'));
  assert.deepEqual([mCeilings.size, mSess.getLocalContextPolicy()], [0, policy(128_000, 96_000)]);
  await updateContextCache(cachePath, draft => { draft.clearedObserved = { allAt: 0, keys: {} }; });
  await persistObservedCeiling(cachePath, { apiFormat: 'openai', baseUrl: p1.baseUrl, model: 'm1' },
    { contextWindowTokens: 8_192, observedAt: Date.now() - 28 * 24 * 60 * 60 * 1000 });
  const mEff = (await models.publicConfig()).profiles.find(p => p.id === 'm-prof').effectiveContext;
  assert.deepEqual([mEff.contextWindowTokens, mEff.contextSource, mEff.observed.contextWindowTokens], [128_000, 'manual', 8_192]);

  // Mixed setup queries only p2; editing p2 clears p2 observed ceiling while preserving untouched p1 auto profile.
  hosts.length = 0;
  const stripKey = ({ apiKey, ...p }) => p;
  const auto1 = prof('a1', 'p1', 'm1'), auto2 = prof('a2', 'p2', 'm2');
  await models.save(routing([stripKey(p1), stripKey(p2)], [manualProf, auto2], 'a2'));
  await models.syncAllProviders();
  assert.deepEqual(hosts, ['has-auto.example']);

  await models.save(routing([stripKey(p1), stripKey(p2)], [auto1, auto2], 'a1'));
  const obsAt = Date.now() + 1_000;
  await persistObservedCeiling(cachePath, { apiFormat: 'openai', baseUrl: p1.baseUrl, model: 'm1' },
    { contextWindowTokens: 32_768, observedAt: obsAt });
  await persistObservedCeiling(cachePath, { apiFormat: 'openai', baseUrl: p2.baseUrl, model: 'm2' },
    { contextWindowTokens: 16_384, observedAt: obsAt });
  await models.save(routing([stripKey(p1), { ...stripKey(p2), baseUrl: 'https://b-v2.example/v1' }], [auto1, auto2], 'a1'));
  await models.syncInFlight;
  const pub = await models.publicConfig();
  assert.equal(pub.profiles.find(p => p.id === 'a1').effectiveContext.contextWindowTokens, 32_768);
  assert.equal(pub.profiles.find(p => p.id === 'a2').effectiveContext.observed, undefined);

  // Legacy model.env with OPENAI_CONTEXT_WINDOW_TOKENS=0 stays manual at runtime.
  const legEnv = join(dir, 'legacy.env');
  await writeFile(legEnv, 'MODEL_API_FORMAT=openai\nOPENAI_BASE_URL=https://legacy.example/v1\n' +
    'OPENAI_API_KEY=sk-1\nOPENAI_MODEL=legacy-zero\nOPENAI_CONTEXT_WINDOW_TOKENS=0\n', 'utf8');
  const loaded = await loadModelConfig({ env: { GROKBOT_MODEL_ENV: legEnv, GROKBOT_DATA_DIR: dir } });
  assert.deepEqual([loaded.contextMode, loaded.effortsMode], ['manual', 'manual']);
});

async function changeDuringSync(t, dir, autoSync) {
  const gate = Promise.withResolvers(), started = Promise.withResolvers(), secondSync = Promise.withResolvers(), hosts = [];
  const models = new Models(dir, {
    autoSync: true,
    fetchImpl: async url => {
      const host = new URL(url).host;
      hosts.push(host);
      if (host === 'p1.example') {
        started.resolve(); await gate.promise;
        return Response.json({ data: [{ id: 'm1', context_window: 131_072 }] });
      }
      if (host === 'p2.example') {
        secondSync.resolve();
        return Response.json({ data: [{ id: 'm2', context_window: 262_144 }] });
      }
      return Response.json({ data: [] });
    },
  });
  t.after(async () => { await models.syncInFlight; await models.close(); });
  const providers = [prov('p1', 'https://p1.example/v1'), prov('p2', 'https://p2.example/v1')];
  const mkProf = (n, mode) => prof(`prof-${n}`, `p${n}`, `m${n}`, {
    effortsMode: mode, contextMode: mode, ...(mode === 'manual' ? policy(64_000, 48_000) : {}),
  });
  models.autoSync = false;
  await models.save(routing(providers, [mkProf(1, 'auto'), mkProf(2, 'manual')], 'prof-1', { migrateLegacyRouting: true }));
  models.autoSync = autoSync;
  const first = models.syncAllProviders({ onlyAuto: true });
  await started.promise;
  await models.save(routing(providers.map(({ apiKey, ...p }) => p), [mkProf(1, 'auto'), mkProf(2, 'auto')], 'prof-1'));
  const followUp = !autoSync
    ? (await models.saveSyncSettings({ autoSync: false }), models.syncAllProviders({ onlyAuto: true, resyncIfStale: true }))
    : undefined;
  gate.resolve(); await first;
  return { models, hosts, secondSync: secondSync.promise, followUp };
}

test('Cache resilience: split files, damaged JSON, pre-clear drop, >256 clear markers, and in-flight re-sync', async t => {
  const dir = await tempDir(t), cachePath = contextCacheFilePath(dir), observedPath = observedCacheFilePath(cachePath);
  await Promise.all([
    recordCatalogSync(cachePath, { id: 'p1', apiFormat: 'openai', baseUrl: relay.baseUrl },
      [{ id: 'model-a', contextWindowTokens: 256_000, contextSource: 'provider', efforts: ['low', 'high'], source: 'provider' }]),
    persistObservedCeiling(cachePath, { apiFormat: 'openai', baseUrl: relay.baseUrl, model: 'model-b' },
      { contextWindowTokens: 32_768, observedAt: Date.now() }),
  ]);
  const combined = await readContextCache(cachePath);
  assert.deepEqual([Object.keys(combined.catalog).length, Object.keys(combined.observed).length,
    JSON.parse(await readFile(cachePath, 'utf8')).observed, JSON.parse(await readFile(observedPath, 'utf8')).catalog],
  [1, 1, undefined, undefined]);

  await writeFile(cachePath, '{broken', 'utf8');
  await writeFile(observedPath, '{broken', 'utf8');
  invalidateContextCache(cachePath);
  const broken = readContextCacheSync(cachePath);
  assert.deepEqual([broken.catalog, broken.observed], [{}, {}]);

  // Pre-clear observation dropped; per-model clear markers survive >256 synced models.
  const clearPath = contextCacheFilePath(join(dir, 'clear')), t0 = Date.now() - 10_000;
  const modelX = { apiFormat: 'openai', baseUrl: 'https://other.example/v1', model: 'model-x' };
  await clearObservedCache(clearPath, { now: t0 + 5_000 });
  assert.equal(await persistObservedCeiling(clearPath, modelX, { contextWindowTokens: 16_384, observedAt: t0 }), null);
  const largePath = contextCacheFilePath(join(dir, 'large'));
  const largeBase = { apiFormat: 'openai', baseUrl: 'https://large.example/v1' };
  await persistObservedCeiling(largePath, modelX, { contextWindowTokens: 16_384, observedAt: t0 });
  await clearObservedCache(largePath, { keys: [contextEntryKey(modelX)], now: t0 + 1_000 });
  for (const idx of [0, 150, 299]) {
    const entry = { ...largeBase, model: `or/m-${idx}` };
    await persistObservedCeiling(largePath, entry, { contextWindowTokens: 32_768, observedAt: t0 });
  }
  const many = Array.from({ length: 300 }, (_, i) => ({
    id: `or/m-${i}`, contextWindowTokens: 128_000, contextSource: 'provider', efforts: [], source: 'manual',
  }));
  await recordCatalogSync(largePath, { id: 'p-large', ...largeBase }, many, { clearObserved: true, now: t0 + 2_000 });
  const afterLarge = await readContextCache(largePath);
  assert.ok(Object.keys(afterLarge.clearedObserved.keys).length >= 301);
  for (const idx of [0, 150, 299]) {
    const r = resolveEffectiveContext(
      { ...largeBase, model: `or/m-${idx}`, contextMode: 'auto', ...policy(0, 0) }, { cache: afterLarge },
    );
    assert.deepEqual([r.contextWindowTokens, r.contextSource], [128_000, 'provider']);
  }
  const rX = resolveEffectiveContext({ ...modelX, contextMode: 'auto', ...policy(0, 0) }, { cache: afterLarge });
  assert.equal(rX.observed, undefined);
  const on = await changeDuringSync(t, join(dir, 'resync-on'), true);
  await on.secondSync; await on.models.syncInFlight;
  const p2Eff = (await on.models.publicConfig()).profiles.find(p => p.id === 'prof-2').effectiveContext;
  assert.deepEqual([on.hosts.includes('p2.example'), p2Eff.contextWindowTokens], [true, 262_144]);
  const off = await changeDuringSync(t, join(dir, 'resync-off'), false);
  assert.deepEqual([(await off.followUp).synced, off.hosts], [0, ['p1.example']]);
});

test('Codex manifest probe, upstream effort sync, and runtime clamping across Responses and Chat', async t => {
  const dir = await tempDir(t), urls = [];
  const levels = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'].map(effort => ({ effort }));
  const probeModels = new Models(join(dir, 'probe'), {
    fetchImpl: async url => (urls.push(String(url)), Response.json(String(url).includes('client_version=')
      ? { models: [{ slug: 'deepseek-v4.1-flash', context_window: 1_000_000, supported_reasoning_levels: [] },
        { slug: 'gpt-5.6-terra', context_window: 272_000, supported_reasoning_levels: levels }] }
      : { data: [{ id: 'deepseek-v4.1-flash' }, { id: 'gpt-5.6-terra' }] })),
  });
  t.after(() => probeModels.close());
  const probeProv = prov('sub2api', 'https://sub2api.example/v1');
  await probeModels.catalog({ provider: probeProv });
  assert.deepEqual([urls.length, existsSync(contextCacheFilePath(join(dir, 'probe')))], [1, false]);
  await probeModels.save(routing([probeProv], [prof('p1', 'sub2api', 'gpt-5.6-terra')], 'p1', { migrateLegacyRouting: true }));
  await probeModels.saveSyncSettings({ codexManifestProbe: true });
  urls.length = 0;
  const pRes = await probeModels.catalog({ providerId: 'sub2api' });
  assert.match(urls[1], /client_version=0\.160\.0/);
  const pMap = new Map(pRes.models.map(item => [item.id, item]));
  assert.deepEqual([pMap.get('deepseek-v4.1-flash').contextWindowTokens, pMap.get('gpt-5.6-terra').efforts],
    [1_000_000, ['low', 'medium', 'high', 'xhigh', 'max']]);

  const models = new Models(dir, {
    fetchImpl: async () => Response.json({
      data: [
        { id: 'gpt-5.6-luna', context_window: 272_000,
          supported_reasoning_levels: ['low', 'medium', 'high'].map(effort => ({ effort })) },
        { id: 'kimi-k3.1-pro', context_window: 272_000, supported_reasoning_levels: [{ effort: 'none' }] },
      ],
    }),
  });
  t.after(() => models.close());
  const r = validateModelRouting(routing([prov('p-sub', 'https://sub2api.example/v1', { apiFormat: 'openai-responses' })], [
    prof('prof-luna', 'p-sub', 'gpt-5.6-luna', { efforts: ['low', 'medium', 'high', 'xhigh'] }),
    { id: 'prof-legacy', name: 'Legacy', providerId: 'p-sub', model: 'gpt-5.6-luna', efforts: [], ...policy(0, 0) },
  ], 'prof-luna'));
  r.defaultRoute.effort = 'xhigh';
  await models.save({ ...r, migrateLegacyRouting: true });
  await models.syncAllProviders({ force: true });
  const byId = new Map((await models.publicConfig()).profiles.map(p => [p.id, p.effectiveEfforts]));
  assert.deepEqual(byId.get('prof-luna'), { efforts: ['low', 'medium', 'high'], effortsSource: 'provider', effortsMode: 'auto' });
  assert.deepEqual(byId.get('prof-legacy'), { efforts: [], effortsSource: 'unknown', effortsMode: 'manual' });
  for (const [sel, sup, exp] of [['xhigh', ['low', 'medium', 'high'], 'high'], ['high', ['none'], 'default'],
    ['none', ['none'], 'none'], ['minimal', ['none', 'low', 'high'], 'low']]) assert.equal(clampSupportedEffort(sel, sup), exp);

  const cachePath = contextCacheFilePath(dir);
  const respSse = (turn, model) => [
    { type: 'response.output_text.delta', output_index: 0, delta: 'OK' },
    { type: 'response.completed', response: { id: turn, model, status: 'completed',
      output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'OK' }] }],
      usage: { input_tokens: 10, output_tokens: 2, total_tokens: 12 } } },
  ].map(e => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join('');
  const sentResp = async (model, effort, efforts, turn) => {
    let body;
    await runTurn(createModelSession({
      baseUrl: 'https://sub2api.example/v1', apiKey: 'sk-1', apiFormat: 'openai-responses',
      model, effort, efforts, effortsMode: 'auto', contextMode: 'auto', contextCachePath: cachePath,
      fetchImpl: async (_u, init) => ((body = JSON.parse(init.body)),
        new Response(respSse(turn, model), { headers: { 'content-type': 'text/event-stream' } })),
    }), turn, 'hi');
    return body;
  };
  assert.equal((await sentResp('gpt-5.6-luna', 'xhigh', ['low', 'medium', 'high', 'xhigh'], 't1')).reasoning?.effort, 'high');
  assert.equal((await sentResp('cn:kimi-k3.1-pro', 'high', ['high'], 't2')).reasoning, undefined);

  await recordCatalogSync(cachePath, { id: 'p-chat', apiFormat: 'openai', baseUrl: 'https://none.example/v1' },
    [{ id: 'deepseek-chat', contextWindowTokens: 128_000, contextSource: 'provider', efforts: ['none'], source: 'provider' }]);
  let sentChat;
  await runTurn(createModelSession({
    baseUrl: 'https://none.example/v1', apiKey: 'sk-1', apiFormat: 'openai', model: 'deepseek-chat',
    effort: 'high', efforts: ['high'], effortsMode: 'auto', contextMode: 'auto',
    requestOptions: { reasoning_effort: 'high', thinking: { type: 'enabled' } },
    contextCachePath: cachePath, fetchImpl: async (_u, init) => ((sentChat = JSON.parse(init.body)), sseOk()),
  }), 'none-chat', 'hi');
  assert.deepEqual([sentChat.reasoning_effort, sentChat.thinking], [undefined, undefined]);
});

test('Admin HTTP routes: /resolve, /sync-settings, /sync-contexts, and 30 req/min rate limits', hostOptions, async t => {
  let fetches = 0;
  const { host, api } = await startAdminHost(t, {
    modelFetch: async () => (++fetches, Response.json({ data: [{ id: 'custom-sync-model', context_window: 384_000 }] })),
    modelAutoSync: true, modelContextSyncIntervalMs: 0, rateLimit: { check() {} },
  });
  const single = await (await api('POST', '/admin/api/model/resolve', { model: 'deepseek-reasoner' }, 200)).json();
  assert.deepEqual([single.model.contextWindowTokens, single.model.summaryThresholdTokens, single.model.contextSource],
    [128_000, 96_000, 'reference']);
  const batch = await (await api('POST', '/admin/api/model/resolve', { models: ['gpt-5.2', 'unpublished-custom'] }, 200)).json();
  assert.deepEqual(batch.models.map(m => [m.contextWindowTokens, m.summaryThresholdTokens, m.contextSource]),
    [[400_000, 300_000, 'reference'], [0, 0, 'unknown']]);

  const toggle = await (await api('PUT', '/admin/api/model/sync-settings', { autoSync: false }, 200)).json();
  assert.deepEqual([toggle.contextSync.autoSync, toggle.contextSync.codexManifestProbe], [false, false]);
  fetches = 0;
  const syncCfg = routing([prov('p-sync', 'https://sync.example/v1')], [prof('prof-sync', 'p-sync', 'custom-sync-model')]);
  await host.models.save({ ...syncCfg, migrateLegacyRouting: true });
  await delay(40);
  assert.equal(fetches, 0);

  const synced = await (await api('POST', '/admin/api/model/sync-contexts', {}, 200)).json();
  const sEff = synced.profiles[0].effectiveContext;
  assert.deepEqual([synced.syncResult.ok, synced.syncResult.modelsDetected, sEff.contextWindowTokens,
    sEff.summaryThresholdTokens, sEff.contextSource], [1, 1, 384_000, 288_000, 'provider']);

  const { api: limited } = await startAdminHost(t);
  for (const [path, body, status] of [
    ['catalog', { providerId: 'nonexistent-provider' }, 404], ['resolve', { model: 'deepseek-chat' }, 200],
  ]) {
    for (let i = 1; i <= 30; i++) await limited('POST', `/admin/api/model/${path}`, body, status);
    await limited('POST', `/admin/api/model/${path}`, body, 429);
  }
});
