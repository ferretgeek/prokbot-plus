import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { JsonStore } from '../server/storage.mjs';

import type { Webhooks } from '../server/webhooks.mjs';

type Snapshot = ReturnType<Webhooks['state']>;
type Hook = ReturnType<Webhooks['list']>[number];
type Summary = Pick<Hook, 'id' | 'agentId' | 'enabled' | 'revision' | 'enableEpoch'>;
type Mapping = { id: string; revision: string; agentId?: string; enabled?: boolean; enableEpoch?: number };
type Finish = { worker: string; id: string; runUuid?: string; state: 'completed' | 'failed' | 'skipped'; detail: string };
type Requests = { state: Record<string, never>; claim: { worker: string }; finish: Finish };
type Replies = { state: Snapshot; claim: Awaited<ReturnType<Webhooks['claim']>>; finish: unknown };
type Call = <K extends keyof Requests>(method: K, body: Requests[K]) => Promise<Replies[K]>;
type Automation = { id: string; name: string; prompt: string; trigger: { type: string }; isEnabled: boolean };
type Spec = Omit<Automation, 'id'>;
type Definition = { agentId: string; automation: Automation };
type Legacy = Definition | (Automation & { agentId: string });
type Agent = { id: string };
type Cache = { agents?: Agent[] | null; allDefinitions?: Definition[] | null; byAgent: Map<string, Automation[]> };
type Transcript = {
  listAgentsSync?(): Agent[];
  listAgents?(): Promise<Agent[]>;
  listAllAutomationDefinitions?(): Promise<Legacy[]>;
  listAllAutomations?(): Promise<Legacy[]>;
  getAgentAutomations(agentId: string): Promise<Automation[]>;
  createAgentAutomation(agentId: string, spec: Spec, provenance: 'user'): Promise<Automation[]>;
  updateAgentAutomation(agentId: string, id: string, spec: Spec): Promise<Automation[] | undefined>;
  setAgentAutomationEnabled(agentId: string, id: string, enabled: boolean): Promise<Automation[] | undefined>;
  deleteAgentAutomation(agentId: string, id: string): Promise<unknown>;
  runServerAutomationForEvent(input: Definition & { runUuid?: string; event: {
    source: 'webhook'; headers: { 'x-grokbot-event-id': string }; bodyDigest: string;
    body?: string; context: string; timestampMs: number;
  } }): Promise<unknown>;
};
type Context = {
  deps: { transcript: Transcript; 'turn-execution': { isRunReady(): Promise<boolean> } };
  host: { log(message: string): void };
  onStop(close: () => Promise<void>): void;
};
type Options = { call?: Call; interval?: number; reconcileInterval?: number; now?: () => number; directory?: string };

const message = (error: unknown) => String(error && typeof error === 'object' && 'message' in error ? error.message ?? error : error);
const markerFor = (hookId: string) => ` · ${hookId.slice(0, 8)}`;
const automationNameFor = (hook: Hook) => `${hook.name.slice(0, 60)}${markerFor(hook.id)}`;
// Original automation IDs are the name cut to 48 characters and unique only within one Bot, so a long
// name loses the marker and a deleted routine's ID can be reused; a stored ID counts only with the marker.
const ownedBy = (item: Automation, hookId: string) => Boolean(item?.name?.endsWith(markerFor(hookId)) && item?.trigger?.type === 'webhook');
const findInDefinitions = (definitions: Automation[] | undefined, hookId: string, storedId?: string | null) => {
  if (!Array.isArray(definitions)) return null;
  return (storedId ? definitions.find(item => item?.id === storedId && ownedBy(item, hookId)) : null)
    ?? definitions.find(item => ownedBy(item, hookId))
    ?? null;
};
const normalizeAllEntry = (entry: Legacy): Definition | null => {
  if (!entry || typeof entry !== 'object') return null;
  if ('automation' in entry) {
    if (!entry.agentId || !entry.automation || typeof entry.automation !== 'object') return null;
    return { agentId: entry.agentId, automation: entry.automation };
  }
  return entry.agentId ? { agentId: entry.agentId, automation: entry } : null;
};
const mappingEntry = (automationId: string, hook: Summary, revision = hook.revision) => ({
  id: automationId,
  agentId: hook.agentId,
  revision,
  enabled: Boolean(hook.enabled),
  enableEpoch: hook.enableEpoch ?? 0,
});
const isAdminReenabled = (hook: Summary, stored?: Mapping) => Boolean(
  stored && ((hook.enableEpoch ?? 0) > (stored.enableEpoch ?? 0) || stored.enabled === false),
);

