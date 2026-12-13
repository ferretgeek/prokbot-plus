export const DEFAULT_NOTIFICATION_FREQUENCY = 'every-reply';
export const NOTIFICATION_FREQUENCIES = ['every-reply', 'task-complete'] as const;
export type Frequency = typeof NOTIFICATION_FREQUENCIES[number];
export type Snapshot = {
  id: string; name?: string; isRunning?: boolean; lastMessageId?: string | null;
  awaitingReason?: string | null; awaitingReasonCopy?: string | null;
};

/** Select a transition before the original preference/focus/deduplication gate. */
export function notificationTransition<T extends Snapshot>(before: Snapshot | null | undefined, next: T, frequency: Frequency = DEFAULT_NOTIFICATION_FREQUENCY) {
  if (!before) return null;
  const attention = next.awaitingReason != null && next.awaitingReason !== before.awaitingReason;
  const newReply = next.lastMessageId != null && next.lastMessageId !== before.lastMessageId;
  const completed = before.isRunning && !next.isRunning && next.awaitingReason == null;
  if (!attention && (frequency === 'task-complete'
    ? next.isRunning || next.awaitingReason != null || (!newReply && !completed)
    : !newReply)) return null;
  return { ...next, agentId: next.id, agentName: next.name,
    kind: attention ? 'agent-needs-input' as const : 'agent-done' as const,
    reason: attention ? next.awaitingReason : null,
    reasonCopy: attention ? next.awaitingReasonCopy : null };
}
