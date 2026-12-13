import { grokText } from './i18n.mjs';
import { readFile, writeFile, rename } from 'node:fs/promises';
import path from 'node:path';
import { subscribe, type StreamConfig } from './streams.mjs';
import { NotificationDecider } from './notification-policy.mjs';
import { type Frequency, type Snapshot, notificationTransition, DEFAULT_NOTIFICATION_FREQUENCY, NOTIFICATION_FREQUENCIES } from '../shared/notification-frequency.mjs';

type Agent = Snapshot & {
  purpose?: string; isGroup?: boolean; awaitingUserResponse?: { reason?: string; reasonCopy?: string };
  notifyOnUpdatesEnabled?: boolean; isHiddenFromSidebar?: boolean; memberIds?: string[];
  lastMessageAuthorId?: string; lastMessageTaskId?: string; lastMessagePreview?: string;
  lastMessagePreviewSource?: string; pushMessageContent?: unknown; snapshotEpoch?: string; snapshotSeq?: number;
};
type Frame = { channel: string; payload?: { agents?: Agent[]; agent?: Agent } };
type Notice = { on(event: string, listener: () => void): void; show(): void; close(): void };
type Options = {
  config: StreamConfig; profile: string;
  Notification: {
    isSupported(): boolean;
    new (options: { title: string; body: string; silent: boolean; urgency: 'normal' | 'critical' }): Notice;
  };
  openAgent(id: string): void;
  onUnauthorized?(): void;
  sounds?: Awaited<ReturnType<typeof import('./sounds.mjs').createSounds>>;
  command(method: 'listAgents'): Promise<Agent[]>;
  getWindow?(): { isDestroyed(): boolean; isVisible(): boolean; isFocused(): boolean } | null;
  reportDecision?(item: { outcome: string; agentId?: string; kind?: string; frequency?: Frequency; sound?: string | null }): void;
  now?(): number;
};

