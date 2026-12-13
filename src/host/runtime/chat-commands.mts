import { createHash, randomUUID } from 'node:crypto';
import { isAgentRunning, summarizeAgent } from './host-summarize.mjs';

// Entries written for a handled command carry this ID prefix. The user echo is a
// transcript-only record: it never reaches the model, so later turns must not
// recover it as an unanswered user message.
export const COMMAND_ENTRY_PREFIX = 'grokbot-command-';
const ACCOUNT_SLOT = 'host';
const COMPACT = /^\/compact$/i;
const CJK = /[\u3040-\u30ff\u3400-\u9fff\uf900-\ufaff\uac00-\ud7af]/;
const LATIN = /[A-Za-z]{2}/;

const TEXT = {
  zh: {
    started: '正在压缩上下文，完成后会在这里告诉你。压缩完成前发新消息会中断压缩。',
    done: '上下文已压缩。之后的对话会接着摘要继续。',
    running: 'Bot 正在运行，这次没有压缩。等任务结束后再发送 /compact。',
    already: '上下文正在压缩，请稍候。',
    empty: '还没有可以压缩的对话。',
    interrupted: '上下文压缩被中断，请稍后重试。',
    unsupported: '当前 Host 版本不支持手动压缩。',
    failed: '上下文压缩失败：{0}',
    failedGeneric: '上下文压缩失败，请稍后重试。',
  },
  en: {
    started: 'Summarizing context. The result will appear here; sending a new message before then interrupts it.',
    done: 'Context summarized. The conversation continues from the summary.',
    running: 'The Bot is running, so nothing was summarized. Send /compact again after the task finishes.',
    already: 'Context summarization is already in progress.',
    empty: 'There is no conversation to summarize yet.',
    interrupted: 'Context summarization was interrupted. Try again shortly.',
    unsupported: 'This Host version does not support manual summarization.',
    failed: 'Context summarization failed: {0}',
    failedGeneric: 'Context summarization failed. Try again shortly.',
  },
};

type Prompt = {
  prompt: string;
  agentId?: string;
  attachmentPaths?: string[];
  attachmentNames?: string[];
  replyToId?: string;
  isFork?: boolean;
  automationWriteProvenance?: unknown;
  richText?: string;
  clientNonce?: string;
  composedAtMs?: number;
  language?: string;
};
type HistoryMessage = { id?: string };
type HistoryTurn = { recentUserMessages?: HistoryMessage[] };
type Runner = { run(prompt: string, turn: HistoryTurn): unknown };
type TranscriptEntry = HistoryMessage & { kind: string; role?: string; content?: unknown };
type CommandEntry = { id: string; timestampMs: number } & (
  | { kind: 'send-message'; message: { type: 'text'; content: string } }
  | { kind: 'message'; role: 'user'; content: string; isStreaming: false;
      richText?: string; clientNonce?: string; sentWhileOfflineAtMs?: number }
);
type Session = {
  id: string;
  db: {
    appendTranscriptEntry(entry: CommandEntry): boolean;
    getTranscriptEntries?(): TranscriptEntry[];
  };
};
type AdmissionKey = { accountSlot: string; clientNonce: string };
type Admission = AdmissionKey & { inputDigest: string };
type SummaryHost = Parameters<typeof summarizeAgent>[0];
type Transcript = Omit<NonNullable<SummaryHost['transcript']>, 'sessions' | 'roster'> & {
  sessions: {
    activeSession?: { id: string };
    inMemoryTranscriptAgentId?: string;
    resolveBackgroundSession(id: string): Promise<Session>;
  };
  appendEntry(entry: CommandEntry, options: { persistBeforeEmit: true; onPersistOutcome(durable: boolean): void }): void;
  sessionStore?: { markSessionActivity?(session: Session): void };
  roster: {
    emit(event: { type: 'appended'; entry: CommandEntry }, id: string): void;
    emitAgentUpdate?(id: string): Promise<void>;
  };
  acceptanceLedger?: {
    admitSend(input: Admission): { kind: string };
    recordPending(input: Admission & { agentId: string; echoEntryId: string }): void;
    markAccepted(input: AdmissionKey): void;
  };
};
type Library = { PromptAcceptanceDigestMismatchError?: new (...args: never[]) => Error };
type CommandOptions = {
  summarize?(host: SummaryHost, library: Library, agentId: string): Promise<unknown>;
  now?(): number;
  id?(): string;
  log?: { warn?(message: string): void };
};
type CommandFailure = { message?: unknown; status?: unknown; name?: unknown };

/** A message is a command only when it is exactly the command, with no chips or attachments. */
export function chatCommand(args: Prompt) {
  if (!args || typeof args.prompt !== 'string' || !COMPACT.test(args.prompt.trim())) return null;
  if (typeof args.agentId !== 'string' || args.agentId.length === 0) return null;
  if ((args.attachmentPaths?.length ?? 0) > 0 || (args.attachmentNames?.length ?? 0) > 0) return null;
  if ((args.replyToId != null && args.replyToId !== '') || args.isFork === true || args.automationWriteProvenance != null) return null;
  if (args.richText != null && args.richText !== '' && hasRichNodes(args.richText)) return null;
  return 'compact';
}

