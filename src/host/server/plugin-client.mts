import { check } from './security.mjs';

import type { internalHostClient } from './internal-host.mjs';
import type { ConnectorMcp } from './connectors-mcp.mjs';
import type { PluginPackage } from './plugin-package.mjs';

type Session = Awaited<ReturnType<ConnectorMcp['client']>>;
type Responses = {
  open: { id: string };
  close: { ok: boolean };
  tools: Awaited<ReturnType<Session['listTools']>>;
  call: Awaited<ReturnType<Session['callTool']>>;
};

/** The Host owns credentials; the existing execution computer owns MCP processes. */
export async function openPluginClient(hostCall: ReturnType<typeof internalHostClient> | undefined, pkg: PluginPackage,
  configuration: Record<string, string>, authorization: () => Promise<Record<string, string>> = async () => ({})) {
  check(typeof hostCall === 'function', 409, 'Execution computer is unavailable');
  let id: string | undefined;
  let stamp: string | undefined;
  let closed = false;
  let operations: Promise<unknown> = Promise.resolve();
  // Response types follow the action branches in runtime/box-applications.mjs.
  const request = <A extends keyof Responses>(body: { action: A } & Record<string, unknown>) =>
    hostCall('localApplicationRpc', body) as Promise<Responses[A]>;
  const serialized = <T,>(task: () => Promise<T>) => { const next = operations.catch(() => {}).then(task); operations = next; return next; };
  async function ensure() {
    check(!closed, 410, 'Application session has ended');
    const headers = await authorization();
    const next = JSON.stringify(headers);
    if (id && stamp === next) return;
    const previous = id;
    ({ id } = await request({ action: 'open', package: pkg, configuration, authorization: headers }));
    stamp = next;
    if (previous) await request({ action: 'close', id: previous }).catch(() => {});
  }
  const client: Session = {
    listTools() { return serialized(async () => { await ensure();
      try { return await request({ action: 'tools', id }); }
      catch (error) {
        if (!error || typeof error !== 'object' || !('status' in error) || error.status !== 404) throw error;
        id = undefined;
        await ensure();
        return request({ action: 'tools', id });
      }
    }); },
    callTool(params) { return serialized(async () => { await ensure(); return request({ action: 'call', id, name: params.name, arguments: params.arguments }); }); },
    async close() { if (closed) return; closed = true; await operations.catch(() => {});
      if (id) await request({ action: 'close', id }).catch(() => {}); client.onclose?.(); },
  };
  return client;
}
