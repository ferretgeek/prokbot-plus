import { type ApplicationOptions, createBoxApplications } from './box-applications.mjs';
import { createRemoteMcp } from './host-mcp-remote.mjs';
import { watchFile, unwatchFile } from 'node:fs';
import { readFile, writeFile, rename } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { decorateNativeMcp } from './native-mcp.mjs';
import { decorateBotManagement, decorateMcpBotAccess } from './mcp-bot-access.mjs';
import { createLocalSkillPublish } from './sharing-client.mjs';
import type { Grants } from './native-desktop.mjs';

type Stdio = { command: string; args: string[]; env?: Record<string, string> };
type Config = { mcpServers: Record<string, Stdio> };
type BoxExec = ApplicationOptions['exec'] & { loadServers(value: string): Promise<unknown> };
type Remote = Extract<Awaited<ReturnType<typeof createRemoteMcp>>, { enabled: true }>;
type RemoteSnapshot = ReturnType<Remote['snapshot']>;
type LocalDisplay = {
  id: string; name: string; serverIdentifier: string; config: Stdio;
  isTeamServer: boolean; disabledByTeamAdminPolicy: boolean;
};
type Display = LocalDisplay | RemoteSnapshot['display']['servers'][number];
type HostOptions = {
  accountConfigProvider(): Promise<{ mcpServers: Record<string, Stdio | RemoteSnapshot['config']['mcpServers'][string]> }>;
  accountDisplayConfigProvider(): Promise<{ servers: Display[] }>;
  effectivePluginsProvider: Remote['effective'];
  fetchMarketplacePlugins: Remote['fetchMarketplacePlugins'];
  marketplace?: Remote['marketplace'];
  accountMcpWriter?: Remote['writer'];
  backendMcpExec: Remote['backend'] | Record<string, () => Promise<never>>;
  boxMcpExec: BoxExec;
  settingsStore: unknown;
  resolveToolsAtTurnStart: true;
  onServersMutated(): void;
  log(message: string): void;
};
type NativeOptions = Parameters<typeof decorateNativeMcp>[1];
type HostMcp = {
  mcp: Parameters<typeof decorateNativeMcp>[0];
  management: Parameters<typeof decorateBotManagement>[0];
  plugins: { listServers(): Promise<{ servers: { id: string; name: string; status?: string; toolCount?: number }[] }> };
  listBoxServers(names: string[]): unknown;
  noteAuthCompletedElsewhere: unknown;
  dispose(): Promise<void> | void;
};
type Library = ApplicationOptions['library'] & NativeOptions['library'] & {
  createBoxSandMcpExec(box: ApplicationOptions['box']): BoxExec;
  createHostMcp(options: HostOptions): HostMcp;
};
type Context = {
  deps: { 'forever-box': { box: ApplicationOptions['box'] }; 'local-tool-permission': Grants; settings?: unknown };
  host: { log(message: string): void };
  onStop(callback: () => Promise<void>): void;
};
type Listener = (event: { servers: [] }) => void;
type ReadPolicy = Parameters<typeof decorateBotManagement>[1];

const empty = (): Config => ({ mcpServers: {} });
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const stringArgs = (args: unknown): args is string[] =>
  Array.isArray(args) && !args.some(arg => typeof arg !== 'string');
const stringEnv = (env: unknown): env is Record<string, string> =>
  object(env) && !Object.values(env).some(v => typeof v !== 'string');

export function validateLocalMcp(value: unknown): Config {
  if (!object(value) || !object(value.mcpServers)) throw new Error('Expected {mcpServers:{...}}');
  const servers: Config['mcpServers'] = {};
  for (const [name, config] of Object.entries(value.mcpServers)) {
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/.test(name)) throw new Error('Invalid local MCP server name');
    if (name === 'cursor-box-computer') throw new Error('cursor-box-computer is reserved by the original Harness');
    if (!object(config) || typeof config.command !== 'string' || !config.command.trim() ||
        Object.keys(config).some(key => !['command', 'args', 'env'].includes(key)) ||
        (config.args !== undefined && !stringArgs(config.args)) ||
        (config.env !== undefined && !stringEnv(config.env))) {
      throw new Error(`Invalid stdio configuration for ${name}; supported fields: command, args, env`);
    }
    servers[name] = { command: config.command, args: config.args ?? [], ...(config.env ? { env: config.env } : {}) };
  }
  return { mcpServers: servers };
}

