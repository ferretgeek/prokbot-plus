import { createHash } from 'node:crypto';

import type { Federation } from '../server/federation.mjs';
import type { TaskEntry, TaskUpdate, ControlArgs } from '../server/federation-tasks.mjs';

type Job = NonNullable<Awaited<ReturnType<Federation['claim']>>>;
type Update = Pick<TaskUpdate, 'key' | 'revision' | 'peerId' | 'entry'> & { agentId: string };
type Control = { id: string; peerId: string; method: string; args: ControlArgs };
type Entry = { kind: string; id: string; message?: { type: string } };
export type Responses = {
  snapshot: ReturnType<Federation['publicConfig']>;
  send: Awaited<ReturnType<Federation['send']>>;
  claim: Job | null;
  finish: { ok: boolean };
  'task-state': { state?: string };
  event: { ok: boolean };
  updates: Update[];
  'updates-ack': { ok: boolean };
  controls: Control[];
  'controls-ack': { ok: boolean };
};
export type Call = <M extends keyof Responses>(method: M, body?: unknown) => Promise<Responses[M]>;
export type Transcript = {
  getAgentTranscript?(id: string): Promise<Entry[]>;
  applyLocalFederationEntry?(id: string, entry: TaskEntry): Promise<unknown>;
  interruptAgentRun(id: unknown): Promise<unknown>;
  respondToWidget(entryId: unknown, value: unknown, agentId: unknown): Promise<unknown>;
  dismissWidget(args: ControlArgs): Promise<unknown>;
};
export type ControlExtensions = {
  'auto-review': { resolveApproval(args: ControlArgs): Promise<unknown> };
  'local-tool-permission': { resolveAsk(args: ControlArgs): Promise<unknown> };
};
type Bridge = {
  transcript(): Transcript;
  extensions<K extends keyof ControlExtensions>(id: K): ControlExtensions[K];
};

const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const supported = new Set(['text', 'widget', 'auto-review-approval', 'local-tool-permission']);

/** The original transcript and original cards are used on both ends. */
export function createTaskBridge(context: { host: { log(message: string): void } }, call: Call, worker: string, { transcript, extensions }: Bridge) {
  let role = 'primary';
  let running: (Job & { baseline: Set<string>; sent: Map<string, string> }) | null | undefined;
  let busy = false;
  let closed = false;
  const tm = transcript;
  const controls = new Map<string, { id: string; peerId: string; error: string }>();
  async function capture() {
    if (!running) return;
    const manager = tm();
    if (!manager?.getAgentTranscript) return;
    const job = running;
    const status = await call('task-state', { peerId: job.peerId, id: job.id });
    if (status.state === 'revoked') { running = null; return; }
    for (const entry of await manager.getAgentTranscript(job.toAgentId)) {
      if (entry.kind !== 'send-message' || !supported.has(entry.message?.type ?? '') || job.baseline.has(entry.id)) continue;
      const fingerprint = hash(entry); if (job.sent.get(entry.id) === fingerprint) continue;
      await call('event', { worker, peerId: job.peerId, id: job.id, entry }); job.sent.set(entry.id, fingerprint);
    }
  }
  async function tick() {
    if (closed || busy) return;
    const manager = tm();
    if (!manager?.applyLocalFederationEntry) return;
    busy = true;
    try {
      try { await capture(); } catch (error) { context.host.log(`[federation-task] ${error instanceof Error ? error.message : String(error)}`); }
      const updates = await call('updates');
      for (const update of updates) await manager.applyLocalFederationEntry(update.agentId, update.entry);
      if (updates.length) await call('updates-ack', { items: updates.map(({ key, revision, peerId }) => ({ key, revision, peerId })) });
      for (const control of await call('controls')) {
        let result = controls.get(control.id);
        if (!result) {
          result = { id: control.id, peerId: control.peerId, error: '' }; controls.set(control.id, result);
          try {
            const args = control.args;
            // Cancellation is also applied to a queued task before it can run.
            if (control.method === 'interruptAgentRun') await tm().interruptAgentRun(args.id);
            else if (control.method === 'resolveAutoReviewApproval') await extensions('auto-review').resolveApproval(args);
            else if (control.method === 'resolveLocalToolPermission') await extensions('local-tool-permission').resolveAsk(args);
            else if (control.method === 'respondToWidget') await tm().respondToWidget(args.entryId, args.value, args.agentId);
            else if (control.method === 'dismissWidget') await tm().dismissWidget(args);
          } catch (error) { result.error = (error instanceof Error ? error.message : String(error)).slice(0, 200); }
        }
        await call('controls-ack', result);
        if (controls.size > 200) { const oldest = controls.keys().next(); if (!oldest.done) controls.delete(oldest.value); }
      }
    } catch (error) { if (!closed) context.host.log(`[federation-task] ${error instanceof Error ? error.message : String(error)}`); }
    finally { busy = false; }
  }
  const timer = setInterval(() => void tick(), 1000); timer.unref();
  return {
    setRole(value: string) { role = value; },
    async begin(message: Job) {
      if (role !== 'member') return;
      const entries = await tm()?.getAgentTranscript?.(message.toAgentId) ?? [];
      running = { ...message, baseline: new Set(entries.map(x => x.id)), sent: new Map<string, string>() };
    },
    async finish(state: string) {
      await capture();
      if (running && tm()?.applyLocalFederationEntry && state !== 'completed') {
        await call('event', { worker, peerId: running.peerId, id: running.id, entry: { id: 'task-result', kind: 'send-message', timestampMs: Date.now(), message: { type: 'text', content: state === 'failed' ? '成员任务失败 / Member task failed.' : '成员任务已中断 / Member task interrupted.' } } });
      }
      running = null;
    },
    tick, close() { closed = true; clearInterval(timer); },
  };
}
