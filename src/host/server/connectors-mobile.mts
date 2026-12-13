import { check } from "./security.mjs";
import { cursorPluginNumericId, cursorPluginSkills, numericId } from "./connectors-store.mjs";
import type { Connectors } from "./connectors.mjs";

type Connector = ReturnType<Connectors["resolve"]>;
type PluginField = NonNullable<Connector["pluginFields"]>[number];
type CursorPlugin = ReturnType<Connectors["listCursorPlugins"]>[number];
type PluginVersion = NonNullable<CursorPlugin["versions"]>[number];

export type MobileRpcArgs = {
  pluginId?: string;
  variables?: Record<string, string>;
  serverIdentifiers?: string[];
  serverId?: string;
  serverIds?: string[];
  targets?: { serverUrl: string; accountKey?: string }[];
  serverUrls?: string[];
  forceReauth?: boolean;
  stateId?: string;
  authorizationCode?: string;
  code?: string;
};

export const mobileConnectorMethods = new Set([
  "ListMarketplaces",
  "GetPluginDetails",
  "ListMarketplacePlugins",
  "ListPrivateMarketplacePlugins",
  "GetEffectiveUserPlugins",
  "InstallUserPlugin",
  "UpdateUserPlugin",
  "UpdateUserPluginVariables",
  "UninstallUserPlugin",
  "GetAvailableMcpServers",
  "ValidateMcpOAuthTokens",
  "ListSandMcpTools",
  "RenameMcpOAuthAccount",
  "DeleteMcpOAuthAccount",
  "CheckHttpMcpStatus",
  "CompleteMcpOAuth",
]);
const identifier = (row: Pick<Connector, "id">) => `host-${row.id}`;
export function mobilePlugin(row: Connector) {
  const fields: readonly PluginField[] = row.pluginFields ?? [];
  const secret = ["bearer", "api-key"].includes(row.auth.type);
  return {
    id: numericId(row.id),
    name: row.name,
    displayName: row.name,
    description: row.description,
    ...(row.iconDataUrl ? { logoUrl: row.iconDataUrl } : {}),
    status: 1,
    isPublished: false,
    isDeprecated: false,
    tags: [],
    curatedCategoryKeys: ["Host"],
    createdAt: String(row.updatedAt),
    updatedAt: String(row.updatedAt),
    gitUrl: "",
    fullRef: row.id,
    skills: row.bundledSkills ?? [],
    subagents: [],
    hooks: [],
    rules: [],
    commands: [],
    mcpServers: [{ name: row.name, description: row.description }],
    variables: {
      type: "object",
      properties: fields.length ? Object.fromEntries(fields.map(field => [field.key, {
        type: 'string', title: field.name.en, writeOnly: field.secret,
      }])) : secret
        ? {
            secret: {
              type: "string",
              title: row.auth.type === "bearer" ? "Bearer Token" : "API Key",
              writeOnly: true,
            },
          }
        : {},
      required: fields.length ? fields.filter(field => field.required && !row.pluginConfiguredKeys?.includes(field.key)).map(field => field.key) : secret && !row.credential ? ["secret"] : [],
    },
  };
}
export function mobileCursorPlugin(plugin: CursorPlugin) {
  const versions: readonly PluginVersion[] = plugin.versions ?? [];
  const timestamps = versions.map((v) => v.at).filter(Number.isFinite);
  const current = versions.find((v) => v.id === plugin.current);
  return {
    id: cursorPluginNumericId(plugin.id),
    name: plugin.name,
    displayName: plugin.displayName || plugin.name,
    description: plugin.description ?? "",
    status: 1,
    isPublished: false,
    isDeprecated: false,
    tags: [],
    curatedCategoryKeys: ["Host"],
    createdAt: String(timestamps.length ? Math.min(...timestamps) : 0),
    updatedAt: String(current?.at ?? (timestamps.length ? Math.max(...timestamps) : 0)),
    gitUrl: "",
    fullRef: `cursor-plugin:${plugin.id}`,
    skills: cursorPluginSkills(plugin),
    subagents: [],
    hooks: [],
    rules: [],
    commands: [],
    mcpServers: [],
    variables: { type: "object", properties: {}, required: [] },
  };
}
function effectivePlugin(
  plugin: ReturnType<typeof mobilePlugin | typeof mobileCursorPlugin>,
  configuredVariableKeys: readonly string[],
) {
  return {
    plugin,
    isEnabled: true,
    isTeamRequired: false,
    installMode: "EFFECTIVE_PLUGIN_INSTALL_MODE_USER",
    hasTeamConfiguredVariables: false,
    configuredVariableKeys,
  };
}

