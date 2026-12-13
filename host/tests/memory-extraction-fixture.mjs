import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { basename, dirname, join, resolve } from 'node:path';
import { setImmediate as tick } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { createModelSession } from '../runtime/model-session.mjs';
import { constructRecoveredHostFlow, installRecoveredHostFlow } from '../runtime/recovered-host-flow.mjs';

export function createRecoveredModule({ runTurnMemory }) { return { finishMemory: runTurnMemory }; }

async function textOnlyTurn(store, _progress, session, ctx, _time, exchange) {
  if (store.recordMemoryEvidence) return store.recordMemoryEvidence(exchange);
  try {
    const ex = session.getExecutor();
    ex.appendMessages({ role: 'user', content: exchange.user });
    const parts = await Array.fromAsync(ex.stream(ctx).fullStream);
    store.addMemory(parts.filter(p => p.type === 'text-delta').map(p => p.textDelta).join(''));
  } catch {}
}

const derived = ['response', 'usage', 'extendedUsage'];
const withDerivedResults = session => ({
  getExecutor() {
    const ex = session.getExecutor();
    return {
      appendMessages: m => ex.appendMessages(m),
      stream: (...a) => { const r = ex.stream(...a); return { ...r, ...Object.fromEntries(derived.map(k => [k, r[k].then(v => v)])) }; },
    };
  },
});

const chunk = text => `data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\n`;
const done = 'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n';
const resetReply = () => new Response(new ReadableStream({
  start(c) { c.enqueue(new TextEncoder().encode(chunk('incomplete fact'))); },
  pull(c) { c.error(new TypeError('private provider detail', { cause: Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }) })); },
}, { highWaterMark: 0 }));

export async function exerciseMemory(finishTurn, sanitize, mode) {
  let requests = 0;
  const saved = [], store = { recall: () => ({ profile: [], recent: [] }), listMemories: () => [], addMemory: c => saved.push(c) };
  const session = sanitize(createModelSession({
    model: 'memory-test', baseUrl: 'https://model.invalid/v1',
    async fetchImpl() {
      requests++;
      if (mode === 'unrelated') { void Promise.reject(new Error('unrelated rejection during memory extraction')); await tick(); }
      return requests === 2 ? new Response(chunk('fact from next turn') + done) : resetReply();
    },
  }));
  await finishTurn(store, session); await tick();
  assert.deepEqual([saved, requests], [[], 1]);
  await finishTurn(store, session); await tick();
  assert.deepEqual([saved, requests], [['fact from next turn'], 2]);

  const fg = session.getExecutor().stream({}), outcomes = Promise.allSettled(derived.map(k => fg[k]));
  let fgErr;
  await assert.rejects(Array.fromAsync(fg.fullStream), err => { fgErr = err; return err.cause?.code === 'ECONNRESET'; });
  for (const out of await outcomes) assert.deepEqual([out.status, out.reason], ['rejected', fgErr]);

  const evidenceErr = new Error('evidence store failed');
  await assert.rejects(finishTurn({ recordMemoryEvidence() { throw evidenceErr; } }, session), err => err === evidenceErr);
  assert.equal(requests, 3);
  console.log('next memory saved; foreground and evidence errors preserved');
}

export async function run(mode, seed) {
  if (seed) {
    const library = createRequire(import.meta.url)(resolve(seed, 'host-library.cjs'));
    await installRecoveredHostFlow(library, join(seed, 'release-reliability'));
    const { createTurnSettle, sanitizePromptSessionUsage } = library.getHarnessRecoveryBindings();
    return exerciseMemory(async (memoryStore, session) => {
      const settle = createTurnSettle({ latestPromptMessages: () => [], isRunSuperseded: () => false }, { memoryStore });
      settle.collectors.collectText('completed chat reply');
      await settle.settleCompletedTurn({
        session, baseCtx: library.createContext(), finalState: { turnTimings: [] },
        turnStartedAtMs: Date.now(), trimmedPrompt: 'Please remember.', skipLabeling: true,
      });
      assert.equal(settle.buildResult({ aborted: false }).text, 'completed chat reply');
    }, sanitizePromptSessionUsage, mode);
  }
  const filename = fileURLToPath(import.meta.url), deps = ['runTurnMemory'];
  const { bindings } = await constructRecoveredHostFlow({
    getHostFlowRecoveryBindings: () => ({ runTurnMemory: textOnlyTurn }),
    hostFlowRecoveryPlan: { modules: [{ name: basename(filename), exports: ['finishMemory'], dependencies: deps, originalDependencies: deps, recoveredDependencies: [] }] },
  }, dirname(filename));
  await exerciseMemory((s, ses) => bindings.finishMemory(s, null, ses, {}, Date.now(), { user: 'Remember.', agent: 'Noted.' }), withDerivedResults, mode);
}
