import { randomUUID } from 'node:crypto';
import { type Stats, chmodSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  normalizeSubagentKey,
  PERMISSION_MODE_DEFAULT,
  PERMISSION_MODE_READONLY,
  RESERVED_SUBAGENT_NAMES,
  resolveCursorPluginStateDir,
} from '../server/cursor-plugins.mjs';
import {
  type PluginManifest,
  acquireHostLeases,
  allRevisionDirsExist,
  currentCursorPlugins,
  currentPinnedPluginManifest,
  isPluginSubagentShadowedInTurn,
  recordShadowedPluginSubagents,
  releaseHostLeases,
  resolvePluginBoxInstallPath,
  withPinnedPluginManifest,
} from './cursor-plugin-files.mjs';

// Strict read-only allowlist for plugin subagents declaring permissionMode: readonly / readonly: true.
// Excludes Shell, ExternalShell, Await*, MCP invocation tools, file transfers, drafts, cloud agents, and UI control.
const READONLY_ALLOWED_TOOL_NAMES = new Set([
  'Read',
  'ExternalRead',
  'ListMachines',
  'WebSearch',
  'WebFetch',
]);

export const DEFAULT_READONLY_SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;

type Options = {
  hostDataDir?: string; stateDir?: string; dataDir?: string; env?: NodeJS.ProcessEnv;
  manifest?: PluginManifest;
  reservedSubagentKeys?: ReadonlySet<string>;
  shadowedSubagentKeys?: Set<string>;
  now?(): number;
  readonlySessionTtlMs?: number;
  leaseTimeoutMs?: number;
  log?(message: string): void;
};
type Cache<T> = Map<string, { key: string; value: T }>;
type Agent = ReturnType<typeof normalizePluginAgents>[number];
type Args = { subagentType?: string; subagentSource?: string; resumeAgentId?: string; readonly?: boolean };
type ArgsConstructor = new (args: Args) => Args;
type ConfigArgs = { customSubagents?: { name?: string; source?: string }[] };
type Handoff = {
  manifest: PluginManifest;
  hostDataDir: string;
  stateDir: string;
  revKeys: string[];
  released: boolean;
  cleanupAbort: (() => void) | null;
};
type Context = { readonly signal?: AbortSignal };
type Runner = { run?(...args: unknown[]): Promise<unknown> };
type Adapter = {
  sessions?: Map<string, Runner>;
  createOrResumeSession(ctx: Context, args: Args): Promise<string>;
  runSession(ctx: Context, agentId: string, args: Args, runOptions: unknown): Promise<{ status?: string }>;
  releaseSession?(agentId: string, ...rest: unknown[]): unknown;
};
type RunnerHost = {
  isSubagentRunner?: boolean; subagentType?: string; subagentTranscriptId?: string; getTranscriptId?(): string;
};
type Tool = { name?: string; dynamicToolMetaRole?: unknown };
type Toolset = { transformToolsInPlace?(filter: (all: Tool[]) => Tool[]): unknown };
const manifestCacheByPath: Cache<PluginManifest> = new Map();
const readonlySessionsCacheByPath: Cache<Set<string>> = new Map();

function defaultHostDataDir(env = process.env) {
  return resolve(env?.SAND_DATA_ROOT ?? join(env?.GROKBOT_STATE_DIR ?? '/research/state', 'host-data'));
}

function resolvedHostDataDir(options: Options = {}) {
  return options.hostDataDir ? resolve(options.hostDataDir) : defaultHostDataDir(options.env);
}

function resolvedStateDir(options: Options = {}) {
  return resolveCursorPluginStateDir({
    stateDir: options.stateDir,
    dataDir: options.dataDir,
    hostDataDir: resolvedHostDataDir(options),
    env: options.env ?? process.env,
  });
}

function reservedKeysFor(options: Options = {}) {
  if (!options.reservedSubagentKeys || options.reservedSubagentKeys.size === 0) {
    return RESERVED_SUBAGENT_NAMES;
  }
  return new Set([...RESERVED_SUBAGENT_NAMES, ...options.reservedSubagentKeys]);
}

