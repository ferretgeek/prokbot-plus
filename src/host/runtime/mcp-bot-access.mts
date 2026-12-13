const bindBot = Symbol('bindMcpBot');

type BotId = string | undefined;
type Provider = () => BotId;
type PluginId = string | number;
type ReadPolicy = (id: BotId) => Promise<{
  server(id: string | undefined): boolean;
  plugin(id: PluginId | undefined): boolean;
}>;
type StateJson = { success?: { servers?: { serverIdentifier: string }[] } };
type StateResult = { toJson(): StateJson; constructor: { fromJson(json: StateJson): unknown } };
type Identity = { agentId?: string };
type Call = { providerIdentifier?: string };
type Adapter = {
  getTools(...args: unknown[]): Promise<Call[]>;
  createStateExecutor(...args: unknown[]): { execute(...args: unknown[]): Promise<StateResult> };
  getCustomInstructions(...args: unknown[]): Promise<ReadonlyMap<string, string>>;
  resolveNeedsAuthSlot?(id: string): unknown;
  createExecutor(persist: unknown, spill: unknown, identity?: Identity, ...args: unknown[]):
    { execute(ctx: unknown, call: Call): unknown };
};
type Library = { McpResult: { fromJson(value: { permissionDenied: { error: string } }): unknown } };

// Only the Runner receives a filtered view. Other callers (notably draft sends)
// keep the shared adapter, but must supply their own identity at execution.
export function decorateMcpBotAccess(original: Adapter, { library, readPolicy }: { library: Library; readPolicy: ReadPolicy }) {
  function view(getBot?: Provider) {
    return {
      ...original,
      ...(getBot ? {
        async getTools(...args: unknown[]) {
          const tools = await original.getTools(...args);
          const policy = await readPolicy(getBot());
          return tools.filter(tool => policy.server(tool.providerIdentifier));
        },
        createStateExecutor(...args: unknown[]) {
          const executor = original.createStateExecutor(...args);
          return { async execute(...callArgs: unknown[]) {
            const result = await executor.execute(...callArgs);
            const json = result.toJson();
            if (!json.success) return result;
            const policy = await readPolicy(getBot());
            json.success.servers = (json.success.servers ?? []).filter(row => policy.server(row.serverIdentifier));
            return result.constructor.fromJson(json);
          } };
        },
        async getCustomInstructions(...args: unknown[]) {
          const instructions = await original.getCustomInstructions(...args);
          const policy = await readPolicy(getBot());
          return new Map([...instructions].filter(([id]) => policy.server(id)));
        },
      } : { [bindBot]: view }),
      async resolveNeedsAuthSlot(id: string) {
        return (await readPolicy(getBot?.())).server(id) ? original.resolveNeedsAuthSlot?.(id) : null;
      },
      createExecutor(persist: unknown, spill: unknown, identity?: Identity, ...args: unknown[]) {
        const audit = getBot ? { ...identity, get agentId() { return identity?.agentId ?? getBot(); } } : identity;
        const executor = original.createExecutor(persist, spill, audit, ...args);
        return { async execute(ctx: unknown, call: Call) {
          const id = call.providerIdentifier;
          if (id?.startsWith('host-')) {
            const actor = audit?.agentId;
            const owner = getBot?.();
            if (!(await readPolicy(actor)).server(id) || (getBot && actor !== owner && !(await readPolicy(owner)).server(id))) {
              return library.McpResult.fromJson({ permissionDenied: { error: 'Connector access denied for this Bot.' } });
            }
          }
          return executor.execute(ctx, call);
        } };
      },
    };
  }
  return view();
}

