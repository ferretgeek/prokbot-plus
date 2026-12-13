import assert from 'node:assert/strict';
import test from 'node:test';
import {
  COMMAND_ENTRY_PREFIX, chatCommand, withChatCommands, withCommandHistoryFilter, withoutCommandEchoes,
} from '../runtime/chat-commands.mjs';

const AGENT = '7bbf2710-6f8d-4393-a952-7c6392719ff6', GROUP = '0c7f0f4e-2a51-4f43-9f43-1c0d8a5f3e11';
const HELLO = { kind: 'message', id: 't1u', role: 'user', content: '你好' };

function fixture({ onScreen = true, running = false, history = [HELLO], durable = true } = {}) {
  const calls = [], entries = [...history], records = new Map(), native = [], summaries = [];
  const session = {
    id: AGENT,
    db: {
      getTranscriptEntries: () => [...entries],
      appendTranscriptEntry(e) { calls.push({ type: 'db', e }); if (durable) entries.push(e); return durable; },
    },
  };
  const tm = {
    listAgentsSync: () => [{ id: AGENT, name: 'Bot', isGroup: false }, { id: GROUP, name: 'Room', isGroup: true }],
    sessions: { activeSession: onScreen ? session : { id: 'other' }, inMemoryTranscriptAgentId: onScreen ? AGENT : 'other', resolveBackgroundSession: async () => session },
    appendEntry(e, opts) { calls.push({ type: 'append', e, opts }); entries.push(e); opts?.onPersistOutcome?.(true); return e; },
    roster: { emit: (ev, id) => calls.push({ type: 'emit', ev, id }), emitAgentUpdate: async () => {} },
    sessionStore: { markSessionActivity() {} },
    runLifecycle: { inFlightRunCounts: new Map(running ? [[session, 1]] : []), runningAgentIds: () => new Set(running ? [AGENT] : []) },
    acceptanceLedger: {
      lookup: ({ clientNonce }) => (records.has(clientNonce) ? { outcome: 'found', record: records.get(clientNonce) } : { outcome: 'not-found' }),
      admitSend: ({ clientNonce }) => (records.has(clientNonce) ? { kind: 'duplicate', record: records.get(clientNonce) } : { kind: 'dispatch' }),
      recordPending(input) { records.set(input.clientNonce, { ...input, status: 'pending' }); },
      markAccepted({ clientNonce }) { records.get(clientNonce).status = 'accepted'; },
    },
  };
  let release, counter = 0;
  const api = withChatCommands(
    { sendPrompt: async args => { native.push(args); return { accepted: true }; }, other: () => 'kept' },
    { transcript: tm }, {},
    { summarize: async (_h, _l, id) => { summaries.push(id); await new Promise(r => { release = r; }); }, now: () => 1_700_000_000_000, id: () => `id-${++counter}`, log: { warn: () => {} } },
  );
  return {
    tm, entries, calls, native, api, summaries, records,
    finish: async () => { release(); await new Promise(r => setImmediate(r)); },
    replies: () => entries.filter(e => e.kind === 'send-message').map(e => e.message.content),
  };
}
const send = (v, extra = {}) => v.api.sendPrompt({ agentId: AGENT, prompt: '/compact', clientNonce: 'nonce-1', ...extra });