function isBuiltinSubagentType(subagentType: unknown, options: Options = {}) {
  if (typeof subagentType !== 'string' || !subagentType.trim()) return false;
  const key = normalizeSubagentKey(subagentType);
  return Boolean(key && reservedKeysFor(options).has(key));
}

function isAllowedReadonlyTool(tool: Tool) {
  if (!tool || typeof tool !== 'object') return false;
  if (tool.dynamicToolMetaRole) return false;
  return typeof tool.name === 'string' && READONLY_ALLOWED_TOOL_NAMES.has(tool.name);
}

function readJsonStatCached(filePath: string, cacheMap: Cache<PluginManifest>) {
  let stat: Stats;
  try {
    stat = statSync(filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') cacheMap.delete(filePath);
    return null;
  }
  const cacheKey = `${stat.ino}:${stat.size}:${stat.mtimeMs}`;
  const cached = cacheMap.get(filePath);
  if (cached && cached.key === cacheKey) return cached.value;
  try {
    const value: PluginManifest = JSON.parse(readFileSync(filePath, 'utf8'));
    cacheMap.set(filePath, { key: cacheKey, value });
    return value;
  } catch {
    return null;
  }
}

function readonlySessionsPath(options: Options = {}) {
  return join(resolvedStateDir(options), 'readonly-subagent-sessions.json');
}

function parseReadonlySessionsPayload(raw: string, now = Date.now()) {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(`Corrupt plugin readonly session lock store: ${(error as Error).message}`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || !('version' in parsed) || parsed.version !== 1 || !('sessions' in parsed)) {
    throw new Error('Invalid or unsupported plugin readonly session lock store schema');
  }
  const map = new Map<string, number>();
  if (Array.isArray(parsed.sessions)) {
    for (const item of parsed.sessions) {
      if (typeof item !== 'string' || !item) {
        throw new Error('Invalid session entry in plugin readonly session lock store');
      }
      map.set(item, now);
    }
    return map;
  }
  if (!parsed.sessions || typeof parsed.sessions !== 'object') {
    throw new Error('Invalid or unsupported plugin readonly session lock store schema');
  }
  for (const [id, ts] of Object.entries(parsed.sessions)) {
    if (!id || typeof ts !== 'number' || !Number.isFinite(ts) || ts < 0) {
      throw new Error('Invalid session entry in plugin readonly session lock store');
    }
    map.set(id, ts);
  }
  return map;
}

function writeReadonlySessionsMap(filePath: string, sessionsMap: Map<string, number>) {
  const dir = join(filePath, '..');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const serialized = Object.fromEntries(sessionsMap.entries());
  const temp = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  writeFileSync(temp, `${JSON.stringify({ version: 1, sessions: serialized }, null, 2)}\n`, { mode: 0o600 });
  chmodSync(temp, 0o600);
  renameSync(temp, filePath);
  readonlySessionsCacheByPath.delete(filePath);
}

/**
 * Read durable plugin-only readonly session IDs from `<stateDir>/readonly-subagent-sessions.json`.
 * Returns an empty Set ONLY when the file does not yet exist (ENOENT); fails closed on any
 * read, parse, or schema error so a corrupted lock store can never downgrade a resumed plugin session.
 */
export function readPersistedReadonlySessions(options: Options = {}) {
  const filePath = readonlySessionsPath(options);
  let stat: Stats;
  try {
    stat = statSync(filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      readonlySessionsCacheByPath.delete(filePath);
      return new Set<string>();
    }
    throw new Error(`Unable to stat plugin readonly session lock store: ${(error as Error).message}`);
  }
  if (!stat.isFile()) {
    throw new Error('Plugin readonly session lock store is not a regular file');
  }
  const cacheKey = `${stat.ino}:${stat.size}:${stat.mtimeMs}`;
  const cached = readonlySessionsCacheByPath.get(filePath);
  if (cached && cached.key === cacheKey) return cached.value;
  let raw: string;
  try {
    raw = readFileSync(filePath, 'utf8');
  } catch (error) {
    throw new Error(`Unable to read plugin readonly session lock store: ${(error as Error).message}`);
  }
  const sessions = new Set(parseReadonlySessionsPayload(raw).keys());
  readonlySessionsCacheByPath.set(filePath, { key: cacheKey, value: sessions });
  return sessions;
}

function recordPersistedReadonlySession(sessionId: string, options: Options = {}) {
  if (typeof sessionId !== 'string' || !sessionId) return;
  const filePath = readonlySessionsPath(options);
  const now = typeof options.now === 'function' ? options.now() : Date.now();
  const ttlMs = options.readonlySessionTtlMs ?? DEFAULT_READONLY_SESSION_TTL_MS;
  let existing = new Map<string, number>();
  try {
    existing = parseReadonlySessionsPayload(readFileSync(filePath, 'utf8'), now);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  for (const [id, lastSeen] of existing.entries()) {
    if (id !== sessionId && now - lastSeen > ttlMs) existing.delete(id);
  }
  existing.set(sessionId, now);
  writeReadonlySessionsMap(filePath, existing);
}

function removePersistedReadonlySession(sessionId: string, options: Options = {}) {
  if (typeof sessionId !== 'string' || !sessionId) return;
  const filePath = readonlySessionsPath(options);
  let existing: Map<string, number>;
  try {
    existing = parseReadonlySessionsPayload(readFileSync(filePath, 'utf8'));
  } catch {
    return;
  }
  if (!existing.delete(sessionId)) return;
  writeReadonlySessionsMap(filePath, existing);
}

/**
 * Read the single-generation manifest snapshot (`plugins`, `skillCache`, `agents`).
 * Prefers an explicit/pinned snapshot so subagent prompt construction and Box sync stay on one generation.
 */
function readPluginManifestSnapshot(options: Options = {}) {
  if (options.manifest && typeof options.manifest === 'object') return options.manifest;
  const pinned = currentPinnedPluginManifest();
  if (pinned && typeof pinned === 'object') return pinned;
  const activeTurnManifest = currentCursorPlugins()?.manifest;
  if (activeTurnManifest && typeof activeTurnManifest === 'object') return activeTurnManifest;
  const manifestPath = join(resolvedStateDir(options), 'cursor-plugins-manifest.json');
  return readJsonStatCached(manifestPath, manifestCacheByPath) ?? { plugins: [], agents: [] };
}

function readLatestPluginManifestFromDisk(options: Options = {}) {
  const manifestPath = join(resolvedStateDir(options), 'cursor-plugins-manifest.json');
  manifestCacheByPath.delete(manifestPath);
  return readJsonStatCached(manifestPath, manifestCacheByPath) ?? { plugins: [], agents: [] };
}

function normalizePluginAgents(rawAgents: PluginManifest['agents'], resolvedHostData: string, env: NodeJS.ProcessEnv, reserved: ReadonlySet<string>) {
  const seen = new Set<string>();
  const agents = [];
  for (const entry of Array.isArray(rawAgents) ? rawAgents : []) {
    if (!entry || typeof entry !== 'object') continue;
    if (typeof entry.name !== 'string' || !entry.name.trim()) continue;
    if (typeof entry.prompt !== 'string' || !entry.prompt.trim()) continue;
    if (typeof entry.pluginId !== 'string' || !entry.pluginId.trim()) continue;
    const key = normalizeSubagentKey(entry.name);
    if (!key || reserved.has(key) || seen.has(key)) continue;
    seen.add(key);

    const readonly = entry.readonly === true || entry.permissionMode === PERMISSION_MODE_READONLY;
    const boxInstallPath = entry.installPath && entry.revision
      ? resolvePluginBoxInstallPath(
        { id: entry.pluginId, revision: entry.revision, installPath: entry.installPath },
        { hostDataDir: resolvedHostData, env },
      )
      : '';
    const relativePath = typeof entry.relativePath === 'string' ? entry.relativePath : '';
    agents.push({
      name: entry.name.trim(),
      key,
      description: typeof entry.description === 'string' && entry.description.trim()
        ? entry.description.trim()
        : `Plugin subagent ${entry.name.trim()}`,
      pluginId: entry.pluginId.trim(),
      pluginName: typeof entry.pluginName === 'string' && entry.pluginName.trim() ? entry.pluginName.trim() : entry.pluginId.trim(),
      revision: typeof entry.revision === 'string' ? entry.revision : '',
      installPath: typeof entry.installPath === 'string' ? entry.installPath : '',
      boxInstallPath,
      relativePath,
      boxAgentPath: boxInstallPath && relativePath ? `${boxInstallPath}/${relativePath}` : '',
      isBackground: entry.isBackground === true,
      readonly,
      permissionMode: readonly ? PERMISSION_MODE_READONLY : PERMISSION_MODE_DEFAULT,
      tools: Array.isArray(entry.tools) ? entry.tools.filter(item => typeof item === 'string' && item.trim()) : [],
      prompt: entry.prompt.trim(),
    });
  }
  return agents;
}

/**
 * Load active .cursor-plugin subagents from the single-generation manifest snapshot.
 */
export function loadPluginSubagents(options: Options = {}) {
  const resolvedHostData = resolvedHostDataDir(options);
  const env = options.env ?? process.env;
  const manifest = readPluginManifestSnapshot(options);
  return normalizePluginAgents(manifest?.agents, resolvedHostData, env, reservedKeysFor(options));
}

export function findPluginSubagent(subagentType: unknown, options: Options = {}) {
  const key = normalizeSubagentKey(subagentType);
  if (!key || reservedKeysFor(options).has(key)) return null;
  return loadPluginSubagents(options).find(agent => agent.key === key) ?? null;
}

export function toCustomSubagentDefinition(agent: Agent) {
  return {
    name: agent.name,
    description: agent.description,
    // All local Host subagents inherit the parent Bot's configured model routing.
    model: 'inherit',
    isBackground: agent.isBackground === true,
    tools: agent.tools ?? [],
    ...(agent.readonly ? { permissionMode: PERMISSION_MODE_READONLY } : {}),
    prompt: agent.prompt,
    plugin: agent.pluginName,
    pluginId: agent.pluginId,
    source: 'plugin',
  };
}

function isShadowedCustomSubagent(subagentType: unknown, args: Args, options: Options = {}) {
  if (typeof args?.subagentSource === 'string' && args.subagentSource.length > 0 && args.subagentSource !== 'plugin') {
    return true;
  }
  const key = normalizeSubagentKey(subagentType);
  if (!key) return false;
  if (isPluginSubagentShadowedInTurn(key)) return true;
  if (options.shadowedSubagentKeys instanceof Set && options.shadowedSubagentKeys.has(key)) return true;
  return false;
}

/** Merge active .cursor-plugin subagents into every Bot's customSubagents list. */
export function wrapBuildSubagentConfigs<T>(originalBuildSubagentConfigs: (args: ConfigArgs) => T, options: Options = {}) {
  if (typeof originalBuildSubagentConfigs !== 'function') {
    throw new TypeError('Missing Harness dependency: buildSubagentConfigs');
  }
  return function buildSubagentConfigsWithPluginAgents(args: ConfigArgs = {}) {
    const existing = Array.isArray(args.customSubagents) ? args.customSubagents : [];
    const nonPluginTaken = existing
      .filter(item => item?.source !== 'plugin')
      .map(item => normalizeSubagentKey(item?.name))
      .filter(Boolean);
    recordShadowedPluginSubagents(nonPluginTaken);
    if (options.shadowedSubagentKeys instanceof Set) {
      options.shadowedSubagentKeys.clear();
      for (const key of nonPluginTaken) options.shadowedSubagentKeys.add(key);
    }
    const taken = new Set(existing.map(item => normalizeSubagentKey(item?.name)).filter(Boolean));
    const additions = loadPluginSubagents(options)
      .filter(agent => !taken.has(agent.key))
      .map(toCustomSubagentDefinition);
    if (!additions.length) return originalBuildSubagentConfigs(args);
    return originalBuildSubagentConfigs({
      ...args,
      customSubagents: [...existing, ...additions],
    });
  };
}

function withEnforcedReadonlyArgs(args: Args, forceReadonly: boolean, SubagentArgs?: ArgsConstructor) {
  if (!args || !forceReadonly || args.readonly === true) return args;
  return typeof SubagentArgs === 'function'
    ? new SubagentArgs({ ...args, readonly: true })
    : { ...args, readonly: true };
}

function manifestRevisionKeys(manifest: PluginManifest) {
  return (Array.isArray(manifest?.plugins) ? manifest.plugins : [])
    .filter(plugin => typeof plugin?.id === 'string' && plugin.id && typeof plugin?.revision === 'string' && plugin.revision)
    .map(plugin => `${plugin.id}/${plugin.revision.slice(0, 12)}`);
}

async function releaseHandoffLease(handoff?: Handoff) {
  if (!handoff || handoff.released) return;
  handoff.released = true;
  if (handoff.cleanupAbort) handoff.cleanupAbort();
  if (handoff.revKeys.length) {
    await releaseHostLeases(handoff.hostDataDir, handoff.revKeys, { stateDir: handoff.stateDir });
  }
}

const emptyPluginManifest = () => ({
  plugins: [],
  skillCache: { fetchedAt: Date.now(), currentUserId: null, skills: [], authBlocked: [] },
  agents: [],
});

/**
 * Acquire leases for a subagent's manifest, refreshing to the current disk manifest if a resumed
 * session's earlier revisions were pruned past retentionMs. Never fails a subagent creation or
 * resume because of pruned revisions or lease lock contention; degrades cleanly to no plugins.
 */
async function acquireManifestLeasesWithRefresh(hostDataDir: string, stateDir: string, initialManifest: PluginManifest, options: Options) {
  const log = options.log ?? console.warn;
  const leaseOpts = {
    stateDir,
    ...(typeof options.leaseTimeoutMs === 'number' && Number.isFinite(options.leaseTimeoutMs) && options.leaseTimeoutMs > 0 ? { timeoutMs: options.leaseTimeoutMs } : {}),
  };
  let manifest = initialManifest;
  let revKeys = manifestRevisionKeys(manifest);
  if (revKeys.length && !await allRevisionDirsExist(hostDataDir, revKeys)) {
    manifest = readLatestPluginManifestFromDisk(options);
    revKeys = manifestRevisionKeys(manifest);
  }
  if (!revKeys.length) return { manifest, revKeys: [] };
  try {
    await acquireHostLeases(hostDataDir, revKeys, leaseOpts);
    return { manifest, revKeys };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT' || /unavailable/i.test((error as Error).message)) {
      const refreshed = readLatestPluginManifestFromDisk(options);
      const refreshedKeys = manifestRevisionKeys(refreshed);
      if (!refreshedKeys.length) return { manifest: refreshed, revKeys: [] };
      try {
        await acquireHostLeases(hostDataDir, refreshedKeys, leaseOpts);
        return { manifest: refreshed, revKeys: refreshedKeys };
      } catch (retryError) {
        log(`[cursor-plugins] continuing subagent without plugin revisions: ${(retryError as Error).message}`);
        return { manifest: emptyPluginManifest(), revKeys: [] };
      }
    }
    log(`[cursor-plugins] continuing subagent without plugin revisions: ${(error as Error).message}`);
    return { manifest: emptyPluginManifest(), revKeys: [] };
  }
}

/**
 * Pin one single-generation plugin manifest ONLY for confirmed plugin subagents, tie runner-bound
 * snapshots to WeakMap<runner, manifest> so they release automatically with the runner, hold a
 * Host revision lease from creation through runSession / runner.run (or cancellation),
 * refresh stale manifests on resume after revision pruning, and persist readonly locks per
 * confirmed plugin session ID without impacting built-in subagents.
 */
export function wrapSandSubagentHostAdapter(OriginalAdapter: new (...args: unknown[]) => Adapter, SubagentArgs?: ArgsConstructor, options: Options = {}) {
  if (typeof OriginalAdapter !== 'function') {
    throw new TypeError('Missing Harness dependency: SandSubagentHostAdapter');
  }
  const runnerManifests = new WeakMap<Runner, PluginManifest>();
  const wrappedRunners = new WeakSet<Runner>();
  const pendingCreationHandoffs = new Map<string, Handoff>();
  const unstartedReadonlyIds = new Set<string>();

  const clearPendingHandoff = async (agentId: string) => {
    const handoff = typeof agentId === 'string' ? pendingCreationHandoffs.get(agentId) : undefined;
    if (handoff) {
      pendingCreationHandoffs.delete(agentId);
      await releaseHandoffLease(handoff);
    }
  };

  const attachRunnerLifecycle = (agentId: string, runner: Runner | undefined, fallbackManifest: PluginManifest) => {
    if (!runner || typeof runner !== 'object') return;
    runnerManifests.set(runner, fallbackManifest);
    if (typeof runner.run !== 'function' || wrappedRunners.has(runner)) return;
    wrappedRunners.add(runner);
    const originalRun = runner.run.bind(runner);
    runner.run = async (...runArgs) => {
      const ownedHandoff = pendingCreationHandoffs.get(agentId);
      if (ownedHandoff) pendingCreationHandoffs.delete(agentId);
      const pinned = ownedHandoff?.manifest ?? runnerManifests.get(runner) ?? fallbackManifest;
      try {
        return await withPinnedPluginManifest(pinned, () => originalRun(...runArgs));
      } finally {
        await releaseHandoffLease(ownedHandoff);
      }
    };
  };

  return class PluginAwareSandSubagentHostAdapter extends OriginalAdapter {
    async createOrResumeSession(ctx: Context, args: Args) {
      const resumeId = typeof args?.resumeAgentId === 'string' && args.resumeAgentId ? args.resumeAgentId : '';
      if (isBuiltinSubagentType(args?.subagentType, options)) {
        return super.createOrResumeSession(ctx, args);
      }
      const liveRunner = resumeId ? this.sessions?.get?.(resumeId) : undefined;
      const existingPinned = (liveRunner && runnerManifests.get(liveRunner))
        || (resumeId ? pendingCreationHandoffs.get(resumeId)?.manifest : undefined);
      const initialManifest = existingPinned ?? readPluginManifestSnapshot(options);
      const shadowed = !existingPinned && isShadowedCustomSubagent(args?.subagentType, args, options);
      let pluginAgent = shadowed ? null : findPluginSubagent(args?.subagentType, { ...options, manifest: initialManifest });
      // Only consult persisted readonly locks when resuming a non-builtin session or creating a plugin session.
      const shouldCheckPersisted = Boolean(resumeId || existingPinned || pluginAgent);
      const persistedReadonly = shouldCheckPersisted ? readPersistedReadonlySessions(options) : new Set<string>();
      const lockedByPersisted = Boolean(resumeId && persistedReadonly.has(resumeId));
      const isPluginSession = Boolean(existingPinned || pluginAgent || lockedByPersisted);

      if (!isPluginSession) {
        return super.createOrResumeSession(ctx, args);
      }

      const hostData = resolvedHostDataDir(options);
      const stateDir = resolvedStateDir(options);

      let abortedDuringCreate = Boolean(ctx?.signal?.aborted);
      let earlyAbortCleanup: (() => void) | null = null;
      if (ctx?.signal && typeof ctx.signal.addEventListener === 'function' && !abortedDuringCreate) {
        const onEarlyAbort = () => { abortedDuringCreate = true; };
        const signal = ctx.signal;
        signal.addEventListener('abort', onEarlyAbort, { once: true });
        earlyAbortCleanup = () => signal.removeEventListener('abort', onEarlyAbort);
      }

      let manifest = initialManifest;
      let revKeys: string[] = [];
      if (!abortedDuringCreate) {
        const leased = await acquireManifestLeasesWithRefresh(hostData, stateDir, initialManifest, options);
        manifest = leased.manifest;
        revKeys = leased.revKeys;
        if (manifest !== initialManifest && !shadowed) {
          pluginAgent = findPluginSubagent(args?.subagentType, { ...options, manifest }) ?? pluginAgent;
        }
      }
      const handoff: Handoff = {
        manifest,
        hostDataDir: hostData,
        stateDir,
        revKeys,
        released: revKeys.length === 0,
        cleanupAbort: null,
      };

      const locked = lockedByPersisted || Boolean(pluginAgent && (pluginAgent.readonly === true || args?.readonly === true));
      const effectiveArgs = withEnforcedReadonlyArgs(args, locked, SubagentArgs);

      let agentId: string | undefined;
      let runnerCreated = false;
      try {
        const hadBefore = Boolean(resumeId && this.sessions?.has?.(resumeId));
        agentId = await withPinnedPluginManifest(
          manifest,
          () => super.createOrResumeSession(ctx, effectiveArgs),
        );
        runnerCreated = Boolean(!hadBefore && typeof agentId === 'string' && this.sessions?.has?.(agentId));
        if (locked && typeof agentId === 'string' && agentId) {
          const alreadyPersisted = persistedReadonly.has(agentId);
          recordPersistedReadonlySession(agentId, options);
          if (!alreadyPersisted) unstartedReadonlyIds.add(agentId);
        }
      } catch (error) {
        if (earlyAbortCleanup) earlyAbortCleanup();
        if (runnerCreated && typeof agentId === 'string') this.sessions?.delete?.(agentId);
        await releaseHandoffLease(handoff);
        throw error;
      }

      if (earlyAbortCleanup) earlyAbortCleanup();
      if (abortedDuringCreate || ctx?.signal?.aborted) {
        await releaseHandoffLease(handoff);
        return agentId;
      }

      if (typeof agentId === 'string' && agentId) {
        const runner = this.sessions?.get?.(agentId);
        attachRunnerLifecycle(agentId, runner, manifest);
        const previous = pendingCreationHandoffs.get(agentId);
        if (previous) await releaseHandoffLease(previous);
        pendingCreationHandoffs.set(agentId, handoff);
        if (ctx?.signal && typeof ctx.signal.addEventListener === 'function') {
          const onAbort = () => { void clearPendingHandoff(agentId); };
          const signal = ctx.signal;
          signal.addEventListener('abort', onAbort, { once: true });
          handoff.cleanupAbort = () => signal.removeEventListener('abort', onAbort);
          if (signal.aborted) await clearPendingHandoff(agentId);
        }
      } else {
        await releaseHandoffLease(handoff);
      }
      return agentId;
    }

    async runSession(ctx: Context, agentId: string, args: Args, runOptions: unknown) {
      if (isBuiltinSubagentType(args?.subagentType, options)) {
        return super.runSession(ctx, agentId, args, runOptions);
      }
      const liveRunner = typeof agentId === 'string' ? this.sessions?.get?.(agentId) : undefined;
      const runnerOwnsHandoff = Boolean(liveRunner && wrappedRunners.has(liveRunner));
      const inlineHandoff = !runnerOwnsHandoff && typeof agentId === 'string'
        ? pendingCreationHandoffs.get(agentId)
        : undefined;
      if (inlineHandoff) pendingCreationHandoffs.delete(agentId);

      try {
        const pendingManifest = typeof agentId === 'string' ? pendingCreationHandoffs.get(agentId)?.manifest : undefined;
        let manifest = inlineHandoff?.manifest ?? pendingManifest ?? (liveRunner ? runnerManifests.get(liveRunner) : undefined);
        const shadowed = !manifest && isShadowedCustomSubagent(args?.subagentType, args, options);
        const persistedReadonly = readPersistedReadonlySessions(options);
        const lockedByPersisted = Boolean(typeof agentId === 'string' && agentId && persistedReadonly.has(agentId));
        if (!manifest && !shadowed) {
          const candidate = readPluginManifestSnapshot(options);
          if (lockedByPersisted || findPluginSubagent(args?.subagentType, { ...options, manifest: candidate })) {
            manifest = candidate;
            attachRunnerLifecycle(agentId, liveRunner, manifest);
          }
        }
        const pluginAgent = manifest && !shadowed ? findPluginSubagent(args?.subagentType, { ...options, manifest }) : null;
        const isPluginSession = Boolean(
          inlineHandoff
          || pendingManifest
          || (liveRunner && runnerManifests.has(liveRunner))
          || pluginAgent
          || lockedByPersisted,
        );

        if (!isPluginSession) {
          return await super.runSession(ctx, agentId, args, runOptions);
        }

        const locked = lockedByPersisted || Boolean(pluginAgent && (pluginAgent.readonly === true || args?.readonly === true));
        if (locked && typeof agentId === 'string' && agentId) {
          recordPersistedReadonlySession(agentId, options);
          unstartedReadonlyIds.delete(agentId);
        }
        const effectiveArgs = withEnforcedReadonlyArgs(args, locked, SubagentArgs);
        const result = await withPinnedPluginManifest(
          manifest,
          () => super.runSession(ctx, agentId, effectiveArgs, runOptions),
        );
        if (runnerOwnsHandoff && result?.status === 'error') {
          await clearPendingHandoff(agentId);
        }
        return result;
      } catch (error) {
        if (runnerOwnsHandoff) await clearPendingHandoff(agentId);
        throw error;
      } finally {
        await releaseHandoffLease(inlineHandoff);
      }
    }

    releaseSession(agentId: string, ...rest: unknown[]) {
      if (typeof agentId === 'string' && unstartedReadonlyIds.delete(agentId)) {
        removePersistedReadonlySession(agentId, options);
      }
      void clearPendingHandoff(agentId);
      if (typeof super.releaseSession === 'function') {
        return super.releaseSession(agentId, ...rest);
      }
    }
  };
}

/** Inject plugin subagent role instructions and Box-readable plugin paths into child system prompts. */
export function wrapBuildSandSubagentSystemPrompt(originalBuildSandSubagentSystemPrompt: (args: Args) => string, options: Options = {}) {
  if (typeof originalBuildSandSubagentSystemPrompt !== 'function') {
    throw new TypeError('Missing Harness dependency: buildSandSubagentSystemPrompt');
  }
  return function buildSandSubagentSystemPromptWithPluginRole(args: Args = {}) {
    if (isBuiltinSubagentType(args.subagentType, options) || isShadowedCustomSubagent(args.subagentType, args, options)) {
      return originalBuildSandSubagentSystemPrompt(args);
    }
    const agent = findPluginSubagent(args.subagentType, options);
    if (!agent) return originalBuildSandSubagentSystemPrompt(args);
    const effectiveReadonly = args.readonly === true || agent.readonly === true;
    const base = originalBuildSandSubagentSystemPrompt({ ...args, readonly: effectiveReadonly });
    const header = [
      `## Plugin subagent role: ${agent.name}`,
      `Plugin: ${agent.pluginName} (${agent.pluginId})`,
      ...(agent.boxInstallPath ? [`Plugin root directory: ${agent.boxInstallPath}`] : []),
      ...(agent.boxAgentPath ? [`Agent definition file: ${agent.boxAgentPath}`] : []),
      ...(agent.tools.length ? [`Declared tools: ${agent.tools.join(', ')}`] : []),
      ...(effectiveReadonly ? ['Permission mode: readonly (read-only tools only; Shell and MCP mutations are disabled).'] : []),
    ].join('\n');
    return `${base}\n\n${header}\n\n${agent.prompt}`;
  };
}

/** Restrict readonly plugin subagent runners to the strict read-only tool allowlist; fail closed if unfilterable. */
export function wrapBuildTurnTools(originalBuildTurnTools: (host: RunnerHost, turn: unknown, props: unknown) => Toolset | (Tool[] & Toolset), options: Options = {}) {
  if (typeof originalBuildTurnTools !== 'function') {
    throw new TypeError('Missing Harness dependency: buildTurnTools');
  }
  return function buildTurnToolsWithPluginBoundaries(host: RunnerHost, turn: unknown, props: unknown) {
    const tools = originalBuildTurnTools(host, turn, props);
    if (!host?.isSubagentRunner) return tools;
    if (isBuiltinSubagentType(host.subagentType, options)) return tools;
    const transcriptId = typeof host.getTranscriptId === 'function' ? host.getTranscriptId() : host.subagentTranscriptId;
    const persisted = readPersistedReadonlySessions(options);
    const lockedBySession = typeof transcriptId === 'string' && transcriptId.length > 0 && persisted.has(transcriptId);
    const lockedByRegistry = Boolean(findPluginSubagent(host.subagentType, options)?.readonly);
    if (!lockedBySession && !lockedByRegistry) return tools;
    if (tools && typeof tools.transformToolsInPlace === 'function') {
      return tools.transformToolsInPlace(all => all.filter(isAllowedReadonlyTool));
    }
    if (Array.isArray(tools)) return tools.filter(isAllowedReadonlyTool);
    throw new Error('Cannot apply readonly tool allowlist to subagent toolset');
  };
}
