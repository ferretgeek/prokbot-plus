import { hostname } from 'node:os';
import { subscribe, type StreamConfig } from './streams.mjs';

export type Call = {
  kind: 'call';
  requestId: string;
  machineId: string;
  conversationId: string;
  toolId: string;
  arguments: Record<string, unknown>;
  approvalId?: string;
  authorizedApp?: string;
};
export type DecideLocalUse = (request: {
  approvalId?: string;
  serverAuthoritative: boolean;
  authorization: { kind: "approval" | "none" };
  describes: { action: "use-app"; target: string; recipient: string };
}) => { kind: string } | Promise<{ kind: string }>;
type Incoming = Call | { kind: 'welcome'; providerId: string } | { kind: 'cancel'; requestId: string };
export type Tool = { name: string; description: string; inputSchema: object };
export type Outcome =
  | { status: 'done'; outputJson: string }
  | { status: 'ask'; app: { bundleId: string } }
  | { status: 'failed'; error: string }
  | { status: 'needs_permission' };
type Reply =
  | { kind: 'hello'; label: string; tools: Tool[] }
  | { kind: 'ping' }
  | { kind: 'progress'; requestId: string; state: string }
  | { kind: 'result'; requestId: string; outcome: Outcome };
type Options = {
  config: StreamConfig;
  computer: {
    tools: Tool[];
    call(request: Call, options: { signal: AbortSignal; onProgress(state: string): void }): Promise<Outcome>;
    close(): void;
    disconnected?(): void;
  };
  onUnauthorized?(): void;
  label?: string | (() => string);
};

export function startNativeProvider({ config, computer, onUnauthorized, label = hostname }: Options) {
  const resolveLabel = () => (typeof label === 'function' ? label() : label) || hostname();
  const abort = new AbortController();
  const calls = new Map<string, AbortController>();
  let providerId: string | undefined;
  let heartbeat: NodeJS.Timeout | undefined;
  const post = async (frames: Reply[], session = providerId) => {
    if (!session || abort.signal.aborted) return;
    const response = await fetch(`${config.server}/desktop-capabilities/responses`, {
      method: 'POST', headers: { authorization: `Bearer ${config.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ providerId: session, frames }), redirect: 'error',
      signal: AbortSignal.any([abort.signal, AbortSignal.timeout(15000)]),
    });
    await response.body?.cancel();
    if (!response.ok) throw new Error(`Computer provider HTTP ${response.status}`);
  };
  const clear = () => { clearInterval(heartbeat); providerId = undefined; for (const call of calls.values()) call.abort(); calls.clear(); };
  const accept = async ({ data }: { data: Incoming }) => {
    if (data.kind === 'welcome') {
      clear(); providerId = data.providerId;
      await post([{ kind: 'hello', label: resolveLabel(), tools: computer.tools }]);
      heartbeat = setInterval(() => post([{ kind: 'ping' }]).catch(() => {}), 10000); heartbeat.unref();
    } else if (data.kind === 'cancel') calls.get(data.requestId)?.abort();
    else if (data.kind === 'call' && !calls.has(data.requestId)) {
      const controller = new AbortController();
      const session = providerId;
      calls.set(data.requestId, controller);
      void computer.call(data, { signal: AbortSignal.any([abort.signal, controller.signal]),
        onProgress: state => void post([{ kind: 'progress', requestId: data.requestId, state }], session).catch(() => {}),
      }).catch((error: Error): Outcome => ({ status: 'failed', error: error.message })).then(outcome =>
        post([{ kind: 'result', requestId: data.requestId, outcome }], session)
      ).catch(() => {}).finally(() => calls.delete(data.requestId));
    }
  };
  // Older Hosts assume macOS; other platforms name themselves so machine IDs match local execution.
  const endpoint = process.platform === 'darwin' ? '/desktop-capabilities/requests'
    : `/desktop-capabilities/requests?platform=${encodeURIComponent(process.platform)}`;
  void subscribe(config, endpoint, accept, abort.signal, {
    onUnauthorized: () => { clear(); computer.close(); onUnauthorized?.(); },
    onDisconnected: () => { clear(); computer.disconnected?.(); },
  });
  return {
    close() { abort.abort(); clear(); computer.close(); },
    updateLabel() { return post([{ kind: 'hello', label: resolveLabel(), tools: computer.tools }]).catch(() => {}); },
  };
}
