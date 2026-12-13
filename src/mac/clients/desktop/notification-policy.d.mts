// Each desktop patcher extracts this policy from the pinned release.
import type { notificationAgent } from './notifications.mjs';
import type { notificationTransition } from '../shared/notification-frequency.mjs';

type Snapshot = ReturnType<typeof notificationAgent>;
type Transition = NonNullable<ReturnType<typeof notificationTransition<Snapshot>>>;
export class NotificationDecider {
  constructor(throttleMs: number, mode: 'message-history');
  seedBaseline(agents: Snapshot[]): void;
  retainOnly(ids: Set<string>): void;
  gateTransitions(transitions: Transition[], context: { focus: { kind: string }; nowMs: number }):
    { transition: Transition; verdict: string }[];
}
