import { grokText } from './i18n.mjs';
type ConnectorArgs = Record<string, unknown>;
export type ConnectorAuth = { status: string; authorizationUrl?: string };
type ConnectorOptions = {
  command(method: 'authenticateMcpServer', args: ConnectorArgs): Promise<ConnectorAuth>;
  command(method: string, args: ConnectorArgs): Promise<unknown>;
  openExternal(url: string): Promise<unknown>;
};

/** Original connected-app UI, backed exclusively by the paired Host. */
export function createConnectorHandlers({ command, openExternal }: ConnectorOptions) {
  const map = {
    getMcpState: "getMcpState",
    getGrokBotAgentMcpServers: "getMcpState",
    getEffectivePlugins: "getEffectiveMcpPlugins",
    getMcpCatalog: "getMcpCatalog",
    refreshMcpCatalog: "getMcpCatalog",
    getMcpPluginLogo: "getMcpPluginLogo",
    installEntry: "installMcpEntry",
    updatePluginInstall: "updateMcpPluginInstall",
    removeMcpServer: "removeMcpServer",
    uninstallPlugin: "uninstallMcpPlugin",
    renameMcpAccount: "renameMcpAccount",
    removeMcpAccount: "removeMcpAccount",
    setMcpCustomInstructions: "setMcpCustomInstructions",
    listMcpServerTools: "listMcpServerTools",
    toggleMcpToolDisabled: "toggleMcpToolDisabled",
  };
  return {
    ...Object.fromEntries(
      Object.entries(map).map(([local, remote]) => [
        local,
        (args: ConnectorArgs) => command(remote, args),
      ]),
    ),
    getMcpTeamPopularity: () => [],
    // 1.9.0 merges the team marketplaces into the catalog; without a team the official list is empty.
    getMcpTeamCatalog: () => [],
    // 1.3.0: no Bitbucket Data Center hosts to link; the official empty answer.
    getMcpMarketplaceLinkNeeds: () => ({ bitbucketServerHostIds: [] }),
    authenticateMcpServer: async (args: ConnectorArgs) => {
      const result = await command("authenticateMcpServer", args);
      if (result.status === "started") {
        const url = new URL(result.authorizationUrl ?? '');
        if (
          !["http:", "https:"].includes(url.protocol) ||
          url.username ||
          url.password
        )
          throw new Error(grokText('授权地址无效。', 'Invalid authorization URL.'));
        await openExternal(url.href);
      }
      return result;
    },
  };
}