/** A claimed event enters the original event-automation runtime, never the user-send API. */
export async function startLocalWebhooks(context: Context, {
  call: customCall,
  interval = 1500,
  reconcileInterval = 30000,
  now = Date.now,
  directory = process.env.GROKBOT_DATA_DIR,
}: Options = {}) {
  let call: Call;
  if (customCall) call = customCall;
  else {
    if (!process.env.GROKBOT_NOTIFICATION_URL || !process.env.GROKBOT_INTERNAL_HOST_TOKEN_FILE) return { suspend() {}, resume() {}, close() {} };
    const base = new URL(process.env.GROKBOT_NOTIFICATION_URL);
    const token = (await readFile(process.env.GROKBOT_INTERNAL_HOST_TOKEN_FILE, 'utf8')).trim();
    call = async <K extends keyof Requests>(method: K, body: Requests[K]) => {
      const response = await fetch(new URL(`/internal/webhooks/${method}`, base), { method: 'POST', redirect: 'error',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: JSON.stringify(body), signal: AbortSignal.timeout(10000) });
      if (!response.ok) { await response.body?.cancel(); throw new Error(`Webhook service: ${response.status}`); }
      return response.json() as Promise<Replies[K]>;
    };
  }
  if (directory === undefined) throw new Error('Missing webhook data directory');
  const mappings = await new JsonStore<{ version: 1; mappings: Record<string, Mapping> }>(join(directory, 'webhook-automations.json'), { version: 1, mappings: {} }).load();
  const worker = randomUUID();
  const transcript = context.deps.transcript;
  let stopped = false;
  let suspended = false;
  let activeTick: Promise<void> | null = null;
  let pendingFinish: Finish | null = null;
  let activeId: string | null = null;
  let lastReconcileAt: number | null = null;

  async function listKnownAgents(cache: Cache) {
    if (cache.agents !== undefined) return cache.agents;
    cache.agents = typeof transcript.listAgentsSync === 'function' ? await transcript.listAgentsSync()
      : typeof transcript.listAgents === 'function' ? await transcript.listAgents() : null;
    return cache.agents;
  }

  async function getAgentAutomationsForReconcile(agentId: string, cache: Cache) {
    try {
      return await transcript.getAgentAutomations(agentId);
    } catch (error) {
      // The roster cache starts empty until the Host seeds it, so an empty list proves nothing.
      const agents = await listKnownAgents(cache);
      if (Array.isArray(agents) && agents.length && !agents.some(agent => agent?.id === agentId)) return [];
      throw error;
    }
  }

  async function listAllLegacyDefinitions(cache: Cache) {
    if (cache.allDefinitions !== undefined) return cache.allDefinitions;
    const raw = typeof transcript.listAllAutomationDefinitions === 'function' ? await transcript.listAllAutomationDefinitions()
      : typeof transcript.listAllAutomations === 'function' ? await transcript.listAllAutomations() : null;
    cache.allDefinitions = Array.isArray(raw) ? raw.map(normalizeAllEntry).filter(entry => entry !== null) : null;
    return cache.allDefinitions;
  }

  async function resolveAutomationForCleanup(hookId: string, stored: Mapping, cache: Cache) {
    if (stored?.agentId) {
      const definitions = await getAgentAutomationsForReconcile(stored.agentId, cache);
      return { agentId: stored.agentId, automation: findInDefinitions(definitions, hookId, stored.id), lookedUp: true };
    }
    const all = await listAllLegacyDefinitions(cache);
    if (Array.isArray(all)) {
      const match = (stored?.id ? all.find(entry => entry.automation?.id === stored.id && ownedBy(entry.automation, hookId)) : null)
        ?? all.find(entry => ownedBy(entry.automation, hookId));
      return match
        ? { agentId: match.agentId, automation: match.automation, lookedUp: true }
        : { agentId: null, automation: null, lookedUp: true };
    }
    const agents = await listKnownAgents(cache);
    if (Array.isArray(agents)) {
      for (const agent of agents) {
        if (!agent?.id) continue;
        if (!cache.byAgent.has(agent.id)) cache.byAgent.set(agent.id, await transcript.getAgentAutomations(agent.id));
        const automation = findInDefinitions(cache.byAgent.get(agent.id), hookId, stored?.id);
        if (automation) return { agentId: agent.id, automation, lookedUp: true };
      }
      return { agentId: null, automation: null, lookedUp: true };
    }
    return { agentId: null, automation: null, lookedUp: false };
  }

  async function deleteAutomationForCleanup(agentId: string, automationId: string, hookId: string, cache: Cache) {
    try {
      await transcript.deleteAgentAutomation(agentId, automationId);
    } catch (error) {
      const remaining = await getAgentAutomationsForReconcile(agentId, cache);
      if (!findInDefinitions(remaining, hookId, automationId)) return;
      throw error;
    }
  }

  function saveMapping(id: string, hook: Summary, revision = hook.revision) {
    return mappings.mutate(state => { state.mappings[hook.id] = mappingEntry(id, hook, revision); });
  }

  async function ensureAutomation(hook: Hook) {
    const stored = mappings.value.mappings[hook.id];
    const definitions = await transcript.getAgentAutomations(hook.agentId);
    const name = automationNameFor(hook);
    let automation: Automation | null | undefined = findInDefinitions(definitions, hook.id, stored?.id);
    const adminReenabled = isAdminReenabled(hook, stored);
    if (automation) {
      const mappingCurrent = stored
        && stored.id === automation.id
        && stored.revision === hook.revision
        && stored.enabled !== false
        && (stored.enableEpoch ?? 0) >= (hook.enableEpoch ?? 0);
      if (mappingCurrent) {
        if (stored.agentId !== hook.agentId || stored.enabled !== true || stored.enableEpoch !== (hook.enableEpoch ?? 0)) {
          await saveMapping(automation.id, hook);
        }
        return automation;
      }
      const desiredEnabled = adminReenabled || automation.isEnabled !== false;
      const definitionDiffers = automation.name !== name || automation.prompt !== hook.prompt;
      if (definitionDiffers) {
        const spec = { name, prompt: hook.prompt, trigger: { type: 'webhook' }, isEnabled: desiredEnabled };
        const next = await transcript.updateAgentAutomation(hook.agentId, automation.id, spec);
        automation = findInDefinitions(next, hook.id, automation.id) ?? { ...automation, ...spec };
      }
      if ((automation.isEnabled !== false) !== desiredEnabled) {
        const next = await transcript.setAgentAutomationEnabled(hook.agentId, automation.id, desiredEnabled);
        automation = findInDefinitions(next, hook.id, automation.id) ?? { ...automation, isEnabled: desiredEnabled };
      }
      await saveMapping(automation.id, hook);
      return automation;
    }
    const spec = { name, prompt: hook.prompt, trigger: { type: 'webhook' }, isEnabled: true };
    const next = await transcript.createAgentAutomation(hook.agentId, spec, 'user');
    automation = findInDefinitions(next, hook.id, null) ?? next.find(item => item.name === name);
    if (!automation) throw new Error('Could not create the webhook routine');
    await saveMapping(automation.id, hook);
    return automation;
  }

  async function reconcile() {
    const entries = Object.entries(mappings.value.mappings);
    if (!entries.length) { lastReconcileAt = now(); return; }
    let snapshot: Snapshot;
    try {
      snapshot = await call('state', {});
    } catch (error) {
      if (!stopped && !suspended) lastReconcileAt = now();
      context.host.log(`[webhooks] sync: ${message(error)}`);
      return;
    }
    if (stopped || suspended) return;
    if (!Array.isArray(snapshot?.hooks)) {
      lastReconcileAt = now();
      context.host.log('[webhooks] sync: unexpected webhook state');
      return;
    }
    const hooksById = new Map(snapshot.hooks.map(hook => [hook.id, hook]));
    const cache: Cache = { byAgent: new Map() };
    let aborted = false;
    for (const [hookId, stored] of entries) {
      if (stopped || suspended) { aborted = true; break; }
      const hook = hooksById.get(hookId);
      try {
        if (!hook) {
          const resolved = await resolveAutomationForCleanup(hookId, stored, cache);
          if (!resolved.lookedUp) {
            context.host.log(`[webhooks] sync ${hookId}: unable to locate legacy automation without agentId`);
            continue;
          }
          if (resolved.automation && resolved.agentId) {
            await deleteAutomationForCleanup(resolved.agentId, resolved.automation.id, hookId, cache);
          }
          await mappings.mutate(state => { delete state.mappings[hookId]; });
          continue;
        }
        if (!hook.enabled || isAdminReenabled(hook, stored)) {
          if (!hook.enabled && stored.enabled === false && stored.agentId === hook.agentId
              && (stored.enableEpoch ?? 0) === (hook.enableEpoch ?? 0)) continue;
          const definitions = await getAgentAutomationsForReconcile(hook.agentId, cache);
          const automation = findInDefinitions(definitions, hook.id, stored.id);
          if (automation) {
            if ((automation.isEnabled !== false) !== hook.enabled) {
              await transcript.setAgentAutomationEnabled(hook.agentId, automation.id, hook.enabled);
            }
            // Keep stored.revision so name/prompt edits still sync on the next event after re-enable.
            await saveMapping(automation.id, hook, stored.revision);
          } else {
            await mappings.mutate(state => { delete state.mappings[hook.id]; });
          }
          continue;
        }
        if (stored.agentId !== hook.agentId || stored.enabled !== true || stored.enableEpoch !== (hook.enableEpoch ?? 0)) {
          await mappings.mutate(state => {
            if (state.mappings[hook.id]) state.mappings[hook.id] = mappingEntry(state.mappings[hook.id].id, hook, stored.revision);
          });
        }
      } catch (error) {
        context.host.log(`[webhooks] sync ${hookId}: ${message(error)}`);
      }
    }
    if (!aborted && !stopped && !suspended) lastReconcileAt = now();
  }

  async function finishPending() {
    if (!pendingFinish) return;
    await call('finish', pendingFinish);
    pendingFinish = null;
    activeId = null;
  }

  async function runTick() {
    try {
      if (pendingFinish) await finishPending();
      if (stopped || suspended) return;
      // Due checks also run while events keep arriving or the model is not ready; a check with nothing to change costs one local request.
      if (lastReconcileAt === null || now() - lastReconcileAt >= reconcileInterval) {
        await reconcile();
        if (stopped || suspended) return;
      }
      if (!await context.deps['turn-execution'].isRunReady() || stopped || suspended) return;
      const claimed = await call('claim', { worker });
      if (!claimed || stopped) return;
      const { event, hook } = claimed;
      // A response lost after claiming remains owned by this worker; execution starts only here.
      if (activeId === event.id) return;
      activeId = event.id;
      let outcome: Finish['state'] = 'skipped';
      let detail = '';
      try {
        if (hook?.enabled) {
          const automation = await ensureAutomation(hook);
          if (automation.isEnabled) {
            const result = await transcript.runServerAutomationForEvent({ agentId: hook.agentId, automation, runUuid: event.runUuid,
              event: { source: 'webhook', headers: { 'x-grokbot-event-id': event.eventId }, bodyDigest: event.digest,
                body: event.body, context: `${hook.name}${event.type ? `: ${event.type}` : ''}`, timestampMs: event.receivedAt } });
            outcome = result === 'ok' ? 'completed' : result === 'error' ? 'failed' : 'skipped';
          }
        }
      } catch (error) { outcome = 'failed'; detail = message(error); }
      pendingFinish = { worker, id: event.id, runUuid: event.runUuid, state: outcome, detail };
      await finishPending();
    } catch (error) { context.host.log(`[webhooks] ${message(error)}`); }
  }

  function tick() {
    if (stopped || suspended) return Promise.resolve();
    if (activeTick) return activeTick;
    activeTick = runTick().finally(() => { activeTick = null; });
    return activeTick;
  }

  const timer = setInterval(() => void tick(), interval); timer.unref();
  const api = { tick, suspend() { suspended = true; }, resume() { suspended = false; void tick(); },
    // Extension teardowns run one after another, so stopping never waits for a webhook run still in progress.
    async close() { stopped = true; clearInterval(timer); await mappings.flush(); } };
  context.onStop(() => api.close()); void tick(); return api;
}
