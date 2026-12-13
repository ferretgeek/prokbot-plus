import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import {
  DEFAULT_PARK_POLICY, DEFAULT_POLL_INTERVAL_MS, MIN_POLL_INTERVAL_MS, UNSUPPORTED_COOLDOWN_MS,
  buildLockedStartWindowCommand, buildLockedStopWindowCommand, buildSeatParkCommand, buildSeatProbeCommand,
  collectLiveAgentIds, createComputerParkOverrides, createDesktopEvictionLoop, parseSeatParkOutput,
  parseSeatProbeOutput, planDesktopEvictions, readDesktopParkConfig, readDesktopParkIntervalMs,
  resolveSharedDesktopBox, startLocalIdleDesktopPark,
} from '../runtime/idle-desktop-park.mjs';
import { installRecoveredComputer } from '../runtime/recovered-computer.mjs';

const posixShell = process.platform !== 'win32' && existsSync('/bin/sh') ? '/bin/sh' : null;
const parkOverrides = (shellExecutorResource = Symbol('shell')) => createComputerParkOverrides({
  SAND_BOX_FIRST_FORK_WINDOW_INDEX: 2, SAND_BOX_WINDOW_UNAVAILABLE_EXIT_CODE: 75,
  SandBoxNoMonitorAvailableError: class extends Error {}, isPrimaryWindowIndex: i => i === 1,
  reportHostDiagnostic: () => {}, shellExecutorResource,
});
const shellOk = (stdout = '') => ({ result: { case: 'success', value: { exitCode: 0, stdout, stderr: '' } } });

function desktopPlan(uptimeMin, seats, { availableGb = 10, psiSomeAvg10 = 0, active = [], limit } = {}) {
  const bootBaselineMs = 1_000_000, boxTimeMs = bootBaselineMs + uptimeMin * 60_000;
  return planDesktopEvictions({
    boxTimeMs, bootBaselineMs, activeAgentIds: new Set(active),
    memory: { totalKb: 16 * 1024 * 1024, availableKb: availableGb * 1024 * 1024, psiSomeAvg10 },
    config: limit === undefined ? undefined : { ...DEFAULT_PARK_POLICY, enabled: true, maxParksPerTick: limit },
    seats: seats.map(([agentId, display, idleMin, flags]) => ({
      agentId, display, lastActivityMs: boxTimeMs - idleMin * 60_000, running: true, hasViewer: false, inflight: false, ...flags,
    })),
  });
}

