import { randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  normalizeSubagentKey,
  PERMISSION_MODE_DEFAULT,
  PERMISSION_MODE_READONLY,
  RESERVED_SUBAGENT_NAMES,
} from '../server/cursor-plugins.mjs';
import {
  acquireHostLeases,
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

const manifestCacheByPath = new Map();
const readonlySessionsCacheByPath = new Map();

function defaultHostDataDir(env = process.env) {
  return resolve(env?.SAND_DATA_ROOT ?? join(env?.GROKBOT_STATE_DIR ?? '/research/state', 'host-data'));
}

function resolvedHostDataDir(options = {}) {
  return options.hostDataDir ? resolve(options.hostDataDir) : defaultHostDataDir(options.env);
}

function isAllowedReadonlyTool(tool) {
  if (!tool || typeof tool !== 'object') return false;
  if (tool.dynamicToolMetaRole) return false;
  return typeof tool.name === 'string' && READONLY_ALLOWED_TOOL_NAMES.has(tool.name);
}

function readJsonStatCached(filePath, cacheMap) {
  let stat;
  try {
    stat = statSync(filePath);
  } catch (error) {
    if (error.code === 'ENOENT') cacheMap.delete(filePath);
    return null;
  }
  const cacheKey = `${stat.ino}:${stat.size}:${stat.mtimeMs}`;
  const cached = cacheMap.get(filePath);
  if (cached && cached.key === cacheKey) return cached.value;
  try {
    const value = JSON.parse(readFileSync(filePath, 'utf8'));
    cacheMap.set(filePath, { key: cacheKey, value });
    return value;
  } catch {
    return null;
  }
}

function readonlySessionsPath(options = {}) {
  return join(resolvedHostDataDir(options), 'plugin-skills', 'readonly-subagent-sessions.json');
}

function parseReadonlySessionsPayload(raw) {
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(`Corrupt plugin readonly session lock store: ${error.message}`);
  }
  if (
    !parsed
    || typeof parsed !== 'object'
    || Array.isArray(parsed)
    || parsed.version !== 1
    || !Array.isArray(parsed.sessions)
  ) {
    throw new Error('Invalid or unsupported plugin readonly session lock store schema');
  }
  const set = new Set();
  for (const item of parsed.sessions) {
    if (typeof item !== 'string' || !item) {
      throw new Error('Invalid session entry in plugin readonly session lock store');
    }
    set.add(item);
  }
  return set;
}

/**
 * Read durable plugin-only readonly session IDs from `<hostDataDir>/plugin-skills/readonly-subagent-sessions.json`.
 * Returns an empty Set ONLY when the file does not yet exist (ENOENT); fails closed on any
 * read, parse, or schema error so a corrupted lock store can never downgrade a resumed session.
 */
export function readPersistedReadonlySessions(options = {}) {
  const filePath = readonlySessionsPath(options);
  let stat;
  try {
    stat = statSync(filePath);
  } catch (error) {
    if (error.code === 'ENOENT') {
      readonlySessionsCacheByPath.delete(filePath);
      return new Set();
    }
    throw new Error(`Unable to stat plugin readonly session lock store: ${error.message}`);
  }
  if (!stat.isFile()) {
    throw new Error('Plugin readonly session lock store is not a regular file');
  }
  const cacheKey = `${stat.ino}:${stat.size}:${stat.mtimeMs}`;
  const cached = readonlySessionsCacheByPath.get(filePath);
  if (cached && cached.key === cacheKey) return cached.value;
  let raw;
  try {
    raw = readFileSync(filePath, 'utf8');
  } catch (error) {
    throw new Error(`Unable to read plugin readonly session lock store: ${error.message}`);
  }
  const sessions = parseReadonlySessionsPayload(raw);
  readonlySessionsCacheByPath.set(filePath, { key: cacheKey, value: sessions });
  return sessions;
}

