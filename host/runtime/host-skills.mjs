import { join } from 'node:path';
import { readFileSync } from 'node:fs';
import { currentManagedSkills, refreshManagedSkills } from './skill-files.mjs';

export async function startLocalManagedSkills(context) {
  let snapshot, disposed = false, pending = Promise.resolve();
  const refresh = () => pending = pending.catch(() => {}).then(async () => {
    if (!disposed) snapshot = await refreshManagedSkills();
    return snapshot;
  });
  await refresh();
  const timer = setInterval(() => refresh().catch(error => context.host.log(`[skills] ${error.name}`)), 2000);
  timer.unref();
  const dispose = async () => { disposed = true; clearInterval(timer); await pending.catch(() => {}); };
  context.onStop(dispose);
  return { dispose, refresh,
    skillsCatalog: async () => { await refresh(); return snapshot.skills.map(skill => ({
      id: skill.id, name: skill.name, description: skill.description, source: 'managed', publisher: 'Host',
    })); },
    ensureManagedSkill: async id => { await refresh(); return snapshot.skills.some(skill => skill.id === id); },
    resolveTeamRules: async () => { await refresh(); return []; },
  };
}

/** Each Runner filters its own skill catalog with the tools assembled for that turn. */
export function withSkillDependencies(store, data = process.env.GROKBOT_DATA_DIR) {
  if (!store) return store;
  let tools = new Set();
  const json = (path, fallback) => { try { return JSON.parse(readFileSync(path, 'utf8')); } catch (e) {
    if (e.code === 'ENOENT') return fallback; throw e;
  } };
  function list() {
    const managed = currentManagedSkills();
    if (!managed) return store.list();
    const { index, paths } = managed;
    // Let the original store apply its precedence rules using the pinned index.
    const view = Object.create(store, { readManagedSkillsIndex: { value: () => index } });
    const dependencies = new Map(index.skills.map(skill => [skill.id, skill.requiresTools ?? []]));
    const enabled = new Set(tools);
    const connectors = json(join(data, 'connectors/catalog.json'), { connectors: [] });
    for (const connector of connectors.connectors ?? []) if (connector.enabled && connector.installed &&
      connector.connectionStatus === 'connected') for (const tool of connector.tools ?? []) {
      if (!(connector.disabledTools ?? []).includes(tool.name)) enabled.add(`mcp.${connector.id}.${tool.name}`);
    }
    return view.list().filter(skill => skill.source !== 'managed' ||
      (paths.has(skill.id) && dependencies.get(skill.id).every(name => enabled.has(name))))
      .map(skill => skill.source === 'managed' ? { ...skill, filePath: paths.get(skill.id) } : skill);
  }
  return new Proxy(store, { get(target, key) {
    if (key === 'setAvailableTools') return names => { tools = new Set(names); };
    if (key === 'list') return list;
    const value = Reflect.get(target, key); return typeof value === 'function' ? value.bind(target) : value;
  } });
}