// Skill references and mentions are nodes with attributes; plain text and marks are not.
function hasRichNodes(richText: string) {
  let doc: unknown;
  try { doc = JSON.parse(richText); } catch { return false; }
  const visit = (node: unknown): boolean => {
    if (node === null || typeof node !== 'object') return false;
    if (Array.isArray(node)) return node.some(visit);
    if ('attrs' in node && node.attrs && typeof node.attrs === 'object' && Object.keys(node.attrs).length > 0) return true;
    return 'content' in node && Array.isArray(node.content) && node.content.some(visit);
  };
  return visit(doc);
}

/** Drop handled command echoes from the transcript history a turn uses for recovery. */
export function withoutCommandEchoes<T extends HistoryMessage>(messages: T[] | undefined) {
  if (!Array.isArray(messages)) return messages;
  const kept = messages.filter(message => typeof message?.id !== 'string' || !message.id.startsWith(COMMAND_ENTRY_PREFIX));
  return kept.length === messages.length ? messages : kept;
}

export function withCommandHistoryFilter(BaseRunner: new (...args: unknown[]) => Runner) {
  return class CommandHistoryRunner extends BaseRunner {
    run(prompt: string, turn: HistoryTurn = {}) {
      const recentUserMessages = withoutCommandEchoes(turn?.recentUserMessages);
      return super.run(prompt, recentUserMessages === turn?.recentUserMessages ? turn : { ...turn, recentUserMessages });
    }
  };
}

// The desktop interface sends its language with each message; older clients do not.
function languageOf(requested: unknown, entries: TranscriptEntry[]) {
  if (typeof requested === 'string' && requested.trim()) return /^zh/i.test(requested.trim()) ? 'zh' : 'en';
  let latin = false;
  for (let index = entries.length - 1, seen = 0; index >= 0 && seen < 20; index--) {
    const entry = entries[index];
    if (entry?.kind !== 'message' || entry.role !== 'user' || typeof entry.content !== 'string') continue;
    if (entry.id?.startsWith?.(COMMAND_ENTRY_PREFIX)) continue;
    seen++;
    if (CJK.test(entry.content)) return 'zh';
    if (LATIN.test(entry.content)) latin = true;
  }
  return latin ? 'en' : 'zh';
}

function format(template: string, value: string) {
  return template.replace('{0}', () => value);
}

// True when the chat has anything besides handled commands and their replies.
function hasConversation(entries: TranscriptEntry[]) {
  return entries.some(entry => (entry?.kind === 'message' || entry?.kind === 'send-message' || entry?.kind === 'user-attachment')
    && !(typeof entry.id === 'string' && entry.id.startsWith(COMMAND_ENTRY_PREFIX)));
}

function failureText(text: typeof TEXT.en, error: CommandFailure | null | undefined) {
  const message = String(error?.message ?? '').replace(/\s+/g, ' ').trim();
  if (error?.status === 501) return text.unsupported;
  if (error?.status === 409) return /中断|interrupt/i.test(message) ? text.interrupted : text.running;
  // Other Host checks carry Chinese messages; only show them in a Chinese chat.
  if (error?.status && text === TEXT.en) return text.failedGeneric;
  return format(text.failed, message.length > 200 ? `${message.slice(0, 200)}…` : message || 'unknown error');
}

function supported(tm: Transcript | undefined): tm is Transcript {
  return typeof tm?.listAgentsSync === 'function' && typeof tm.sessions?.resolveBackgroundSession === 'function'
    && typeof tm.appendEntry === 'function' && typeof tm.roster?.emit === 'function' && tm.runLifecycle != null;
}

/**
 * Handle `/compact` in a Bot's direct chat without sending it to the model.
 * The original send pipeline would interrupt a running turn and then ask the
 * model to reply, so the command records its own echo and acceptance instead.
 */
