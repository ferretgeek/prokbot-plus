import { AsyncLocalStorage } from 'node:async_hooks';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const SKILL_BOT_SCOPED = Symbol('skillBotScoped');
const WORKFLOW_REMOVE_HOOKED = Symbol('workflowRemoveHooked');
const SCOPED_SOURCES = new Set(['workflow', 'managed']);
const HEX_REVISION = /^[0-9a-f]{12,}$/i;
const HEX_REVISION_PREFIX = /^[0-9a-f]{12}$/i;
const MAX_FAILED_REMOVALS = 256;
const MAX_CONCURRENT_FLUSH = 4;

type Fields = Record<string, unknown>;
type Skill = { id: string; source: string; revision?: unknown; filePath?: unknown };
type Index = { skills?: Pick<Skill, 'id' | 'revision' | 'filePath'>[] };
type Policy = {
  ok: boolean; revision: number;
  workflow: Fields; workflowRevisions: Fields; managed: Fields; retiredManaged: Fields; managedVersionCaps: Fields;
};
type Directories = { dataDir?: string; hostDataDir?: string };
type Provider = () => string | undefined;
type Store = {
  [SKILL_BOT_SCOPED]?: boolean;
  library?: Library;
  readManagedSkillsIndex?(): Index | null;
  list(): Skill[];
  listAll(): Skill[];
  get(id: string): Skill | null | undefined;
  update(id: string, ...rest: unknown[]): unknown;
  remove(id: string, ...rest: unknown[]): boolean;
};
type State = {
  [SKILL_BOT_SCOPED]?: boolean;
  writeSkill(args: { id?: string }, ...rest: unknown[]): unknown;
  deleteSkill(args: { id?: string }, ...rest: unknown[]): unknown;
};
type RunnerOptions = { getAgentId?: Provider; agentStore?: { getId?(): string }; skillStore?: Store; agentState?: State };
type Runner = { setAgentIdProvider(provider: Provider): void; setSkillStore(store?: Store): void };

const defaultDataDir = () => process.env.GROKBOT_DATA_DIR ?? process.env.GROKBOT_STATE_DIR ?? '/research/state';
const defaultHostDataDir = () => process.env.SAND_DATA_ROOT ?? null;
const isRecord = (value: unknown): value is Fields => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

function managedRevisionPrefix(skill: Pick<Skill, 'id' | 'revision' | 'filePath'>) {
  if (typeof skill?.revision === 'string' && HEX_REVISION.test(skill.revision)) {
    return skill.revision.slice(0, 12).toLowerCase();
  }
  if (typeof skill?.filePath === 'string' && typeof skill.id === 'string') {
    const normalized = skill.filePath.replaceAll('\\', '/');
    const suffix = '/SKILL.md';
    const marker = `/${skill.id}-`;
    if (normalized.endsWith(suffix)) {
      const dir = normalized.slice(0, -suffix.length);
      const idx = dir.lastIndexOf(marker);
      if (idx !== -1) {
        const rev = dir.slice(idx + marker.length);
        if (HEX_REVISION_PREFIX.test(rev)) return rev.toLowerCase();
      }
    }
  }
  return null;
}

function revisionsFromManagedIndex(index: Index | null) {
  if (!index || !Array.isArray(index.skills)) return null;
  const map = new Map<string, string>();
  for (const entry of index.skills) {
    if (!entry || typeof entry.id !== 'string') continue;
    const rev = managedRevisionPrefix(entry);
    if (rev) map.set(entry.id, rev);
  }
  return map;
}

function resolveManagedRevisions(skills: Skill[], policy: Policy, { managedIndex, hostDataDir }: { managedIndex?: Index | null; hostDataDir?: string } = {}) {
  if (!policy?.ok) return null;
  const needsLookup = skills.some(skill =>
    skill?.source === 'managed' &&
    managedRevisionPrefix(skill) === null &&
    ((policy.retiredManaged && Object.hasOwn(policy.retiredManaged, skill.id)) ||
      (policy.managedVersionCaps && Object.hasOwn(policy.managedVersionCaps, skill.id))),
  );
  if (!needsLookup) return null;
  if (managedIndex) return revisionsFromManagedIndex(managedIndex);
  const root = hostDataDir ?? defaultHostDataDir();
  if (!root) return null;
  try {
    const parsed: Index | null = JSON.parse(readFileSync(join(root, 'managed-skills', 'cache.json'), 'utf8'));
    return revisionsFromManagedIndex(parsed);
  } catch {
    return null;
  }
}