export async function mobileRpc(
  service: Connectors,
  method: string,
  args: MobileRpcArgs,
  origin: string,
  actor: Parameters<Connectors["authorize"]>[3],
) {
  check(mobileConnectorMethods.has(method), 404, "连接器方法不存在");
  const connectors: readonly Connector[] = service.store.data.connectors;
  const all = connectors.filter((row) => row.enabled);
  const installed = all.filter((row) => row.installed);
  const plugins: readonly CursorPlugin[] = service.listCursorPlugins();
  const cursorPlugins = plugins.filter((p) => p.enabled);
  const rejectCursorMcp = (ids: readonly (string | undefined)[]) => check(
    !ids.some((id) => cursorPlugins.some((p) => cursorPluginNumericId(p.id) === String(id) || String(id) === `cursor-plugin:${p.id}`)),
    400,
    "Cursor 插件不包含 MCP 服务，不支持此操作",
  );
  if (method === "ListMarketplaces") return { marketplaces: [] };
  if (method === "GetPluginDetails") {
    const target = service.resolvePluginTarget(String(args.pluginId ?? ""));
    check(target.kind === "cursor-plugin" ? target.plugin.enabled : target.row.enabled, 404, "插件不存在");
    return { plugin: target.kind === "cursor-plugin" ? mobileCursorPlugin(target.plugin) : mobilePlugin(target.row) };
  }
  if (method === "ListMarketplacePlugins")
    return { plugins: [...all.map(mobilePlugin), ...cursorPlugins.map(mobileCursorPlugin)], hasMore: false };
  if (method === "ListPrivateMarketplacePlugins")
    return { plugins: [], hasMore: false };
  if (method === "GetEffectiveUserPlugins")
    return {
      plugins: installed.map((row) => effectivePlugin(
        mobilePlugin(row),
        row.pluginFields?.length ? row.pluginConfiguredKeys ?? [] : row.credential && ["bearer", "api-key"].includes(row.auth.type)
          ? ["secret"]
          : [],
      )).concat(cursorPlugins.filter((p) => p.installed !== false).map((p) => effectivePlugin(mobileCursorPlugin(p), []))),
      marketplaces: [],
    };
  if (
    method === "InstallUserPlugin" ||
    method === "UpdateUserPlugin" ||
    method === "UpdateUserPluginVariables"
  ) {
    await service.original(
      "installMcpEntry",
      { entryId: String(args.pluginId), values: args.variables ?? {} },
      origin,
      actor,
    );
    return {};
  }
  if (method === "UninstallUserPlugin") {
    const target = service.resolvePluginTarget(String(args.pluginId ?? ""));
    if (target.kind === "cursor-plugin") {
      check(service.cursorPlugins && target.plugin.enabled, 404, "插件不存在");
      await service.cursorPlugins.update(target.plugin.id, { installed: false });
      return {};
    }
    check(target.row.enabled, 404, "连接器不存在");
    await service.disconnect(target.row.id);
    return {};
  }
  if (method === "GetAvailableMcpServers")
    return {
      servers: installed.map((row) => ({
        id: Number(numericId(row.id)),
        name: row.name,
        enabled: true,
        isTeamServer: false,
        type: row.transport === "sse" ? "sse" : "http",
        url: row.url,
        hasStaticCredentialHeaders:
          ["bearer", "api-key"].includes(row.auth.type) &&
          Boolean(row.credential),
        args: [],
        pluginId: numericId(row.id),
        // The original mobile client treats this enum as backend-managed MCP.
        // Host owns the connection and credentials; iOS does not open MCP itself.
        servedBy: "MCP_SERVED_BY_GROK",
        serverIdentifier: identifier(row),
        userHasAccessToken: row.auth.type === "none" || Boolean(row.credential),
        isUnseen: false,
        isRequired: false,
        managedByTeamPluginPolicy: false,
        disabledByTeamAdminPolicy: false,
        accounts: [
          {
            accountKey: "default",
            serverIdentifier: identifier(row),
            userHasAccessToken:
              row.auth.type === "none" || Boolean(row.credential),
          },
        ],
      })),
    };
  if (method === "ListSandMcpTools") {
    if (args.serverIdentifiers !== undefined) {
      check(Array.isArray(args.serverIdentifiers) && args.serverIdentifiers.length <= 100, 400, "服务列表无效");
      rejectCursorMcp(args.serverIdentifiers);
    }
    return {
      servers: await service.internal("list-tools", {
        identifiers: args.serverIdentifiers?.length
          ? args.serverIdentifiers
          : installed.map(identifier),
      }),
    };
  }
  if (method === "ValidateMcpOAuthTokens") {
    const targets =
      args.targets ??
      (args.serverUrls ?? []).map((serverUrl) => ({
        serverUrl,
        accountKey: "default",
      }));
    check(Array.isArray(targets) && targets.length <= 100, 400, "服务列表无效");
    return {
      results: targets.map((target) => ({
        serverUrl: target.serverUrl,
        accountKey: target.accountKey ?? "default",
        hasValidToken: installed.some(
          (row) =>
            row.url === target.serverUrl &&
            (row.auth.type === "none" || Boolean(row.credential)),
        ),
      })),
    };
  }
  if (method === "CheckHttpMcpStatus") {
    check(
      Array.isArray(args.serverIds) && args.serverIds.length <= 100,
      400,
      "服务列表无效",
    );
    rejectCursorMcp(args.serverIds);
    return {
      statuses: await Promise.all(
        args.serverIds.map(async (id) => {
          const row = service.resolve(String(id));
          const hasToken = row.auth.type === "none" || Boolean(row.credential);
          let authUrl: string | undefined;
          if (row.auth.type === "oauth2" && (!hasToken || args.forceReauth)) {
            const result = await service.authorize(row.id, {}, origin, actor);
            if ("authorizationUrl" in result) authUrl = result.authorizationUrl;
          }
          return {
            id: Number(numericId(row.id)),
            isAvailable: true,
            requiresAuth: row.auth.type !== "none",
            hasValidToken: hasToken,
            ...(authUrl ? { authUrl } : {}),
          };
        }),
      ),
    };
  }
  if (method === "DeleteMcpOAuthAccount") {
    rejectCursorMcp([args.serverId]);
    await service.disconnect(String(args.serverId));
    return {};
  }
  if (method === "RenameMcpOAuthAccount")
    check(false, 400, "此 Host 使用单一共享授权，不支持重命名账户");
  if (method === "CompleteMcpOAuth") {
    await service.oauth.complete(
      new URLSearchParams({
        state: args.stateId ?? "",
        code: args.authorizationCode ?? args.code ?? "",
      }),
    );
    return {};
  }
}
