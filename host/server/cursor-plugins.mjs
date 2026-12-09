import { randomUUID } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { chmod, lstat, mkdir, open, readdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { delimiter, dirname, join, posix, resolve } from 'node:path';
import { parseDocument } from 'yaml';
import { JsonStore, readJson } from './storage.mjs';
import { check } from './security.mjs';
import { digest, packageId, packagePath, validateFiles, textField } from './package-files.mjs';

export const CURSOR_PLUGIN_MAX_FILES = 4096;
export const CURSOR_PLUGIN_MAX_BYTES = 32 * 1024 * 1024;
export const CURSOR_PLUGIN_MAX_COUNT = 100;
export const PERMISSION_MODE_DEFAULT = 1;
export const PERMISSION_MODE_READONLY = 2;
export const DEFAULT_RETENTION_MS = 30 * 60 * 1000;
export const DEFAULT_POLL_INTERVAL_MS = 2000;

const MANIFEST_PATH = '.cursor-plugin/plugin.json';
const IGNORED_DIR_ENTRIES = new Set(['.git', 'node_modules', '.DS_Store']);
const SKILL_MAX_NAME_LENGTH = 80;
const SKILL_MAX_DESCRIPTION_LENGTH = 1536;
const AGENT_MAX_DESCRIPTION_LENGTH = 2000;
const AGENT_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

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
].map(normalizeSubagentKey));