test('chatCommand parsing, passthrough, summarization lifecycle, nonce dedup, and off-screen durability', async () => {
  const plain = JSON.stringify({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: '/compact' }] }] });
  const ref = JSON.stringify({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'skillReference', attrs: { id: 's1' } }] }] });
  for (const ok of [{ agentId: AGENT, prompt: ' /compact \n' }, { agentId: AGENT, prompt: '/COMPACT' }, { agentId: AGENT, prompt: '/compact', richText: plain }]) {
    assert.equal(chatCommand(ok), 'compact');
  }
  for (const bad of [
    { agentId: AGENT, prompt: '/compact now' }, { prompt: '/compact' }, { agentId: AGENT, prompt: '/compact', attachmentPaths: ['/tmp/a.png'] },
    { agentId: AGENT, prompt: '/compact', replyToId: 't3u' }, { agentId: AGENT, prompt: '/compact', isFork: true }, { agentId: AGENT, prompt: '/compact', richText: ref },
  ]) assert.equal(chatCommand(bad), null);

  const pass = fixture();
  for (const args of [{ agentId: AGENT, prompt: 'hello' }, { agentId: GROUP, prompt: '/compact' }, { agentId: 'missing', prompt: '/compact' }]) {
    await pass.api.sendPrompt(args);
  }
  assert.deepEqual([pass.native.map(a => a.agentId), withChatCommands({}, {}, {}).sendPrompt], [[AGENT, GROUP, 'missing'], undefined]);

  const v = fixture({ history: [{ kind: 'message', id: 't1u', role: 'user', content: '帮我查一下天气' }] });
  assert.deepEqual(await send(v), { accepted: true });
  assert.deepEqual([v.calls.find(c => c.type === 'append').opts.persistBeforeEmit, v.records.get('nonce-1').status], [true, 'accepted']);
  await send(v);
  assert.equal(v.entries.filter(e => e.kind === 'message' && e.content === '/compact').length, 1);
  await send(v, { clientNonce: 'nonce-2' });
  assert.equal(v.replies().at(-1), '上下文正在压缩，请稍候。');
  await v.finish();
  assert.equal(v.replies().at(-1), '上下文已压缩。之后的对话会接着摘要继续。');
  await send(v, { clientNonce: 'nonce-3' });
  assert.deepEqual(v.summaries, [AGENT, AGENT]);

  const running = fixture({ running: true }), empty = fixture({ history: [] }), dup = fixture();
  await send(running); await send(empty);
  dup.records.set('nonce-1', { clientNonce: 'nonce-1', inputDigest: 'orig', status: 'accepted' });
  await send(dup);
  assert.deepEqual([running.summaries, empty.summaries, dup.summaries, dup.entries.length], [[], [], [], 1]);
  assert.equal(running.replies()[0], 'Bot 正在运行，这次没有压缩。等任务结束后再发送 /compact。');
  assert.equal(empty.replies()[0], '还没有可以压缩的对话。');

  const off = fixture({ onScreen: false });
  await send(off);
  const ids = off.calls.filter(c => c.type === 'db').map(c => c.e.id);
  assert.deepEqual([ids, off.calls.filter(c => c.type === 'emit').map(c => c.ev.entry.id)], [[`${COMMAND_ENTRY_PREFIX}id-1`, `${COMMAND_ENTRY_PREFIX}id-2`], ids]);
  const unsaved = fixture({ onScreen: false, durable: false });
  await assert.rejects(send(unsaved), /could not be saved/);
  assert.deepEqual([unsaved.records.size, unsaved.summaries], [0, []]);
});

test('localized errors, language override, and command echo history filtering', async () => {
  for (const [error, expected] of [
    [Object.assign(new Error('上下文压缩被中断，请稍后重试'), { status: 409 }), 'Context summarization was interrupted. Try again shortly.'],
    [Object.assign(new Error('当前 Host 版本不支持手动压缩'), { status: 501 }), 'This Host version does not support manual summarization.'],
    [new Error('upstream\nunavailable'), 'Context summarization failed: upstream unavailable'],
  ]) {
    const v = fixture({ history: [{ kind: 'message', id: 't1u', role: 'user', content: 'Weather?' }] });
    let fail;
    const api = withChatCommands({ sendPrompt: async () => assert.fail('native') }, { transcript: v.tm }, {}, {
      summarize: () => new Promise((_r, rej) => { fail = () => rej(error); }), log: { warn: () => {} },
    });
    await api.sendPrompt({ agentId: AGENT, prompt: '/compact' });
    fail(); await new Promise(r => setImmediate(r));
    assert.equal(v.replies().at(-1), expected);
  }

  const en = fixture(), zh = fixture({ history: [{ kind: 'message', id: 't1u', role: 'user', content: 'hello' }] });
  await send(en, { language: 'en-US' }); await send(zh, { language: 'zh-CN' });
  assert.ok(/^Summarizing context/.test(en.replies()[0]) && /^正在压缩上下文/.test(zh.replies()[0]));

  const recent = [{ id: 't1u', text: 'hi' }, { id: `${COMMAND_ENTRY_PREFIX}x`, text: '/compact' }, { id: 't2u', text: 'next' }];
  const untouched = [{ id: 't1u', text: 'hi' }], seen = [];
  assert.deepEqual([withoutCommandEchoes(recent).map(m => m.id), withoutCommandEchoes(untouched)], [['t1u', 't2u'], untouched]);
  class Base { async run(prompt, turn) { seen.push({ prompt, turn }); return { ok: true }; } }
  const runner = new (withCommandHistoryFilter(Base))();
  const turn = { messageId: 't2u', recentUserMessages: recent };
  await runner.run('next', turn); await runner.run('wake');
  assert.deepEqual([seen[0].turn.recentUserMessages.map(m => m.id), turn.recentUserMessages.length, seen[1].turn], [['t1u', 't2u'], 3, {}]);
});
