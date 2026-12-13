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
const defaultDataDir = () => process.env.GROKBOT_DATA_DIR ?? process.env.GROKBOT_STATE_DIR ?? '/research/state';
const defaultHostDataDir = () => process.env.SAND_DATA_ROOT ?? null;
const isRecord = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
function managedRevisionPrefix(skill) {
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
                if (HEX_REVISION_PREFIX.test(rev))
                    return rev.toLowerCase();
            }
        }
    }
    return null;
}
function revisionsFromManagedIndex(index) {
    if (!index || !Array.isArray(index.skills))
        return null;
    const map = new Map();
    for (const entry of index.skills) {
        if (!entry || typeof entry.id !== 'string')
            continue;
        const rev = managedRevisionPrefix(entry);
        if (rev)
            map.set(entry.id, rev);
    }
    return map;
}
function resolveManagedRevisions(skills, policy, { managedIndex, hostDataDir } = {}) {
    if (!policy?.ok)
        return null;
    const needsLookup = skills.some(skill => skill?.source === 'managed' &&
        managedRevisionPrefix(skill) === null &&
        ((policy.retiredManaged && Object.hasOwn(policy.retiredManaged, skill.id)) ||
            (policy.managedVersionCaps && Object.hasOwn(policy.managedVersionCaps, skill.id))));
    if (!needsLookup)
        return null;
    if (managedIndex)
        return revisionsFromManagedIndex(managedIndex);
    const root = hostDataDir ?? defaultHostDataDir();
    if (!root)
        return null;
    try {
        const parsed = JSON.parse(readFileSync(join(root, 'managed-skills', 'cache.json'), 'utf8'));
        return revisionsFromManagedIndex(parsed);
    }
    catch {
        return null;
    }
}
/** Read per-Bot skill visibility policy synchronously; missing file allows all Bots, corrupt file fails closed. */
export function readSkillBotAccess(dataDir = defaultDataDir()) {
    const empty = (ok) => ({
        ok,
        revision: 0,
        workflow: {},
        workflowRevisions: {},
        managed: {},
        retiredManaged: {},
        managedVersionCaps: {},
    });
    try {
        const raw = JSON.parse(readFileSync(join(dataDir, 'skill-bot-access.json'), 'utf8'));
        if (!isRecord(raw))
            return empty(false);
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
    }
    catch (error) {
        if (isRecord(error) && error.code === 'ENOENT')
            return empty(true);
        return empty(false);
    }
}
export function isSkillAllowedForBot(skill, agentId, policy, managedRevisions = null) {
    if (!skill || !SCOPED_SOURCES.has(skill.source))
        return true;
    if (!policy?.ok)
        return false;
    if (skill.source === 'managed') {
        const rev = managedRevisionPrefix(skill) ?? (managedRevisions instanceof Map ? managedRevisions.get(skill.id) ?? null : null);
        if (policy.retiredManaged && Object.hasOwn(policy.retiredManaged, skill.id)) {
            const retired = policy.retiredManaged[skill.id];
            if (!Array.isArray(retired))
                return false;
            if (rev && retired.includes(rev))
                return false;
        }
        if (policy.managedVersionCaps && Object.hasOwn(policy.managedVersionCaps, skill.id)) {
            const capsForSkill = policy.managedVersionCaps[skill.id];
            if (!isRecord(capsForSkill))
                return false;
            if (rev) {
                if (Object.hasOwn(capsForSkill, rev)) {
                    const cap = capsForSkill[rev];
                    if (!Array.isArray(cap))
                        return false;
                    if (!(typeof agentId === 'string' && agentId.length > 0 && cap.includes(agentId)))
                        return false;
                }
            }
            else {
                const caps = Object.values(capsForSkill);
                if (caps.length > 0) {
                    if (typeof agentId !== 'string' || !agentId)
                        return false;
                    for (const cap of caps) {
                        if (!Array.isArray(cap) || !cap.includes(agentId))
                            return false;
                    }
                }
            }
        }
    }
    const map = skill.source === 'managed' ? policy.managed : policy.workflow;
    if (!map || !Object.hasOwn(map, skill.id))
        return true;
    const allowed = map[skill.id];
    if (allowed === null || allowed === undefined)
        return true;
    if (!Array.isArray(allowed))
        return false;
    return typeof agentId === 'string' && agentId.length > 0 && allowed.includes(agentId);
}
export function filterSkillsForBot(skills, agentId, dataDir = defaultDataDir(), options = {}) {
    if (!Array.isArray(skills))
        return skills;
    const policy = readSkillBotAccess(dataDir);
    const managedRevisions = resolveManagedRevisions(skills, policy, options);
    return skills.filter(skill => isSkillAllowedForBot(skill, agentId, policy, managedRevisions));
}
/** Wrap a Runner's FileSkillStore so list(), listAll(), get(), update(), and remove() enforce per-Bot visibility. */
export function withSkillBotAccess(store, { getAgentId, dataDir, hostDataDir } = {}) {
    if (!store || store[SKILL_BOT_SCOPED])
        return store;
    const resolveDir = () => dataDir ?? defaultDataDir();
    const readIndex = (receiverStore) => (typeof receiverStore?.readManagedSkillsIndex === 'function'
        ? receiverStore.readManagedSkillsIndex()
        : null);
    const isItemVisible = (item, receiverStore) => {
        if (!item)
            return false;
        const policy = readSkillBotAccess(resolveDir());
        const managedRevisions = resolveManagedRevisions([item], policy, {
            managedIndex: readIndex(receiverStore),
            hostDataDir,
        });
        return isSkillAllowedForBot(item, getAgentId?.(), policy, managedRevisions);
    };
    const proxy = new Proxy(store, {
        get(target, key, receiver) {
            if (key === SKILL_BOT_SCOPED)
                return true;
            if (key === 'list') {
                return function list() {
                    const receiverStore = this === proxy ? target : this;
                    const items = Reflect.apply(target.list, receiverStore, []);
                    return filterSkillsForBot(items, getAgentId?.(), resolveDir(), {
                        managedIndex: readIndex(receiverStore),
                        hostDataDir,
                    });
                };
            }
            if (key === 'listAll') {
                return function listAll() {
                    const receiverStore = this === proxy ? target : this;
                    const items = Reflect.apply(target.listAll, receiverStore, []);
                    return filterSkillsForBot(items, getAgentId?.(), resolveDir(), {
                        managedIndex: readIndex(receiverStore),
                        hostDataDir,
                    });
                };
            }
            if (key === 'get') {
                return function get(id) {
                    const receiverStore = this === proxy ? target : this;
                    const item = Reflect.apply(target.get, receiverStore, [id]);
                    if (!item)
                        return item;
                    return isItemVisible(item, receiverStore) ? item : null;
                };
            }
            if (key === 'update' && typeof target.update === 'function') {
                return function update(id, ...rest) {
                    const receiverStore = this === proxy ? target : this;
                    if (typeof target.get === 'function') {
                        const existing = Reflect.apply(target.get, receiverStore, [id]);
                        if (existing && !isItemVisible(existing, receiverStore))
                            return null;
                    }
                    return Reflect.apply(target.update, receiverStore, [id, ...rest]);
                };
            }
            if (key === 'remove' && typeof target.remove === 'function') {
                return function remove(id, ...rest) {
                    const receiverStore = this === proxy ? target : this;
                    if (typeof target.get === 'function') {
                        const existing = Reflect.apply(target.get, receiverStore, [id]);
                        if (existing && !isItemVisible(existing, receiverStore))
                            return false;
                    }
                    return Reflect.apply(target.remove, receiverStore, [id, ...rest]);
                };
            }
            const value = Reflect.get(target, key, receiver === proxy ? target : receiver);
            return typeof value === 'function' ? value.bind(target) : value;
        },
    });
    return proxy;
}
/** Wrap Runner agentState so update_state skill.write (with id) and skill.delete cannot mutate hidden skills. */
export function withSkillBotAccessAgentState(agentState, { getAgentId, getSkillStore, dataDir } = {}) {
    if (!agentState || agentState[SKILL_BOT_SCOPED])
        return agentState;
    const resolveDir = () => dataDir ?? defaultDataDir();
    const isSkillVisible = (id) => {
        const store = getSkillStore?.();
        if (store && typeof store.get === 'function')
            return store.get(id) != null;
        const policy = readSkillBotAccess(resolveDir());
        return isSkillAllowedForBot({ id, source: 'workflow' }, getAgentId?.(), policy);
    };
    return new Proxy(agentState, {
        get(target, key) {
            if (key === SKILL_BOT_SCOPED)
                return true;
            if (key === 'writeSkill' && typeof target.writeSkill === 'function') {
                return async function writeSkill(args, ...rest) {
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
                return async function deleteSkill(args, ...rest) {
                    if (args?.id != null && !isSkillVisible(args.id)) {
                        return {
                            ok: false,
                            reason: `no skill with id "${args.id}" exists, or it is a Cursor-managed skill, which cannot be deleted.`,
                        };
                    }
                    return Reflect.apply(target.deleteSkill, target, [args, ...rest]);
                };
            }
            const value = Reflect.get(target, key, target);
            return typeof value === 'function' ? value.bind(target) : value;
        },
    });
}
/** Bind each Runner's skillStore and agentState to its Bot identity; subagents inherit the parent's scoped views. */
export function withSkillBotAccessRunner(Base, { dataDir, hostDataDir } = {}) {
    return class extends Base {
        #identity;
        #storeRef;
        constructor(options) {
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
        setSkillStore(store) {
            const scoped = withSkillBotAccess(store, {
                getAgentId: () => this.#identity.provider?.(),
                dataDir,
                hostDataDir,
            });
            this.#storeRef.current = scoped;
            super.setSkillStore(scoped);
        }
        setAgentIdProvider(provider) {
            this.#identity.provider = provider;
            super.setAgentIdProvider(provider);
        }
    };
}
const writeMethods = ['create', 'save', 'importFromText', 'importFromUrl'];
/** Install Host-level hooks for rich-text skill expansion and shared-skill removal cleanup. */
export function installSkillBotAccessHost(host, { dataDir, onWorkflowRemoved, retryDelayMs = 2000 } = {}) {
    const resolveDir = () => dataDir ?? defaultDataDir();
    const pendingWorkflowRemovals = new Map();
    const pendingRevisions = new Map();
    const failedWorkflowRemovals = new Map();
    const removalScope = new AsyncLocalStorage();
    const creationScope = new AsyncLocalStorage();
    let retryTimer = null;
    let activeCleanupCount = 0;
    const cleanupWaiters = [];
    async function withCleanupSlot(fn) {
        if (activeCleanupCount >= MAX_CONCURRENT_FLUSH) {
            await new Promise(resolve => cleanupWaiters.push(resolve));
        }
        else {
            activeCleanupCount++;
        }
        try {
            return await fn();
        }
        finally {
            const next = cleanupWaiters.shift();
            if (next) {
                // Hand the occupied slot directly to the next waiter so newcomers cannot steal it.
                next();
            }
            else {
                activeCleanupCount--;
            }
        }
    }
    const skillCommands = host?.transcript?.skillCommands;
    if (skillCommands && typeof skillCommands.expandSkillReferences === 'function') {
        const originalExpand = skillCommands.expandSkillReferences.bind(skillCommands);
        skillCommands.expandSkillReferences = (session, prompt, richText) => {
            if (!session?.skills)
                return originalExpand(session, prompt, richText);
            const scoped = withSkillBotAccess(session.skills, { getAgentId: () => session.id, dataDir: resolveDir() });
            const view = Object.create(session, { skills: { value: scoped } });
            return originalExpand(view, prompt, richText);
        };
    }
    function recordCreatedIds(value) {
        const active = creationScope.getStore();
        if (!active || !value)
            return;
        if (typeof value === 'string' && value) {
            active.ids.add(value);
        }
        else if (isRecord(value) && typeof value.id === 'string' && value.id) {
            active.ids.add(value.id);
        }
        else if (Array.isArray(value)) {
            for (const item of value) {
                if (typeof item === 'string' && item)
                    active.ids.add(item);
                else if (isRecord(item) && typeof item.id === 'string' && item.id)
                    active.ids.add(item.id);
            }
        }
    }
    async function runWithWorkflowRemovalCapture(id, fn) {
        if (typeof id !== 'string' || !id)
            return fn();
        const context = { id, hooked: false, task: null };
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
    async function runWithWorkflowCreationCapture(fn) {
        const context = { ids: new Set() };
        const value = await creationScope.run(context, fn);
        return { value, createdIds: [...context.ids] };
    }
    function mergeFailedSpec(id, spec) {
        const isRev = typeof spec?.maxRevision === 'number' && Number.isInteger(spec.maxRevision) && spec.maxRevision >= 0;
        const normalized = isRev ? { maxRevision: spec.maxRevision } : { onlyIfMissing: true };
        if (failedWorkflowRemovals.has(id)) {
            const existing = failedWorkflowRemovals.get(id);
            if (isRev && typeof existing?.maxRevision === 'number' && Number.isInteger(existing.maxRevision)) {
                failedWorkflowRemovals.set(id, { maxRevision: Math.max(existing.maxRevision, spec.maxRevision) });
            }
            else if (isRev) {
                failedWorkflowRemovals.set(id, normalized);
            }
            return;
        }
        if (failedWorkflowRemovals.size >= MAX_FAILED_REMOVALS) {
            const oldestKey = failedWorkflowRemovals.keys().next().value;
            if (oldestKey !== undefined)
                failedWorkflowRemovals.delete(oldestKey);
        }
        failedWorkflowRemovals.set(id, normalized);
    }
    function specCovers(inFlightSpec, nextSpec) {
        if (!inFlightSpec || !nextSpec)
            return false;
        if (typeof inFlightSpec.maxRevision === 'number' && typeof nextSpec.maxRevision === 'number' && Number.isInteger(inFlightSpec.maxRevision) && Number.isInteger(nextSpec.maxRevision)) {
            return inFlightSpec.maxRevision >= nextSpec.maxRevision;
        }
        return Boolean(inFlightSpec.onlyIfMissing && nextSpec.onlyIfMissing);
    }
    function scheduleRetry() {
        if (retryTimer || failedWorkflowRemovals.size === 0 || !(retryDelayMs > 0))
            return;
        retryTimer = setTimeout(() => {
            retryTimer = null;
            void flushWorkflowRemovals().catch(() => { });
        }, retryDelayMs);
        retryTimer.unref?.();
    }
    function runCleanup(id, spec) {
        const inFlight = pendingWorkflowRemovals.get(id);
        const inFlightSpec = pendingRevisions.get(id);
        if (inFlight && specCovers(inFlightSpec, spec)) {
            return inFlight;
        }
        const prior = inFlight ?? Promise.resolve();
        const task = prior
            .catch(() => { })
            .then(async () => {
            try {
                if (typeof onWorkflowRemoved !== 'function')
                    return;
                await withCleanupSlot(() => onWorkflowRemoved({ id, ...spec }));
                const queued = failedWorkflowRemovals.get(id);
                if (failedWorkflowRemovals.has(id) && specCovers(spec, queued)) {
                    failedWorkflowRemovals.delete(id);
                }
            }
            catch (error) {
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
        tracked.catch(() => { });
        pendingWorkflowRemovals.set(id, tracked);
        pendingRevisions.set(id, spec);
        return tracked;
    }
    function scheduleWorkflowCleanup(id) {
        if (typeof id !== 'string' || !id || typeof onWorkflowRemoved !== 'function')
            return;
        const active = removalScope.getStore();
        if (active && active.id === id)
            active.hooked = true;
        const bindToCall = (promise) => {
            if (active && active.id === id && active.task === null)
                active.task = promise;
        };
        const policy = readSkillBotAccess(resolveDir());
        if (!policy.ok) {
            // Policy file unreadable: queue disk-verified cleanup (onlyIfMissing) so recovery prunes
            // the deleted rule without risking a recreated skill's new policy.
            bindToCall(runCleanup(id, { onlyIfMissing: true }));
            return;
        }
        if (!Object.hasOwn(policy.workflow, id))
            return;
        const entryRev = policy.workflowRevisions && Object.hasOwn(policy.workflowRevisions, id)
            ? policy.workflowRevisions[id]
            : undefined;
        const maxRevision = typeof entryRev === 'number' && Number.isInteger(entryRev) && entryRev >= 0 ? entryRev : policy.revision;
        // Bind only to the active deleteAgentWorkflow call's AsyncLocalStorage context.
        bindToCall(runCleanup(id, { maxRevision }));
    }
    async function flushWorkflowRemovals(targetIds) {
        if (typeof onWorkflowRemoved !== 'function')
            return;
        if (targetIds !== undefined) {
            const seen = new Set();
            const ids = [];
            for (const id of targetIds) {
                if (typeof id !== 'string' || !id || seen.has(id))
                    continue;
                seen.add(id);
                if (pendingWorkflowRemovals.has(id) || failedWorkflowRemovals.has(id))
                    ids.push(id);
            }
            if (ids.length === 0)
                return;
            let firstError = null;
            await Promise.all(ids.map(async (id) => {
                const inFlight = pendingWorkflowRemovals.get(id);
                if (inFlight) {
                    try {
                        await inFlight;
                    }
                    catch (error) {
                        firstError ??= error;
                    }
                }
                const failed = failedWorkflowRemovals.get(id);
                if (failed) {
                    try {
                        await runCleanup(id, failed);
                    }
                    catch (error) {
                        firstError ??= error;
                    }
                }
            }));
            if (firstError)
                throw firstError;
            return;
        }
        if (failedWorkflowRemovals.size === 0)
            return;
        const entries = [...failedWorkflowRemovals.entries()];
        let firstError = null;
        await Promise.all(entries.map(async ([id, spec]) => {
            try {
                await runCleanup(id, spec);
            }
            catch (error) {
                firstError ??= error;
            }
        }));
        if (firstError)
            throw firstError;
    }
    function hookLibrary(library) {
        if (!library || typeof library.remove !== 'function')
            return;
        const proto = Object.getPrototypeOf(library);
        const owner = proto && proto !== Object.prototype && Object.hasOwn(proto, 'remove') ? proto : library;
        if (owner[WORKFLOW_REMOVE_HOOKED])
            return;
        const originalRemove = owner.remove;
        Object.defineProperty(owner, WORKFLOW_REMOVE_HOOKED, { value: true });
        owner.remove = function remove(id, ...rest) {
            const removed = Reflect.apply(originalRemove, this, [id, ...rest]);
            if (removed === true)
                scheduleWorkflowCleanup(id);
            return removed;
        };
        for (const writeMethod of writeMethods) {
            if (typeof owner[writeMethod] !== 'function')
                continue;
            const originalWrite = owner[writeMethod];
            owner[writeMethod] = function wrappedWrite(...args) {
                const out = Reflect.apply(originalWrite, this, args);
                if (out && (typeof out === 'object' || typeof out === 'function') && 'then' in out && typeof out.then === 'function') {
                    return out.then((value) => { recordCreatedIds(value); return value; });
                }
                recordCreatedIds(out);
                return out;
            };
        }
    }
    const sessions = host?.transcript?.sessions;
    if (sessions?.activeSession?.skills?.library)
        hookLibrary(sessions.activeSession.skills.library);
    if (sessions?.liveSessions && typeof sessions.liveSessions.values === 'function') {
        for (const session of sessions.liveSessions.values())
            hookLibrary(session?.skills?.library);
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
        awaitWorkflowRemoval: (id) => pendingWorkflowRemovals.get(id) ?? Promise.resolve(),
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
export function notifyActiveSkillAccess(host) {
    const active = host?.transcript?.sessions?.activeSession;
    if (active)
        host.transcript.skillCommands?.emitSkills?.(active);
    return { ok: true, refreshedAgentId: active?.id ?? null };
}
function extractImportedWorkflowIds(reply) {
    const result = reply?.result;
    if (!isRecord(result))
        return [];
    const ids = [];
    for (const field of ['imported', 'ported', 'created']) {
        if (!Array.isArray(result[field]))
            continue;
        for (const entry of result[field]) {
            if (typeof entry === 'string' && entry)
                ids.push(entry);
            else if (isRecord(entry) && typeof entry.id === 'string' && entry.id)
                ids.push(entry.id);
        }
    }
    return ids;
}
/** Filter Gateway workflow RPC results and block direct execution of skills disabled for a Bot. */
export function decorateSkillBotAccessApi({ api, host, dataDir, runWithWorkflowRemovalCapture, runWithWorkflowCreationCapture, awaitWorkflowRemoval, flushWorkflowRemovals, }) {
    const resolveDir = () => dataDir ?? defaultDataDir();
    const decorated = { ...api };
    for (const method of ['getAgentWorkflows', 'updateAgentWorkflow']) {
        if (typeof api[method] !== 'function')
            continue;
        decorated[method] = async (args) => filterSkillsForBot(await api[method](args), args?.id, resolveDir());
    }
    if (typeof api.createAgentWorkflow === 'function') {
        decorated.createAgentWorkflow = async (args) => {
            let result;
            let createdIds = [];
            if (typeof runWithWorkflowCreationCapture === 'function') {
                const captured = await runWithWorkflowCreationCapture(() => api.createAgentWorkflow(args));
                result = captured.value;
                createdIds = captured.createdIds;
            }
            else {
                result = await api.createAgentWorkflow(args);
            }
            if (createdIds.length === 0 && typeof args?.workflowId === 'string' && args.workflowId) {
                createdIds = [args.workflowId];
            }
            if (createdIds.length && typeof flushWorkflowRemovals === 'function') {
                await flushWorkflowRemovals(createdIds).catch(() => { });
            }
            return filterSkillsForBot(result, args?.id, resolveDir());
        };
    }
    if (typeof api.deleteAgentWorkflow === 'function') {
        decorated.deleteAgentWorkflow = async (args) => {
            const result = typeof runWithWorkflowRemovalCapture === 'function'
                ? await runWithWorkflowRemovalCapture(args?.workflowId, () => api.deleteAgentWorkflow(args))
                : await (async () => {
                    const reply = await api.deleteAgentWorkflow(args);
                    if (typeof args?.workflowId === 'string')
                        await awaitWorkflowRemoval?.(args.workflowId);
                    return reply;
                })();
            return filterSkillsForBot(result, args?.id, resolveDir());
        };
    }
    for (const method of ['importAgentWorkflowText', 'importAgentWorkflowUrl', 'portAgentLocalSkills']) {
        if (typeof api[method] !== 'function')
            continue;
        decorated[method] = async (args) => {
            let reply;
            let createdIds = [];
            if (typeof runWithWorkflowCreationCapture === 'function') {
                const captured = await runWithWorkflowCreationCapture(() => api[method](args));
                reply = captured.value;
                createdIds = captured.createdIds;
            }
            else {
                reply = await api[method](args);
            }
            if (reply && Array.isArray(reply.workflows)) {
                const importedIds = [...new Set([...extractImportedWorkflowIds(reply), ...createdIds])];
                if (importedIds.length && typeof flushWorkflowRemovals === 'function') {
                    await flushWorkflowRemovals(importedIds).catch(() => { });
                }
                return { ...reply, workflows: filterSkillsForBot(reply.workflows, args?.id, resolveDir()) };
            }
            return reply;
        };
    }
    if (typeof api.runAgentWorkflowNow === 'function') {
        decorated.runAgentWorkflowNow = async (args) => {
            const agentId = args?.id;
            const workflowId = args?.workflowId;
            if (typeof agentId === 'string' && typeof workflowId === 'string') {
                const policy = readSkillBotAccess(resolveDir());
                let skill = null;
                if (typeof host?.transcript?.sessionStore?.getAgentSkill === 'function') {
                    skill = await host.transcript.sessionStore.getAgentSkill(agentId, workflowId);
                }
                else if (typeof api.getAgentWorkflows === 'function') {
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
export function filterSkillEventForBot(event, dataDir = defaultDataDir()) {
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
