import { readFile } from "node:fs/promises";

import type { Connectors } from "../server/connectors.mjs";
import type { Plugins } from "../server/plugins.mjs";

type Snapshot = ReturnType<Connectors["runtime"]>;
type Call = { serverIdentifier: string; toolName: string; args?: unknown; agentId?: string };
type Result = {
  content?: { type: string; text?: string; data?: string; mimeType?: string }[];
  isError?: boolean;
  structuredContent?: unknown;
};
type Responses = {
  runtime: Snapshot;
  "bot-access": { servers: string[]; inactive: string[]; plugins: string[] };
  "list-tools": { serverIdentifier: string; status: string; tools: unknown[] }[];
  "sync-skills": Awaited<ReturnType<Plugins["syncResult"]>>;
  call: Result;
  catalog: ReturnType<Connectors["catalog"]>;
  effective: ReturnType<Connectors["effective"]>;
  instructions: Record<string, string>;
  original: unknown;
};
type PluginInstall = { pluginId: number | string; variables?: Record<string, string> };
type Library = {
  McpResult: { fromJson(result:
    | { permissionDenied: { error: string } }
    | { success: { content: unknown[]; isError: boolean; structuredContent?: unknown } }
  ): unknown };
};

const empty = (): Snapshot => ({
  revision: -1,
  config: { mcpServers: {} },
  display: { servers: [] },
});
/** Secrets and remote sessions stay in the management service. The original Host
 * still owns discovery, provider naming, approval and McpResult execution. */
export async function createRemoteMcp(library: Library) {
  const base = process.env.GROKBOT_CONNECTORS_URL;
  let snapshot = empty();
  if (!base) return { enabled: false as const, snapshot: () => snapshot };
  const url = new URL(base);
  if (
    !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) {
    throw new Error(
      "Connector service must use an authenticated loopback endpoint",
    );
  }
  const tokenFile = process.env.GROKBOT_INTERNAL_HOST_TOKEN_FILE;
  if (tokenFile === undefined) throw new TypeError("Missing connector service token file");
  const token = (await readFile(tokenFile, "utf8")).trim();
  const request = async <M extends keyof Responses>(method: M, args: Record<string, unknown> = {}) => {
    const response = await fetch(`${base.replace(/\/$/, "")}/${method}`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(args),
      redirect: "error",
      signal: AbortSignal.timeout(method === "call" ? 70_000 : 25_000),
    });
    if (!response.ok) {
      const error = Object.assign(new Error(
        `Host connector service returned HTTP ${response.status}`,
      ), { status: response.status });
      await response.body?.cancel();
      throw error;
    }
    return response.json() as Promise<Responses[M]>;
  };
  const refresh = async () => {
    const next = await request("runtime");
    const changed = next.revision !== snapshot.revision;
    snapshot = next;
    return changed;
  };
  const original = (method: string, args: Parameters<Connectors["original"]>[1] = {}) => request("original", { method, args });
  const backend = {
    listTools: (identifiers: string[]) => request("list-tools", { identifiers }),
    executeTool: async (_context: unknown, args: Call) => {
      let result: Result;
      try {
        result = await request("call", {
          serverIdentifier: args.serverIdentifier,
          toolName: args.toolName,
          args: args.args,
          agentId: args.agentId,
        });
      } catch (error) {
        if (error && typeof error === "object" && "status" in error && error.status === 403) {
          return library.McpResult.fromJson({
            permissionDenied: { error: "Host denied this connector tool call." },
          });
        }
        throw error;
      }
      const content = (result.content ?? []).map((item) => {
        if (item.type === "text") return { text: { text: item.text } };
        if (item.type === "image")
          return { image: { data: item.data, mimeType: item.mimeType } };
        // The shipped Host supports text/image blocks; preserve resource/audio
        // data as structured JSON text instead of silently discarding it.
        return { text: { text: JSON.stringify(item) } };
      });
      return library.McpResult.fromJson({
        success: {
          content,
          isError: Boolean(result.isError),
          ...(result.structuredContent
            ? { structuredContent: result.structuredContent }
            : {}),
        },
      });
    },
    checkAuthStatus: async () => ({
      isAvailable: false,
      requiresAuth: true,
      hasValidToken: false,
      error: "请在客户端的连接应用中完成授权。",
    }),
    completeOAuth: async () => {
      throw new Error("请使用 Host OAuth 回调地址完成授权。");
    },
    validateTokens: async <T extends { serverUrl: string }>(servers: T[]) =>
      servers.map((server) => ({
        ...server,
        hasValidToken: snapshot.display.servers.some(
          (row) =>
            row.config.url === server.serverUrl &&
            row.accounts.some((a) => a.hasToken),
        ),
      })),
  };
  const writer = {
    installPlugin: async ({ pluginId, variables }: PluginInstall) => {
      await original("installMcpEntry", {
        entryId: String(pluginId),
        values: variables,
      });
      await refresh();
    },
    updatePluginInstall: async ({ pluginId, variables }: PluginInstall) => {
      await original("updateMcpPluginInstall", {
        pluginId: String(pluginId),
        values: variables,
      });
      await refresh();
    },
    uninstallPlugin: async ({ pluginId }: PluginInstall) => {
      await original("uninstallMcpPlugin", { pluginId: String(pluginId) });
      await refresh();
    },
  };
  const catalog = () => request("catalog");
  const marketplace = {
    bestEffortToken: async () => null,
    marketplacePluginToView: <T,>(value: T) => value,
    resolvePluginLogo: async (url: string) =>
      (await original("getMcpPluginLogo", { url }) as { dataUrl: string } | null)?.dataUrl ?? null,
  };
  return {
    enabled: true as const,
    snapshot: () => snapshot,
    refresh,
    request,
    original,
    backend,
    writer,
    catalog,
    marketplace,
    fetchMarketplacePlugins: async () => ({
      plugins: (await catalog()).map((row) => ({
        ...row,
        pluginId: row.id,
        variableFields: row.fields ?? [],
      })),
    }),
    effective: () => request("effective"),
    instructions: () => request("instructions"),
  };
}