test('config parsing, eviction planning, command safety, and probe parsing follow park policy', () => {
  assert.deepEqual([DEFAULT_PARK_POLICY.enabled, readDesktopParkConfig({})], [false, DEFAULT_PARK_POLICY]);
  const custom = readDesktopParkConfig({
    GROKBOT_DESKTOP_PARK_ENABLED: '1', GROKBOT_DESKTOP_PARK_IDLE_MINUTES: '20',
    GROKBOT_DESKTOP_PARK_PRESSURE_PSI: '7.5', GROKBOT_DESKTOP_PARK_MAX_PER_TICK: '0',
  });
  assert.deepEqual([custom.enabled, custom.idleMinutes, custom.pressurePsiSomeAvg10, custom.maxParksPerTick], [true, 20, 7.5, 0]);
  assert.deepEqual(readDesktopParkConfig({ GROKBOT_DESKTOP_PARK_ENABLED: 'maybe', GROKBOT_DESKTOP_PARK_IDLE_MINUTES: '-5' }), DEFAULT_PARK_POLICY);
  for (const [val, exp] of [[undefined, 60_000], ['5000', DEFAULT_POLL_INTERVAL_MS], [String(MIN_POLL_INTERVAL_MS), 10_000], ['15000', 15_000]]) {
    assert.equal(readDesktopParkIntervalMs(val ? { GROKBOT_DESKTOP_PARK_INTERVAL_MS: val } : {}), exp);
  }

  const idle = desktopPlan(45, [
    ['primary', 1, 46], ['stopped', 2, 46, { running: false }], ['vnc', 3, 46, { hasViewer: true }],
    ['inflight', 4, 46, { inflight: true }], ['live', 5, 46], ['recent', 6, 10], ['idle-a', 8, 31], ['idle-b', 7, 40],
  ], { active: ['live'] });
  assert.deepEqual(idle.targets.map(e => [e.agentId, e.reason, e.minIdleSeconds]), [['idle-b', 'idle', 1800], ['idle-a', 'idle', 1800]]);
  const mem = desktopPlan(20, [['fresh', 2, 2], ['lru-1', 3, 18], ['lru-2', 4, 12], ['lru-3', 5, 7]], { availableGb: 1.5, limit: 2 });
  assert.deepEqual(mem.targets.map(e => [e.agentId, e.reason]), [['lru-1', 'pressure'], ['lru-2', 'pressure']]);
  assert.equal(desktopPlan(20, [['lru-psi', 3, 6]], { psiSomeAvg10: 12.4 }).targets[0].reason, 'pressure');
  assert.deepEqual(desktopPlan(20, [['lru-1', 3, 18]], { availableGb: 1.5, limit: 0 }).targets, []);

  assert.throws(() => buildSeatParkCommand(1, 'valid-token', 1800), /Invalid fork display/);
  assert.throws(() => buildSeatParkCommand(2, 'bad token; rm -rf /', 1800), /malformed owner token/);
  assert.throws(() => buildLockedStartWindowCommand(2, "bad'quote"), /malformed owner token/);
  const scripts = [buildLockedStartWindowCommand(17, 'tok_1'), buildLockedStopWindowCommand(17), buildSeatParkCommand(17, 'tok_1', 1800), buildSeatProbeCommand([1, 2, 17])];
  if (posixShell) for (const cmd of scripts) execFileSync(posixShell, ['-n', '-c', cmd]);
  assert.deepEqual(['noise\nGROKBOT_PARK_STATUS=parked\n', 'GROKBOT_PARK_STATUS=unknown'].map(parseSeatParkOutput), ['parked', undefined]);
  assert.deepEqual(parseSeatProbeOutput(
    'clock\t1795622853\ncap\t1\nmem\t16133452\t3000000\npsi\t4.25\nseat\t2\t1\t0\t0\t0\t1795621000\nseat\t17\t0\t0\t1\t1\t0', [2, 17],
  ), {
    boxTimeMs: 1795622853 * 1000, supportsPark: true, memory: { totalKb: 16133452, availableKb: 3000000, psiSomeAvg10: 4.25 },
    seats: [
      { display: 2, running: true, hasViewer: false, inflight: false, lastActivityMs: 1795621000 * 1000 },
      { display: 17, running: false, hasViewer: true, inflight: true, lastActivityMs: 1795622853 * 1000 },
    ],
  });
});