export function agentFromLink(link: unknown) {
  try {
    if (typeof link !== 'string' || !/^grokbot-local:\/\/agent\/[a-zA-Z0-9_-]{1,128}$/.test(link)) return null;
    const url = new URL(link);
    if (url.protocol !== 'grokbot-local:' || url.hostname !== 'agent' || url.search || url.hash) return null;
    return decodeURIComponent(url.pathname.slice(1));
  } catch { return null; }
}
export function notificationAgent(agent: Agent) {
  return { id: agent.id, name: agent.name, purpose: agent.purpose, isGroup: agent.isGroup,
    isRunning: agent.isRunning, awaitingReason: agent.awaitingUserResponse?.reason ?? null,
    awaitingReasonCopy: agent.awaitingUserResponse?.reasonCopy ?? null,
    notifyEnabled: agent.notifyOnUpdatesEnabled === true, isHiddenFromSidebar: agent.isHiddenFromSidebar === true,
    memberIds: agent.memberIds, lastMessageAuthorId: agent.lastMessageAuthorId ?? null,
    lastMessageId: agent.lastMessageId ?? null, lastMessageTaskId: agent.lastMessageTaskId,
    lastMessagePreview: agent.lastMessagePreview ?? null, lastMessagePreviewSource: agent.lastMessagePreviewSource ?? null,
    pushMessageContent: agent.pushMessageContent ?? null };
}
function summary(value: unknown) {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim();
  const segments = [...new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(text)];
  return segments.length > 140 ? `${segments.slice(0,139).map(item => item.segment).join('')}…` : text;
}
export async function createNotifications({ config, profile, Notification, openAgent, onUnauthorized,
  sounds, command, getWindow, reportDecision = () => {}, now = Date.now }: Options) {
  const filename = path.join(profile, 'notifications.json');
  let preferences = { sound: 'ping-1-open-blip', playSound: true };
  try { preferences = { ...preferences, ...JSON.parse(await readFile(filename, 'utf8')).preferences }; } catch {}
  let writes = Promise.resolve();
  let serial = Promise.resolve();
  let seeded = false;
  let stopped = false;
  const pending: Frame[] = [];
  const active = new Set<Notice>();
  const timestamps = new Map<string, { epoch?: string; seq?: number }>();
  const snapshots = new Map<string, ReturnType<typeof notificationAgent>>();
  let frequency: Frequency = DEFAULT_NOTIFICATION_FREQUENCY;
  let settingsReady = false;
  const decider = new NotificationDecider(0, 'message-history');
  const persist = () => {
    const snapshot = JSON.stringify({ version: 2, preferences });
    writes = writes.catch(() => {}).then(async () => {
      await writeFile(`${filename}.tmp`, snapshot, { mode: 0o600 }); await rename(`${filename}.tmp`, filename);
    }); return writes;
  };
  const focus = () => {
    const window = getWindow?.();
    return window && !window.isDestroyed() && window.isVisible() && window.isFocused()
      ? { kind: 'whole_app' } : { kind: 'unfocused' };
  };
  const accept = (agent?: Agent) => {
    if (!agent || typeof agent.id !== 'string' || stopped) return;
    const previous = timestamps.get(agent.id);
    if (previous && previous.epoch === agent.snapshotEpoch && previous.seq !== undefined && Number.isFinite(previous.seq) &&
        agent.snapshotSeq !== undefined && previous.seq >= agent.snapshotSeq) return;
    timestamps.set(agent.id, { epoch: agent.snapshotEpoch, seq: agent.snapshotSeq });
    const next = notificationAgent(agent);
    const before = snapshots.get(agent.id);
    snapshots.set(agent.id, next);
    if (!before) { decider.seedBaseline([next]); return; }
    const transition = notificationTransition(before, next, frequency);
    if (!transition) return;
    for (const decision of decider.gateTransitions([transition], { focus: focus(), nowMs: now() })) {
      const { transition, verdict } = decision;
      if (verdict !== 'deliver') { reportDecision({ agentId: agent.id, kind: transition.kind, outcome: verdict }); continue; }
      if (!Notification.isSupported()) { reportDecision({ agentId: agent.id, kind: transition.kind, outcome: 'unsupported' }); continue; }
      const needsInput = transition.kind === 'agent-needs-input';
      const notice = new Notification({ title: needsInput ? grokText(`${transition.agentName} 需要你处理`, `${transition.agentName} needs your input`) : transition.agentName || 'Grok Bot',
        body: summary(needsInput ? transition.reasonCopy ?? grokText('需要你的回复或授权。', 'Your reply or approval is needed.') : transition.lastMessagePreview ?? grokText('任务已完成。', 'Task completed.')),
        silent: true, urgency: needsInput ? 'critical' : 'normal' });
      active.add(notice);
      notice.on('show', () => reportDecision({ agentId: agent.id, kind: transition.kind, outcome: 'shown' }));
      notice.on('click', () => { reportDecision({ agentId: agent.id, kind: transition.kind, outcome: 'clicked' }); openAgent(agent.id); });
      notice.on('close', () => active.delete(notice));
      notice.on('failed', () => { active.delete(notice); reportDecision({ agentId: agent.id, kind: transition.kind, outcome: 'failed' }); });
      notice.show();
      if (preferences.playSound) sounds?.play(preferences.sound);
      reportDecision({ agentId: agent.id, kind: transition.kind, outcome: 'delivered', sound: preferences.playSound ? preferences.sound : null });
    }
  };
  const ingest = (frame: Frame) => {
    if (!seeded || !settingsReady) { if (pending.length < 2000) pending.push(frame); return; }
    const { channel, payload } = frame;
    if (channel === 'agents' && Array.isArray(payload?.agents)) {
      for (const agent of payload.agents) accept(agent);
      const ids = new Set(payload.agents.map(agent => agent.id));
      decider.retainOnly(ids);
      for (const id of snapshots.keys()) if (!ids.has(id)) { snapshots.delete(id); timestamps.delete(id); }
    } else if (channel === 'agent-upserted') accept(payload?.agent);
  };
  const refresh = async () => {
    const agents = await command('listAgents');
    if (stopped) return;
    if (!seeded) {
      decider.seedBaseline(agents.map(notificationAgent));
      for (const agent of agents) {
        timestamps.set(agent.id, { epoch: agent.snapshotEpoch, seq: agent.snapshotSeq });
        snapshots.set(agent.id, notificationAgent(agent));
      }
      seeded = true;
    }
    else ingest({ channel: 'agents', payload: { agents } });
    if (settingsReady) for (const frame of pending.splice(0)) ingest(frame);
  };
  const enqueue = (task: () => void | Promise<void>) => { serial = serial.catch(() => {}).then(task); return serial; };
  const controller = new AbortController();
  void subscribe<{ frequency: Frequency }>(config, '/local/notification-settings/events', ({ data }) => enqueue(() => {
    if (!NOTIFICATION_FREQUENCIES.includes(data?.frequency)) return;
    frequency = data.frequency; settingsReady = true;
    if (seeded) for (const frame of pending.splice(0)) ingest(frame);
    reportDecision({ outcome: 'settings-updated', frequency });
  }), controller.signal, { onUnauthorized }).catch(() => { if (!stopped) reportDecision({ outcome: 'settings-stream-unavailable' }); });
  let retry: NodeJS.Timeout | undefined;
  const refreshWithRetry = () => {
    clearTimeout(retry);
    void enqueue(refresh).catch(() => {
      reportDecision({ outcome: 'baseline-unavailable' });
      if (!stopped) retry = setTimeout(refreshWithRetry, 2000);
    });
  };
  void subscribe<Frame>(config, '/events', ({ data }) => enqueue(() => ingest(data)), controller.signal, {
    onUnauthorized,
    onConnected: refreshWithRetry,
  }).catch(() => { if (!stopped) reportDecision({ outcome: 'stream-unavailable' }); });
  return {
    getPreferences: () => ({ ...preferences }),
    setPreferences: async (value: unknown) => {
      const choices = ['ping-1-open-blip','ping-2-tick','ping-3-double-tick','ping-4-chime-a','ping-5-chime-b'];
      if (!value || typeof value !== 'object' || !('playSound' in value) || typeof value.playSound !== 'boolean' ||
          !('sound' in value) || typeof value.sound !== 'string' || !choices.includes(value.sound)) throw new Error('Invalid notification preferences');
      preferences = { sound: value.sound, playSound: value.playSound }; await persist(); return { ...preferences };
    },
    // The renderer still sends this RPC. Desktop suppression follows whole-window focus.
    noteViewingAgent: (_id: string | null) => {},
    stop: () => { stopped = true; clearTimeout(retry); controller.abort(); sounds?.stop(); for (const notice of active) notice.close(); },
  };
}
