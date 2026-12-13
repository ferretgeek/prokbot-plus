/** Emit complete replies through the original preference gate and push sender.
 * Foreground suppression belongs to each destination device, not the shared Bot.
 */
import { type Frequency, type Snapshot, notificationTransition, DEFAULT_NOTIFICATION_FREQUENCY } from '../clients/shared/notification-frequency.mjs';

export type Agent = Snapshot & {
  awaitingUserResponse?: { reason?: string; reasonCopy?: string };
  snapshotEpoch?: string; snapshotSeq?: number; messagePreview?: string;
  notifyOnUpdatesEnabled?: boolean; isHiddenFromSidebar?: boolean;
};
export type Transition = NonNullable<ReturnType<typeof notificationTransition<Agent>>>;
type Notifier = {
  decider: {
    throttleWindowMs: number; seedBaseline(baseline: Agent[]): void; forget(id: string): void;
    gateTransitions(values: Transition[], options: { isWindowFocused: boolean; nowMs: number }):
      { verdict: string; transition: Transition }[];
  };
  fire(value: Transition): void;
};
export type ReplyLibrary = { SandMobilePushNotifier: new (options: { notify(value: Transition): Promise<void> }) => Notifier };

export function createReplyNotifier(library: ReplyLibrary, notify: (value: Transition) => Promise<void>,
  { getFrequency = () => DEFAULT_NOTIFICATION_FREQUENCY }: { getFrequency?: () => Frequency } = {}) {
  const notifier = new library.SandMobilePushNotifier({ notify });
  const decider = notifier.decider;
  decider.throttleWindowMs = 0;
  const snapshots = new Map<string, Agent>();
  const seen = new Map<string, Set<string>>();
  const pending: Agent[] = [];
  let seeded = false;
  const snapshot = (agent: Agent) => ({ ...agent,
    awaitingReason: agent.awaitingUserResponse?.reason ?? null,
    awaitingReasonCopy: agent.awaitingUserResponse?.reasonCopy ?? null,
    notifyEnabled: agent.notifyOnUpdatesEnabled === true,
    isHiddenFromSidebar: agent.isHiddenFromSidebar === true });
  function account(agent: Agent) {
    if (!agent.lastMessageId) return;
    const history = seen.get(agent.id) ?? new Set<string>();
    history.add(agent.lastMessageId);
    if (history.size > 256) {
      const first = history.values().next();
      if (!first.done) history.delete(first.value);
    }
    seen.set(agent.id, history);
  }
  function accept(agent: Agent) {
    const before = snapshots.get(agent.id);
    const next = snapshot(agent);
    if (before && before.snapshotEpoch === next.snapshotEpoch &&
        next.snapshotSeq !== undefined && Number.isFinite(next.snapshotSeq) &&
        before.snapshotSeq !== undefined && Number.isFinite(before.snapshotSeq) && next.snapshotSeq <= before.snapshotSeq) return;
    snapshots.set(agent.id, next);
    if (!before) { decider.seedBaseline([next]); account(next); return; }
    const transition = notificationTransition(before, next, getFrequency());
    if (!transition) return;
    if (transition.kind === 'agent-done' && (!next.lastMessageId || seen.get(next.id)?.has(next.lastMessageId))) return;
    account(next);
    for (const decision of decider.gateTransitions([transition], { isWindowFocused: false, nowMs: Date.now() }))
      if (decision.verdict === 'deliver') notifier.fire(decision.transition);
  }
  function ingest(agents: Agent[]) {
    if (!seeded) { pending.push(...agents); return; }
    for (const agent of agents) accept(agent);
  }
  return {
    seedBaseline(agents: Agent[]) {
      for (const agent of agents) if (!snapshots.has(agent.id)) {
        const value = snapshot(agent); snapshots.set(agent.id, value); account(value);
        decider.seedBaseline([value]);
      }
      seeded = true;
      for (const agent of pending.splice(0)) accept(agent);
    },
    handleAgentsEvent: (event: { agents: Agent[] }) => ingest(event.agents),
    handleAgentUpsertedEvent: (event: { agent: Agent }) => ingest([event.agent]),
    forget(id: string) { snapshots.delete(id); seen.delete(id); decider.forget(id); },
  };
}
