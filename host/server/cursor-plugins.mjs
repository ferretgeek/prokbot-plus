import { randomUUID } from 'node:crypto';
import { constants as fsConstants, readFileSync } from 'node:fs';
import { chmod, lstat, mkdir, open, readdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join, posix, resolve } from 'node:path';
import { parseDocument } from 'yaml';
import { JsonStore, readJson } from './storage.mjs';
import { check } from './security.mjs';
import { cursorPluginNumericId } from './connectors-store.mjs';
import { isRecord, digest, packagePath, validateFiles, textField } from './package-files.mjs';
function errorCode(error) {
    return isRecord(error) && typeof error.code === 'string' ? error.code : '';
}
export const CURSOR_PLUGIN_MAX_FILES = 4096;
export const CURSOR_PLUGIN_MAX_BYTES = 32 * 1024 * 1024;
export const CURSOR_PLUGIN_MAX_COUNT = 100;
export const CURSOR_PLUGIN_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;
export const PERMISSION_MODE_DEFAULT = 1;
export const PERMISSION_MODE_READONLY = 2;
export const DEFAULT_RETENTION_MS = 30 * 60 * 1000;
const MANIFEST_PATH = '.cursor-plugin/plugin.json';
const IGNORED_DIR_ENTRIES = new Set(['.git', 'node_modules', '.DS_Store']);
const IGNORED_DOC_FILENAMES = new Set([
    'readme.md',
    'changelog.md',
    'license.md',
    'contributing.md',
    'security.md',
    'notice.md',
    'agents.md',
    'claude.md',
]);
const SKILL_MAX_NAME_LENGTH = 80;
const SKILL_MAX_DESCRIPTION_LENGTH = 1536;
const AGENT_MAX_DESCRIPTION_LENGTH = 2000;
const AGENT_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const RECLAIM_TOKEN_PATTERN = /^[A-Za-z0-9._-]{1,128}$/;
export function cursorPluginId(value) {
    check(typeof value === 'string' && CURSOR_PLUGIN_ID_PATTERN.test(value), 400, 'Invalid plugin ID');
    return value;
}
/**
 * Matches the official Harness normalizeSubagentTypeName rule so collision checks,
 * deduplication, and runtime dispatch always agree on subagent identity.
 */
export function normalizeSubagentKey(name) {
    const normalized = String(name ?? '')
        .trim()
        .toLowerCase()
        .replace(/[-_]/g, '')
        .replace(/(?<=.)(subagenttype|subagent|agent|mode|type)$/, '');
    return normalized === 'mediareview' ? 'videoreview' : normalized;
}
export const RESERVED_SUBAGENT_NAMES = new Set([
    'generalPurpose',
    'executor',
    'computerUse',
    'browserUse',
    'explore',
    'shell',
    'bash',
    'debug',
    'watchVideo',
    'videoReview',
    'mediaReview',
    'cursor-guide',
    'vmSetupHelper',
    'pastConversationExplorer',
    'cursorBlameLearning',
    'ciInvestigator',
    'bugbot',
    'securityReview',
    'fsd',
    'bestOfNRunner',
    'coordinator-agent',
    'worker-agent',
].map(normalizeSubagentKey));
export function slugifySafeId(value, fallback = 'item') {
    const slug = String(value ?? '')
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '');
    return slug || fallback;
}
/**
 * Resolve the Host-only directory for plugin accounting, locks, manifests, and session state.
 * Stays outside host-data/plugin-skills/ (watched by FileSkillStore) and host-data/plugins/ (mounted to Box).
 */
export function resolveCursorPluginStateDir({ dataDir, hostDataDir, stateDir, env = process.env } = {}) {
    if (stateDir)
        return resolve(stateDir);
    if (dataDir)
        return join(resolve(dataDir), 'cursor-plugins-state');
    if (env?.GROKBOT_DATA_DIR)
        return join(resolve(env.GROKBOT_DATA_DIR), 'cursor-plugins-state');
    if (hostDataDir)
        return join(resolve(hostDataDir), 'cursor-plugins-state');
    return join(resolve(env?.GROKBOT_STATE_DIR ?? '/research/state'), 'cursor-plugins-state');
}
function clampLine(value, maximum) {
    const normalized = String(value ?? '').replace(/\s+/g, ' ').trim();
    return normalized.length <= maximum ? normalized : normalized.slice(0, maximum).trimEnd();
}
/**
 * Parse YAML frontmatter with the server's YAML parser; fail closed on unterminated,
 * ambiguous, or invalid YAML. Only ASCII LF/CRLF `---` delimiters are accepted (never
 * Unicode line separators) and inner lines starting with `---` are rejected so admin
 * validation and upstream FileSkillStore (gray-matter) always agree on exact boundaries.
 */