test('eviction loop, park overrides, wake races, and graceful degradation work end to end', async () => {
  let monoMs = 10_000, boxTimeMs = 1_000_000, supportsPark = true, rosterReady = false, outcomes = ['not-owner', 'busy'];
  const loop = createDesktopEvictionLoop({
    ctx: {}, clock: { now: () => monoMs }, intervalMs: 60_000,
    readConfig: () => ({ ...DEFAULT_PARK_POLICY, enabled: true }),
    getActiveAgentIds: () => (rosterReady ? new Set() : undefined),
    desktops: {
      collectForkSeatSnapshots: async () => ({
        boxTimeMs, supportsPark, memory: { totalKb: 16_000_000, availableKb: 8_000_000, psiSomeAvg10: 0 },
        seats: [{ agentId: 'a1', display: 2, running: true, lastActivityMs: boxTimeMs - 40 * 60_000, hasViewer: false, inflight: false }],
      }),
      sleepBotDesktop: async () => outcomes.shift() ?? 'parked',
    },
  });
  const advance = (ms = 60_000) => { monoMs += ms; boxTimeMs += ms; return loop.runCycle(); };
  assert.equal((await loop.runCycle()).status, 'roster-pending');
  rosterReady = true;
  assert.equal((await loop.runCycle()).actions.length, 0);
  assert.equal((await advance(31 * 60_000)).actions[0].outcome, 'not-owner');
  assert.equal((await advance()).actions.length, 0);
  assert.equal((await advance()).actions[0].outcome, 'busy');
  supportsPark = false;
  assert.equal((await advance()).status, 'unsupported');
  supportsPark = true;
  assert.equal((await advance()).status, 'unsupported');
  outcomes = ['parked'];
  assert.equal((await advance(UNSUPPORTED_COOLDOWN_MS)).actions[0].outcome, 'parked');

  // Overrides: protect handoff/bg-shell bots, evict & wake idle seat, serialize wake races.
  const shellRes = Symbol('shell'), overrides = parkOverrides(shellRes), bindings = {}, running = new Set([2, 3, 4]);
  const accessor = {
    get: () => ({
      async execute(_ctx, args) {
        if (args.name === 'desktop-probe') {
          const rows = [2, 3, 4].map(n => `seat\t${n}\t${+running.has(n)}\t${+running.has(n)}\t0\t0\t1990000`);
          return shellOk(['clock\t2000000', 'cap\t1', 'mem\t16000000\t8000000', 'psi\t0.00', ...rows].join('\n'));
        }
        return args.name === 'park-seat'
          ? shellOk(`GROKBOT_PARK_STATUS=${running.delete(Number(/--park (\d+)/.exec(args.command)[1])) ? 'parked' : 'not-running'}\n`)
          : shellOk();
      },
    }),
  };
  class FakeLoopback { constructor() { this.windowConnections = new Map([['shared#2', {}], ['shared#3', {}], ['shared#4', {}]]); } async ensureReady() { return { remoteAccessor: accessor }; } }
  overrides.LoopbackSandBox(FakeLoopback, bindings);
  Object.assign(bindings, { buildHostShellArgs: a => a, SandBoxWindowError: class extends Error {}, sandBoxWindowKey: (a, w) => `${a}#${w}` });

  class FakeShared {
    constructor(inner, onEnsure) {
      this.inner = inner; this.onEnsure = onEnsure; this.sharedBoxId = 'shared';
      this.agentWindows = new Map([['botA', 2], ['botB', 3], ['botC', 4]]);
      this.agentWindowTokens = new Map([['botA', 'tA'], ['botB', 'tB'], ['botC', 'tC']]);
      this.establishedForks = new Set(['botA', 'botB', 'botC']); this.inheritedForks = new Set();
    }
    async ensureAssignmentsLoaded() {}
    async ensureReady(ctx, id) { return this.onEnsure ? this.onEnsure(ctx, id) : (running.add(this.agentWindows.get(id)), { ok: true }); }
    async releaseWindow() {}
  }
  overrides.SharedDesktopSandBox(FakeShared);

  const shared = new FakeShared(new FakeLoopback());
  const services = {
    host: { log() {}, events: {}, isIdle: () => true, whenBackgroundWorkReady: async () => {} },
    transcript: () => ({
      runLifecycle: { runningAgentIds: () => new Set() },
      runnerRegistry: { runners: new Map([
        ['botA', { getConversationId: () => 'a', hasRunningBackgroundShellWork: () => false }],
        ['botC', { getConversationId: () => 'c', hasRunningBackgroundShellWork: () => true }],
      ]) },
    }),
    autoReview: () => ({ agentIdsWithPendingApprovals: () => [] }),
    session: () => ({ pendingHandoff: id => (id === 'botB' ? { requestId: 'h1' } : null) }),
  };
  assert.deepEqual([...collectLiveAgentIds({ ...services, desktops: shared })].sort(), ['botB', 'botC']);

  const lib = { createContext: () => ({ withCancel: () => [{ withName() { return this; } }, () => {}] }) };
  const opts = { ...services, foreverBox: { box: { inner: shared } }, library: lib };
  assert.equal(startLocalIdleDesktopPark({ ...opts, context: { onStop: () => {} }, env: {} }), null);
  let stopHook;
  const scheduler = startLocalIdleDesktopPark({
    ...opts, context: { onStop: fn => { stopHook = fn; } },
    env: { GROKBOT_DESKTOP_PARK_ENABLED: '1', GROKBOT_DESKTOP_PARK_IDLE_MINUTES: '1', GROKBOT_DESKTOP_PARK_INTERVAL_MS: '600000' },
  });
  await scheduler.runCycle();
  const origSnap = shared.collectForkSeatSnapshots.bind(shared);
  shared.collectForkSeatSnapshots = async ctx => ({ ...(await origSnap(ctx)), boxTimeMs: 2_000_120_000 });
  const tick = await scheduler.runCycle();
  assert.deepEqual([tick.actions.map(a => [a.agentId, a.outcome]), [...running].sort(), shared.inner.windowConnections.has('shared#2')],
    [[['botA', 'parked']], [3, 4], false]);
  await shared.ensureReady({}, 'botA');
  assert.deepEqual([...running].sort(), [2, 3, 4]);
  stopHook?.();

  // Mutual exclusion across failures and mid-queue AbortController cancellation.
  const unhandled = [], onUnhandled = r => unhandled.push(r);
  process.on('unhandledRejection', onUnhandled);
  try {
    const parkStarted = Promise.withResolvers(), releasePark = Promise.withResolvers();
    let active = 0, maxConc = 0, ensureCalls = 0, fail = true;
    const ms = new FakeShared({
      evictForkDisplay: async () => {
        if (fail) throw new Error('park failure');
        maxConc = Math.max(maxConc, ++active); parkStarted.resolve(); await releasePark.promise; active--;
        return 'parked';
      },
    }, async () => {
      maxConc = Math.max(maxConc, ++active);
      try { ensureCalls++; if (fail) throw new Error('ensure failure'); return { ok: true }; } finally { active--; }
    });
    await assert.rejects(() => ms.ensureReady({}, 'botA'), /ensure failure/);
    await assert.rejects(() => ms.sleepBotDesktop({}, 'botA', { minIdleSeconds: 1800 }), /park failure/);
    await new Promise(r => setImmediate(r));
    assert.deepEqual(unhandled, []);
    fail = false;
    const blocking = ms.sleepBotDesktop({}, 'botA', { minIdleSeconds: 1800 });
    await parkStarted.promise;
    const before = ensureCalls, ac = new AbortController();
    const canceled = ms.ensureReady({ signal: ac.signal }, 'botA'), trailing = ms.ensureReady({}, 'botA');
    ac.abort(new Error('turn cancelled'));
    await assert.rejects(() => canceled, /turn cancelled/);
    await new Promise(r => setImmediate(r));
    assert.deepEqual([ensureCalls, maxConc], [before, 1]);
    releasePark.resolve();
    assert.deepEqual([await blocking, await trailing, ensureCalls, maxConc], ['parked', { ok: true }, before + 1, 1]);
    await new Promise(r => setImmediate(r));
    assert.equal(ms._botDesktopQueues.size, 0);
  } finally { process.off('unhandledRejection', onUnhandled); }

  const warnings = [], plain = { ensureReady: async () => {} };
  assert.deepEqual([createComputerParkOverrides({ isPrimaryWindowIndex: i => i === 1 }, m => warnings.push(m)), resolveSharedDesktopBox(plain)], [{}, undefined]);
  assert.match(warnings[0], /missing original computer dependencies/);
  assert.equal(startLocalIdleDesktopPark({ host: { log() {} }, library: lib, foreverBox: { box: plain }, env: { GROKBOT_DESKTOP_PARK_ENABLED: '1' } }), null);
});