/** Read per-Bot skill visibility policy synchronously; missing file allows all Bots, corrupt file fails closed. */
export function readSkillBotAccess(dataDir = defaultDataDir()) {
  const empty = (ok: boolean): Policy => ({
    ok,
    revision: 0,
    workflow: {},
    workflowRevisions: {},
    managed: {},
    retiredManaged: {},
    managedVersionCaps: {},
  });
  try {
    const raw: unknown = JSON.parse(readFileSync(join(dataDir, 'skill-bot-access.json'), 'utf8'));
    if (!isRecord(raw)) return empty(false);
    const workflow = raw.workflow === undefined ? {} : raw.workflow;
    const workflowRevisions = raw.workflowRevisions === undefined ? {} : raw.workflowRevisions;
    const managed = raw.managed === undefined ? {} : raw.managed;
    const retiredManaged = raw.retiredManaged === undefined ? {} : raw.retiredManaged;
    const managedVersionCaps = raw.managedVersionCaps === undefined ? {} : raw.managedVersionCaps;
    if (!isRecord(workflow) || !isRecord(workflowRevisions) || !isRecord(managed) ||
        !isRecord(retiredManaged) || !isRecord(managedVersionCaps)) {
      return empty(false);
    }
    const revision = typeof raw.revision === 'number' && Number.isInteger(raw.revision) && raw.revision >= 0 ? raw.revision : 0;
    return { ok: true, revision, workflow, workflowRevisions, managed, retiredManaged, managedVersionCaps };
  } catch (error) {
    if (isRecord(error) && error.code === 'ENOENT') return empty(true);
    return empty(false);
  }
}

export function isSkillAllowedForBot(skill: Skill, agentId: unknown, policy: Policy, managedRevisions: Map<string, string> | null = null) {
  if (!skill || !SCOPED_SOURCES.has(skill.source)) return true;
  if (!policy?.ok) return false;
  if (skill.source === 'managed') {
    const rev = managedRevisionPrefix(skill) ?? (managedRevisions instanceof Map ? managedRevisions.get(skill.id) ?? null : null);
    if (policy.retiredManaged && Object.hasOwn(policy.retiredManaged, skill.id)) {
      const retired = policy.retiredManaged[skill.id];
      if (!Array.isArray(retired)) return false;
      if (rev && retired.includes(rev)) return false;
    }
    if (policy.managedVersionCaps && Object.hasOwn(policy.managedVersionCaps, skill.id)) {
      const capsForSkill = policy.managedVersionCaps[skill.id];
      if (!isRecord(capsForSkill)) return false;
      if (rev) {
        if (Object.hasOwn(capsForSkill, rev)) {
          const cap = capsForSkill[rev];
          if (!Array.isArray(cap)) return false;
          if (!(typeof agentId === 'string' && agentId.length > 0 && cap.includes(agentId))) return false;
        }
      } else {
        const caps = Object.values(capsForSkill);
        if (caps.length > 0) {
          if (typeof agentId !== 'string' || !agentId) return false;
          for (const cap of caps) {
            if (!Array.isArray(cap) || !cap.includes(agentId)) return false;
          }
        }
      }
    }
  }
  const map = skill.source === 'managed' ? policy.managed : policy.workflow;
  if (!map || !Object.hasOwn(map, skill.id)) return true;
  const allowed = map[skill.id];
  if (allowed === null || allowed === undefined) return true;
  if (!Array.isArray(allowed)) return false;
  return typeof agentId === 'string' && agentId.length > 0 && allowed.includes(agentId);
}

export function filterSkillsForBot<T extends Skill>(skills: T[], agentId: unknown, dataDir = defaultDataDir(), options: { managedIndex?: Index | null; hostDataDir?: string } = {}) {
  if (!Array.isArray(skills)) return skills;
  const policy = readSkillBotAccess(dataDir);
  const managedRevisions = resolveManagedRevisions(skills, policy, options);
  return skills.filter(skill => isSkillAllowedForBot(skill, agentId, policy, managedRevisions));
}