export function parseFrontmatter(raw, label = 'markdown') {
    const source = String(raw ?? '').replace(/^\uFEFF/, '');
    if (!source.startsWith('---')) {
        return { hasFrontmatter: false, data: {}, body: source.trim() };
    }
    const lines = source.split('\n');
    const firstLine = lines[0].endsWith('\r') ? lines[0].slice(0, -1) : lines[0];
    check(/^---[ \t]*$/.test(firstLine), 400, `Unterminated YAML frontmatter in ${label}`);
    let closingIndex = -1;
    for (let index = 1; index < lines.length; index++) {
        const line = lines[index].endsWith('\r') ? lines[index].slice(0, -1) : lines[index];
        if (/^---[ \t]*$/.test(line)) {
            closingIndex = index;
            break;
        }
        check(!line.startsWith('---'), 400, `Ambiguous frontmatter delimiter line in ${label}`);
    }
    check(closingIndex !== -1, 400, `Unterminated YAML frontmatter in ${label}`);
    const yamlText = lines.slice(1, closingIndex).join('\n');
    const bodyText = lines.slice(closingIndex + 1).join('\n').trim();
    const document = parseDocument(yamlText);
    check(document.errors.length === 0, 400, `Invalid YAML frontmatter in ${label}`);
    const parsed = document.toJS();
    check(parsed === null || parsed === undefined || isRecord(parsed), 400, `Invalid frontmatter object in ${label}`);
    return { hasFrontmatter: true, data: parsed ?? {}, body: bodyText };
}
function normalizeDeclaredPath(raw, label) {
    check(typeof raw === 'string' && raw.trim() && !raw.includes('\0'), 400, `Invalid ${label} path`);
    let value = raw.trim().replaceAll('\\', '/');
    check(!value.startsWith('/') && !value.includes(':'), 400, `Invalid ${label} path`);
    while (value.startsWith('./'))
        value = value.slice(2);
    value = value.replace(/\/+$/, '');
    if (!value || value === '.')
        return '.';
    return packagePath(value);
}
function resolveDeclaredPaths(raw, defaultDir, allPaths, label) {
    if (raw === undefined || raw === null) {
        return allPaths.some(path => path.startsWith(`${defaultDir}/`)) ? [defaultDir] : [];
    }
    const list = typeof raw === 'string' ? [raw] : Array.isArray(raw) ? raw : null;
    check(list && list.length <= 64, 400, `Invalid ${label} declaration in plugin.json`);
    return [...new Set(list.map(entry => normalizeDeclaredPath(entry, label)))];
}
function matchesScope(filePath, scope) {
    return scope === '.' || filePath === scope || filePath.startsWith(`${scope}/`);
}
function parsePermissionMode(data, filePath) {
    const rawMode = data.permissionMode ?? data.permissionmode ?? data.permission_mode;
    let mode;
    if (rawMode !== undefined && rawMode !== null) {
        check(typeof rawMode === 'string', 400, `Invalid permissionMode in ${filePath}`);
        mode = rawMode.trim().toLowerCase();
        check(mode === 'default' || mode === 'readonly', 400, `Unsupported permissionMode "${rawMode}" in ${filePath}`);
    }
    if (data.readonly !== undefined && data.readonly !== null) {
        check(typeof data.readonly === 'boolean', 400, `Invalid readonly flag in ${filePath}`);
    }
    check(!(mode === 'readonly' && data.readonly === false), 400, `Conflicting readonly and permissionMode in ${filePath}`);
    check(!(mode === 'default' && data.readonly === true), 400, `Conflicting readonly and permissionMode in ${filePath}`);
    const readonly = mode === 'readonly' || data.readonly === true;
    return { readonly, permissionMode: readonly ? PERMISSION_MODE_READONLY : PERMISSION_MODE_DEFAULT };
}
function parseOptionalBoolean(value, label) {
    if (value === undefined || value === null)
        return false;
    check(typeof value === 'boolean', 400, `Invalid boolean ${label}`);
    return value;
}
function parseAgentTools(raw, filePath) {
    let list = [];
    if (raw === undefined || raw === null)
        return [];
    if (typeof raw === 'string')
        list = raw.split(',').map(item => item.trim()).filter(Boolean);
    else if (Array.isArray(raw)) {
        check(raw.every(item => typeof item === 'string'), 400, `Invalid tools list in ${filePath}`);
        list = raw.map(item => item.trim()).filter(Boolean);
    }
    else {
        check(false, 400, `Invalid tools field in ${filePath}`);
    }
    check(list.length <= 100, 400, `Too many declared subagent tools in ${filePath}`);
    return [...new Set(list)];
}
/** Validate a .cursor-plugin file set and extract manifest, skills, and subagent definitions. */
export function validateCursorPluginPackage(input) {
    check(isRecord(input), 400, 'Invalid Cursor plugin package');
    const files = validateFiles(input.files, { maxBytes: CURSOR_PLUGIN_MAX_BYTES, maxFiles: CURSOR_PLUGIN_MAX_FILES });
    const byPath = new Map(files.map(file => [file.path, file]));
    const manifestFile = byPath.get(MANIFEST_PATH);
    check(manifestFile && manifestFile.encoding === 'utf8', 400, `Missing ${MANIFEST_PATH}`);
    let manifest;
    try {
        manifest = JSON.parse(manifestFile.content);
    }
    catch {
        check(false, 400, `Invalid JSON in ${MANIFEST_PATH}`);
    }
    check(isRecord(manifest), 400, `Invalid ${MANIFEST_PATH}`);
    const rawName = textField(manifest.name, 100, 'plugin name');
    const id = cursorPluginId(input.id ?? slugifySafeId(rawName, ''));
    const displayName = textField(manifest.displayName ?? rawName, 100, 'plugin displayName');
    const version = manifest.version === undefined ? '0.0.0' : textField(String(manifest.version), 80, 'plugin version');
    check(!/[\r\n\0]/.test(version), 400, 'Invalid plugin version');
    const description = typeof manifest.description === 'string' ? clampLine(manifest.description, 2000) : '';
    const allPaths = files.map(file => file.path);
    const skillScopes = resolveDeclaredPaths(manifest.skills, 'skills', allPaths, 'skills');
    const agentScopes = resolveDeclaredPaths(manifest.agents, 'agents', allPaths, 'agents');
    const explicitAgentPaths = new Set(agentScopes.filter(scope => scope !== '.' && byPath.has(scope)));
    const nonRootSkillScopes = skillScopes.filter(scope => scope !== '.');
    const pluginSlug = slugifySafeId(id, 'plugin');
    const usedSkillIds = new Set();
    const skills = [];
    for (const file of files) {
        if (file.encoding !== 'utf8' || posix.basename(file.path) !== 'SKILL.md')
            continue;
        if (!skillScopes.some(scope => matchesScope(file.path, scope)))
            continue;
        const parsed = parseFrontmatter(file.content, file.path);
        if (!parsed.body)
            continue;
        const parentName = posix.basename(posix.dirname(file.path));
        const fallbackName = parentName && parentName !== '.' ? parentName : id;
        const name = clampLine(typeof parsed.data.name === 'string' && parsed.data.name.trim() ? parsed.data.name : fallbackName, SKILL_MAX_NAME_LENGTH);
        if (!name)
            continue;
        const skillDescription = clampLine(typeof parsed.data.description === 'string' ? parsed.data.description : '', SKILL_MAX_DESCRIPTION_LENGTH);
        const disableModelInvocation = parseOptionalBoolean(parsed.data['disable-model-invocation'], `disable-model-invocation in ${file.path}`);
        const skillSlug = slugifySafeId(name, 'skill');
        let skillId = `plugin-${pluginSlug}-${skillSlug}`;
        for (let suffix = 2; usedSkillIds.has(skillId); suffix++)
            skillId = `plugin-${pluginSlug}-${skillSlug}-${suffix}`;
        usedSkillIds.add(skillId);
        skills.push({
            id: skillId,
            name,
            description: skillDescription,
            relativePath: file.path,
            disableModelInvocation,
        });
    }
    const seenAgentKeys = new Set();
    const agents = [];
    for (const file of files) {
        if (file.encoding !== 'utf8' || posix.extname(file.path).toLowerCase() !== '.md')
            continue;
        if (posix.basename(file.path) === 'SKILL.md' || file.path.startsWith('.cursor-plugin/'))
            continue;
        if (!agentScopes.some(scope => matchesScope(file.path, scope)))
            continue;
        const isExplicitFile = explicitAgentPaths.has(file.path);
        if (!isExplicitFile) {
            if (IGNORED_DOC_FILENAMES.has(posix.basename(file.path).toLowerCase()))
                continue;
            if (nonRootSkillScopes.some(scope => matchesScope(file.path, scope)))
                continue;
        }
        const parsed = parseFrontmatter(file.content, file.path);
        if (!parsed.body)
            continue;
        const hasAgentMetadata = parsed.hasFrontmatter && ((typeof parsed.data.name === 'string' && parsed.data.name.trim().length > 0)
            || (typeof parsed.data.description === 'string' && parsed.data.description.trim().length > 0));
        if (!isExplicitFile && !hasAgentMetadata)
            continue;
        const stem = posix.basename(file.path, posix.extname(file.path)).replace(/[\s_]+/g, '-');
        const name = typeof parsed.data.name === 'string' && parsed.data.name.trim() ? parsed.data.name.trim() : stem;
        check(AGENT_NAME_PATTERN.test(name), 400, `Invalid plugin subagent name: ${name}`);
        const key = normalizeSubagentKey(name);
        check(key && !RESERVED_SUBAGENT_NAMES.has(key), 400, `Plugin subagent name conflicts with built-in subagent: ${name}`);
        check(!seenAgentKeys.has(key), 400, `Duplicate plugin subagent name: ${name}`);
        seenAgentKeys.add(key);
        const agentDescription = clampLine(typeof parsed.data.description === 'string' && parsed.data.description.trim()
            ? parsed.data.description
            : `Plugin subagent ${name} from ${displayName}`, AGENT_MAX_DESCRIPTION_LENGTH);
        const { readonly, permissionMode } = parsePermissionMode(parsed.data, file.path);
        const bgRaw = parsed.data.is_background !== undefined ? parsed.data.is_background : parsed.data.isBackground;
        const isBackground = parseOptionalBoolean(bgRaw, `is_background in ${file.path}`);
        const declaredModel = typeof parsed.data.model === 'string' && parsed.data.model.trim() ? parsed.data.model.trim() : 'inherit';
        const tools = parseAgentTools(parsed.data.tools, file.path);
        agents.push({
            name,
            description: agentDescription,
            relativePath: file.path,
            declaredModel,
            isBackground,
            readonly,
            permissionMode,
            tools,
            prompt: parsed.body,
        });
    }
    check(skills.length > 0 || agents.length > 0, 400, 'Cursor plugin must provide at least one skill or subagent');
    const revision = digest(JSON.stringify({ id, files: files.map(({ path, sha256 }) => [path, sha256]) }));
    return {
        id,
        name: rawName,
        displayName,
        version,
        description,
        revision,
        skillScopes,
        agentScopes,
        skills,
        agents,
        files,
    };
}
function isUtf8Text(buffer) {
    if (buffer.includes(0))
        return false;
    const decoded = buffer.toString('utf8');
    return Buffer.from(decoded, 'utf8').equals(buffer);
}
/** Read a local .cursor-plugin directory safely without following symlinks or escaping root. */
export async function readCursorPluginDirectory(directory, { id } = {}) {
    const resolvedRoot = resolve(directory);
    const rootStat = await lstat(resolvedRoot);
    check(!rootStat.isSymbolicLink() && rootStat.isDirectory(), 400, 'Cursor plugin source must be a regular directory');
    const realRoot = await realpath(resolvedRoot);
    const files = [];
    let totalBytes = 0;
    async function walk(currentDir, relativePrefix) {
        const entries = (await readdir(currentDir, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name));
        for (const entry of entries) {
            if (IGNORED_DIR_ENTRIES.has(entry.name))
                continue;
            const fullPath = join(currentDir, entry.name);
            const relPath = relativePrefix ? `${relativePrefix}/${entry.name}` : entry.name;
            const info = await lstat(fullPath);
            check(!info.isSymbolicLink(), 400, `Cursor plugin must not contain symbolic links: ${relPath}`);
            if (info.isDirectory()) {
                await walk(fullPath, relPath);
                continue;
            }
            check(info.isFile(), 400, `Unsupported file entry in Cursor plugin: ${relPath}`);
            check(files.length < CURSOR_PLUGIN_MAX_FILES, 400, 'Cursor plugin exceeds maximum file count');
            totalBytes += info.size;
            check(totalBytes <= CURSOR_PLUGIN_MAX_BYTES, 413, 'Cursor plugin exceeds size limit');
            const handle = await open(fullPath, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
            let bytes;
            try {
                const fdInfo = await handle.stat();
                check(fdInfo.isFile() && fdInfo.size <= CURSOR_PLUGIN_MAX_BYTES, 400, `Invalid file in Cursor plugin: ${relPath}`);
                bytes = await handle.readFile();
            }
            finally {
                await handle.close();
            }
            const realFile = await realpath(fullPath);
            check(realFile === join(realRoot, ...relPath.split('/')), 400, `Cursor plugin file escaped root: ${relPath}`);
            const encoding = isUtf8Text(bytes) ? 'utf8' : 'base64';
            files.push({ path: packagePath(relPath), encoding, content: bytes.toString(encoding) });
        }
    }
    await walk(realRoot, '');
    return validateCursorPluginPackage({ ...(id ? { id } : {}), files });
}
async function assertNoSymlinkPath(targetPath, rootDir) {
    const resolvedRoot = resolve(rootDir);
    const resolvedTarget = resolve(targetPath);
    check(resolvedTarget === resolvedRoot || resolvedTarget.startsWith(`${resolvedRoot}/`), 400, 'Materialized plugin path escaped root');
    let cursor = resolvedRoot;
    const rel = resolvedTarget === resolvedRoot ? [] : resolvedTarget.slice(resolvedRoot.length + 1).split('/');
    for (const segment of ['', ...rel]) {
        cursor = segment ? join(cursor, segment) : resolvedRoot;
        const info = await lstat(cursor).catch(error => errorCode(error) === 'ENOENT' ? null : Promise.reject(error));
        if (info?.isSymbolicLink())
            throw new Error(`Refusing symlink in materialized plugin path: ${cursor}`);
    }
}
async function writeAtomicFile(destination, content, mode) {
    const temporary = `${destination}.${process.pid}.${randomUUID()}.tmp`;
    await writeFile(temporary, content, { mode });
    await chmod(temporary, mode);
    await rename(temporary, destination);
}
async function writeJsonIfChanged(destination, payload, comparable, mode) {
    const previous = await readJson(destination, null);
    const nextBody = `${JSON.stringify(payload, null, 2)}\n`;
    if (previous && JSON.stringify(comparable(previous)) === JSON.stringify(comparable(payload)))
        return false;
    await writeAtomicFile(destination, nextBody, mode);
    return true;
}
function readBootId() {
    try {
        return readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim() || null;
    }
    catch {
        return null;
    }
}
function readProcessStartTime(pid) {
    if (!Number.isInteger(pid) || pid <= 0)
        return null;
    try {
        const raw = readFileSync(`/proc/${pid}/stat`, 'utf8');
        const closeParen = raw.lastIndexOf(')');
        if (closeParen === -1)
            return null;
        const fields = raw.slice(closeParen + 2).trim().split(/\s+/);
        return fields[19] || null;
    }
    catch {
        return null;
    }
}
export const PROCESS_INSTANCE_ID = randomUUID();
const CURRENT_BOOT_ID = readBootId();
const CURRENT_PROC_START = readProcessStartTime(process.pid);
export function currentProcessIdentity() {
    return {
        pid: process.pid,
        processInstanceId: PROCESS_INSTANCE_ID,
        ...(CURRENT_BOOT_ID ? { bootId: CURRENT_BOOT_ID } : {}),
        ...(CURRENT_PROC_START ? { procStart: CURRENT_PROC_START } : {}),
    };
}
export function isProcessAlive(pid) {
    if (!Number.isInteger(pid) || pid <= 0)
        return false;
    try {
        process.kill(pid, 0);
        return true;
    }
    catch (error) {
        return errorCode(error) === 'EPERM';
    }
}
/**
 * True when a recorded process identity (lock owner or lease holder) can no longer be alive.
 * Distinguishes container restarts under `init: true` (same PID, new instance/start time)
 * and OS reboots (different boot_id) from a live contender.
 */
export function isProcessIdentityStale(identity) {
    if (!isRecord(identity))
        return false;
    const pid = Number(identity.pid);
    if (!Number.isInteger(pid) || pid <= 0)
        return true;
    if (identity.bootId && CURRENT_BOOT_ID && identity.bootId !== CURRENT_BOOT_ID)
        return true;
    if (pid === process.pid) {
        if (identity.processInstanceId && identity.processInstanceId === PROCESS_INSTANCE_ID)
            return false;
        return true;
    }
    if (!isProcessAlive(pid))
        return true;
    if (identity.procStart) {
        const liveStart = readProcessStartTime(pid);
        if (liveStart && liveStart !== identity.procStart)
            return true;
    }
    return false;
}
const LEASE_LOCK_ORPHAN_MS = 5_000;
const LEASE_LOCK_TIMEOUT_MS = 5_000;
async function atomicRemoveDir(dirPath, parentDir, prefix) {
    const trash = join(parentDir, `${prefix}.${process.pid}.${randomUUID()}`);
    try {
        await rename(dirPath, trash);
    }
    catch (error) {
        if (errorCode(error) === 'ENOENT')
            return;
        throw error;
    }
    await rm(trash, { recursive: true, force: true }).catch(() => { });
}
async function readLockOwner(filePath) {
    let raw;
    try {
        raw = await readFile(filePath, 'utf8');
    }
    catch (error) {
        if (['ENOENT', 'ENOTDIR', 'EISDIR'].includes(errorCode(error)))
            return null;
        throw error;
    }
    try {
        const parsed = JSON.parse(raw);
        return isRecord(parsed) ? parsed : null;
    }
    catch {
        return null;
    }
}
async function writeLockOwnerFile(filePath, payload) {
    const handle = await open(filePath, 'w', 0o600);
    try {
        await handle.writeFile(JSON.stringify(payload), 'utf8');
        await handle.sync().catch(() => { });
    }
    finally {
        await handle.close();
    }
}
/**
 * Cross-process synchronization boundary shared between Host lease acquisition/release
 * and admin materializer pruning of retired plugin revision directories.
 * Acquires via atomic claim-dir rename (so fsynced owner.json exists inside .leases.lock),
 * identifies stale holders by process instance / boot_id / proc start time (not PID alone),
 * treats empty/truncated owner.json like a missing owner via the age-checked orphan path,
 * and uses owner-tracked reclaim markers so a live stalled reclaimer is never broken and
 * concurrent contenders cannot clobber a freshly acquired live lock.
 */
export async function withCursorPluginLeaseLock(stateDir, callback, { timeoutMs = LEASE_LOCK_TIMEOUT_MS, orphanMs = LEASE_LOCK_ORPHAN_MS } = {}) {
    const resolvedState = resolve(stateDir);
    const lockDir = join(resolvedState, '.leases.lock');
    const ownerPath = join(lockDir, 'owner.json');
    const token = randomUUID();
    await mkdir(resolvedState, { recursive: true, mode: 0o700 });
    const claimDir = join(resolvedState, `.leases.claim.${process.pid}.${token}`);
    await mkdir(claimDir, { mode: 0o700 });
    const ownerPayload = { ...currentProcessIdentity(), token, acquiredAt: Date.now() };
    await writeLockOwnerFile(join(claimDir, 'owner.json'), ownerPayload);
    const deadline = Date.now() + timeoutMs;
    let acquired = false;
    let delayMs = 5;
    try {
        while (!acquired) {
            try {
                await rename(claimDir, lockDir);
                acquired = true;
            }
            catch (error) {
                if (!['EEXIST', 'ENOTEMPTY', 'EPERM', 'EACCES'].includes(errorCode(error)))
                    throw error;
                const owner = await readLockOwner(ownerPath);
                const lockInfo = await lstat(lockDir).catch(() => null);
                const staleOwner = owner !== null && isProcessIdentityStale(owner);
                const orphanedWithoutOwner = Boolean(!owner && lockInfo && (Date.now() - lockInfo.mtimeMs > orphanMs));
                if (staleOwner || orphanedWithoutOwner) {
                    const rawKey = staleOwner && typeof owner.token === 'string' && RECLAIM_TOKEN_PATTERN.test(owner.token)
                        ? owner.token
                        : 'orphan';
                    const reclaimDir = join(resolvedState, `.leases.reclaim.${rawKey}`);
                    const reclaimOwnerPath = join(reclaimDir, 'owner.json');
                    const reclaimToken = randomUUID();
                    const reclaimClaimDir = join(resolvedState, `.leases.reclaim-claim.${process.pid}.${reclaimToken}`);
                    let wonReclaim = false;
                    try {
                        await mkdir(reclaimClaimDir, { mode: 0o700 });
                        await writeLockOwnerFile(join(reclaimClaimDir, 'owner.json'), {
                            ...currentProcessIdentity(),
                            token: reclaimToken,
                            targetToken: staleOwner ? owner.token : null,
                            acquiredAt: Date.now(),
                        });
                        await rename(reclaimClaimDir, reclaimDir);
                        wonReclaim = true;
                    }
                    catch (reclaimError) {
                        await rm(reclaimClaimDir, { recursive: true, force: true }).catch(() => { });
                        if (['EEXIST', 'ENOTEMPTY', 'EPERM', 'EACCES'].includes(errorCode(reclaimError))) {
                            const reclaimOwner = await readLockOwner(reclaimOwnerPath);
                            const reclaimInfo = await lstat(reclaimDir).catch(() => null);
                            const staleReclaimer = Boolean(reclaimOwner && isProcessIdentityStale(reclaimOwner));
                            const orphanedReclaimer = Boolean(!reclaimOwner && reclaimInfo && (Date.now() - reclaimInfo.mtimeMs > orphanMs));
                            if (staleReclaimer || orphanedReclaimer) {
                                await atomicRemoveDir(reclaimDir, resolvedState, '.leases.reclaim-trash').catch(() => { });
                            }
                        }
                    }
                    if (wonReclaim) {
                        try {
                            const latestOwner = await readLockOwner(ownerPath);
                            const latestInfo = await lstat(lockDir).catch(() => null);
                            const stillMatchesStale = staleOwner
                                ? Boolean(latestOwner && latestOwner.token === owner.token && isProcessIdentityStale(latestOwner))
                                : Boolean(!latestOwner && latestInfo && (Date.now() - latestInfo.mtimeMs > orphanMs));
                            if (stillMatchesStale) {
                                await atomicRemoveDir(lockDir, resolvedState, '.leases.stale-trash').catch(() => { });
                            }
                        }
                        finally {
                            const currentReclaimOwner = await readLockOwner(reclaimOwnerPath);
                            if (currentReclaimOwner?.token === reclaimToken) {
                                await atomicRemoveDir(reclaimDir, resolvedState, '.leases.reclaim-done-trash').catch(() => { });
                            }
                        }
                        continue;
                    }
                }
                if (Date.now() >= deadline) {
                    throw new Error('Timed out waiting for cursor plugin lease lock');
                }
                await new Promise(resolveDelay => setTimeout(resolveDelay, delayMs));
                delayMs = Math.min(delayMs * 2, 25);
            }
        }
        return await callback();
    }
    finally {
        if (acquired) {
            const currentOwner = await readLockOwner(ownerPath);
            if (currentOwner?.token === token) {
                await atomicRemoveDir(lockDir, resolvedState, '.leases.done-trash').catch(() => { });
            }
        }
        else {
            await rm(claimDir, { recursive: true, force: true }).catch(() => { });
        }
    }
}
export async function readActiveLeasedRevisions(stateDir) {
    const lease = await readJson(join(resolve(stateDir), 'active-leases.json'), null);
    if (!isRecord(lease))
        return new Set();
    const active = new Set();
    if (lease.holders && typeof lease.holders === 'object') {
        for (const [holderKey, entry] of Object.entries(lease.holders)) {
            if (Array.isArray(entry)) {
                const pid = Number(holderKey);
                if (isProcessIdentityStale({ pid }))
                    continue;
                for (const item of entry) {
                    if (typeof item === 'string' && item)
                        active.add(item);
                }
            }
            else if (isRecord(entry) && Array.isArray(entry.revisions)) {
                if (isProcessIdentityStale(entry))
                    continue;
                for (const item of entry.revisions) {
                    if (typeof item === 'string' && item)
                        active.add(item);
                }
            }
        }
        return active;
    }
    if (Array.isArray(lease.revisions) && !isProcessIdentityStale(lease)) {
        for (const item of lease.revisions) {
            if (typeof item === 'string' && item)
                active.add(item);
        }
    }
    return active;
}
function summarizePackage(pkg, { enabled, installed, current, previous, versions, installPath } = {}) {
    return {
        id: pkg.id,
        name: pkg.name,
        displayName: pkg.displayName,
        version: pkg.version,
        description: pkg.description,
        source: 'api',
        enabled: enabled ?? true,
        installed: installed ?? true,
        current: current ?? pkg.revision,
        ...(previous ? { previous } : {}),
        ...(versions ? { versions } : {}),
        ...(installPath ? { installPath } : {}),
        skillCount: pkg.skills.length,
        visibleSkillCount: pkg.skills.filter(skill => !skill.disableModelInvocation).length,
        hiddenSkillCount: pkg.skills.filter(skill => skill.disableModelInvocation).length,
        agentCount: pkg.agents.length,
        skills: pkg.skills.map(({ id, name, description, relativePath, disableModelInvocation }) => ({
            id, name, description, relativePath, disableModelInvocation,
        })),
        agents: pkg.agents.map(({ name, description, relativePath, declaredModel, isBackground, readonly, permissionMode, tools }) => ({
            name, description, relativePath, declaredModel, isBackground, readonly, permissionMode, tools,
        })),
    };
}
function pruneItemVersions(item) {
    const keep = new Set([item.current, item.previous].filter(Boolean));
    item.versions = (item.versions ?? []).filter(entry => keep.has(entry.id));
    if (item.previous && !item.versions.some(entry => entry.id === item.previous)) {
        Reflect.deleteProperty(item, 'previous');
    }
}
/**
 * Materialize enabled .cursor-plugin packages into immutable read-only trees under
 * `<hostDataDir>/plugins/cursor-plugins/<id>/<rev12>/` and publish:
 *   - `<hostDataDir>/plugin-skills/cache.json` (upstream FileSkillStore contract; sole file in plugin-skills/)
 *   - `<stateDir>/cursor-plugins-manifest.json` (single-generation Host snapshot: plugins + skillCache + agents)
 *
 * Retired revision directories are retained while leased by any active Host turn/subagent
 * and throughout `retentionMs`.
 */
export async function materializeCursorPlugins(dataDir, hostDataDir, { stateDir, retentionMs = DEFAULT_RETENTION_MS, now = Date.now(), log = console.warn, } = {}) {
    const catalog = await readJson(join(dataDir, 'cursor-plugins.json'), { version: 1, plugins: [] });
    const activePackages = [];
    for (const item of catalog.plugins ?? []) {
        if (!item.enabled || item.installed === false)
            continue;
        const versionEntry = (item.versions ?? []).find(entry => entry.id === item.current);
        if (!versionEntry?.package)
            continue;
        activePackages.push({ ...versionEntry.package, source: 'api' });
    }
    activePackages.sort((a, b) => a.id.localeCompare(b.id));
    const resolvedHostData = resolve(hostDataDir);
    const resolvedStateDir = resolveCursorPluginStateDir({ dataDir, hostDataDir: resolvedHostData, stateDir });
    const pluginsRoot = join(resolvedHostData, 'plugins');
    const materializedRoot = join(pluginsRoot, 'cursor-plugins');
    const pluginSkillsDir = join(resolvedHostData, 'plugin-skills');
    await mkdir(materializedRoot, { recursive: true, mode: 0o755 });
    await mkdir(pluginSkillsDir, { recursive: true, mode: 0o755 });
    await mkdir(resolvedStateDir, { recursive: true, mode: 0o700 });
    await assertNoSymlinkPath(materializedRoot, pluginsRoot);
    const skillRecords = [];
    const manifestPlugins = [];
    const agentRecords = [];
    const usedSkillIds = new Set();
    const seenAgentKeys = new Set();
    const activeRevisionKeys = new Set();
    for (const pkg of activePackages) {
        const revDirName = pkg.revision.slice(0, 12);
        const installPath = join(materializedRoot, pkg.id, revDirName);
        activeRevisionKeys.add(`${pkg.id}/${revDirName}`);
        await mkdir(installPath, { recursive: true, mode: 0o755 });
        await assertNoSymlinkPath(installPath, materializedRoot);
        for (const file of pkg.files) {
            const destination = join(installPath, ...file.path.split('/'));
            await mkdir(dirname(destination), { recursive: true, mode: 0o755 });
            await assertNoSymlinkPath(destination, installPath);
            const expected = Buffer.from(file.content, file.encoding);
            const previous = await readFile(destination).catch(error => errorCode(error) === 'ENOENT' ? null : Promise.reject(error));
            if (!previous || !previous.equals(expected)) {
                await writeAtomicFile(destination, expected, 0o444);
            }
        }
        for (const skill of pkg.skills) {
            let skillId = skill.id;
            for (let suffix = 2; usedSkillIds.has(skillId); suffix++)
                skillId = `${skill.id}-${suffix}`;
            usedSkillIds.add(skillId);
            skillRecords.push({
                id: skillId,
                pluginId: pkg.id,
                pluginName: pkg.displayName,
                pluginVersion: pkg.version,
                installPath,
                skillRelativePath: skill.relativePath,
                name: skill.name,
                description: skill.description,
                filePath: join(installPath, ...skill.relativePath.split('/')),
                publisherUserId: null,
                marketplaceTeamId: null,
            });
        }
        for (const agent of pkg.agents) {
            const key = normalizeSubagentKey(agent.name);
            if (seenAgentKeys.has(key)) {
                log(`[cursor-plugins] skipping duplicate subagent "${agent.name}" from plugin "${pkg.id}"`);
                continue;
            }
            seenAgentKeys.add(key);
            agentRecords.push({
                name: agent.name,
                description: agent.description,
                pluginId: pkg.id,
                pluginName: pkg.displayName,
                pluginVersion: pkg.version,
                revision: pkg.revision,
                installPath,
                relativePath: agent.relativePath,
                declaredModel: agent.declaredModel,
                isBackground: agent.isBackground === true,
                readonly: agent.readonly === true,
                permissionMode: agent.permissionMode === PERMISSION_MODE_READONLY ? PERMISSION_MODE_READONLY : PERMISSION_MODE_DEFAULT,
                tools: agent.tools ?? [],
                prompt: agent.prompt,
            });
        }
        manifestPlugins.push({
            id: pkg.id,
            name: pkg.name,
            displayName: pkg.displayName,
            version: pkg.version,
            description: pkg.description,
            source: pkg.source,
            revision: pkg.revision,
            installPath,
            skills: pkg.skills.map(({ id, name, description, relativePath, disableModelInvocation }) => ({
                id, name, description, relativePath, disableModelInvocation,
            })),
            files: pkg.files.map(({ path, sha256, bytes }) => ({ path, sha256, bytes })),
        });
    }
    // Track retirement timestamps and honor active runtime leases under the shared lease lock
    // so an in-flight lease acquisition and a prune pass can never race on directory deletion.
    const manifestPath = join(resolvedStateDir, 'cursor-plugins-manifest.json');
    const previousManifest = await readJson(manifestPath, null);
    const previousRetired = previousManifest?.retiredRevisions && typeof previousManifest.retiredRevisions === 'object'
        ? previousManifest.retiredRevisions
        : {};
    const retiredRevisions = {};
    await withCursorPluginLeaseLock(resolvedStateDir, async () => {
        const activeLeases = await readActiveLeasedRevisions(resolvedStateDir);
        const pluginDirs = await readdir(materializedRoot, { withFileTypes: true }).catch(() => []);
        for (const entry of pluginDirs) {
            if (entry.isSymbolicLink() || !entry.isDirectory())
                continue;
            const pluginDir = join(materializedRoot, entry.name);
            const revEntries = await readdir(pluginDir, { withFileTypes: true }).catch(() => []);
            for (const revEntry of revEntries) {
                if (revEntry.isSymbolicLink() || !revEntry.isDirectory())
                    continue;
                const revKey = `${entry.name}/${revEntry.name}`;
                if (activeRevisionKeys.has(revKey))
                    continue;
                if (activeLeases.has(revKey)) {
                    retiredRevisions[revKey] = now;
                    continue;
                }
                const retiredAt = Number.isFinite(previousRetired[revKey]) ? previousRetired[revKey] : now;
                if (now - retiredAt >= retentionMs) {
                    await rm(join(pluginDir, revEntry.name), { recursive: true, force: true }).catch(() => { });
                }
                else {
                    retiredRevisions[revKey] = retiredAt;
                }
            }
            const remaining = await readdir(pluginDir).catch(() => []);
            if (remaining.length === 0)
                await rm(pluginDir, { recursive: true, force: true }).catch(() => { });
        }
    });
    const skillCache = { fetchedAt: now, currentUserId: null, skills: skillRecords, authBlocked: [] };
    await writeJsonIfChanged(join(pluginSkillsDir, 'cache.json'), skillCache, value => ({ currentUserId: value.currentUserId ?? null, skills: value.skills ?? [], authBlocked: value.authBlocked ?? [] }), 0o644);
    await writeJsonIfChanged(manifestPath, { version: 1, updatedAt: now, plugins: manifestPlugins, skillCache, agents: agentRecords, retiredRevisions }, value => ({
        plugins: value.plugins ?? [],
        skills: value.skillCache?.skills ?? [],
        agents: value.agents ?? [],
        retiredRevisions: value.retiredRevisions ?? {},
    }), 0o600);
    return {
        plugins: manifestPlugins,
        skills: skillRecords,
        agents: agentRecords,
    };
}
export class CursorPlugins {
    constructor(dataDir, { hostDataDir, stateDir, retentionMs = DEFAULT_RETENTION_MS, log } = {}) {
        this.dataDir = resolve(dataDir);
        this.hostDataDir = resolve(hostDataDir ?? join(this.dataDir, 'host-data'));
        this.stateDir = resolveCursorPluginStateDir({ dataDir: this.dataDir, hostDataDir: this.hostDataDir, stateDir });
        this.retentionMs = retentionMs;
        this.log = log ?? console.warn;
        this.store = new JsonStore(join(this.dataDir, 'cursor-plugins.json'), { version: 1, plugins: [] });
        this.operations = Promise.resolve();
        this.lastSnapshot = { plugins: [], skills: [], agents: [] };
    }
    serialize(callback) {
        const next = this.operations.catch(() => { }).then(callback);
        this.operations = next;
        return next;
    }
    async load() {
        await this.store.load();
        try {
            await this.sync();
        }
        catch (error) {
            this.log(`[cursor-plugins] initial materialization failed: ${error instanceof Error ? error.message : String(error)}`);
        }
        return this;
    }
    async close() {
        await Promise.all([this.operations.catch(() => { }), this.store.flush()]);
    }
    item(id) {
        const item = this.store.value.plugins.find(entry => entry.id === id);
        check(item, 404, 'Cursor plugin not found');
        return item;
    }
    package(id, revision) {
        const item = this.item(id);
        const version = item.versions.find(entry => entry.id === (revision ?? item.current));
        check(version, 404, 'Cursor plugin version not found');
        return version.package;
    }
    async sync() {
        return this.serialize(async () => {
            this.lastSnapshot = await materializeCursorPlugins(this.dataDir, this.hostDataDir, {
                stateDir: this.stateDir,
                retentionMs: this.retentionMs,
                log: this.log,
            });
            return this.list();
        });
    }
    list() {
        const installedById = new Map((this.lastSnapshot.plugins ?? []).map(item => [item.id, item]));
        return this.store.value.plugins
            .map(item => summarizePackage(this.package(item.id), {
            enabled: item.enabled,
            installed: item.installed !== false,
            current: item.current,
            previous: item.previous,
            versions: item.versions.map(({ id, at, package: entry }) => ({ id, at, version: entry.version })),
            installPath: installedById.get(item.id)?.installPath,
        }))
            .sort((a, b) => a.id.localeCompare(b.id));
    }
    get(id) {
        const item = this.item(id);
        const pkg = this.package(id);
        const installed = (this.lastSnapshot.plugins ?? []).find(entry => entry.id === id);
        return summarizePackage(pkg, {
            enabled: item.enabled,
            installed: item.installed !== false,
            current: item.current,
            previous: item.previous,
            versions: item.versions.map(({ id: rev, at, package: entry }) => ({ id: rev, at, version: entry.version })),
            installPath: installed?.installPath,
        });
    }
    preview(input) {
        const pkg = validateCursorPluginPackage(input);
        const existing = this.store.value.plugins.find(item => item.id === pkg.id);
        return {
            ...summarizePackage(pkg, {
                enabled: existing?.enabled ?? true,
                installed: existing ? existing.installed !== false : true,
                previous: existing?.current,
            }),
            fileCount: pkg.files.length,
            files: pkg.files.map(({ path, bytes, sha256 }) => ({ path, bytes, sha256 })),
        };
    }
    async publish(input) {
        return this.serialize(async () => {
            const pkg = validateCursorPluginPackage(input);
            const enabled = input.enabled !== false;
            const installed = input.installed !== false;
            await this.store.mutate(state => {
                let item = state.plugins.find(entry => entry.id === pkg.id);
                if (!item) {
                    check(state.plugins.length < CURSOR_PLUGIN_MAX_COUNT, 400, 'Too many Cursor plugins');
                    check(!state.plugins.some(entry => cursorPluginNumericId(entry.id) === cursorPluginNumericId(pkg.id)), 409, 'Cursor plugin numeric ID conflict');
                    item = { id: pkg.id, enabled, installed, versions: [] };
                    state.plugins.push(item);
                }
                else {
                    if (typeof input.enabled === 'boolean')
                        item.enabled = input.enabled;
                    if (typeof input.installed === 'boolean')
                        item.installed = input.installed;
                    else if (item.installed === undefined)
                        item.installed = true;
                }
                if (!item.versions.some(entry => entry.id === pkg.revision)) {
                    item.versions.push({ id: pkg.revision, at: Date.now(), package: pkg });
                }
                if (item.current !== pkg.revision) {
                    item.previous = item.current;
                    item.current = pkg.revision;
                }
                pruneItemVersions(item);
            });
            this.lastSnapshot = await materializeCursorPlugins(this.dataDir, this.hostDataDir, {
                stateDir: this.stateDir,
                retentionMs: this.retentionMs,
                log: this.log,
            });
            return this.get(pkg.id);
        });
    }
    async update(id, input) {
        return this.serialize(async () => {
            check(isRecord(input), 400, 'Invalid Cursor plugin update');
            const previous = this.item(id);
            check(input.enabled === undefined || typeof input.enabled === 'boolean', 400, 'Invalid plugin state');
            check(input.installed === undefined || typeof input.installed === 'boolean', 400, 'Invalid plugin state');
            const { enabled, installed } = input;
            let revision = previous.current;
            if (input.restore) {
                check(typeof input.restore === 'string', 404, 'Cursor plugin version not found');
                revision = input.restore === 'previous' ? previous.previous : input.restore;
                this.package(id, revision);
            }
            check(revision, 404, 'Cursor plugin version not found');
            await this.store.mutate(state => {
                const item = state.plugins.find(entry => entry.id === id);
                check(item, 404, 'Cursor plugin not found');
                if (revision !== item.current) {
                    item.previous = item.current;
                    item.current = revision;
                }
                if (enabled !== undefined)
                    item.enabled = enabled;
                if (installed !== undefined)
                    item.installed = installed;
                pruneItemVersions(item);
            });
            this.lastSnapshot = await materializeCursorPlugins(this.dataDir, this.hostDataDir, {
                stateDir: this.stateDir,
                retentionMs: this.retentionMs,
                log: this.log,
            });
            return this.get(id);
        });
    }
    async remove(id) {
        return this.serialize(async () => {
            this.item(id);
            await this.store.mutate(state => {
                state.plugins = state.plugins.filter(entry => entry.id !== id);
            });
            this.lastSnapshot = await materializeCursorPlugins(this.dataDir, this.hostDataDir, {
                stateDir: this.stateDir,
                retentionMs: this.retentionMs,
                log: this.log,
            });
            return { ok: true };
        });
    }
}
