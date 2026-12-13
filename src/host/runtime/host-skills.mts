import { join, resolve } from 'node:path';
import { readFileSync } from 'node:fs';
import { currentManagedSkills, refreshManagedSkills } from './skill-files.mjs';
import type { ConnectorRow } from '../server/connectors-store.mjs';
import { currentCursorPlugins } from './cursor-plugin-files.mjs';

type Snapshot = Awaited<ReturnType<typeof refreshManagedSkills>>;
type PluginPaths = NonNullable<ReturnType<typeof currentCursorPlugins>>['paths'];
type Skill = { id: string; source: string; filePath: string; pluginId?: string };
export type SkillStore = {
  list(): Skill[];
  get(id: string): Skill | null | undefined;
  setPluginExecutionPaths?(paths: PluginPaths): void;
  setAvailableTools?(names: Iterable<string>): void;
};
type Context = { host: { log(message: string): void }; onStop(dispose: () => Promise<void>): void };
type Catalog = { connectors?: Pick<ConnectorRow, 'id' | 'enabled' | 'installed' | 'connectionStatus' | 'tools' | 'disabledTools'>[] };

const defaultHostData = () => process.env.SAND_DATA_ROOT ?? join(process.env.GROKBOT_STATE_DIR ?? '/research/state', 'host-data');

export async function startLocalManagedSkills(context: Context) {
  let snapshot: Snapshot;
  let disposed = false;
  let pending: Promise<unknown> = Promise.resolve();
  const refresh = () => {
    const next = pending.catch(() => {}).then(async () => {
      if (!disposed) snapshot = await refreshManagedSkills();
      return snapshot;
    });
    pending = next;
    return next;
  };
  await refresh();
  const timer = setInterval(() => refresh().catch(error => context.host.log(`[skills] ${error.name}`)), 2000);
  timer.unref();
  const dispose = async () => { disposed = true; clearInterval(timer); await pending.catch(() => {}); };
  context.onStop(dispose);
  return { dispose, refresh,
    skillsCatalog: async () => { await refresh(); return snapshot.skills.map(skill => ({
      id: skill.id, name: skill.name, description: skill.description, source: 'managed', publisher: 'Host',
    })); },
    ensureManagedSkill: async (id: string) => { await refresh(); return snapshot.skills.some(skill => skill.id === id); },
    resolveTeamRules: async () => { await refresh(); return []; },
  };
}

/** Each Runner filters its own skill catalog with the tools assembled for that turn. */
export function withSkillDependencies<T extends SkillStore | undefined>(store: T, dataOrOptions: string | { data?: string; host?: string } | undefined = process.env.GROKBOT_DATA_DIR) {
  if (!store) return store;
  const data = dataOrOptions && typeof dataOrOptions === 'object' ? dataOrOptions.data : dataOrOptions;
  const host = dataOrOptions && typeof dataOrOptions === 'object' && dataOrOptions.host
    ? dataOrOptions.host
    : defaultHostData();
  let tools = new Set<string>();
  let explicitPluginPaths: PluginPaths = new Map();
  const json = (path: string, fallback: Catalog): Catalog => { try { return JSON.parse(readFileSync(path, 'utf8')); } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return fallback; throw e;
  } };
  function activePluginPaths() {
    return currentCursorPlugins()?.paths ?? explicitPluginPaths;
  }
  function rewritePluginSkill(skill: Skill | null | undefined, pluginPaths = activePluginPaths()) {
    if (!skill || skill.source !== 'plugin') return skill;
    const hasTurnOverride = currentCursorPlugins() !== undefined;
    if (!hasTurnOverride && !pluginPaths.size) return skill;
    const entry = skill.pluginId === undefined ? undefined : pluginPaths.get(skill.pluginId);
    const localCursorRoot = resolve(join(host, 'plugins', 'cursor-plugins'));
    const skillPath = resolve(skill.filePath);
    if (!entry) return skillPath.startsWith(`${localCursorRoot}/`) ? null : skill;
    const hostRoot = resolve(entry.hostInstallPath);
    if (!skillPath.startsWith(`${hostRoot}/`)) return null;
    if (entry.boxInstallPath === hostRoot) return skill;
    return { ...skill, filePath: `${entry.boxInstallPath}/${skillPath.slice(hostRoot.length + 1)}` };
  }
  const pinnedStore = (): SkillStore => {
    const managed = currentManagedSkills();
    const plugins = currentCursorPlugins();
    const descriptors: PropertyDescriptorMap = {};
    if (managed) descriptors.readManagedSkillsIndex = { value: () => managed.index };
    if (plugins?.index) descriptors.readPluginSkillsIndex = { value: () => plugins.index };
    return Object.keys(descriptors).length ? Object.create(store, descriptors) : store;
  };
  function list() {
    const managed = currentManagedSkills();
    const pluginPaths = activePluginPaths();
    const view = pinnedStore();
    if (!managed) return view.list().map(skill => rewritePluginSkill(skill, pluginPaths)).filter(Boolean);
    const { index, paths } = managed;
    const dependencies = new Map(index.skills.map(skill => [skill.id, skill.requiresTools ?? []]));
    const enabled = new Set(tools);
    if (data === undefined) throw new TypeError('Missing GROKBOT_DATA_DIR for connector catalog');
    const connectors = json(join(data, 'connectors/catalog.json'), { connectors: [] });
    for (const connector of connectors.connectors ?? []) if (connector.enabled && connector.installed &&
      connector.connectionStatus === 'connected') for (const tool of connector.tools ?? []) {
      if (!(connector.disabledTools ?? []).includes(tool.name)) enabled.add(`mcp.${connector.id}.${tool.name}`);
    }
    return view.list().filter(skill => {
      if (skill.source !== 'managed') return true;
      if (!paths.has(skill.id)) return false;
      const required = dependencies.get(skill.id);
      if (!required) throw new TypeError('Missing managed skill dependencies');
      return required.every(name => enabled.has(name));
    })
      .map(skill => skill.source === 'managed' ? { ...skill, filePath: paths.get(skill.id) } : rewritePluginSkill(skill, pluginPaths))
      .filter(Boolean);
  }
  return new Proxy(store, { get(target, key) {
    if (key === 'setAvailableTools') return (names: Iterable<string>) => { tools = new Set(names); };
    if (key === 'setPluginExecutionPaths') return (value?: PluginPaths) => { explicitPluginPaths = value ?? new Map(); };
    if (key === 'list') return list;
    if (key === 'get') return (id: string) => rewritePluginSkill(pinnedStore().get(id));
    const value: unknown = Reflect.get(target, key); return typeof value === 'function' ? value.bind(target) : value;
  } });
}