function recordPersistedReadonlySession(sessionId, options = {}) {
  if (typeof sessionId !== 'string' || !sessionId) return;
  const filePath = readonlySessionsPath(options);
  let existing = new Set();
  try {
    existing = parseReadonlySessionsPayload(readFileSync(filePath, 'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  if (existing.has(sessionId)) return;
  existing.add(sessionId);
  const next = [...existing];
  const dir = join(filePath, '..');
  mkdirSync(dir, { recursive: true, mode: 0o755 });
  const temp = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  writeFileSync(temp, `${JSON.stringify({ version: 1, sessions: next }, null, 2)}\n`, { mode: 0o600 });
  chmodSync(temp, 0o600);
  renameSync(temp, filePath);
  readonlySessionsCacheByPath.delete(filePath);
}

/**
 * Read the single-generation manifest snapshot (`plugins`, `skillCache`, `agents`).
 * Prefers an explicit/pinned snapshot so subagent prompt construction and Box sync stay on one generation.
 */
function readPluginManifestSnapshot(options = {}) {
  if (options.manifest && typeof options.manifest === 'object') return options.manifest;
  const pinned = currentPinnedPluginManifest();
  if (pinned && typeof pinned === 'object') return pinned;
  const activeTurnManifest = currentCursorPlugins()?.manifest;
  if (activeTurnManifest && typeof activeTurnManifest === 'object') return activeTurnManifest;
  const hostData = resolvedHostDataDir(options);
  const manifestPath = join(hostData, 'plugin-skills', 'cursor-plugins-manifest.json');
  const manifest = readJsonStatCached(manifestPath, manifestCacheByPath);
  if (manifest && Array.isArray(manifest.agents)) return manifest;
  const agentsPath = join(hostData, 'plugin-skills', 'cursor-agents.json');
  const legacyAgents = readJsonStatCached(agentsPath, manifestCacheByPath);
  if (legacyAgents && Array.isArray(legacyAgents.agents)) {
    return { ...(manifest ?? { plugins: [] }), agents: legacyAgents.agents };
  }
  return manifest ?? { plugins: [], agents: [] };
}

function normalizePluginAgents(rawAgents, resolvedHostData, env) {
  const seen = new Set();
  const agents = [];
  for (const entry of Array.isArray(rawAgents) ? rawAgents : []) {
    if (!entry || typeof entry !== 'object') continue;
    if (typeof entry.name !== 'string' || !entry.name.trim()) continue;
    if (typeof entry.prompt !== 'string' || !entry.prompt.trim()) continue;
    if (typeof entry.pluginId !== 'string' || !entry.pluginId.trim()) continue;
    const key = normalizeSubagentKey(entry.name);
    if (!key || RESERVED_SUBAGENT_NAMES.has(key) || seen.has(key)) continue;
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
 * Load active .cursor-plugin subagents from the single-generation manifest snapshot
 * (falling back to `<hostDataDir>/plugin-skills/cursor-agents.json`).
 */
export function loadPluginSubagents(options = {}) {
  const resolvedHostData = resolvedHostDataDir(options);
  const env = options.env ?? process.env;
  const manifest = readPluginManifestSnapshot(options);
  return normalizePluginAgents(manifest?.agents, resolvedHostData, env);
}

export function findPluginSubagent(subagentType, options = {}) {
  const key = normalizeSubagentKey(subagentType);
  if (!key || RESERVED_SUBAGENT_NAMES.has(key)) return null;
  return loadPluginSubagents(options).find(agent => agent.key === key) ?? null;
}

export function toCustomSubagentDefinition(agent) {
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

function isShadowedCustomSubagent(subagentType, args, options = {}) {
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
export function wrapBuildSubagentConfigs(originalBuildSubagentConfigs, options = {}) {
  if (typeof originalBuildSubagentConfigs !== 'function') {
    throw new TypeError('Missing Harness dependency: buildSubagentConfigs');
  }
  return function buildSubagentConfigsWithPluginAgents(args = {}) {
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

function withEnforcedReadonlyArgs(args, forceReadonly, SubagentArgs) {
  if (!args || !forceReadonly || args.readonly === true) return args;
  return typeof SubagentArgs === 'function'
    ? new SubagentArgs({ ...args, readonly: true })
    : { ...args, readonly: true };
}

function manifestRevisionKeys(manifest) {
  return (Array.isArray(manifest?.plugins) ? manifest.plugins : [])
    .filter(plugin => typeof plugin?.id === 'string' && plugin.id && typeof plugin?.revision === 'string' && plugin.revision)
    .map(plugin => `${plugin.id}/${plugin.revision.slice(0, 12)}`);
}

async function releaseHandoffLease(handoff) {
  if (!handoff || handoff.released) return;
  handoff.released = true;
  if (handoff.cleanupAbort) handoff.cleanupAbort();
  if (handoff.revKeys.length) {
    await releaseHostLeases(handoff.hostDataDir, handoff.revKeys);
  }
}

/**
 * Pin one single-generation plugin manifest ONLY for confirmed plugin subagents, tie runner-bound
 * snapshots to WeakMap<runner, manifest> so they release automatically with the runner, hold a
 * Host revision lease from creation through runSession (or cancellation), and persist readonly
 * locks per confirmed plugin session ID so hot edits, disables, or restarts never widen permissions.
 */
export function wrapSandSubagentHostAdapter(OriginalAdapter, SubagentArgs, options = {}) {
  if (typeof OriginalAdapter !== 'function') {
    throw new TypeError('Missing Harness dependency: SandSubagentHostAdapter');
  }
  const runnerManifests = new WeakMap();
  const wrappedRunners = new WeakSet();
  const pendingCreationHandoffs = new Map();

  const clearPendingHandoff = async agentId => {
    const handoff = typeof agentId === 'string' ? pendingCreationHandoffs.get(agentId) : undefined;
    if (!handoff) return;
    pendingCreationHandoffs.delete(agentId);
    await releaseHandoffLease(handoff);
  };

  const attachRunnerLifecycle = (agentId, runner, fallbackManifest) => {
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
    async createOrResumeSession(ctx, args) {
      // Fail closed immediately if the readonly lock store exists and is corrupt/unreadable.
      const persistedReadonly = readPersistedReadonlySessions(options);
      const resumeId = typeof args?.resumeAgentId === 'string' && args.resumeAgentId ? args.resumeAgentId : '';
      const liveRunner = resumeId ? this.sessions?.get?.(resumeId) : undefined;
      const existingPinned = (liveRunner && runnerManifests.get(liveRunner))
        || (resumeId ? pendingCreationHandoffs.get(resumeId)?.manifest : undefined);
      const manifest = existingPinned ?? readPluginManifestSnapshot(options);
      const shadowed = !existingPinned && isShadowedCustomSubagent(args?.subagentType, args, options);
      const pluginAgent = shadowed ? null : findPluginSubagent(args?.subagentType, { ...options, manifest });
      const lockedByPersisted = Boolean(resumeId && persistedReadonly.has(resumeId));
      const isPluginSession = Boolean(existingPinned || pluginAgent || lockedByPersisted);

      if (!isPluginSession) {
        return super.createOrResumeSession(ctx, args);
      }

      const locked = lockedByPersisted || Boolean(pluginAgent && (pluginAgent.readonly === true || args?.readonly === true));
      const effectiveArgs = withEnforcedReadonlyArgs(args, locked, SubagentArgs);
      const hostData = resolvedHostDataDir(options);
      const revKeys = manifestRevisionKeys(manifest);
      const handoff = { manifest, hostDataDir: hostData, revKeys, released: false, cleanupAbort: null };

      let abortedDuringCreate = Boolean(ctx?.signal?.aborted);
      let earlyAbortCleanup = null;
      if (ctx?.signal && typeof ctx.signal.addEventListener === 'function' && !abortedDuringCreate) {
        const onEarlyAbort = () => { abortedDuringCreate = true; };
        ctx.signal.addEventListener('abort', onEarlyAbort, { once: true });
        earlyAbortCleanup = () => ctx.signal.removeEventListener('abort', onEarlyAbort);
      }

      if (revKeys.length && !abortedDuringCreate) await acquireHostLeases(hostData, revKeys);
      else handoff.released = true;

      let agentId;
      let runnerCreated = false;
      try {
        const hadBefore = Boolean(resumeId && this.sessions?.has?.(resumeId));
        agentId = await withPinnedPluginManifest(
          manifest,
          () => super.createOrResumeSession(ctx, effectiveArgs),
        );
        runnerCreated = Boolean(!hadBefore && typeof agentId === 'string' && this.sessions?.has?.(agentId));
        if (locked && typeof agentId === 'string' && agentId) {
          recordPersistedReadonlySession(agentId, options);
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
          ctx.signal.addEventListener('abort', onAbort, { once: true });
          handoff.cleanupAbort = () => ctx.signal.removeEventListener('abort', onAbort);
          if (ctx.signal.aborted) await clearPendingHandoff(agentId);
        }
      } else {
        await releaseHandoffLease(handoff);
      }
      return agentId;
    }

    async runSession(ctx, agentId, args, runOptions) {
      const liveRunner = typeof agentId === 'string' ? this.sessions?.get?.(agentId) : undefined;
      const runnerOwnsHandoff = Boolean(liveRunner && wrappedRunners.has(liveRunner));
      const inlineHandoff = !runnerOwnsHandoff && typeof agentId === 'string'
        ? pendingCreationHandoffs.get(agentId)
        : undefined;
      if (inlineHandoff) pendingCreationHandoffs.delete(agentId);

      try {
        const persistedReadonly = readPersistedReadonlySessions(options);
        const pendingManifest = typeof agentId === 'string' ? pendingCreationHandoffs.get(agentId)?.manifest : undefined;
        let manifest = inlineHandoff?.manifest ?? pendingManifest ?? (liveRunner ? runnerManifests.get(liveRunner) : undefined);
        const lockedByPersisted = Boolean(typeof agentId === 'string' && agentId && persistedReadonly.has(agentId));
        const shadowed = !manifest && !lockedByPersisted && isShadowedCustomSubagent(args?.subagentType, args, options);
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

    releaseSession(agentId, ...rest) {
      void clearPendingHandoff(agentId);
      if (typeof super.releaseSession === 'function') {
        return super.releaseSession(agentId, ...rest);
      }
    }
  };
}

/** Inject plugin subagent role instructions and Box-readable plugin paths into child system prompts. */
export function wrapBuildSandSubagentSystemPrompt(originalBuildSandSubagentSystemPrompt, options = {}) {
  if (typeof originalBuildSandSubagentSystemPrompt !== 'function') {
    throw new TypeError('Missing Harness dependency: buildSandSubagentSystemPrompt');
  }
  return function buildSandSubagentSystemPromptWithPluginRole(args = {}) {
    if (isShadowedCustomSubagent(args.subagentType, args, options)) {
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
export function wrapBuildTurnTools(originalBuildTurnTools, options = {}) {
  if (typeof originalBuildTurnTools !== 'function') {
    throw new TypeError('Missing Harness dependency: buildTurnTools');
  }
  return function buildTurnToolsWithPluginBoundaries(host, turn, props) {
    const tools = originalBuildTurnTools(host, turn, props);
    if (!host?.isSubagentRunner) return tools;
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