/** Wrap a Runner's FileSkillStore so list(), listAll(), get(), update(), and remove() enforce per-Bot visibility. */
export function withSkillBotAccess(store: Store | undefined, { getAgentId, dataDir, hostDataDir }: Directories & { getAgentId?: Provider } = {}) {
  if (!store || store[SKILL_BOT_SCOPED]) return store;
  const resolveDir = () => dataDir ?? defaultDataDir();
  const readIndex = (receiverStore: Store) => (typeof receiverStore?.readManagedSkillsIndex === 'function'
    ? receiverStore.readManagedSkillsIndex()
    : null);
  const isItemVisible = (item: Skill, receiverStore: Store) => {
    if (!item) return false;
    const policy = readSkillBotAccess(resolveDir());
    const managedRevisions = resolveManagedRevisions([item], policy, {
      managedIndex: readIndex(receiverStore),
      hostDataDir,
    });
    return isSkillAllowedForBot(item, getAgentId?.(), policy, managedRevisions);
  };
  const proxy: Store = new Proxy(store, {
    get(target, key, receiver) {
      if (key === SKILL_BOT_SCOPED) return true;
      if (key === 'list') {
        return function list(this: Store) {
          const receiverStore = this === proxy ? target : this;
          const items = Reflect.apply(target.list, receiverStore, []);
          return filterSkillsForBot(items, getAgentId?.(), resolveDir(), {
            managedIndex: readIndex(receiverStore),
            hostDataDir,
          });
        };
      }
      if (key === 'listAll') {
        return function listAll(this: Store) {
          const receiverStore = this === proxy ? target : this;
          const items = Reflect.apply(target.listAll, receiverStore, []);
          return filterSkillsForBot(items, getAgentId?.(), resolveDir(), {
            managedIndex: readIndex(receiverStore),
            hostDataDir,
          });
        };
      }
      if (key === 'get') {
        return function get(this: Store, id: string) {
          const receiverStore = this === proxy ? target : this;
          const item = Reflect.apply(target.get, receiverStore, [id]);
          if (!item) return item;
          return isItemVisible(item, receiverStore) ? item : null;
        };
      }
      if (key === 'update' && typeof target.update === 'function') {
        return function update(this: Store, id: string, ...rest: unknown[]) {
          const receiverStore = this === proxy ? target : this;
          if (typeof target.get === 'function') {
            const existing = Reflect.apply(target.get, receiverStore, [id]);
            if (existing && !isItemVisible(existing, receiverStore)) return null;
          }
          return Reflect.apply(target.update, receiverStore, [id, ...rest]);
        };
      }
      if (key === 'remove' && typeof target.remove === 'function') {
        return function remove(this: Store, id: string, ...rest: unknown[]) {
          const receiverStore = this === proxy ? target : this;
          if (typeof target.get === 'function') {
            const existing = Reflect.apply(target.get, receiverStore, [id]);
            if (existing && !isItemVisible(existing, receiverStore)) return false;
          }
          return Reflect.apply(target.remove, receiverStore, [id, ...rest]);
        };
      }
      const value: unknown = Reflect.get(target, key, receiver === proxy ? target : receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  return proxy;
}

/** Wrap Runner agentState so update_state skill.write (with id) and skill.delete cannot mutate hidden skills. */
export function withSkillBotAccessAgentState(agentState: State | undefined, { getAgentId, getSkillStore, dataDir }: {
  getAgentId?: Provider; getSkillStore?(): Store | undefined; dataDir?: string;
} = {}) {
  if (!agentState || agentState[SKILL_BOT_SCOPED]) return agentState;
  const resolveDir = () => dataDir ?? defaultDataDir();
  const isSkillVisible = (id: string) => {
    const store = getSkillStore?.();
    if (store && typeof store.get === 'function') return store.get(id) != null;
    const policy = readSkillBotAccess(resolveDir());
    return isSkillAllowedForBot({ id, source: 'workflow' }, getAgentId?.(), policy);
  };
  return new Proxy(agentState, {
    get(target, key) {
      if (key === SKILL_BOT_SCOPED) return true;
      if (key === 'writeSkill' && typeof target.writeSkill === 'function') {
        return async function writeSkill(args: { id?: string }, ...rest: unknown[]) {
          if (args?.id != null && !isSkillVisible(args.id)) {
            return {
              ok: false,
              reason: `no skill with id "${args.id}" exists, or the new fields were invalid. Cursor-managed skills cannot be edited.`,
            };
          }
          return Reflect.apply(target.writeSkill, target, [args, ...rest]);
        };
      }
      if (key === 'deleteSkill' && typeof target.deleteSkill === 'function') {
        return async function deleteSkill(args: { id?: string }, ...rest: unknown[]) {
          if (args?.id != null && !isSkillVisible(args.id)) {
            return {
              ok: false,
              reason: `no skill with id "${args.id}" exists, or it is a Cursor-managed skill, which cannot be deleted.`,
            };
          }
          return Reflect.apply(target.deleteSkill, target, [args, ...rest]);
        };
      }
      const value: unknown = Reflect.get(target, key, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

/** Bind each Runner's skillStore and agentState to its Bot identity; subagents inherit the parent's scoped views. */
export function withSkillBotAccessRunner(Base: new (options: RunnerOptions) => Runner, { dataDir, hostDataDir }: Directories = {}) {
  return class extends Base {
    #identity;
    #storeRef;
    constructor(options: RunnerOptions) {
      const identity = { provider: options.getAgentId ?? (() => options.agentStore?.getId?.()) };
      const getBot = () => identity.provider?.();
      const scopedStore = withSkillBotAccess(options.skillStore, { getAgentId: getBot, dataDir, hostDataDir });
      const storeRef = { current: scopedStore };
      const scopedAgentState = withSkillBotAccessAgentState(options.agentState, {
        getAgentId: getBot,
        getSkillStore: () => storeRef.current,
        dataDir,
      });
      super({ ...options, skillStore: scopedStore, agentState: scopedAgentState });
      this.#identity = identity;
      this.#storeRef = storeRef;
    }
    setSkillStore(store?: Store) {
      const scoped = withSkillBotAccess(store, {
        getAgentId: () => this.#identity.provider?.(),
        dataDir,
        hostDataDir,
      });
      this.#storeRef.current = scoped;
      super.setSkillStore(scoped);
    }
    setAgentIdProvider(provider: Provider) {
      this.#identity.provider = provider;
      super.setAgentIdProvider(provider);
    }
  };
}

const writeMethods = ['create', 'save', 'importFromText', 'importFromUrl'] as const;
type Library = Partial<Record<typeof writeMethods[number], (...args: unknown[]) => unknown>> & {
  [WORKFLOW_REMOVE_HOOKED]?: boolean;
  remove(id: string, ...rest: unknown[]): boolean;
};
type Session = { id: string; skills?: Store };
type Host = { transcript: {
  skillCommands?: {
    expandSkillReferences?(session: Session, prompt: string, richText?: string): unknown;
    watchSessionSkills?(session: Session): unknown;
    emitSkills?(session: Session): void;
  };
  sessions?: { activeSession?: Session; liveSessions?: ReadonlyMap<string, Session> };
  sessionStore?: {
    skillStoreFor?(...args: unknown[]): Store;
    getAgentSkill?(agentId: string, workflowId: string): Promise<Skill | null>;
  };
} };
type Cleanup = { maxRevision: number; onlyIfMissing?: never } | { onlyIfMissing: true; maxRevision?: never };
type Capture = { id: string; hooked: boolean; task: Promise<void> | null };
type HookOptions = {
  dataDir?: string; retryDelayMs?: number;
  onWorkflowRemoved?(input: Cleanup & { id: string }): Promise<unknown>;
};

/** Install Host-level hooks for rich-text skill expansion and shared-skill removal cleanup. */
export function installSkillBotAccessHost(host: Host, { dataDir, onWorkflowRemoved, retryDelayMs = 2000 }: HookOptions = {}) {
  const resolveDir = () => dataDir ?? defaultDataDir();
  const pendingWorkflowRemovals = new Map<string, Promise<void>>();
  const pendingRevisions = new Map<string, Cleanup>();
  const failedWorkflowRemovals = new Map<string, Cleanup>();
  const removalScope = new AsyncLocalStorage<Capture>();
  const creationScope = new AsyncLocalStorage<{ ids: Set<string> }>();
  let retryTimer: NodeJS.Timeout | null = null;
  let activeCleanupCount = 0;
  const cleanupWaiters: (() => void)[] = [];

  async function withCleanupSlot(fn: () => Promise<unknown>) {
    if (activeCleanupCount >= MAX_CONCURRENT_FLUSH) {
      await new Promise<void>(resolve => cleanupWaiters.push(resolve));
    } else {
      activeCleanupCount++;
    }
    try {
      return await fn();
    } finally {
      const next = cleanupWaiters.shift();
      if (next) {
        // Hand the occupied slot directly to the next waiter so newcomers cannot steal it.
        next();
      } else {
        activeCleanupCount--;
      }
    }
  }

  const skillCommands = host?.transcript?.skillCommands;
  if (skillCommands && typeof skillCommands.expandSkillReferences === 'function') {
    const originalExpand = skillCommands.expandSkillReferences.bind(skillCommands);
    skillCommands.expandSkillReferences = (session, prompt, richText) => {
      if (!session?.skills) return originalExpand(session, prompt, richText);
      const scoped = withSkillBotAccess(session.skills, { getAgentId: () => session.id, dataDir: resolveDir() });
      const view: Session = Object.create(session, { skills: { value: scoped } });
      return originalExpand(view, prompt, richText);
    };
  }

  function recordCreatedIds(value: unknown) {
    const active = creationScope.getStore();
    if (!active || !value) return;
    if (typeof value === 'string' && value) {
      active.ids.add(value);
    } else if (isRecord(value) && typeof value.id === 'string' && value.id) {
      active.ids.add(value.id);
    } else if (Array.isArray(value)) {
      for (const item of value) {
        if (typeof item === 'string' && item) active.ids.add(item);
        else if (isRecord(item) && typeof item.id === 'string' && item.id) active.ids.add(item.id);
      }
    }
  }

  async function runWithWorkflowRemovalCapture<T>(id: string | undefined, fn: () => Promise<T>) {
    if (typeof id !== 'string' || !id) return fn();
    const context: Capture = { id, hooked: false, task: null };
    const result = await removalScope.run(context, fn);
    // Cold-start fallback: if GlobalSkillLibrary.remove was not hooked yet when deleteAgentWorkflow
    // ran, still schedule policy cleanup when the workflow is gone from the post-delete list.
    if (!context.hooked && Array.isArray(result) && !result.some(item => item?.id === id)) {
      removalScope.run(context, () => scheduleWorkflowCleanup(id));
    }
    // The folder on disk is already removed; wait for fast cleanup, but defer failures/timeouts
    // to background retries and startup reconciliation rather than reporting a false delete error.
    if (context.task) {
      await context.task.catch(error => {
        console.warn(`[skill-bot-access] deferred workflow policy cleanup for ${id}: ${error?.message ?? error}`);
      });
    }
    return result;
  }

  async function runWithWorkflowCreationCapture<T>(fn: () => Promise<T>) {
    const context = { ids: new Set<string>() };
    const value = await creationScope.run(context, fn);
    return { value, createdIds: [...context.ids] };
  }

  function mergeFailedSpec(id: string, spec: Cleanup) {
    const isRev = typeof spec?.maxRevision === 'number' && Number.isInteger(spec.maxRevision) && spec.maxRevision >= 0;
    const normalized: Cleanup = isRev ? { maxRevision: spec.maxRevision } : { onlyIfMissing: true };
    if (failedWorkflowRemovals.has(id)) {
      const existing = failedWorkflowRemovals.get(id);
      if (isRev && typeof existing?.maxRevision === 'number' && Number.isInteger(existing.maxRevision)) {
        failedWorkflowRemovals.set(id, { maxRevision: Math.max(existing.maxRevision, spec.maxRevision) });
      } else if (isRev) {
        failedWorkflowRemovals.set(id, normalized);
      }
      return;
    }
    if (failedWorkflowRemovals.size >= MAX_FAILED_REMOVALS) {
      const oldestKey = failedWorkflowRemovals.keys().next().value;
      if (oldestKey !== undefined) failedWorkflowRemovals.delete(oldestKey);
    }
    failedWorkflowRemovals.set(id, normalized);
  }

  function specCovers(inFlightSpec: Cleanup | undefined, nextSpec: Cleanup | undefined) {
    if (!inFlightSpec || !nextSpec) return false;
    if (typeof inFlightSpec.maxRevision === 'number' && typeof nextSpec.maxRevision === 'number' && Number.isInteger(inFlightSpec.maxRevision) && Number.isInteger(nextSpec.maxRevision)) {
      return inFlightSpec.maxRevision >= nextSpec.maxRevision;
    }
    return Boolean(inFlightSpec.onlyIfMissing && nextSpec.onlyIfMissing);
  }

  function scheduleRetry() {
    if (retryTimer || failedWorkflowRemovals.size === 0 || !(retryDelayMs > 0)) return;
    retryTimer = setTimeout(() => {
      retryTimer = null;
      void flushWorkflowRemovals().catch(() => {});
    }, retryDelayMs);
    retryTimer.unref?.();
  }

  function runCleanup(id: string, spec: Cleanup) {
    const inFlight = pendingWorkflowRemovals.get(id);
    const inFlightSpec = pendingRevisions.get(id);
    if (inFlight && specCovers(inFlightSpec, spec)) {
      return inFlight;
    }
    const prior = inFlight ?? Promise.resolve();
    const task = prior
      .catch(() => {})
      .then(async () => {
        try {
          if (typeof onWorkflowRemoved !== 'function') return;
          await withCleanupSlot(() => onWorkflowRemoved({ id, ...spec }));
          const queued = failedWorkflowRemovals.get(id);
          if (failedWorkflowRemovals.has(id) && specCovers(spec, queued)) {
            failedWorkflowRemovals.delete(id);
          }
        } catch (error) {
          mergeFailedSpec(id, spec);
          scheduleRetry();
          throw error;
        }
      });
    const tracked = task.finally(() => {
      if (pendingWorkflowRemovals.get(id) === tracked) {
        pendingWorkflowRemovals.delete(id);
        pendingRevisions.delete(id);
      }
    });
    // Avoid unhandled rejections on fire-and-forget deletions while letting flush callers observe errors.
    tracked.catch(() => {});
    pendingWorkflowRemovals.set(id, tracked);
    pendingRevisions.set(id, spec);
    return tracked;
  }

  function scheduleWorkflowCleanup(id: string) {
    if (typeof id !== 'string' || !id || typeof onWorkflowRemoved !== 'function') return;
    const active = removalScope.getStore();
    if (active && active.id === id) active.hooked = true;
    const bindToCall = (promise: Promise<void>) => {
      if (active && active.id === id && active.task === null) active.task = promise;
    };
    const policy = readSkillBotAccess(resolveDir());
    if (!policy.ok) {
      // Policy file unreadable: queue disk-verified cleanup (onlyIfMissing) so recovery prunes
      // the deleted rule without risking a recreated skill's new policy.
      bindToCall(runCleanup(id, { onlyIfMissing: true }));
      return;
    }
    if (!Object.hasOwn(policy.workflow, id)) return;
    const entryRev = policy.workflowRevisions && Object.hasOwn(policy.workflowRevisions, id)
      ? policy.workflowRevisions[id]
      : undefined;
    const maxRevision = typeof entryRev === 'number' && Number.isInteger(entryRev) && entryRev >= 0 ? entryRev : policy.revision;
    // Bind only to the active deleteAgentWorkflow call's AsyncLocalStorage context.
    bindToCall(runCleanup(id, { maxRevision }));
  }

  async function flushWorkflowRemovals(targetIds?: Iterable<string>) {
    if (typeof onWorkflowRemoved !== 'function') return;
    if (targetIds !== undefined) {
      const seen = new Set<string>();
      const ids = [];
      for (const id of targetIds) {
        if (typeof id !== 'string' || !id || seen.has(id)) continue;
        seen.add(id);
        if (pendingWorkflowRemovals.has(id) || failedWorkflowRemovals.has(id)) ids.push(id);
      }
      if (ids.length === 0) return;
      let firstError = null;
      await Promise.all(ids.map(async id => {
        const inFlight = pendingWorkflowRemovals.get(id);
        if (inFlight) {
          try { await inFlight; } catch (error) { firstError ??= error; }
        }
        const failed = failedWorkflowRemovals.get(id);
        if (failed) {
          try {
            await runCleanup(id, failed);
          } catch (error) {
            firstError ??= error;
          }
        }
      }));
      if (firstError) throw firstError;
      return;
    }
    if (failedWorkflowRemovals.size === 0) return;
    const entries = [...failedWorkflowRemovals.entries()];
    let firstError = null;
    await Promise.all(entries.map(async ([id, spec]) => {
      try {
        await runCleanup(id, spec);
      } catch (error) {
        firstError ??= error;
      }
    }));
    if (firstError) throw firstError;
  }

  function hookLibrary(library?: Library) {
    if (!library || typeof library.remove !== 'function') return;
    const proto: Library | null = Object.getPrototypeOf(library);
    const owner: Library = proto && proto !== Object.prototype && Object.hasOwn(proto, 'remove') ? proto : library;
    if (owner[WORKFLOW_REMOVE_HOOKED]) return;
    const originalRemove = owner.remove;
    Object.defineProperty(owner, WORKFLOW_REMOVE_HOOKED, { value: true });
    owner.remove = function remove(id: string, ...rest: unknown[]) {
      const removed = Reflect.apply(originalRemove, this, [id, ...rest]);
      if (removed === true) scheduleWorkflowCleanup(id);
      return removed;
    };
    for (const writeMethod of writeMethods) {
      if (typeof owner[writeMethod] !== 'function') continue;
      const originalWrite = owner[writeMethod];
      owner[writeMethod] = function wrappedWrite(...args: unknown[]) {
        const out = Reflect.apply(originalWrite, this, args);
        if (out && (typeof out === 'object' || typeof out === 'function') && 'then' in out && typeof out.then === 'function') {
          return out.then((value: unknown) => { recordCreatedIds(value); return value; });
        }
        recordCreatedIds(out);
        return out;
      };
    }
  }

  const sessions = host?.transcript?.sessions;
  if (sessions?.activeSession?.skills?.library) hookLibrary(sessions.activeSession.skills.library);
  if (sessions?.liveSessions && typeof sessions.liveSessions.values === 'function') {
    for (const session of sessions.liveSessions.values()) hookLibrary(session?.skills?.library);
  }
  if (skillCommands && typeof skillCommands.watchSessionSkills === 'function') {
    const originalWatch = skillCommands.watchSessionSkills.bind(skillCommands);
    skillCommands.watchSessionSkills = session => {
      hookLibrary(session?.skills?.library);
      return originalWatch(session);
    };
  }
  const sessionStore = host?.transcript?.sessionStore;
  if (sessionStore && typeof sessionStore.skillStoreFor === 'function') {
    const originalSkillStoreFor = sessionStore.skillStoreFor.bind(sessionStore);
    sessionStore.skillStoreFor = (...args) => {
      const store = originalSkillStoreFor(...args);
      hookLibrary(store?.library);
      return store;
    };
  }

  return {
    runWithWorkflowRemovalCapture,
    runWithWorkflowCreationCapture,
    awaitWorkflowRemoval: (id: string) => pendingWorkflowRemovals.get(id) ?? Promise.resolve(),
    flushWorkflowRemovals,
    dispose: () => {
      if (retryTimer) {
        clearTimeout(retryTimer);
        retryTimer = null;
      }
    },
  };
}

/** Re-emit the active session's workflow snapshot through the standard SSE push path. */
export function notifyActiveSkillAccess(host: Host) {
  const active = host?.transcript?.sessions?.activeSession;
  if (active) host.transcript.skillCommands?.emitSkills?.(active);
  return { ok: true, refreshedAgentId: active?.id ?? null };
}

type ImportReply = { workflows?: Skill[]; result?: unknown };
type Request = { id: string; workflowId?: string };
type WorkflowApi = {
  getAgentWorkflows(args: Request): Promise<Skill[]>;
  updateAgentWorkflow(args: Request): Promise<Skill[]>;
  createAgentWorkflow(args: Request): Promise<Skill[]>;
  deleteAgentWorkflow(args: Request): Promise<Skill[]>;
  importAgentWorkflowText(args: Request): Promise<ImportReply>;
  importAgentWorkflowUrl(args: Request): Promise<ImportReply>;
  portAgentLocalSkills(args: Request): Promise<ImportReply>;
  runAgentWorkflowNow(args: Request): Promise<unknown>;
};

function extractImportedWorkflowIds(reply: ImportReply) {
  const result = reply?.result;
  if (!isRecord(result)) return [];
  const ids = [];
  for (const field of ['imported', 'ported', 'created']) {
    if (!Array.isArray(result[field])) continue;
    for (const entry of result[field]) {
      if (typeof entry === 'string' && entry) ids.push(entry);
      else if (isRecord(entry) && typeof entry.id === 'string' && entry.id) ids.push(entry.id);
    }
  }
  return ids;
}

/** Filter Gateway workflow RPC results and block direct execution of skills disabled for a Bot. */
export function decorateSkillBotAccessApi({
  api,
  host,
  dataDir,
  runWithWorkflowRemovalCapture,
  runWithWorkflowCreationCapture,
  awaitWorkflowRemoval,
  flushWorkflowRemovals,
}: { api: WorkflowApi; host?: Host; dataDir?: string } & Partial<ReturnType<typeof installSkillBotAccessHost>>) {
  const resolveDir = () => dataDir ?? defaultDataDir();
  const decorated = { ...api };
  for (const method of ['getAgentWorkflows', 'updateAgentWorkflow'] as const) {
    if (typeof api[method] !== 'function') continue;
    decorated[method] = async args => filterSkillsForBot(await api[method](args), args?.id, resolveDir());
  }
  if (typeof api.createAgentWorkflow === 'function') {
    decorated.createAgentWorkflow = async args => {
      let result: Skill[];
      let createdIds: string[] = [];
      if (typeof runWithWorkflowCreationCapture === 'function') {
        const captured = await runWithWorkflowCreationCapture(() => api.createAgentWorkflow(args));
        result = captured.value;
        createdIds = captured.createdIds;
      } else {
        result = await api.createAgentWorkflow(args);
      }
      if (createdIds.length === 0 && typeof args?.workflowId === 'string' && args.workflowId) {
        createdIds = [args.workflowId];
      }
      if (createdIds.length && typeof flushWorkflowRemovals === 'function') {
        await flushWorkflowRemovals(createdIds).catch(() => {});
      }
      return filterSkillsForBot(result, args?.id, resolveDir());
    };
  }
  if (typeof api.deleteAgentWorkflow === 'function') {
    decorated.deleteAgentWorkflow = async args => {
      const result = typeof runWithWorkflowRemovalCapture === 'function'
        ? await runWithWorkflowRemovalCapture(args?.workflowId, () => api.deleteAgentWorkflow(args))
        : await (async () => {
          const reply = await api.deleteAgentWorkflow(args);
          if (typeof args?.workflowId === 'string') await awaitWorkflowRemoval?.(args.workflowId);
          return reply;
        })();
      return filterSkillsForBot(result, args?.id, resolveDir());
    };
  }
  for (const method of ['importAgentWorkflowText', 'importAgentWorkflowUrl', 'portAgentLocalSkills'] as const) {
    if (typeof api[method] !== 'function') continue;
    decorated[method] = async args => {
      let reply: ImportReply;
      let createdIds: string[] = [];
      if (typeof runWithWorkflowCreationCapture === 'function') {
        const captured = await runWithWorkflowCreationCapture(() => api[method](args));
        reply = captured.value;
        createdIds = captured.createdIds;
      } else {
        reply = await api[method](args);
      }
      if (reply && Array.isArray(reply.workflows)) {
        const importedIds = [...new Set([...extractImportedWorkflowIds(reply), ...createdIds])];
        if (importedIds.length && typeof flushWorkflowRemovals === 'function') {
          await flushWorkflowRemovals(importedIds).catch(() => {});
        }
        return { ...reply, workflows: filterSkillsForBot(reply.workflows, args?.id, resolveDir()) };
      }
      return reply;
    };
  }
  if (typeof api.runAgentWorkflowNow === 'function') {
    decorated.runAgentWorkflowNow = async args => {
      const agentId = args?.id;
      const workflowId = args?.workflowId;
      if (typeof agentId === 'string' && typeof workflowId === 'string') {
        const policy = readSkillBotAccess(resolveDir());
        let skill = null;
        if (typeof host?.transcript?.sessionStore?.getAgentSkill === 'function') {
          skill = await host.transcript.sessionStore.getAgentSkill(agentId, workflowId);
        } else if (typeof api.getAgentWorkflows === 'function') {
          const all = await api.getAgentWorkflows({ id: agentId });
          skill = Array.isArray(all) ? all.find(item => item?.id === workflowId) ?? null : null;
        }
        if (skill && !isSkillAllowedForBot(skill, agentId, policy, resolveManagedRevisions([skill], policy))) {
          throw new Error('Skill access denied for this Bot.');
        }
      }
      return api.runAgentWorkflowNow(args);
    };
  }
  return decorated;
}

/** Filter live SSE `workflows` snapshots pushed to clients for the target Bot. */
export function filterSkillEventForBot(event: { channel: string; payload?: unknown }, dataDir = defaultDataDir()) {
  if (event?.channel !== 'workflows' || !isRecord(event.payload) ||
      typeof event.payload.agentId !== 'string' || !Array.isArray(event.payload.workflows)) {
    return event;
  }
  return {
    ...event,
    payload: {
      ...event.payload,
      workflows: filterSkillsForBot(event.payload.workflows, event.payload.agentId, dataDir),
    },
  };
}
