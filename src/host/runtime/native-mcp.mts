import { createHash } from 'node:crypto';
import { type Computer, createNativeDesktop, type DesktopOptions, type DesktopResult } from './native-desktop.mjs';

import type { decorateMcpBotAccess } from './mcp-bot-access.mjs';
import type { createRemoteMcp } from './host-mcp-remote.mjs';

type Library = Parameters<typeof createRemoteMcp>[0] & { sandTurnDirectionEpochKey?: unknown };
type Context = { signal?: AbortSignal; get(key: unknown): unknown };
type Call = { providerIdentifier: string; toolName: string; toolCallId: string; args?: Record<string, unknown> };
type Backend = { executeTool(ctx: Context, call: Call): Promise<unknown> };
type Executor = { execute(ctx: Context, call: Call): unknown };
type FactoryArgs = [persist?: unknown, spill?: unknown, identity?: { agentId?: string }, ...rest: unknown[]];
type Adapter = Parameters<typeof decorateMcpBotAccess>[0];
type StateJson = { success?: { servers?: { serverIdentifier: string }[] } };
type State = { toJson(): StateJson; constructor: { fromJson(json: StateJson): State } };
type NativeAdapter = Omit<Adapter, 'createStateExecutor' | 'createExecutor'> & {
  resolveToolTransport(identifier: string): unknown;
  createStateExecutor(...args: unknown[]): {
    execute(...args: unknown[]): Promise<State>;
  };
  createExecutor(...args: FactoryArgs): Executor & { constructor: new (backend: Backend, ...args: FactoryArgs) => Executor };
};
type Options = DesktopOptions & { library: Library; permission: NonNullable<DesktopOptions['permission']> };

const providerFor = (machineId: string) => `local_mac_${createHash('sha256').update(machineId).digest('hex').slice(0, 12)}`;
function hasJsonMethod(value: unknown): value is { toJson(): unknown } {
  return typeof (value as { toJson?: unknown } | null)?.toJson === 'function';
}
const values = (args?: Call['args']) => Object.fromEntries(Object.entries(args ?? {}).map(([key, value]) =>
  [key, hasJsonMethod(value) ? value.toJson() : value] as const));
const asMcpResult = (library: Library, result: DesktopResult) => library.McpResult.fromJson({ success: {
  isError: Boolean(result.isError), content: (result.content ?? []).map(item => item.type === 'text'
    ? { text: { text: item.text } } : item.type === 'image'
      ? { image: { data: item.data, mimeType: item.mimeType } } : { text: { text: JSON.stringify(item) } }),
} });

/** Use original dynamic tool discovery, result/image persistence and permission cards. */
export async function decorateNativeMcp(original: NativeAdapter, { library, permission, enabled, request, base }: Options) {
  const native = await createNativeDesktop({ permission, enabled, request, base });
  let computers: Computer[] = [];
  async function discover() {
    computers = await native.list().catch(() => []);
    return computers.flatMap(computer => computer.tools.map(tool => ({
      providerIdentifier: providerFor(computer.machineId),
      name: `${providerFor(computer.machineId)}-${tool.name}`, toolName: tool.name,
      description: `${computer.label}: ${tool.description}`, inputSchema: tool.inputSchema,
    })));
  }
  return {
    ...original,
    getTools: async (...args: unknown[]) => [...await original.getTools(...args), ...await discover()],
    resolveToolTransport: async (identifier: string) => identifier.startsWith('local_mac_') ? 'http' : original.resolveToolTransport(identifier),
    createStateExecutor(...args: unknown[]) {
      const executor = original.createStateExecutor(...args);
      return { async execute(...callArgs: unknown[]) {
        const result = await executor.execute(...callArgs);
        const json = result.toJson();
        const tools = await discover();
        if (!json.success) return result;
        const servers = computers.map(computer => ({ serverIdentifier: providerFor(computer.machineId),
          serverName: computer.label, status: 'connected', tools: tools.filter(tool => tool.providerIdentifier === providerFor(computer.machineId)) }));
        json.success.servers = [...(json.success.servers ?? []), ...servers];
        return result.constructor.fromJson(json);
      } };
    },
    createExecutor(...args: FactoryArgs) {
      const executor = original.createExecutor(...args);
      const identity = args[2];
      const nativeExecutor = new executor.constructor({ async executeTool(ctx, call) {
        const computer = computers.find(value => providerFor(value.machineId) === call.providerIdentifier);
        const grants = typeof permission === 'function' ? permission() : permission;
        const scope = { agentId: identity?.agentId, toolCallId: call.toolCallId,
          directionEpoch: library.sandTurnDirectionEpochKey
            ? ctx.get(library.sandTurnDirectionEpochKey) ?? grants.directionEpoch(identity?.agentId)
            : grants.directionEpoch(identity?.agentId) };
        try {
          if (!computer || !computer.tools.some(tool => tool.name === call.toolName)) throw new Error('Computer tool is unavailable');
          return asMcpResult(library, await native.call({ scope, machineId: computer.machineId,
            toolId: call.toolName, arguments: values(call.args), signal: ctx.signal }));
        } finally { grants.completeScope(scope); }
      } }, ...args);
      return { execute: (ctx: Context, call: Call) => call.providerIdentifier.startsWith('local_mac_')
        ? nativeExecutor.execute(ctx, call) : executor.execute(ctx, call) };
    },
  };
}
