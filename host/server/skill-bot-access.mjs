import { join, relative, sep } from 'node:path';
import { lstat, readdir, readFile } from 'node:fs/promises';
import { JsonStore } from './storage.mjs';
import { check } from './security.mjs';
import { readSkillMarkdown } from './skill-markdown.mjs';
function isMissing(error) {
    return typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT';
}
const BOT_ID = /^[A-Za-z0-9_-]{1,128}$/;
const SKILL_SOURCES = new Set(['workflow', 'managed']);
const RESERVED_SKILL_FILES = new Set(['SKILL.md', 'workflow.json', 'runs.json']);
const MAX_BOT_IDS = 1024;
const MAX_SKILL_FILE_BYTES = 512 * 1024;
const REVISION_PREFIX = /^[0-9a-f]{12}$/i;
function getOwnEntry(map, id) {
    return map && Object.hasOwn(map, id) ? map[id] : undefined;
}
function setOwnEntry(map, id, value) {
    Object.defineProperty(map, id, { value, writable: true, enumerable: true, configurable: true });
}
function deleteOwnEntry(map, id) {
    if (map && Object.hasOwn(map, id)) {
        delete map[id];
        return true;
    }
    return false;
}
function normalizeRevisionPrefix(revision) {
    if (typeof revision !== 'string' || revision.length < 12)
        return null;
    const prefix = revision.slice(0, 12).toLowerCase();
    return REVISION_PREFIX.test(prefix) ? prefix : null;
}
function removeRetiredRevision(retiredMap, id, revision) {
    const prefix = normalizeRevisionPrefix(revision);
    if (!prefix)
        return false;
    const current = getOwnEntry(retiredMap, id);
    if (!Array.isArray(current) || !current.includes(prefix))
        return false;
    const remaining = current.filter(item => item !== prefix);
    if (remaining.length === 0)
        deleteOwnEntry(retiredMap, id);
    else
        setOwnEntry(retiredMap, id, remaining);
    return true;
}
function intersectBotList(existingCap, nextCap) {
    if (!Array.isArray(existingCap))
        return [...nextCap];
    const allowed = new Set(nextCap);
    return existingCap.filter(botId => allowed.has(botId));
}
function applyManagedVersionCaps(capsMap, id, revisions, capAllowedBotIds) {
    if (!Array.isArray(revisions) || !Array.isArray(capAllowedBotIds))
        return false;
    let changed = false;
    const existingForSkill = getOwnEntry(capsMap, id);
    const perVersion = existingForSkill && typeof existingForSkill === 'object' && !Array.isArray(existingForSkill)
        ? existingForSkill
        : {};
    for (const rev of revisions) {
        const prefix = normalizeRevisionPrefix(rev);
        if (!prefix)
            continue;
        const prev = getOwnEntry(perVersion, prefix);
        const next = intersectBotList(prev, capAllowedBotIds);
        setOwnEntry(perVersion, prefix, next);
        changed = true;
    }
    if (changed && !Object.hasOwn(capsMap, id))
        setOwnEntry(capsMap, id, perVersion);
    return changed;
}
function removeManagedVersionCap(capsMap, id, revision) {
    const prefix = normalizeRevisionPrefix(revision);
    if (!prefix)
        return false;
    const perVersion = getOwnEntry(capsMap, id);
    if (!perVersion || typeof perVersion !== 'object' || !Object.hasOwn(perVersion, prefix))
        return false;
    deleteOwnEntry(perVersion, prefix);
    if (Object.keys(perVersion).length === 0)
        deleteOwnEntry(capsMap, id);
    return true;
}
export function validateBotId(value) {
    check(typeof value === 'string' && BOT_ID.test(value), 400, 'Bot ID 无效');
    return value;
}
/** Validate allowedBotIds using the same contract as per-Bot remote connectors. */
export function validateSkillBotIds(ids) {
    if (ids === null)
        return null;
    check(Array.isArray(ids) &&
        ids.length <= MAX_BOT_IDS &&
        ids.every((id) => typeof id === 'string' && BOT_ID.test(id)) &&
        new Set(ids).size === ids.length, 400, 'allowedBotIds 须为 null 或最多 1024 个不重复的有效 Bot ID');
    return [...ids];
}
export function validateWorkflowSkillId(id) {
    check(typeof id === 'string' &&
        id.length >= 1 &&
        id.length <= 128 &&
        id === id.trim() &&
        !id.includes('/') &&
        !id.includes('\\') &&
        !id.includes('\0') &&
        id !== '.' &&
        id !== '..' &&
        !id.startsWith('.'), 400, 'Invalid skill ID');
    return id;
}
function directChildPath(root, id) {
    const target = join(root, id);
    const rel = relative(root, target);
    check(rel && rel !== '..' && !rel.startsWith(`..${sep}`) && !rel.includes(sep), 400, 'Invalid skill ID');
    return target;
}
async function readWorkflowSkillDir(workflowsDir, id) {
    const folder = directChildPath(workflowsDir, id);
    let folderStat;
    try {
        folderStat = await lstat(folder);
    }
    catch (error) {
        if (isMissing(error))
            return null;
        throw error;
    }
    if (!folderStat.isDirectory() || folderStat.isSymbolicLink())
        return null;
    const skillPath = join(folder, 'SKILL.md');
    let fileStat;
    try {
        fileStat = await lstat(skillPath);
    }
    catch (error) {
        if (isMissing(error))
            return null;
        throw error;
    }
    if (!fileStat.isFile() || fileStat.isSymbolicLink() || fileStat.size > MAX_SKILL_FILE_BYTES)
        return null;
    const parsed = readSkillMarkdown(await readFile(skillPath, 'utf8'));
    if (!parsed.body.trim())
        return null;
    let helperScripts = [];
    try {
        const entries = await readdir(folder, { withFileTypes: true });
        helperScripts = entries
            .filter(entry => entry.isFile() && !entry.isSymbolicLink() && !RESERVED_SKILL_FILES.has(entry.name))
            .map(entry => entry.name)
            .sort();
    }
    catch {
        helperScripts = [];
    }
    return {
        id,
        name: parsed.name || id,
        description: parsed.description,
        source: 'workflow',
        helperScripts,
        createdAt: Math.floor(fileStat.birthtimeMs || fileStat.mtimeMs || 0),
    };
}
/** Persist per-Bot visibility (`allowedBotIds`) for shared private (`workflow`) and Host (`managed`) skills. */
export class SkillBotAccess {
    #entryVersions = new Map();
    constructor(dataDir, { hostDataDir, onChanged } = {}) {
        this.dataDir = dataDir;
        this.hostDataDir = hostDataDir;
        this.onChanged = onChanged ?? null;
        this.store = new JsonStore(join(dataDir, 'skill-bot-access.json'), {
            version: 1,
            revision: 0,
            workflow: {},
            workflowRevisions: {},
            managed: {},
            retiredManaged: {},
            managedVersionCaps: {},
        });
    }
    async load() {
        await this.store.load();
        this.store.value.workflow ??= {};
        this.store.value.workflowRevisions ??= {};
        this.store.value.managed ??= {};
        this.store.value.retiredManaged ??= {};
        this.store.value.managedVersionCaps ??= {};
        // Startup cleanup is best effort: an unreadable skill folder must not keep the admin service down.
        try {
            await this.reconcileWorkflows();
        }
        catch (error) {
            console.warn(`[skill-bot-access] skipped startup cleanup of deleted private skills: ${error instanceof Error ? error.message : error}`);
        }
        return this;
    }
    async #workflowDiskState(id) {
        if (!this.hostDataDir)
            return 'unknown';
        let hostStat;
        try {
            hostStat = await lstat(this.hostDataDir);
        }
        catch (error) {
            if (isMissing(error))
                return 'unknown';
            throw error;
        }
        if (!hostStat.isDirectory() || hostStat.isSymbolicLink())
            return 'unknown';
        const workflowsDir = join(this.hostDataDir, 'workflows');
        let rootStat;
        try {
            rootStat = await lstat(workflowsDir);
        }
        catch (error) {
            if (isMissing(error))
                return 'missing';
            throw error;
        }
        if (!rootStat.isDirectory() || rootStat.isSymbolicLink())
            return 'unknown';
        // Only a deleted folder drops the scope. A folder whose SKILL.md is missing, empty or being
        // edited keeps it, so a restricted skill is never opened to every Bot when it comes back.
        try {
            await lstat(directChildPath(workflowsDir, id));
            return 'present';
        }
        catch (error) {
            return isMissing(error) ? 'missing' : 'unknown';
        }
    }
    /** Drop stale workflow policies whose workflows/<id> directory no longer exists on disk. */
    async reconcileWorkflows() {
        const ids = Object.keys(this.store.value.workflow ?? {});
        if (!ids.length || !this.hostDataDir)
            return [];
        const missing = [];
        for (const id of ids) {
            if ((await this.#workflowDiskState(id)) === 'missing')
                missing.push(id);
        }
        if (!missing.length)
            return [];
        const pruned = [];
        await this.store.mutate(async (state) => {
            state.workflow ??= {};
            state.workflowRevisions ??= {};
            for (const id of missing) {
                if (!Object.hasOwn(state.workflow, id))
                    continue;
                if ((await this.#workflowDiskState(id)) !== 'missing')
                    continue;
                deleteOwnEntry(state.workflow, id);
                deleteOwnEntry(state.workflowRevisions, id);
                this.#bumpEntryVersion('workflow', id);
                pruned.push(id);
            }
            if (pruned.length)
                state.revision = (state.revision ?? 0) + 1;
        });
        return pruned;
    }
    #bumpEntryVersion(source, id) {
        const key = `${source}\0${id}`;
        const next = (this.#entryVersions.get(key) ?? 0) + 1;
        this.#entryVersions.set(key, next);
        return next;
    }
    getEntryVersion(source, id) {
        return this.#entryVersions.get(`${source}\0${id}`) ?? 0;
    }
    async #notifyChanged() {
        try {
            await this.onChanged?.();
        }
        catch { }
    }
    getAllowedBotIds(source, id) {
        if (!SKILL_SOURCES.has(source))
            return null;
        const list = getOwnEntry(this.store.value[source], id);
        return Array.isArray(list) ? [...list] : null;
    }
    isAllowedForBot(source, id, agentId) {
        const allowed = this.getAllowedBotIds(source, id);
        if (allowed === null)
            return true;
        return typeof agentId === 'string' && agentId.length > 0 && allowed.includes(agentId);
    }
    async setAccess(source, id, allowedBotIds, { notify = true, unretireRevision, capRevisions, capAllowedBotIds } = {}) {
        check(SKILL_SOURCES.has(source), 400, 'Invalid skill source');
        const normalized = validateSkillBotIds(allowedBotIds);
        await this.store.mutate(state => {
            state[source] ??= {};
            state.workflowRevisions ??= {};
            state.retiredManaged ??= {};
            state.managedVersionCaps ??= {};
            state.revision = (state.revision ?? 0) + 1;
            if (normalized === null) {
                deleteOwnEntry(state[source], id);
                if (source === 'workflow')
                    deleteOwnEntry(state.workflowRevisions, id);
            }
            else {
                setOwnEntry(state[source], id, normalized);
                if (source === 'workflow')
                    setOwnEntry(state.workflowRevisions, id, state.revision);
            }
            if (source === 'managed') {
                if (Array.isArray(capRevisions) && Array.isArray(capAllowedBotIds)) {
                    applyManagedVersionCaps(state.managedVersionCaps, id, capRevisions, capAllowedBotIds);
                }
                if (unretireRevision) {
                    removeRetiredRevision(state.retiredManaged, id, unretireRevision);
                    removeManagedVersionCap(state.managedVersionCaps, id, unretireRevision);
                }
            }
            this.#bumpEntryVersion(source, id);
        });
        if (notify)
            await this.#notifyChanged();
        return normalized;
    }
    /** Restore a previous policy only if no newer write modified this entry in the meantime. */
    async rollbackAccess(source, id, expectedVersion, previousAllowedBotIds, previousManagedExtras = null) {
        if (!SKILL_SOURCES.has(source))
            return false;
        const normalized = validateSkillBotIds(previousAllowedBotIds);
        let restored = false;
        await this.store.mutate(state => {
            if (this.getEntryVersion(source, id) !== expectedVersion)
                return;
            state[source] ??= {};
            state.workflowRevisions ??= {};
            state.retiredManaged ??= {};
            state.managedVersionCaps ??= {};
            state.revision = (state.revision ?? 0) + 1;
            if (normalized === null) {
                deleteOwnEntry(state[source], id);
                if (source === 'workflow')
                    deleteOwnEntry(state.workflowRevisions, id);
            }
            else {
                setOwnEntry(state[source], id, normalized);
                if (source === 'workflow')
                    setOwnEntry(state.workflowRevisions, id, state.revision);
            }
            if (source === 'managed' && previousManagedExtras) {
                if (previousManagedExtras.retired === undefined)
                    deleteOwnEntry(state.retiredManaged, id);
                else
                    setOwnEntry(state.retiredManaged, id, structuredClone(previousManagedExtras.retired));
                if (previousManagedExtras.caps === undefined)
                    deleteOwnEntry(state.managedVersionCaps, id);
                else
                    setOwnEntry(state.managedVersionCaps, id, structuredClone(previousManagedExtras.caps));
            }
            this.#bumpEntryVersion(source, id);
            restored = true;
        });
        return restored;
    }
    /** Keep deleted restricted Host skills denied so stale cache/pinned turn indices cannot widen to allow-all. */
    async retireManagedSkill(id, versionPrefixes = [], { notify = true } = {}) {
        const outcome = await this.store.mutate(state => {
            state.managed ??= {};
            state.retiredManaged ??= {};
            state.managedVersionCaps ??= {};
            const current = getOwnEntry(state.managed, id);
            if (!Array.isArray(current))
                return { changed: false, entryVersion: null, previousAllowedBotIds: null, previousExtras: null };
            const previousExtras = {
                retired: structuredClone(getOwnEntry(state.retiredManaged, id)),
                caps: structuredClone(getOwnEntry(state.managedVersionCaps, id)),
            };
            setOwnEntry(state.managed, id, []);
            const existingRetired = getOwnEntry(state.retiredManaged, id);
            const retired = new Set(Array.isArray(existingRetired) ? existingRetired : []);
            for (const prefix of versionPrefixes) {
                const normalizedPrefix = normalizeRevisionPrefix(prefix);
                if (normalizedPrefix)
                    retired.add(normalizedPrefix);
            }
            if (retired.size > 0)
                setOwnEntry(state.retiredManaged, id, [...retired]);
            // Only drop caps for revisions now covered by retiredManaged; keep older historical caps intact.
            for (const prefix of retired)
                removeManagedVersionCap(state.managedVersionCaps, id, prefix);
            state.revision = (state.revision ?? 0) + 1;
            const entryVersion = this.#bumpEntryVersion('managed', id);
            return { changed: true, entryVersion, previousAllowedBotIds: [...current], previousExtras };
        });
        if (outcome.changed && notify)
            await this.#notifyChanged();
        return outcome;
    }
    async unretireManagedRevision(id, revision) {
        let changed = false;
        await this.store.mutate(state => {
            state.retiredManaged ??= {};
            state.managedVersionCaps ??= {};
            const unretired = removeRetiredRevision(state.retiredManaged, id, revision);
            const uncapped = removeManagedVersionCap(state.managedVersionCaps, id, revision);
            if (!unretired && !uncapped)
                return;
            state.revision = (state.revision ?? 0) + 1;
            changed = true;
        });
        return changed;
    }
    async removeAccess(source, id, { notify = true, maxRevision, onlyIfMissing = false } = {}) {
        if (!SKILL_SOURCES.has(source))
            return false;
        const hasRevisionBound = typeof maxRevision === "number" && Number.isInteger(maxRevision) && maxRevision >= 0;
        if (source === 'workflow') {
            check(hasRevisionBound || onlyIfMissing === true, 400, 'Invalid revision');
        }
        let removed = false;
        await this.store.mutate(async (state) => {
            const map = state[source];
            if (!map || !Object.hasOwn(map, id))
                return;
            if (source === 'workflow') {
                if (onlyIfMissing === true) {
                    if ((await this.#workflowDiskState(id)) !== 'missing')
                        return;
                }
                else {
                    const entryRevision = getOwnEntry(state.workflowRevisions, id) ?? 0;
                    if (maxRevision === undefined || entryRevision > maxRevision)
                        return;
                }
            }
            deleteOwnEntry(map, id);
            if (source === 'workflow')
                deleteOwnEntry(state.workflowRevisions, id);
            state.revision = (state.revision ?? 0) + 1;
            this.#bumpEntryVersion(source, id);
            removed = true;
        });
        if (removed && notify)
            await this.#notifyChanged();
        return removed;
    }
    async listWorkflowSkills() {
        if (!this.hostDataDir)
            return [];
        const workflowsDir = join(this.hostDataDir, 'workflows');
        let rootStat;
        try {
            rootStat = await lstat(workflowsDir);
        }
        catch (error) {
            if (isMissing(error))
                return [];
            throw error;
        }
        if (!rootStat.isDirectory() || rootStat.isSymbolicLink())
            return [];
        const entries = await readdir(workflowsDir, { withFileTypes: true });
        const items = [];
        for (const entry of entries) {
            if (!entry.isDirectory() || entry.isSymbolicLink())
                continue;
            if (entry.name.startsWith('.') || entry.name.length > 128)
                continue;
            const skill = await readWorkflowSkillDir(workflowsDir, entry.name);
            if (skill)
                items.push({ ...skill, allowedBotIds: this.getAllowedBotIds('workflow', skill.id) });
        }
        items.sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
        return items;
    }
    async getWorkflowSkill(id) {
        validateWorkflowSkillId(id);
        check(this.hostDataDir, 404, 'Skill not found');
        const workflowsDir = join(this.hostDataDir, 'workflows');
        let rootStat;
        try {
            rootStat = await lstat(workflowsDir);
        }
        catch (error) {
            if (isMissing(error))
                check(false, 404, 'Skill not found');
            throw error;
        }
        check(rootStat.isDirectory() && !rootStat.isSymbolicLink(), 404, 'Skill not found');
        const skill = await readWorkflowSkillDir(workflowsDir, id);
        check(skill, 404, 'Skill not found');
        return { ...skill, allowedBotIds: this.getAllowedBotIds('workflow', skill.id) };
    }
    async setWorkflowAccess(id, input) {
        check(input && typeof input === 'object' && !Array.isArray(input), 400, 'Invalid skill access payload');
        check(Object.hasOwn(input, 'allowedBotIds') && Object.keys(input).length === 1, 400, '请单独更新 allowedBotIds');
        const skill = await this.getWorkflowSkill(id);
        const allowedBotIds = await this.setAccess('workflow', skill.id, input.allowedBotIds);
        return { ...skill, allowedBotIds };
    }
    async listForBot(agentId, managedSkills = []) {
        validateBotId(agentId);
        const workflows = await this.listWorkflowSkills();
        const managed = managedSkills
            .filter(skill => skill.source === 'host' && skill.enabled)
            .map(skill => ({
            id: skill.id,
            name: skill.name,
            description: skill.description,
            ...(skill.localizedName ? { localizedName: skill.localizedName } : {}),
            ...(skill.localizedDescription ? { localizedDescription: skill.localizedDescription } : {}),
            source: 'managed',
            allowedBotIds: this.getAllowedBotIds('managed', skill.id),
        }));
        return [...workflows, ...managed].map(skill => ({
            ...skill,
            enabled: skill.allowedBotIds === null || skill.allowedBotIds.includes(agentId),
        }));
    }
    async setEnabledForBot({ source = 'workflow', id, agentId, enabled, botIds, managedSkills }) {
        validateBotId(agentId);
        check(typeof enabled === 'boolean', 400, 'Invalid enabled state');
        check(SKILL_SOURCES.has(source), 400, 'Invalid skill source');
        let managedCurrent = null;
        if (source === 'workflow') {
            await this.getWorkflowSkill(id);
        }
        else {
            const target = (managedSkills ?? []).find(item => item.id === id);
            check(target, 404, 'Skill not found');
            check(target.source === 'host', 409, 'Manage bundled skills through their plugin');
            managedCurrent = target.current ?? null;
        }
        const allowedBotIds = await this.store.mutate(state => {
            state[source] ??= {};
            state.workflowRevisions ??= {};
            state.managedVersionCaps ??= {};
            const existingEntry = getOwnEntry(state[source], id);
            const current = Array.isArray(existingEntry) ? existingEntry : null;
            let next;
            if (enabled) {
                next = current === null ? null : (current.includes(agentId) ? [...current] : [...current, agentId]);
            }
            else if (current === null) {
                check(Array.isArray(botIds), 503, 'Host 未连接，暂时无法读取 Bot 列表。');
                next = [...new Set(botIds.filter(botId => typeof botId === 'string' && BOT_ID.test(botId) && botId !== agentId))];
            }
            else {
                next = current.filter(botId => botId !== agentId);
            }
            const allowedBotIds = validateSkillBotIds(next);
            state.revision = (state.revision ?? 0) + 1;
            if (allowedBotIds === null) {
                deleteOwnEntry(state[source], id);
                if (source === 'workflow')
                    deleteOwnEntry(state.workflowRevisions, id);
            }
            else {
                setOwnEntry(state[source], id, allowedBotIds);
                if (source === 'workflow')
                    setOwnEntry(state.workflowRevisions, id, state.revision);
            }
            if (source === 'managed' && enabled && managedCurrent) {
                removeManagedVersionCap(state.managedVersionCaps, id, managedCurrent);
            }
            this.#bumpEntryVersion(source, id);
            return allowedBotIds;
        });
        await this.#notifyChanged();
        return { agentId, id, source, enabled, allowedBotIds };
    }
}