export function slugifySafeId(value, fallback = 'item') {
  const slug = String(value ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return slug || fallback;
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
    return { data: {}, body: source.trim() };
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
  check(
    parsed === null || parsed === undefined || (typeof parsed === 'object' && !Array.isArray(parsed)),
    400,
    `Invalid frontmatter object in ${label}`,
  );
  return { data: parsed ?? {}, body: bodyText };
}

function normalizeDeclaredPath(raw, label) {
  check(typeof raw === 'string' && raw.trim() && !raw.includes('\0'), 400, `Invalid ${label} path`);
  let value = raw.trim().replaceAll('\\', '/');
  check(!value.startsWith('/') && !value.includes(':'), 400, `Invalid ${label} path`);
  while (value.startsWith('./')) value = value.slice(2);
  value = value.replace(/\/+$/, '');
  if (!value || value === '.') return '.';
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
  if (value === undefined || value === null) return false;
  check(typeof value === 'boolean', 400, `Invalid boolean ${label}`);
  return value;
}

function parseAgentTools(raw, filePath) {
  let list = [];
  if (raw === undefined || raw === null) return [];
  if (typeof raw === 'string') list = raw.split(',').map(item => item.trim()).filter(Boolean);
  else if (Array.isArray(raw)) {
    check(raw.every(item => typeof item === 'string'), 400, `Invalid tools list in ${filePath}`);
    list = raw.map(item => item.trim()).filter(Boolean);
  } else {
    check(false, 400, `Invalid tools field in ${filePath}`);
  }
  check(list.length <= 100, 400, `Too many declared subagent tools in ${filePath}`);
  return [...new Set(list)];
}

/** Validate a .cursor-plugin file set and extract manifest, skills, and subagent definitions. */
export function validateCursorPluginPackage(input) {
  check(input && typeof input === 'object' && !Array.isArray(input), 400, 'Invalid Cursor plugin package');
  const files = validateFiles(input.files, { maxBytes: CURSOR_PLUGIN_MAX_BYTES, maxFiles: CURSOR_PLUGIN_MAX_FILES });
  const byPath = new Map(files.map(file => [file.path, file]));
  const manifestFile = byPath.get(MANIFEST_PATH);
  check(manifestFile && manifestFile.encoding === 'utf8', 400, `Missing ${MANIFEST_PATH}`);
  let manifest;
  try { manifest = JSON.parse(manifestFile.content); }
  catch { check(false, 400, `Invalid JSON in ${MANIFEST_PATH}`); }
  check(manifest && typeof manifest === 'object' && !Array.isArray(manifest), 400, `Invalid ${MANIFEST_PATH}`);

  const rawName = textField(manifest.name, 100, 'plugin name');
  const id = packageId(input.id ?? slugifySafeId(rawName, ''));
  const displayName = textField(manifest.displayName ?? rawName, 100, 'plugin displayName');
  const version = manifest.version === undefined ? '0.0.0' : textField(String(manifest.version), 80, 'plugin version');
  check(!/[\r\n\0]/.test(version), 400, 'Invalid plugin version');
  const description = typeof manifest.description === 'string' ? clampLine(manifest.description, 2000) : '';

  const allPaths = files.map(file => file.path);
  const skillScopes = resolveDeclaredPaths(manifest.skills, 'skills', allPaths, 'skills');
  const agentScopes = resolveDeclaredPaths(manifest.agents, 'agents', allPaths, 'agents');

  const pluginSlug = slugifySafeId(id, 'plugin');
  const usedSkillIds = new Set();
  const skills = [];
  for (const file of files) {
    if (file.encoding !== 'utf8' || posix.basename(file.path) !== 'SKILL.md') continue;
    if (!skillScopes.some(scope => matchesScope(file.path, scope))) continue;
    const parsed = parseFrontmatter(file.content, file.path);
    if (!parsed.body) continue;
    const parentName = posix.basename(posix.dirname(file.path));
    const fallbackName = parentName && parentName !== '.' ? parentName : id;
    const name = clampLine(typeof parsed.data.name === 'string' && parsed.data.name.trim() ? parsed.data.name : fallbackName, SKILL_MAX_NAME_LENGTH);
    if (!name) continue;
    const skillDescription = clampLine(typeof parsed.data.description === 'string' ? parsed.data.description : '', SKILL_MAX_DESCRIPTION_LENGTH);
    const disableModelInvocation = parseOptionalBoolean(parsed.data['disable-model-invocation'], `disable-model-invocation in ${file.path}`);
    const skillSlug = slugifySafeId(name, 'skill');
    let skillId = `plugin-${pluginSlug}-${skillSlug}`;
    for (let suffix = 2; usedSkillIds.has(skillId); suffix++) skillId = `plugin-${pluginSlug}-${skillSlug}-${suffix}`;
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
    if (file.encoding !== 'utf8' || posix.extname(file.path).toLowerCase() !== '.md') continue;
    if (posix.basename(file.path) === 'SKILL.md' || file.path.startsWith('.cursor-plugin/')) continue;
    if (!agentScopes.some(scope => matchesScope(file.path, scope))) continue;
    const parsed = parseFrontmatter(file.content, file.path);
    if (!parsed.body) continue;
    const stem = posix.basename(file.path, posix.extname(file.path)).replace(/[\s_]+/g, '-');
    const name = typeof parsed.data.name === 'string' && parsed.data.name.trim() ? parsed.data.name.trim() : stem;
    check(AGENT_NAME_PATTERN.test(name), 400, `Invalid plugin subagent name: ${name}`);
    const key = normalizeSubagentKey(name);
    check(key && !RESERVED_SUBAGENT_NAMES.has(key), 400, `Plugin subagent name conflicts with built-in subagent: ${name}`);
    check(!seenAgentKeys.has(key), 400, `Duplicate plugin subagent name: ${name}`);
    seenAgentKeys.add(key);
    const agentDescription = clampLine(
      typeof parsed.data.description === 'string' && parsed.data.description.trim()
        ? parsed.data.description
        : `Plugin subagent ${name} from ${displayName}`,
      AGENT_MAX_DESCRIPTION_LENGTH,
    );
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
  if (buffer.includes(0)) return false;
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
      if (IGNORED_DIR_ENTRIES.has(entry.name)) continue;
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
      } finally {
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

/** Parse GROKBOT_CURSOR_PLUGINS_DIRS into validated absolute paths. */
export function parseCursorPluginSourceDirs(env = process.env, { log = console.warn } = {}) {
  const raw = env?.GROKBOT_CURSOR_PLUGINS_DIRS;
  if (typeof raw !== 'string' || !raw.trim()) return [];
  const results = [];
  for (const part of raw.split(delimiter)) {
    const candidate = part.trim();
    if (!candidate) continue;
    if (!candidate.startsWith('/') || candidate.includes('\0') || candidate.split('/').includes('..')) {
      log(`[cursor-plugins] ignoring invalid GROKBOT_CURSOR_PLUGINS_DIRS entry: ${candidate}`);
      continue;
    }
    const normalized = resolve(candidate);
    if (!results.includes(normalized)) results.push(normalized);
  }
  return results;
}

async function discoverDirectoryPlugins(sourceDirs, { log = console.warn } = {}) {
  const discovered = [];
  for (const dir of sourceDirs) {
    let info;
    try { info = await lstat(dir); }
    catch (error) {
      if (error.code !== 'ENOENT') log(`[cursor-plugins] unable to inspect ${dir}: ${error.message}`);
      continue;
    }
    if (info.isSymbolicLink() || !info.isDirectory()) {
      log(`[cursor-plugins] skipping non-directory or symlink source: ${dir}`);
      continue;
    }
    const directManifest = await lstat(join(dir, MANIFEST_PATH)).then(st => !st.isSymbolicLink() && st.isFile(), () => false);
    const candidates = directManifest
      ? [dir]
      : (await readdir(dir, { withFileTypes: true }))
        .filter(entry => !IGNORED_DIR_ENTRIES.has(entry.name) && entry.isDirectory())
        .map(entry => join(dir, entry.name))
        .sort((a, b) => a.localeCompare(b));
    for (const candidate of candidates) {
      const hasManifest = await lstat(join(candidate, MANIFEST_PATH)).then(st => !st.isSymbolicLink() && st.isFile(), () => false);
      if (!hasManifest) continue;
      try {
        const pkg = await readCursorPluginDirectory(candidate);
        discovered.push({ ...pkg, source: 'directory', sourcePath: candidate });
      } catch (error) {
        log(`[cursor-plugins] skipping invalid plugin at ${candidate}: ${error.message}`);
      }
    }
  }
  return discovered;
}

async function assertNoSymlinkPath(targetPath, rootDir) {
  const resolvedRoot = resolve(rootDir);
  const resolvedTarget = resolve(targetPath);
  check(resolvedTarget === resolvedRoot || resolvedTarget.startsWith(`${resolvedRoot}/`), 400, 'Materialized plugin path escaped root');
  let cursor = resolvedRoot;
  const rel = resolvedTarget === resolvedRoot ? [] : resolvedTarget.slice(resolvedRoot.length + 1).split('/');
  for (const segment of ['', ...rel]) {
    cursor = segment ? join(cursor, segment) : resolvedRoot;
    const info = await lstat(cursor).catch(error => error.code === 'ENOENT' ? null : Promise.reject(error));
    if (info && info.isSymbolicLink()) throw new Error(`Refusing symlink in materialized plugin path: ${cursor}`);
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
  if (previous && JSON.stringify(comparable(previous)) === JSON.stringify(comparable(payload))) return false;
  await writeAtomicFile(destination, nextBody, mode);
  return true;
}

function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

const LEASE_LOCK_ORPHAN_MS = 5_000;
const LEASE_LOCK_TIMEOUT_MS = 5_000;

/**
 * Cross-process synchronization boundary shared between Host lease acquisition/release
 * and admin materializer pruning of retired plugin revision directories.
 * Never steals a lock held by a live PID, and verifies ownership token before release.
 */
export async function withCursorPluginLeaseLock(hostDataDir, callback, { timeoutMs = LEASE_LOCK_TIMEOUT_MS } = {}) {
  const pluginSkillsDir = join(resolve(hostDataDir), 'plugin-skills');
  const lockDir = join(pluginSkillsDir, '.leases.lock');
  const ownerPath = join(lockDir, 'owner.json');
  const token = randomUUID();
  await mkdir(pluginSkillsDir, { recursive: true, mode: 0o755 });
  const deadline = Date.now() + timeoutMs;
  let acquired = false;
  let delayMs = 5;
  while (!acquired) {
    try {
      await mkdir(lockDir, { mode: 0o700 });
      acquired = true;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      const owner = await readJson(ownerPath, null);
      const lockInfo = await lstat(lockDir).catch(() => null);
      // Only reclaim if the recorded owner PID is dead, or if mkdir crashed before writing owner.json.
      const ownerPidDead = owner && typeof owner === 'object'
        && Number.isInteger(owner.pid)
        && !isProcessAlive(owner.pid);
      const orphanedWithoutOwner = !owner && lockInfo && (Date.now() - lockInfo.mtimeMs > LEASE_LOCK_ORPHAN_MS);
      if (ownerPidDead || orphanedWithoutOwner) {
        await rm(lockDir, { recursive: true, force: true }).catch(() => {});
        continue;
      }
      if (Date.now() >= deadline) {
        throw new Error('Timed out waiting for cursor plugin lease lock');
      }
      await new Promise(resolveDelay => setTimeout(resolveDelay, delayMs));
      delayMs = Math.min(delayMs * 2, 25);
    }
  }
  const ownerTemp = join(lockDir, `owner.${token}.tmp`);
  try {
    await writeFile(ownerTemp, JSON.stringify({ pid: process.pid, token, acquiredAt: Date.now() }), { mode: 0o600 });
    await rename(ownerTemp, ownerPath);
    return await callback();
  } finally {
    const currentOwner = await readJson(ownerPath, null);
    if (currentOwner?.token === token || (!currentOwner && !await lstat(ownerPath).catch(() => null))) {
      await rm(lockDir, { recursive: true, force: true }).catch(() => {});
    }
  }
}

export async function readActiveLeasedRevisions(pluginSkillsDir) {
  const lease = await readJson(join(pluginSkillsDir, 'active-leases.json'), null);
  if (!lease || typeof lease !== 'object') return new Set();
  const active = new Set();
  if (lease.holders && typeof lease.holders === 'object') {
    for (const [pidKey, list] of Object.entries(lease.holders)) {
      const pid = Number(pidKey);
      if (!isProcessAlive(pid) || !Array.isArray(list)) continue;
      for (const item of list) {
        if (typeof item === 'string' && item) active.add(item);
      }
    }
    return active;
  }
  if (Array.isArray(lease.revisions) && isProcessAlive(lease.pid)) {
    for (const item of lease.revisions) {
      if (typeof item === 'string' && item) active.add(item);
    }
  }
  return active;
}

function summarizePackage(pkg, { source, enabled, current, previous, versions, installPath } = {}) {
  return {
    id: pkg.id,
    name: pkg.name,
    displayName: pkg.displayName,
    version: pkg.version,
    description: pkg.description,
    source: source ?? 'api',
    enabled: enabled ?? true,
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

/**
 * Materialize enabled .cursor-plugin packages into immutable read-only trees under
 * `<hostDataDir>/plugins/cursor-plugins/<id>/<rev12>/` and publish:
 *   - `<hostDataDir>/plugin-skills/cache.json` (upstream FileSkillStore contract)
 *   - `<hostDataDir>/plugin-skills/cursor-plugins-manifest.json` (single-generation Host snapshot: plugins + skillCache)
 *   - `<hostDataDir>/plugin-skills/cursor-agents.json` (Host-only custom subagent registry)
 *
 * Retired revision directories are retained while leased by any active Host turn/subagent
 * and throughout `retentionMs`.
 */
export async function materializeCursorPlugins(
  dataDir,
  hostDataDir,
  {
    sourceDirs = parseCursorPluginSourceDirs(process.env),
    retentionMs = DEFAULT_RETENTION_MS,
    now = Date.now(),
    log = console.warn,
  } = {},
) {
  const catalog = await readJson(join(dataDir, 'cursor-plugins.json'), { version: 1, plugins: [] });
  const activePackages = [];
  const seenIds = new Set();

  for (const item of catalog.plugins ?? []) {
    seenIds.add(item.id);
    if (!item.enabled) continue;
    const versionEntry = (item.versions ?? []).find(entry => entry.id === item.current);
    if (!versionEntry?.package) continue;
    activePackages.push({ ...versionEntry.package, source: 'api' });
  }

  for (const pkg of await discoverDirectoryPlugins(sourceDirs, { log })) {
    if (seenIds.has(pkg.id)) continue;
    seenIds.add(pkg.id);
    activePackages.push(pkg);
  }

  activePackages.sort((a, b) => a.id.localeCompare(b.id));

  const resolvedHostData = resolve(hostDataDir);
  const pluginsRoot = join(resolvedHostData, 'plugins');
  const materializedRoot = join(pluginsRoot, 'cursor-plugins');
  const pluginSkillsDir = join(resolvedHostData, 'plugin-skills');
  await mkdir(materializedRoot, { recursive: true, mode: 0o755 });
  await mkdir(pluginSkillsDir, { recursive: true, mode: 0o755 });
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
      const previous = await readFile(destination).catch(error => error.code === 'ENOENT' ? null : Promise.reject(error));
      if (!previous || !previous.equals(expected)) {
        await writeAtomicFile(destination, expected, 0o444);
      }
    }

    for (const skill of pkg.skills) {
      let skillId = skill.id;
      for (let suffix = 2; usedSkillIds.has(skillId); suffix++) skillId = `${skill.id}-${suffix}`;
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
  const manifestPath = join(pluginSkillsDir, 'cursor-plugins-manifest.json');
  const previousManifest = await readJson(manifestPath, null);
  const previousRetired = previousManifest?.retiredRevisions && typeof previousManifest.retiredRevisions === 'object'
    ? previousManifest.retiredRevisions
    : {};
  const retiredRevisions = {};
  await withCursorPluginLeaseLock(resolvedHostData, async () => {
    const activeLeases = await readActiveLeasedRevisions(pluginSkillsDir);
    const pluginDirs = await readdir(materializedRoot, { withFileTypes: true }).catch(() => []);
    for (const entry of pluginDirs) {
      if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
      const pluginDir = join(materializedRoot, entry.name);
      const revEntries = await readdir(pluginDir, { withFileTypes: true }).catch(() => []);
      for (const revEntry of revEntries) {
        if (revEntry.isSymbolicLink() || !revEntry.isDirectory()) continue;
        const revKey = `${entry.name}/${revEntry.name}`;
        if (activeRevisionKeys.has(revKey)) continue;
        if (activeLeases.has(revKey)) {
          retiredRevisions[revKey] = now;
          continue;
        }
        const retiredAt = Number.isFinite(previousRetired[revKey]) ? previousRetired[revKey] : now;
        if (now - retiredAt >= retentionMs) {
          await rm(join(pluginDir, revEntry.name), { recursive: true, force: true }).catch(() => {});
        } else {
          retiredRevisions[revKey] = retiredAt;
        }
      }
      const remaining = await readdir(pluginDir).catch(() => []);
      if (remaining.length === 0) await rm(pluginDir, { recursive: true, force: true }).catch(() => {});
    }
  });

  const skillCache = { fetchedAt: now, currentUserId: null, skills: skillRecords, authBlocked: [] };
  await writeJsonIfChanged(
    join(pluginSkillsDir, 'cache.json'),
    skillCache,
    value => ({ currentUserId: value.currentUserId ?? null, skills: value.skills ?? [], authBlocked: value.authBlocked ?? [] }),
    0o644,
  );
  await writeJsonIfChanged(
    manifestPath,
    { version: 1, updatedAt: now, plugins: manifestPlugins, skillCache, agents: agentRecords, retiredRevisions },
    value => ({
      plugins: value.plugins ?? [],
      skills: value.skillCache?.skills ?? [],
      agents: value.agents ?? [],
      retiredRevisions: value.retiredRevisions ?? {},
    }),
    0o600,
  );
  await writeJsonIfChanged(
    join(pluginSkillsDir, 'cursor-agents.json'),
    { version: 1, updatedAt: now, agents: agentRecords },
    value => value.agents ?? [],
    0o600,
  );

  return {
    plugins: manifestPlugins,
    skills: skillRecords,
    agents: agentRecords,
  };
}

export class CursorPlugins {
  constructor(dataDir, { hostDataDir, sourceDirs, pollIntervalMs = DEFAULT_POLL_INTERVAL_MS, retentionMs = DEFAULT_RETENTION_MS, log } = {}) {
    this.dataDir = resolve(dataDir);
    this.hostDataDir = resolve(hostDataDir ?? join(this.dataDir, 'host-data'));
    this.sourceDirs = sourceDirs;
    this.pollIntervalMs = pollIntervalMs;
    this.retentionMs = retentionMs;
    this.log = log ?? console.warn;
    this.store = new JsonStore(join(this.dataDir, 'cursor-plugins.json'), { version: 1, plugins: [] });
    this.operations = Promise.resolve();
    this.lastSnapshot = { plugins: [], skills: [], agents: [] };
    this.pollTimer = null;
    this.pollInFlight = false;
    this.closed = false;
  }

  serialize(callback) {
    const next = this.operations.catch(() => {}).then(callback);
    this.operations = next;
    return next;
  }

  resolvedSourceDirs() {
    return this.sourceDirs ?? parseCursorPluginSourceDirs(process.env, { log: this.log });
  }

  scheduleNextPoll() {
    if (this.closed || this.pollIntervalMs <= 0 || this.resolvedSourceDirs().length === 0) return;
    if (this.pollTimer) clearTimeout(this.pollTimer);
    this.pollTimer = setTimeout(() => {
      this.pollTimer = null;
      if (this.closed || this.pollInFlight) return;
      this.pollInFlight = true;
      void this.sync()
        .catch(error => this.log(`[cursor-plugins] poll sync failed: ${error.message}`))
        .finally(() => {
          this.pollInFlight = false;
          this.scheduleNextPoll();
        });
    }, this.pollIntervalMs);
    this.pollTimer.unref();
  }

  async load() {
    await this.store.load();
    await this.sync();
    // Only the admin service writes materialized snapshots; schedule non-overlapping polls
    // after each scan completes so slow scans never stack behind admin ops or shutdown.
    this.scheduleNextPoll();
    return this;
  }

  async close() {
    this.closed = true;
    if (this.pollTimer) { clearTimeout(this.pollTimer); this.pollTimer = null; }
    await Promise.all([this.operations.catch(() => {}), this.store.tail]);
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
        sourceDirs: this.resolvedSourceDirs(),
        retentionMs: this.retentionMs,
        log: this.log,
      });
      return this.list();
    });
  }

  list() {
    const byId = new Map();
    const installedById = new Map((this.lastSnapshot.plugins ?? []).map(item => [item.id, item]));
    for (const item of this.store.value.plugins) {
      const pkg = this.package(item.id);
      byId.set(item.id, summarizePackage(pkg, {
        source: 'api',
        enabled: item.enabled,
        current: item.current,
        previous: item.previous,
        versions: item.versions.map(({ id, at, package: entry }) => ({ id, at, version: entry.version })),
        installPath: installedById.get(item.id)?.installPath,
      }));
    }
    for (const active of this.lastSnapshot.plugins ?? []) {
      if (byId.has(active.id)) continue;
      const skills = active.skills ?? (this.lastSnapshot.skills ?? [])
        .filter(skill => skill.pluginId === active.id)
        .map(({ id, name, description, skillRelativePath }) => ({
          id, name, description, relativePath: skillRelativePath, disableModelInvocation: false,
        }));
      const agents = (this.lastSnapshot.agents ?? []).filter(agent => agent.pluginId === active.id);
      byId.set(active.id, {
        id: active.id,
        name: active.name,
        displayName: active.displayName,
        version: active.version,
        description: active.description ?? '',
        source: active.source,
        enabled: true,
        current: active.revision,
        installPath: active.installPath,
        skillCount: skills.length,
        visibleSkillCount: skills.filter(skill => !skill.disableModelInvocation).length,
        hiddenSkillCount: skills.filter(skill => skill.disableModelInvocation).length,
        agentCount: agents.length,
        skills,
        agents: agents.map(({ name, description, relativePath, declaredModel, isBackground, readonly, permissionMode, tools }) => ({
          name, description, relativePath, declaredModel, isBackground, readonly, permissionMode, tools,
        })),
      });
    }
    return [...byId.values()].sort((a, b) => a.id.localeCompare(b.id));
  }

  get(id) {
    const item = this.store.value.plugins.find(entry => entry.id === id);
    if (item) {
      const pkg = this.package(id);
      const installed = (this.lastSnapshot.plugins ?? []).find(entry => entry.id === id);
      return summarizePackage(pkg, {
        source: 'api',
        enabled: item.enabled,
        current: item.current,
        previous: item.previous,
        versions: item.versions.map(({ id: rev, at, package: entry }) => ({ id: rev, at, version: entry.version })),
        installPath: installed?.installPath,
      });
    }
    const mounted = this.list().find(entry => entry.id === id);
    check(mounted, 404, 'Cursor plugin not found');
    return mounted;
  }

  preview(input) {
    const pkg = validateCursorPluginPackage(input);
    const existing = this.store.value.plugins.find(item => item.id === pkg.id);
    return {
      ...summarizePackage(pkg, { source: 'api', enabled: existing?.enabled ?? true, previous: existing?.current }),
      fileCount: pkg.files.length,
      files: pkg.files.map(({ path, bytes, sha256 }) => ({ path, bytes, sha256 })),
    };
  }

  async publish(input) {
    return this.serialize(async () => {
      const pkg = validateCursorPluginPackage(input);
      const enabled = input.enabled !== false;
      await this.store.mutate(state => {
        let item = state.plugins.find(entry => entry.id === pkg.id);
        if (!item) {
          check(state.plugins.length < CURSOR_PLUGIN_MAX_COUNT, 400, 'Too many Cursor plugins');
          item = { id: pkg.id, enabled, versions: [] };
          state.plugins.push(item);
        } else if (typeof input.enabled === 'boolean') {
          item.enabled = input.enabled;
        }
        if (!item.versions.some(entry => entry.id === pkg.revision)) {
          item.versions.push({ id: pkg.revision, at: Date.now(), package: pkg });
        }
        if (item.current !== pkg.revision) {
          item.previous = item.current;
          item.current = pkg.revision;
        }
      });
      this.lastSnapshot = await materializeCursorPlugins(this.dataDir, this.hostDataDir, {
        sourceDirs: this.resolvedSourceDirs(),
        retentionMs: this.retentionMs,
        log: this.log,
      });
      return this.get(pkg.id);
    });
  }

  async update(id, input) {
    return this.serialize(async () => {
      check(input && typeof input === 'object' && !Array.isArray(input), 400, 'Invalid Cursor plugin update');
      const previous = this.item(id);
      check(input.enabled === undefined || typeof input.enabled === 'boolean', 400, 'Invalid plugin state');
      let revision = previous.current;
      if (input.restore) {
        revision = input.restore === 'previous' ? previous.previous : input.restore;
        this.package(id, revision);
      }
      check(revision, 404, 'Cursor plugin version not found');
      await this.store.mutate(state => {
        const item = state.plugins.find(entry => entry.id === id);
        if (revision !== item.current) {
          item.previous = item.current;
          item.current = revision;
        }
        if (input.enabled !== undefined) item.enabled = input.enabled;
      });
      this.lastSnapshot = await materializeCursorPlugins(this.dataDir, this.hostDataDir, {
        sourceDirs: this.resolvedSourceDirs(),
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
        sourceDirs: this.resolvedSourceDirs(),
        retentionMs: this.retentionMs,
        log: this.log,
      });
      return { ok: true };
    });
  }
}
