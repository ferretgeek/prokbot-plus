import { join } from 'node:path';

import type { Call, DecideLocalUse, Outcome, Tool } from './native-provider.mjs';

type Bundled<Helper> = { kind: 'bundled'; app: Helper };
type CatalogSession = {
  ready: PromiseLike<unknown>;
  request(method: 'tools/list', args: object): {
    reply: PromiseLike<{ kind: string; value?: { tools?: Tool[] } }>;
  };
  stop(reason: string): void;
};
type Options<Helper> = {
  profile: string;
  enabled?(): boolean;
  helperPath?: Helper;
  decideLocalUse: DecideLocalUse;
  original: {
    findComputerHelper(): Helper | null | undefined;
    ComputerUse: new (options: {
      readGate(): boolean;
      findHelper(): Promise<Bundled<Helper>>;
      installDir: string;
    }) => {
      sessionFor(id: string, helper: Bundled<Helper>): CatalogSession;
      announcedTools(): Iterable<string> | Promise<Iterable<string>>;
      call(input: Pick<Call, 'conversationId' | 'toolId' | 'approvalId'> & { inputJson: string }, options: {
        signal: AbortSignal;
        onPermissionPending(): void;
        onPermissionGranted(): void;
        onStillQueued(): void;
        decideAppUse(bundleId: string): ReturnType<DecideLocalUse>;
      }): Promise<Outcome>;
      close(): void;
    };
  };
};

/** Original app-scoped helper, permission policy, and MCP output are preserved. */
export async function createNativeComputer<Helper>({ original, profile, decideLocalUse, enabled = () => true, helperPath }: Options<Helper>) {
  const helper = helperPath ?? original.findComputerHelper();
  if (!helper) return { tools: [], async call(): Promise<Outcome> { return { status: 'failed', error: 'Computer helper unavailable' }; }, close() {} };
  const computer = new original.ComputerUse({
    readGate: enabled, findHelper: async () => ({ kind: 'bundled', app: helper }),
    installDir: join(profile, 'computer-helper'),
  });
  const schemaSession = computer.sessionFor('grokbot-local-tool-catalog', { kind: 'bundled', app: helper });
  let tools: Tool[];
  try {
    await schemaSession.ready;
    const result = await schemaSession.request('tools/list', {}).reply;
    if (result.kind !== 'result' || !Array.isArray(result.value?.tools)) throw new Error('Computer helper did not return its tool catalog');
    const announced = new Set(await computer.announcedTools());
    tools = result.value.tools.filter(tool => announced.has(tool.name));
  } finally { schemaSession.stop('Tool catalog loaded.'); }
  return {
    tools,
    call: (request: Call, { signal, onProgress = () => {} }: { signal: AbortSignal; onProgress?(state: string): void }) => computer.call({
      conversationId: request.conversationId, toolId: request.toolId,
      inputJson: JSON.stringify(request.arguments ?? {}), approvalId: request.approvalId,
    }, {
      signal, onPermissionPending: () => onProgress('permission'),
      onPermissionGranted: () => onProgress('ready'), onStillQueued: () => onProgress('queued'),
      decideAppUse: bundleId => decideLocalUse({ approvalId: request.approvalId,
        serverAuthoritative: request.authorizedApp === bundleId,
        authorization: { kind: request.authorizedApp === bundleId ? 'approval' : 'none' },
        describes: { action: 'use-app', target: bundleId, recipient: bundleId } }),
    }),
    close: () => computer.close(),
  };
}