const hostSeedDir = process.env.PROKBOT_TEST_HOST_SEED ?? '';
test('installRecoveredComputer installs park overrides only when enabled on generated Host seed', {
  skip: !hostSeedDir && 'set PROKBOT_TEST_HOST_SEED to run the pinned Computer/Box recovery integration test',
}, async t => {
  const rel = path.join(hostSeedDir, 'release-reliability'), modDir = existsSync(rel) ? rel : hostSeedDir;
  const candidate = existsSync(path.join(rel, 'host-library-reliable.cjs')) ? path.join(rel, 'host-library-reliable.cjs') : path.join(hostSeedDir, 'host-library.cjs');
  let library;
  try { library = createRequire(import.meta.url)(candidate); } catch (err) { if (err?.code === 'MODULE_NOT_FOUND') { t.skip(err.message.split('\n')[0]); return; } throw err; }
  const install = async env => {
    let installed;
    await installRecoveredComputer({
      computerRecoveryPlan: library.computerRecoveryPlan, getComputerRecoveryBindings: () => library.getComputerRecoveryBindings(),
      installRecoveredComputer: b => (installed = b),
    }, modDir, env);
    return installed.SharedDesktopSandBox.prototype;
  };
  assert.equal(typeof (await install({})).sleepBotDesktop, 'undefined');
  const en = await install({ GROKBOT_DESKTOP_PARK_ENABLED: '1' });
  assert.deepEqual([typeof en.sleepBotDesktop, typeof en.collectForkSeatSnapshots], ['function', 'function']);
});
