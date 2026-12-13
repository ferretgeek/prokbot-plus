import { createTaskBridge, type Call, type ControlExtensions, type Responses, type Transcript } from './federation-task-bridge.mjs';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { peerAddress } from '../server/federation-identity.mjs';

import type { Message, Outgoing } from '../server/federation-queue.mjs';

type Wake = {
  from: Message['from']; text: Message['text']; timestampMs: Message['receivedAt']; localExternalDelivery: true;
  localCompletion(state: string, error?: { message?: string }): void;
};
type Extensions = ControlExtensions & {
  transcript: Transcript & { backgroundWakes: { agentToAgent: { runAgentInboundWake(id: string, wakes: Wake[]): Promise<unknown> } } };
  'turn-execution': { isRunReady(): Promise<boolean> };
};
type Context = {
  deps: Extensions;
  host: { log(message: string): void; whenBackgroundWorkReady: Promise<unknown> };
  onStop(close: () => void): void;
};
type Options = {
  call?: Call; interval?: number; extensions?: <K extends keyof Extensions>(id: K) => Extensions[K];
};
type Finish = { worker: string; id: string; peerId: string; state: string; detail: string };

/** Preserve the original SendToAgent and background wake; replace only remote transport. */
export async function startLocalFederation(context: Context, { call: provided, interval = 1500, extensions = id => context.deps[id] }: Options = {}) {
  let call = provided;
  if (!call) {
    const configured = process.env.GROKBOT_FEDERATION_URL ?? process.env.GROKBOT_NOTIFICATION_URL;
    if (configured && process.env.GROKBOT_INTERNAL_HOST_TOKEN_FILE) {
      const base = new URL(configured);
      const token = (await readFile(process.env.GROKBOT_INTERNAL_HOST_TOKEN_FILE, 'utf8')).trim();
      call = async <M extends keyof Responses>(method: M, body: unknown = {}): Promise<Responses[M]> => {
        const response = await fetch(new URL(`/internal/federation/${method}`, base), { method: 'POST', redirect: 'error',
          headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(10000) });
        const result = await response.json();
        if (!response.ok) {
          const error = result && typeof result === 'object' && 'error' in result ? result.error : undefined;
          throw new Error(String(error ?? `Federation service: ${response.status}`));
        }
        return result as Responses[M];
      };
    }
  }
  const worker = randomUUID();
  const unsettled = new Map<string, string>();
  const tasks = call ? createTaskBridge(context, call, worker, { transcript: () => extensions('transcript'), extensions }) : null;
  let peers: Responses['snapshot']['peers'] = [];
  let stopped = false;
  let ready = false;
  let suspended = false;
  let busy = false;
  let pendingFinish: Finish | null | undefined;
  let activeId: string | null | undefined;
  const refresh = async () => { if (call) { const snapshot = await call('snapshot'); peers = snapshot.peers; tasks?.setRole(snapshot.role ?? 'primary'); } };
  async function tick() {
    if (!call || stopped || !ready || suspended || busy) return;
    busy = true;
    try {
      if (pendingFinish) { await tasks?.finish(pendingFinish.state); await call('finish', pendingFinish); pendingFinish = null; activeId = null; }
      await refresh();
      const execution = extensions('turn-execution');
      if (!await execution.isRunReady() || stopped || suspended) return;
      const message = await call('claim', { worker });
      if (!message || stopped || activeId === message.id) return;
      activeId = message.id;
      let result = 'interrupted';
      let detail = '';
      if (await execution.isRunReady() && !suspended) {
        try {
          await tasks?.begin(message);
          await extensions('transcript').backgroundWakes.agentToAgent.runAgentInboundWake(message.toAgentId, [{
            from: message.from, text: message.text, timestampMs: message.receivedAt,
            localExternalDelivery: true, localCompletion: (state, error) => { result = state; detail = String(error?.message ?? '').slice(0, 500); },
          }]);
        } catch (error) { result = 'failed'; detail = String(error instanceof Error ? error.message : error).slice(0, 500); }
      }
      pendingFinish = { worker, id: message.id, peerId: message.peerId, state: result, detail };
      await tasks?.finish(result);
      await call('finish', pendingFinish); pendingFinish = null; activeId = null;
    } catch (error) { if (!stopped) context.host.log(`[federation] ${error instanceof Error ? error.message : String(error)}`); }
    finally { busy = false; }
  }
  const api = {
    isEnabled: () => peers.some(peer => peer.enabled),
    directory: (agentId: string) => peers.filter(peer => peer.enabled && peer.allowedBots.includes(agentId)).flatMap(peer => peer.remoteBots.map(bot => ({
      id: peerAddress(peer.id, bot.id), name: `${bot.name} @ ${peer.name}`, description: bot.description,
    }))),
    async sendToRemoteAgent(args: Outgoing) {
      if (!call) return { delivered: false, target: null, ack: 'No remote Hosts are paired.' };
      const key = JSON.stringify([args.fromAgentId, args.toAgentId, args.text]);
      const messageId = unsettled.get(key) ?? randomUUID();
      try { const result = await call('send', { ...args, messageId }); unsettled.delete(key); return result; }
      catch (error) {
        unsettled.set(key, messageId); if (unsettled.size > 64) { const oldest = unsettled.keys().next(); if (!oldest.done) unsettled.delete(oldest.value); }
        return { delivered: false, target: null, ack: `Message was not accepted: ${error instanceof Error ? error.message : String(error)}` };
      }
    },
    requestTemporalMemberTurn: async () => { throw new Error('Remote group turns are disabled'); },
    receiveRoomMemberTurnResult: async () => {}, cancelTemporalMemberTurns() {},
    tick, refresh, suspend() { suspended = true; }, resume() { suspended = false; void tick(); },
    close() { stopped = true; clearInterval(timer); tasks?.close(); },
  };
  const timer = setInterval(() => void tick(), interval); timer.unref();
  context.onStop(api.close);
  void context.host.whenBackgroundWorkReady.then(() => { ready = true; void tick(); });
  return api;
}