export function withChatCommands<Api extends { sendPrompt?(args: Prompt): unknown }>(
  api: Api, host: { transcript?: Transcript }, library: Library, {
    summarize = summarizeAgent, now = Date.now, id = randomUUID, log = console,
  }: CommandOptions = {},
) {
  const sendPrompt = api?.sendPrompt;
  if (typeof sendPrompt !== 'function') return api;
  const compacting = new Set<string>();

  // Mirrors the original send echo: the chat on screen goes through the live
  // transcript; any other chat is written to its store and announced to clients
  // that address it directly. Off screen, an unsaved user echo fails the send.
  function append(tm: Transcript, session: Session, entry: CommandEntry, { required = false } = {}) {
    const onScreen = tm.sessions.activeSession?.id === session.id && tm.sessions.inMemoryTranscriptAgentId === session.id;
    if (onScreen) {
      tm.appendEntry(entry, { persistBeforeEmit: true, onPersistOutcome: durable => {
        if (!durable) log.warn?.('[chat-command] transcript entry accepted without a durable write');
      } });
      return;
    }
    if (!session.db.appendTranscriptEntry(entry) && required) throw new Error('The command could not be saved');
    tm.sessionStore?.markSessionActivity?.(session);
    tm.roster.emit({ type: 'appended', entry }, session.id);
    void Promise.resolve(tm.roster.emitAgentUpdate?.(session.id)).catch(() => {});
  }

  function reply(tm: Transcript, session: Session, text: string) {
    try {
      append(tm, session, { kind: 'send-message', id: `${COMMAND_ENTRY_PREFIX}${id()}`,
        message: { type: 'text', content: text }, timestampMs: now() });
    } catch (error) {
      log.warn?.(`[chat-command] could not post a reply: ${(error as CommandFailure | null)?.message ?? error}`);
    }
  }

  const compact = async (args: Prompt) => {
    const tm = host?.transcript;
    if (!supported(tm)) return sendPrompt(args);
    const agent = tm.listAgentsSync().find(item => item.id === args.agentId);
    if (!agent || agent.isGroup) return sendPrompt(args);
    const session = await tm.sessions.resolveBackgroundSession(agent.id);
    const nonce = typeof args.clientNonce === 'string' && args.clientNonce.length > 0 ? args.clientNonce : undefined;
    const ledger = nonce && typeof tm.acceptanceLedger?.admitSend === 'function' ? tm.acceptanceLedger : undefined;
    const prompt = args.prompt.trim();
    // Everything from admission to acceptance runs synchronously, so a retried
    // nonce either sees the accepted record or is the one that creates it.
    const inputDigest = createHash('sha256').update(JSON.stringify(['grokbot-chat-command/v1', agent.id, prompt])).digest('hex');
    if (ledger && nonce) {
      let admission: { kind: string };
      try {
        admission = ledger.admitSend({ accountSlot: ACCOUNT_SLOT, clientNonce: nonce, inputDigest });
      } catch (error) {
        // A nonce first accepted by the original pipeline (before an upgrade) has
        // another digest. It was handled then, so the resend is a duplicate.
        const Mismatch = library?.PromptAcceptanceDigestMismatchError;
        if ((typeof Mismatch === 'function' && error instanceof Mismatch) || (error as CommandFailure | null)?.name === 'PromptAcceptanceDigestMismatchError')
          return { accepted: true };
        throw error;
      }
      if (admission.kind === 'duplicate') return { accepted: true };
    }
    const composedAtMs = Number.isFinite(args.composedAtMs) ? args.composedAtMs : undefined;
    const echo: CommandEntry = { kind: 'message', id: `${COMMAND_ENTRY_PREFIX}${id()}`, role: 'user', content: prompt,
      isStreaming: false, timestampMs: composedAtMs ?? now(),
      ...(typeof args.richText === 'string' && args.richText.length > 0 ? { richText: args.richText } : {}),
      ...(nonce ? { clientNonce: nonce } : {}),
      ...(composedAtMs === undefined ? {} : { sentWhileOfflineAtMs: composedAtMs }) };
    // Nothing is recorded for the nonce yet, so a failed echo leaves the client free to retry.
    append(tm, session, echo, { required: true });
    if (ledger && nonce) {
      ledger.recordPending({ accountSlot: ACCOUNT_SLOT, clientNonce: nonce, inputDigest, agentId: session.id, echoEntryId: echo.id });
      ledger.markAccepted({ accountSlot: ACCOUNT_SLOT, clientNonce: nonce });
    }
    const entries = session.db.getTranscriptEntries?.() ?? [];
    const text = TEXT[languageOf(args.language, entries)];
    if (compacting.has(agent.id)) { reply(tm, session, text.already); return { accepted: true }; }
    if (!hasConversation(entries)) { reply(tm, session, text.empty); return { accepted: true }; }
    if (isAgentRunning(tm.runLifecycle, session, agent.id)) { reply(tm, session, text.running); return { accepted: true }; }
    compacting.add(agent.id);
    reply(tm, session, text.started);
    // Summaries can take minutes; the send is acknowledged once it is recorded.
    void (async () => {
      let result: string;
      try {
        await summarize(host, library, agent.id);
        result = text.done;
      } catch (error) {
        const failure = error as CommandFailure | null | undefined;
        if (!failure?.status) log.warn?.(`[chat-command] /compact failed for ${agent.id}: ${failure?.message ?? error}`);
        result = failureText(text, failure);
      } finally {
        compacting.delete(agent.id);
      }
      // The chat may have been closed and reopened while the summary ran.
      try {
        reply(tm, await tm.sessions.resolveBackgroundSession(agent.id), result);
      } catch (error) {
        log.warn?.(`[chat-command] /compact result not posted for ${agent.id}: ${(error as CommandFailure | null)?.message ?? error}`);
      }
    })();
    return { accepted: true };
  };

  return { ...api, sendPrompt: (args: Prompt) => chatCommand(args) === 'compact' ? compact(args) : sendPrompt(args) };
}