async function jsonFile(path: string, fallback: unknown): Promise<unknown> {
  try { return JSON.parse(await readFile(path, 'utf8')); }
  catch (error) {
    if (object(error) && error.code === 'ENOENT') return fallback;
    if (error instanceof SyntaxError) throw new Error('Local MCP JSON is invalid');
    throw error;
  }
}
async function atomicJson(path: string, value: unknown) {
  const temporary = `${path}.${process.pid}.tmp`;
  await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  await rename(temporary, path);
}
const idFor = (name: string) => (BigInt(`0x${createHash('sha256').update(`local-mcp:${name}`).digest('hex').slice(0, 15)}`) + 1n).toString();

/** One config owner per Exec; retain original manager, tools, settings and transport. */
export async function startLocalHostMcp(
  context: Context, library: Library,
  { nativeEnabled = () => true, permission = () => context.deps['local-tool-permission'] }:
    { nativeEnabled?: () => boolean; permission?: NativeOptions['permission'] } = {},
) {
  const stateDir = process.env.GROKBOT_STATE_DIR ?? '/research/state';
  const configPath = join(stateDir, 'mcp.json');
  const ownerPath = join(stateDir, 'mcp-owned.json');
  const statusPath = join(stateDir, 'mcp-status.json');
  const lastGoodPath = join(stateDir, 'mcp-last-good.json');
  const listeners = new Set<Listener>();
  let config = empty();
  let requested: Config;
  let startupError: unknown;
  try { requested = validateLocalMcp(await jsonFile(configPath, empty())); }
  catch (error) {
    startupError = error;
    requested = await jsonFile(lastGoodPath, empty()).then(validateLocalMcp).catch(() => empty());
  }
  let owned = new Set(await jsonFile(ownerPath, []) as string[]);
  let stopped = false;
  let revision = 0;
  let rejected = false;
  let operations = Promise.resolve();
  let registryOperations: Promise<unknown> = Promise.resolve();
  const log = (message: string) => context.host.log(`[local-mcp] ${message}`);
  const boxExec = library.createBoxSandMcpExec(context.deps['forever-box'].box);
  let appServers: Config['mcpServers'] = {};
  let requestedServers = empty();
  const guardedExec = {
    ...boxExec,
    loadServers: (value: string) => {
      const run = registryOperations.catch(() => {}).then(async () => {
        requestedServers = JSON.parse(value);
        const serialized = JSON.stringify({ mcpServers: { ...requestedServers.mcpServers, ...appServers } });
        const registered = await boxExec.listTools([]);
        const foreign = registered.filter(server => !owned.has(server.serverIdentifier));
        if (foreign.length) throw new Error(`Exec has services outside this Host's ownership: ${foreign.map(s => s.serverIdentifier).join(', ')}`);
        const registeredConfig: Config = JSON.parse(serialized);
        const nextNames = Object.keys(registeredConfig.mcpServers);
        // Record intent first so interrupted loads remain recoverable on restart.
        owned = new Set([...owned, ...nextNames]);
        await atomicJson(ownerPath, [...owned]);
        const result = await boxExec.loadServers(serialized);
        owned = new Set(nextNames);
        await atomicJson(ownerPath, [...owned]);
        return result;
      });
      registryOperations = run;
      return run;
    },
  };
  const applications = createBoxApplications({ box: context.deps['forever-box'].box, library, exec: boxExec,
    updateRegistry: async servers => { appServers = servers; await guardedExec.loadServers(JSON.stringify(requestedServers)); } });
  const emit = () => { for (const listener of listeners) listener({ servers: [] }); };
  const unavailable = async () => { throw new Error('This local Host supports configured stdio MCP services; account services are unavailable'); };
  const backendMcpExec = new Proxy({}, { get: (_, name) => name === 'then' ? undefined : unavailable });
  const remote = await createRemoteMcp(library);
  if (remote.enabled) await remote.refresh().catch(() => log('connector service is starting; retry scheduled'));
  const hostMcp = library.createHostMcp({
    accountConfigProvider: async () => ({mcpServers:{...config.mcpServers,...remote.snapshot().config.mcpServers}}),
    accountDisplayConfigProvider: async () => ({ servers: Object.entries(config.mcpServers).map<Display>(([name, entry]) => ({
      id: idFor(name), name, serverIdentifier: name, config: entry,
      isTeamServer: false, disabledByTeamAdminPolicy: false,
    })).concat(remote.snapshot().display.servers) }),
    effectivePluginsProvider: remote.enabled ? remote.effective : async () => [],
    fetchMarketplacePlugins: remote.enabled ? remote.fetchMarketplacePlugins : async () => ({ plugins: [] }),
    ...(remote.enabled ? { marketplace: remote.marketplace, accountMcpWriter: remote.writer } : {}),
    backendMcpExec: remote.enabled ? remote.backend : backendMcpExec, boxMcpExec: guardedExec,
    settingsStore: context.deps.settings, resolveToolsAtTurnStart: true,
    onServersMutated: emit, log,
  });
  async function apply(next: Config) {
    // Explicitly push empty configurations too; a newly created discovery cache
    // otherwise skips its first empty set and could retain pre-restart services.
    await guardedExec.loadServers(JSON.stringify(next));
    config = next;
    await hostMcp.management.restart();
    const state = await hostMcp.plugins.listServers();
    await atomicJson(lastGoodPath, config);
    revision++;
    rejected = false;
    await atomicJson(statusPath, { ready: true, pid: process.pid, revision,
      updatedAt: new Date().toISOString(), servers: state.servers.map(({ id, name, status, toolCount }) => ({ id, name, status, toolCount })) });
    log(`configuration applied: revision=${revision}, servers=${Object.keys(config.mcpServers).join(',') || '(empty)'}`);
    emit();
  }
  async function reject(error: unknown) {
    const message = object(error) ? error.message : undefined;
    rejected = true;
    // Never log config values; env entries may contain credentials.
    log(`configuration rejected: ${message}`);
    await atomicJson(statusPath, { ready: false, pid: process.pid, revision,
      updatedAt: new Date().toISOString(), error: message, retainedServers: Object.keys(config.mcpServers) });
  }
  const reload = () => {
    operations = operations.catch(() => {}).then(async () => {
      if (stopped) return;
      try {
        const next = validateLocalMcp(await jsonFile(configPath, empty()));
        if (rejected || JSON.stringify(next) !== JSON.stringify(config)) await apply(next);
      } catch (error) {
        await reject(error);
      }
    });
  };
  try { await apply(requested); if (startupError) await reject(startupError); }
  catch (error) { await reject(error); }
  watchFile(configPath, { interval: 500, persistent: false }, reload);
  let refreshing = false;
  const remoteTimer = remote.enabled ? setInterval(() => {
    if (refreshing || stopped) return;
    refreshing = true;
    operations = operations.catch(() => {}).then(async () => {
      if (await remote.refresh()) { await hostMcp.management.restart(); emit(); }
    }).catch(() => {}).finally(() => { refreshing = false; });
  }, 2000) : null;
  remoteTimer?.unref();
  if (remote.enabled) {
    const localInstructions = hostMcp.mcp.getCustomInstructions;
    hostMcp.mcp.getCustomInstructions = async () => new Map([
      ...await localInstructions(), ...Object.entries(await remote.instructions())
        .filter(([id]) => Object.hasOwn(remote.snapshot().config.mcpServers, id)),
    ]);
  }
  context.onStop(async () => {
    stopped = true;
    if (remoteTimer) clearInterval(remoteTimer);
    unwatchFile(configPath, reload);
    await operations;
    await registryOperations.catch(() => {});
    listeners.clear();
    await applications.close();
    await hostMcp.dispose();
  });
  const nativeMcp = await decorateNativeMcp(hostMcp.mcp, { library, enabled: nativeEnabled, permission });
  async function readPolicy(agentId?: string): ReturnType<ReadPolicy> {
    let denied: { servers: readonly (string | undefined)[]; inactive: readonly (string | undefined)[]; plugins: string[] } | undefined;
    try { if (remote.enabled) denied = await remote.request('bot-access', { agentId }); }
    catch { /* Remote tools stay hidden until the current policy can be read. */ }
    const local = (id?: string) => Object.hasOwn(config.mcpServers, String(id)) &&
      !Object.hasOwn(remote.snapshot().config.mcpServers, String(id));
    return {
      server: id => denied
        ? !denied.servers.includes(id) && (!denied.inactive.includes(id) || local(id))
        : local(id) || !id?.startsWith('host-'),
      plugin: id => denied ? !denied.plugins.includes(String(id)) : Object.keys(config.mcpServers).some(key => local(key) && idFor(key) === String(id)),
    };
  }
  return {
    mcp: remote.enabled ? decorateMcpBotAccess(nativeMcp, { library, readPolicy }) : nativeMcp,
    applicationRpc: applications.rpc,
    management: remote.enabled ? decorateBotManagement(hostMcp.management, readPolicy) : hostMcp.management,
    plugins: hostMcp.plugins,
    listBoxServers: (names: string[]) => hostMcp.listBoxServers(names),
    subscribeToAuthCompletion: () => () => {},
    noteAuthCompletedElsewhere: hostMcp.noteAuthCompletedElsewhere,
    subscribeToServersUpdated: (listener: Listener) => { listeners.add(listener); return () => listeners.delete(listener); },
    syncPluginSkills: async () => remote.enabled ? remote.request('sync-skills') : [], pluginSyncStatus: () => ({ authBlocked: [] }),
    skillPublish: await createLocalSkillPublish(),
  };
}