type Row = { serverIdentifier?: string; pluginId?: PluginId; id?: PluginId };
const accountMethods = ['setInstructions', 'logoutAccount', 'renameAccount', 'removeAccount'] as const;
type AccountArgs = { serverId: PluginId };
type Management = Record<typeof accountMethods[number], (args: AccountArgs) => Promise<Row[]>> & {
  listInstalled(): Promise<Row[]>;
  listPlugins(): Promise<Row[]>;
  getPlugin(id: PluginId): unknown;
  install(args: { id: PluginId }): Promise<Row[]>;
  uninstallPlugin(id: PluginId): unknown;
  removeServer(id: PluginId): Promise<{ servers: Row[] }>;
  authenticate(id: PluginId, ...args: unknown[]): unknown;
  add(args: { name: string }): Promise<Row[]>;
  restart(): Promise<Row[]>;
};

// Only Runner management tools use this view. The client and Host keep the original
// methods, including the global installed list. The Host uses numeric IDs for mutations.
export function decorateBotManagement(original: Management, readPolicy: ReadPolicy) {
  return { ...original, [bindBot](getBot: Provider) {
    const policy = () => readPolicy(getBot());
    async function visible(rows: Row[]) {
      const access = await policy();
      return rows.filter(row => access.server(row.serverIdentifier) && access.plugin(row.pluginId ?? row.id));
    }
    async function guard(id: PluginId) {
      const access = await policy();
      if (!access.plugin(id) || !access.server(String(id))) throw new Error('Connector access denied for this Bot.');
    }
    return {
      async listInstalled() { return visible(await original.listInstalled()); },
      async listPlugins() { const rows = await original.listPlugins(); const access = await policy(); return rows.filter(row => access.plugin(row.pluginId)); },
      async getPlugin(id: PluginId) { return (await policy()).plugin(id) ? original.getPlugin(id) : null; },
      async install(args: { id: PluginId }) { await guard(args.id); return visible(await original.install(args)); },
      async uninstallPlugin(id: PluginId) { await guard(id); return original.uninstallPlugin(id); },
      async removeServer(id: PluginId) { await guard(id); const r = await original.removeServer(id); return { ...r, servers: await visible(r.servers) }; },
      async authenticate(id: PluginId, ...args: unknown[]) { await guard(id); return original.authenticate(id, ...args); },
      async add(args: { name: string }) { if (!(await policy()).server(args.name)) throw new Error('Connector access denied for this Bot.'); return visible(await original.add(args)); },
      async restart() { return visible(await original.restart()); },
      ...Object.fromEntries(accountMethods.map(method => [method, async (args: AccountArgs) => {
        await guard(args.serverId); return visible(await original[method](args));
      }] as const)),
    };
  } };
}

type Bindable = { [bindBot]?(getBot: Provider): object };
type RunnerOptions = { getAgentId?: Provider; mcp?: Bindable; mcpManagement?: Bindable };
type Runner = {
  setMcp(adapter?: object): void;
  setMcpManagement(adapter?: object): void;
  setAgentIdProvider(provider?: Provider): void;
};
const bind = (adapter: Bindable | undefined, getBot: Provider) => adapter?.[bindBot] ? adapter[bindBot](getBot) : adapter;

// The generated Host also rebinds existing runners. A child receives its
// parent's already-scoped MCP object, which has no factory to widen its scope.
export function withMcpBotAccessRunner(Base: new (options: RunnerOptions) => Runner) {
  return class extends Base {
    #identity;
    constructor(options: RunnerOptions) {
      const identity = { provider: options.getAgentId };
      const getBot = () => identity.provider?.();
      super({ ...options, mcp: bind(options.mcp, getBot), mcpManagement: bind(options.mcpManagement, getBot) });
      this.#identity = identity;
    }
    setMcp(mcp?: Bindable) {
      super.setMcp(bind(mcp, () => this.#identity.provider?.()));
    }
    setMcpManagement(management?: Bindable) {
      super.setMcpManagement(bind(management, () => this.#identity.provider?.()));
    }
    setAgentIdProvider(provider?: Provider) {
      this.#identity.provider = provider;
      super.setAgentIdProvider(provider);
    }
  };
}
