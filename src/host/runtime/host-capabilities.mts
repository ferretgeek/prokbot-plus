import { join } from 'node:path';
import { readJson } from '../server/storage.mjs';
import { defaultHarnessSettings, validateHarnessSettings } from '../server/harness-settings.mjs';

type Settings = ReturnType<typeof validateHarnessSettings>;
type Listener = (settings: Settings) => void;
type Experiments = { checkFeatureGate(name: string, ...args: unknown[]): boolean };
type Enable = (value: boolean) => void;
type MemoryContext = {
  deps: { experiments: { pinGateOnAuthenticatedBootstrap(name: string, callback: Enable): () => void } };
  onStop(callback: () => void): void;
};
type MemoryService = { synthesisService?: { dispose(): void } | null };

const controlled: Partial<Record<string, keyof Settings>> = {
  sand_browser_use_subagent: 'browserUse', sand_user_form: 'userForm',
  agent_prompted_cookie_sync: 'browserLoginImport',
  sand_teach_by_demonstration: 'teachTask',
};
const disabled = new Set(['sand_draft_external_message', 'grok_bot_stripe_link', 'sand_voice_call']);

/** Original stateful services keep their lifetime; only local feature decisions change. */
export async function createLocalCapabilities(directory: string) {
  const filename = join(directory, 'harness-settings.json');
  let settings: Settings = { ...defaultHarnessSettings };
  let stopped = false;
  let reading = false;
  const listeners = new Set<Listener>();
  async function refresh() {
    if (stopped || reading) return;
    reading = true;
    try {
      const stored = await readJson(filename, null) as { settings?: Record<string, unknown> } | null;
      const next = validateHarnessSettings(stored?.settings ?? defaultHarnessSettings);
      if (JSON.stringify(next) !== JSON.stringify(settings)) {
        settings = next;
        for (const listener of listeners) listener(settings);
      }
    } finally { reading = false; }
  }
  await refresh();
  const timer = setInterval(() => refresh().catch(error => console.warn('[capabilities]', error.name)), 1000);
  timer.unref();
  return {
    get: () => ({ ...settings }), refresh,
    subscribe(listener: Listener) { listeners.add(listener); return () => listeners.delete(listener); },
    experiments<T extends Experiments>(original: T) {
      return new Proxy(original, { get(target, key) {
        if (key === 'checkFeatureGate') return (name: string, ...args: unknown[]) => {
          if (name === 'sand_share_bot') return true;
          const setting = controlled[name];
          if (setting) return settings[setting];
          return disabled.has(name) ? false : target.checkFeatureGate(name, ...args);
        };
        const value: unknown = Reflect.get(target, key); return typeof value === 'function' ? value.bind(target) : value;
      } });
    },
    close() { stopped = true; clearInterval(timer); listeners.clear(); },
  };
}

export async function startLocalMemory<C extends MemoryContext, S extends MemoryService>(
  context: C, extension: { start(context: C): Promise<S> },
  capabilities: Pick<Awaited<ReturnType<typeof createLocalCapabilities>>, 'get' | 'subscribe'>,
) {
  let enable: Enable | undefined;
  const experiments = new Proxy(context.deps.experiments, { get(target, key) {
    if (key === 'pinGateOnAuthenticatedBootstrap') return (name: string, callback: Enable) => {
      if (name === 'sand_memory_dreaming') { enable = callback; return () => {}; }
      return target.pinGateOnAuthenticatedBootstrap(name, callback);
    };
    const value: unknown = Reflect.get(target, key); return typeof value === 'function' ? value.bind(target) : value;
  } });
  const service = await extension.start({ ...context, deps: { ...context.deps, experiments } });
  const apply = ({ dreaming }: Settings) => {
    if (dreaming) enable?.(true);
    else {
      service.synthesisService?.dispose();
      service.synthesisService = null;
    }
  };
  apply(capabilities.get());
  context.onStop(capabilities.subscribe(apply));
  return service;
}
