import { readFile } from 'node:fs/promises';

import type { DesktopCapabilities } from '../server/desktop-capabilities.mjs';

type ListedComputer = ReturnType<DesktopCapabilities['list']>[number];
// The desktop service lists only providers that have announced their tools.
export type Computer = ListedComputer & { tools: NonNullable<ListedComputer['tools']> };
type Scope = { agentId?: string; toolCallId?: string; directionEpoch?: unknown };
export type Grants = {
  directionEpoch(agentId?: string): unknown;
  blockedReason?(machineId: string): string | undefined;
  authorize(scope: Scope, request: {
    machineId: string; action: 'use-app'; target: string; resourcePath: string;
    outlivesScope: true; signal?: AbortSignal;
  }): Promise<{ allowed: boolean; reason?: string; approvalId?: string }>;
  completeScope(scope: Scope): void;
};
type Call = {
  scope: Scope; machineId: string; toolId: string; arguments?: Record<string, unknown>; signal?: AbortSignal;
};
type Responses = {
  tools: { computers: Computer[] };
  call:
    | { status: 'ask'; app: { bundleId: string } }
    | { status: 'done'; outputJson: string }
    | { status: 'failed' | 'needs_permission'; error?: string };
};
type Body = {
  machineId: string; conversationId: string; toolId: string; arguments: Record<string, unknown>;
  approvalId?: string; authorizedApp?: string;
};
export type DesktopOptions = {
  permission?: Grants | (() => Grants);
  enabled?(): boolean;
  request?<M extends keyof Responses>(method: M, body: M extends 'tools' ? Record<string, never> : Body, signal?: AbortSignal): Promise<Responses[M]>;
  base?: string;
};
export type DesktopResult = { isError?: boolean; content: Record<string, unknown>[] };

/** Small adapter between paired desktop channels and the original Host grants. */
export async function createNativeDesktop({ permission, enabled = () => true, request, base = process.env.GROKBOT_NATIVE_DESKTOP_URL }: DesktopOptions = {}) {
  if (!request) {
    if (!base) return { list: async () => [], call: async () => { throw new Error('Native desktop unavailable'); } };
    const url = new URL(base);
    if (!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) || url.username || url.password || url.search || url.hash)
      throw new Error('Native desktop service requires an authenticated loopback endpoint');
    const tokenFile = process.env.GROKBOT_INTERNAL_HOST_TOKEN_FILE;
    if (tokenFile === undefined) throw new TypeError('Missing native desktop service token file');
    const token = (await readFile(tokenFile, 'utf8')).trim();
    request = async <M extends keyof Responses>(method: M, body: unknown, signal?: AbortSignal) => {
      const response = await fetch(`${base.replace(/\/$/, '')}/${method}`, { method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify(body), redirect: 'error',
        signal: AbortSignal.any([AbortSignal.timeout(method === 'call' ? 370000 : 15000), ...(signal ? [signal] : [])]),
      });
      if (!response.ok) throw new Error(`Native desktop service HTTP ${response.status}`);
      return response.json() as Promise<Responses[M]>;
    };
  }
  return {
    list: async () => enabled() ? (await request('tools', {})).computers : [],
    async call({ scope, machineId, toolId, arguments: args = {}, signal }: Call): Promise<DesktopResult> {
      if (!enabled()) throw new Error('Computer control is disabled');
      const grants = typeof permission === 'function' ? permission() : permission;
      if (!scope?.agentId || !scope.toolCallId || !grants) throw new Error('Computer calls require an agent tool scope');
      const epoch = scope.directionEpoch ?? grants.directionEpoch(scope.agentId);
      if (epoch !== grants.directionEpoch(scope.agentId)) throw new Error('Computer task has been superseded');
      const blocked = grants.blockedReason?.(machineId);
      if (blocked) return { isError: true, content: [{ type: 'text', text: blocked }] };
      const body = { machineId, conversationId: scope.agentId, toolId, arguments: args };
      let outcome = await request('call', body, signal);
      if (outcome.status === 'ask') {
        const app = outcome.app;
        if (typeof app?.bundleId !== 'string' || !app.bundleId) throw new Error('Invalid app approval target');
        if (epoch !== grants.directionEpoch(scope.agentId)) throw new Error('Computer task has been superseded');
        // Original resource grants survive tool completion and retire on the next direction.
        const resourcePath = `native-app:${JSON.stringify([scope.agentId, machineId, epoch, app.bundleId])}`;
        const decision = await grants.authorize(scope, { machineId, action: 'use-app', target: app.bundleId,
          resourcePath, outlivesScope: true, signal });
        if (!decision.allowed) return { isError: true, content: [{ type: 'text', text: decision.reason || 'App access declined' }] };
        signal?.throwIfAborted();
        if (epoch !== grants.directionEpoch(scope.agentId)) throw new Error('Computer task has been superseded');
        outcome = await request('call', { ...body, approvalId: decision.approvalId, authorizedApp: app.bundleId }, signal);
      }
      if (outcome.status === 'done') {
        const result: DesktopResult | null = JSON.parse(outcome.outputJson);
        if (!result || !Array.isArray(result.content)) throw new Error('Computer helper returned invalid MCP output');
        return result;
      }
      return { isError: true, content: [{ type: 'text', text: outcome.status === 'needs_permission'
        ? 'Allow the computer helper in macOS Accessibility and Screen Recording settings.'
        : outcome.status === 'ask' ? 'Approve this application on the target computer.' : outcome.error || 'Computer action failed' }] };
    },
  };
}
