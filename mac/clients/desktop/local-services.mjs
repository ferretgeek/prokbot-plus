import { grokText } from './i18n.mjs';
import { createConnectorHandlers } from './connectors.mjs';
import { externalHttpUrl } from './external-url.mjs';
import { createLinkPreview } from './link-preview.mjs';
import { createClientPersistence } from './client-persistence.mjs';
import { createDictation } from './dictation.mjs';
export const auth = {
  kind: "logged-in",
  authId: "grokbot-local-workspace",
  email: "",
  displayName: "本地工作区",
  profileReady: true,
  isAnysphereUser: false,
  freshness: 0,
  // 1.10.0 holds cloud reads until the signed-in account has a generation; this client has one
  // account for its whole run.
  accountGeneration: 1,
};
export const theme = {
  preference: "dark",
  resolved: "dark",
  systemAccentColor: null,
};
export const language = { preference: "en", resolved: "en" };
export const experiments = {
  featureGates: {
    sand_create_temporal_agents: false,
    grok_bot_box_harness_turns_blocked: false,
    sand_profile_photo_edit: true,
    sand_teach_by_demonstration: true,
    publish_user_skills: true,
    agent_prompted_cookie_sync: true,
    sand_voice_call: false,
    sand_voice_resumption: false,
    // Spotlight runs in an official window this client never opens. 1.4.0 dropped the platform
    // check on its settings row, so this gate alone hides it; with the gate off the official main
    // process also runs voice calls in the app window rather than the voice-host window. 1.6.0
    // adds a Spotlight card to the Mac sidebar under the same gate.
    sand_desktop_spotlight: false,
  },
  dynamicConfigs: {},
};
export const boot = {
  mainEdge: "served",
  theme,
  language,
  experiments,
  isAssistiveTechEnabled: false,
  isEgressTunnelEnabled: false,
  isWebauthnProxyEnabled: true,
  isBotColorInChatEnabled: false,
  // 1.12.1 lets the pointer cursor be chosen behind a feature gate this client leaves off;
  // the official default is the pointer.
  clickableCursor: "pointer",
  egressTunnelStatus: { enabled: false, active: false },
  rosterPhotos: null,
  computerUseHelperName: "Grok Bot Computer Use",
};
// The public release notes the official desktop client opens from its account menu.
export const OFFICIAL_CHANGELOG_URL = 'https://grok.com/product/bot/changelog';
const access = {
  state: "granted",
  reason: "none",
  privacyDisclaimerRequired: false,
  purchasableTiers: [],
  proAndSuperGrokPlansGrantAccess: false,
  isUnified: false,
};
// The official idle voice call snapshot (1.4.0 voice-host mirror).
const idleVoiceCall = () => ({
  phase: 'idle', agentId: null, callId: null, startedAtMs: null, isMuted: false, isMicrophoneMissing: false,
  activity: 'quiet', turns: [], nudges: [], failure: null, fault: null,
});
export function probeLocalMethod(trusted, declared, call, method) {
  return { ok: Boolean(trusted), value: Boolean(trusted && declared.has(method) && call?.supports(method)) };
}

/**
 * Methods of each RPC edge in the official preload. The minified declaration
 * helper is renamed per build (`t()` in 0.71.2, `n()` in 1.1.0). Edges other
 * than `main` declare their methods inline; `main` keeps everything else.
 * 1.12.1 declares every edge as one compact list instead:
 * `edge("main",hasEvents,["method",flags,...])`; a few edges (the call bar, and the call popover
 * 1.17.0 adds) keep the inline style next to the compact ones.
 */
export function desktopEdges(preload) {
  const compact = [...preload.matchAll(/[A-Za-z_$][\w$]*\("([a-z][a-z-]*)",!?[01],\["/g)];
  if (compact.length) {
    const edges = new Map();
    for (const match of compact) {
      const start = match.index + match[0].length - 2;
      let end = start;
      for (let depth = 0; end < preload.length; end++) {
        if (preload[end] === '[') depth++;
        else if (preload[end] === ']' && --depth === 0) break;
      }
      const list = JSON.parse(preload.slice(start, end + 1));
      const names = list.filter((value, index) => index % 2 === 0);
      if (names.some(name => typeof name !== 'string') || list.some((value, index) => index % 2 === 1 && !Number.isInteger(value))) {
        throw new Error(`Unexpected declaration of the ${match[1]} edge in the official preload`);
      }
      edges.set(match[1], new Set([...(edges.get(match[1]) ?? []), ...names]));
    }
    const main = edges.get('main');
    if (!main) throw new Error('The official preload declares no main edge');
    edges.delete('main');
    // 1.17.0 still declares the call popover edge in the object style next to the compact ones.
    for (const [edge, names] of objectEdges(preload)) edges.set(edge, new Set([...(edges.get(edge) ?? []), ...names]));
    return { main, others: edges };
  }
  const counts = new Map();
  for (const name of declared(preload)) counts.set(name, (counts.get(name) ?? 0) + 1);
  const others = objectEdges(preload);
  for (const names of others.values()) for (const name of names) counts.set(name, counts.get(name) - 1);
  return { main: new Set([...counts].filter(([, count]) => count > 0).map(([name]) => name)), others };
}
const declared = source => [...source.matchAll(/([A-Za-z_$][\w$]*):[A-Za-z_$][\w$]*\(\)\.(?:args|noArgs)/g)].map(match => match[1]);
// Edges other than main declared as edge("name",{methods:{...}}) (the style before 1.12.1).
function objectEdges(preload) {
  const others = new Map();
  for (const match of preload.matchAll(/\("([a-z][a-z-]*)",\{methods:\{/g)) {
    if (match[1] === 'main') continue;
    let end = match.index + match[0].length - 1;
    for (let depth = 0; end < preload.length; end++) {
      if (preload[end] === '{') depth++;
      else if (preload[end] === '}' && --depth === 0) break;
    }
    others.set(match[1], new Set(declared(preload.slice(match.index, end))));
  }
  return others;
}

export async function createLocalServices(profile, window, { command, request, attachment, attachmentHandlers = {}, connection, disconnect, notifications, pickAvatarFile, openExternal, settings = {}, appVersion, persistence = createClientPersistence(profile), emit = () => {} }) {
  const linkPreview = createLinkPreview({ profile });
  const known = {
    getLinkMetadata: args => linkPreview.getMetadata(args),
    resolveAttachmentMedia: attachment,
    ...attachmentHandlers,
    // 0.71.2 sends a finished recording; 1.1.0 streams it through the dictation methods.
    transcribeAudio: ({ audio, mimeType, language }) => request('/local/audio/transcriptions', {
      audioBase64: Buffer.from(audio).toString('base64'), mimeType,
      ...(language ? { language } : {}),
    }, AbortSignal.timeout(120000)),
    ...createDictation({ request, emit: value => emit('dictation-text', value) }),
    openSelfHostedConnection: connection,
    loginCursor: connection,
    logoutCursor: disconnect,
    addCursorAccount: connection,
    pickAvatarFile,
    listGrokBotAgentFiles: ({ agentId }) => request(`/local/files?agentId=${encodeURIComponent(agentId)}`, null, AbortSignal.timeout(15000), 'GET'),
    uploadGrokBotAgentFile: ({ agentId, fileName, contentType, bytes }) => request('/local/files',
      { agentId, fileName, contentType, base64: Buffer.from(bytes).toString('base64') }, AbortSignal.timeout(60000)),
    deleteGrokBotAgentFile: async ({ agentId, name }) => { await request('/local/files', { agentId, name }, AbortSignal.timeout(15000), 'DELETE'); },
    // 1.1.0 also lists files a cloud Bot keeps per user; Host Bots keep only their library.
    listGrokBotUserStoreFiles: () => ({ files: [] }),
    deleteGrokBotUserStoreFile: () => null,
    getAutoReviewInstructions: async () => (await command('getHostSettings')).autoReviewInstructions ?? { isEnabled: false, allowInstructions: [], blockInstructions: [] },
    setAutoReviewInstructions: async ({ instructions }) => {
      await command('setHostSettings', { autoReviewInstructions: instructions });
      return (await command('getHostSettings')).autoReviewInstructions;
    },
    getDesktopNotificationPreferences: () => notifications.getPreferences(),
    setDesktopNotificationPreferences: ({ preferences }) => notifications.setPreferences(preferences),
    setComposingAgent: () => null,
    clearLocalToolApprovals: () => null,
    peekUsageWarningAssignment: () => null,
    getCursorWeeklyUsage: () => null,
    reportClientFailure: () => null,
    getTimeZone: () => ({
      detectedTimeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      overrideTimeZone: null,
    }),
    signalBoxIntent: () => null,
    setComputerViewOpen: () => null,
    getOnboardingSeen: () => true,
    setOnboardingSeen: () => null,
    markDeepLinksReady: () => null,
    setViewingAgent: ({ agentId }) => notifications.noteViewingAgent(agentId),
    getCursorPrReviewPreferences: () => ({}),
    getCursorUsageSummary: () => null,
    getBoxMigrationStatus: () => null,
    getBoxHostPhase: () => "settled",
    getTeamMemberPolicy: () => null,
    // null lets the original migration read Host pins; [] would mean a cloud-side clear.
    getServerPinnedAgents: () => null,
    // These are desktop IPC methods; the Host persists both in its settings RPC.
    getHostPinnedAgents: async () => (await command('getHostSettings')).pinnedAgentIds ?? null,
    setHostPinnedAgents: async ({ pinnedAgentIds }) =>
      (await command('setHostSettings', { pinnedAgentIds })).pinnedAgentIds ?? null,
    getHostSidebarSections: async () => (await command('getHostSettings')).sidebarSections ?? null,
    setHostSidebarSections: async ({ sections }) =>
      (await command('setHostSettings', { sidebarSections: sections })).sidebarSections ?? null,

    getCursorAuthStatus: () => auth,
    getCursorLoginFlight: () => ({ kind: "idle" }),
    // 1.12.1 lists saved accounts other than the active one on Settings > Account, matched by id.
    listCursorAccounts: () => ({
      accounts: [{ ...auth, id: auth.authId, name: auth.displayName }],
      activeAccountId: auth.authId,
      corrupt: false,
    }),
    getCursorSelectedTeam: () => ({ selectedTeamId: null, fallback: null }),
    listCursorTeamMemberships: () => [],
    listCursorTeamMembers: () => ({ members: [] }),
    // The account menu asks on open; the official answer for a signed-in account without a team.
    getCursorTeamInviteEligibility: () => ({ kind: 'ineligible', reason: 'no_team' }),
    // 1.6.0 settings ask on open. The official client asks the cloud service for a signed-in
    // account; its answer without one is ineligible, so no personal plan invite is offered.
    getCursorPersonalPlanInviteEligibility: () => ({ kind: 'ineligible' }),
    // 1.7.0 reads. Without a team IP allowlist the official main process admits every call,
    // and an account without a team cannot create Okta Bots.
    getTeamNetworkAccess: () => ({ kind: 'admitted' }),
    getOktaBotCreateAvailability: () => ({ kind: 'unavailable' }),
    // 1.9.0 reads the computer proxy check next to the team allowlist on start. No proxy sits in
    // front of this computer, which is the renderer's own starting value.
    getComputerProxyAccess: () => ({ kind: 'reachable' }),
    // Settings > Computer reads the team tailnet and the personal exit node; these are the official
    // answers when the cloud service has no tailnet for the account.
    getTeamTailnet: () => ({ teams: [] }),
    getPersonalTailnetExitNode: () => ({ available: false, exitNodes: [] }),
    // The 1.9.0 account menu links to the release notes; the official client opens this page.
    openChangelog: async () => { await openExternal(OFFICIAL_CHANGELOG_URL); return null; },
    getGrokBotInviteByEmailEligibility: () => "unknown",
    getCursorAvatar: () => null,
    getSandAccess: () => access,
    getSandAccessFresh: () => access,
    getGrokBotTermsRecord: () => ({ seenAtMs: Date.now(), version: 1 }),
    getThemeState: () => theme,
    getLanguageState: () => language,
    getExperimentsSnapshot: () => experiments,
    getWindowState: () => ({
      isMaximized: window.isMaximized(),
      isFullScreen: window.isFullScreen(),
      isFocused: window.isFocused(),
    }),
    isWindowShown: () => window.isVisible() && !window.isMinimized(),
    minimizeWindow: () => window.minimize(),
    focusWindow: () => window.focus(),
    closeWindow: () => window.close(),
    toggleMaximizeWindow: () =>
      window.isMaximized() ? window.unmaximize() : window.maximize(),
    ...persistence,
    getEgressTunnelEnabled: () => false,
    getEgressTunnelForcedByAdmin: () => false,
    claimEgressTunnel: () => null,
    getWebauthnProxyEnabled: () => true,
    getBotColorInChatEnabled: () => false,
    getEgressTunnelStatus: () => boot.egressTunnelStatus,
    getNotificationPreferences: () => notifications.getPreferences(),
    getHardwareAcceleration: () => true,
    getUpdateStatus: () => ({
      state: { type: "disabled", reason: "disabled-by-env" },
      currentVersion: appVersion,
      currentTrack: "stable",
      availableTracks: ["stable"],
      isTrackManagedByPolicy: true,
      delivery: "package-manager",
      isBelowMinimumVersion: false,
      autoUpdateWhenIdle: false,
    }),
    getCredentialsState: () => ({
      connections: [],
      credentials: [],
      catalogRevision: "local",
    }),
    ...createConnectorHandlers({ command, openExternal }),
    getCursorPrivacyModeEnabled: () => false,
    getCursorStorageAllowed: () => false,
    getCursorUnifyCta: () => null,
    // The original signed-out answers: nothing is offered and nothing is sent to a cloud account.
    getCursorTrainingOptIn: () => "unavailable",
    getCursorTrainingSetting: () => "signed-out",
    getCursorBonfireStatus: () => ({ kind: "ineligible" }),
    getLocalPitmanState: () => ({ isRecorderReady: false, session: null }),
    getPendingRestartToUpdate: () => null,
    getMicrosoftTeamsAccountLinkStatus: () => ({ links: [], teamEnablement: null }),
    getGrokBotTeamsInstallState: () => ({ installed: false }),
    getCurrentMachineMessagesEnabled: () => false,
    getMacMailSendEnabled: () => false,
    getMessagesCapabilities: () => ({ available: false, canSend: false, canRead: false }),
    readScmConnections: () => ({ github: false, gitlab: false, bitbucket: false, 'azure-devops': false }),
    isSlackLinked: () => false,
    listSlackLinkedWorkspaces: () => [],
    listSecrets: () => [],
    listGrokBotSecrets: () => [],
    listGrokBotUserBotMemories: () => [],
    getGrokBotUserSkills: () => ({ heldOnBox: false, skills: [] }),
    listMeetings: () => [],
    listGrokBotAgentMeetings: () => [],
    hasGrokBotAgentPastMeetings: () => false,
    listMessagesAllowedRecipients: () => [],
    listComputerUseAllowedApps: () => [],
    listCloudAgentPublishedApps: () => ({ kind: 'off' }),
    listCloudAgentAvailableAppSecrets: () => [],
    getCloudAgentAppSecrets: () => ({ secrets: [] }),
    getCloudAgentPublishProposals: () => ({ kind: 'off' }),
    listPublicBotMarketplace: () => ({ featuredListings: [], listings: [], hasMore: false }),
    listGrokBotTeamAgents: () => [],
    // 1.3.0 reads. Each answer is what the official client returns when the cloud
    // service has nothing for the account: an empty Bot page, no Bot skills, no team
    // preview, an unranked team list and no plugin server links.
    getBotPage: () => ({}),
    getGrokBotAgentBotSkills: () => [],
    // The interface also reads a Bot's template skills; the official answer for a Bot the
    // cloud has none for is an empty list.
    getGrokBotAgentTemplateSkills: () => [],
    getGrokBotAgentPreview: () => ({ people: [], stats: null, popularWithRoles: [] }),
    // 1.17.0's Bot pane and Manage page read the Bot's plugins; this is the official answer for a
    // Bot the cloud has no plugins or marketplace for.
    getGrokBotAgentPlugins: () => ({ marketplace: null, plugins: [], serviceAccountsEnabled: false }),
    // 1.17.0 reads the Mac contacts sync state on macOS; the Host has no contacts sync, so it is
    // reported unavailable (the renderer's own off-Mac starting value).
    getMacContactsSyncState: () => ({ supported: false, sourceId: null, deviceLabel: null, permission: 'unavailable', phase: 'idle',
      uploadedCount: 0, totalCount: 0, syncedCount: null, lastSyncedAtMs: null, truncated: false, failureKind: null, errorMessage: null, retryable: false }),
    browseGrokBotTeamAgents: () => ({ kind: 'unranked' }),
    getPluginMcpServerLinks: () => null,
    getGrokBotAutomationPurchase: () => null,
    // The official handler opens an internal developer window and does nothing in release builds.
    openBotDictationSettings: () => null,
    // 1.4.0 reads. Each answer is what the official main process returns without a cloud
    // service for it: X and messaging groups unsupported, the opted-out marketing identity
    // (this client sets SAND_DISABLE_TELEMETRY), no Mac app icons (the official reader returns
    // none off macOS), no canvas page access, and an idle voice-host mirror. Calls run in the
    // app window, as the official client does while the Spotlight gate is off.
    getGrokBotXStatus: () => ({ kind: 'unsupported' }),
    listGrokBotMessagingTrustedGroups: () => ({ kind: 'hidden' }),
    // 1.13.1 reads the Bot's connections with other people's Bots; the official main process
    // answers `unavailable` when the cloud service does not offer them.
    listGrokBotConnections: () => ({ kind: 'unavailable' }),
    // 1.14.0 reads these on its own. Each answer is the official main process's own when it has
    // nothing to offer: the OS notification permission it cannot read (as on Linux, so no prompt
    // and no settings link), no cloud live-internet option, and no local computer previews.
    getDesktopNotificationPermission: () => ({ status: 'unknown', canOpenSettings: false }),
    requestDesktopNotificationPermission: () => ({ status: 'unknown', canOpenSettings: false }),
    openDesktopNotificationSettings: () => false,
    getLiveInternetOptIn: () => ({ available: false, optedIn: false }),
    getLocalComputerPreviews: () => ({ sessions: [] }),
    watchLocalComputerPreview: () => null,
    unwatchLocalComputerPreview: () => null,
    getCursorMarketingIdentity: () => ({ authId: auth.authId, identity: { workspace: 'none' } }),
    getMacAppIcons: () => ({}),
    // The official avatar-clip cache accepts up to 100 objects per request; without roster photo
    // access the renderer never shows a clip.
    prefetchAvatarClips: ({ objects } = {}) => ({ accepted: Array.isArray(objects) ? objects.slice(0, 100) : [] }),
    readCanvasPageAccess: () => null,
    setCustomerViewMode: () => null,
    getVoiceCallEngine: () => 'window',
    getVoiceCallHostMirror: () => ({ snapshot: idleVoiceCall(), elapsedMs: 0 }),
    listCursorTeamGroups: () => [],
    getLocalToolActionGrant: () => ({ granted: false }),
    readDeviceToolPermission: () => 'unavailable',
    requestDeviceToolPermission: () => 'unavailable',
    readObsidianVault: () => null,
    chooseObsidianVault: () => null,
    clearObsidianVault: () => null,
    attachProdBoxStatus: () => ({ enabled: false }),
    getSandMachines: () => ({ machines: [], currentMachineRemoved: false }),
    getFinanceOverview: () => ({ connections: [] }),
    // 1.10.0 sends reads and writes the cloud service answers through one wire call per route.
    // The routes below reply with the route's JSON; every other route is unserved, which the
    // renderer shows as unavailable instead of retrying.
    wireCall: async ({ route, body } = {}) => {
      const serve = typeof route === 'string' && Object.hasOwn(wireRoutes, route) ? wireRoutes[route] : null;
      if (process.env.GROKBOT_LOCAL_DEBUG_PORT) console.log('[wire]', route, serve ? 'reply' : 'unserved');
      if (!serve) return { kind: 'unserved', route };
      return { kind: 'reply', json: (await serve(body ?? {})) ?? {} };
    },
    // Photos the cloud keeps for avatar addresses; the Host's Bots have none there.
    referenceWirePhotos: () => [],
    // The official main process forwards these renderer failures to its crash reporter.
    relayDesktopEdgeFailure: () => null,
    forceReconnectGateway: async () => { await command("listAgents"); return { connected: true }; },
    openExternal: async ({ url }) => {
      if (url?.startsWith('grokbot-local:')) return null;
      const target = externalHttpUrl(url);
      if (!target) throw new Error(grokText('链接地址无效。', 'Invalid link address.'));
      await openExternal(target);
      return null;
    },
    getHostSettings: () => command("getHostSettings"),
    setHostSettings: (args) => command("setHostSettings", args),
  };
  // Routes 1.10.0 moved off the named methods above. The Bot library lives on the Host; the
  // rest is what the cloud service answers when it has nothing for the account.
  const grokBot = name => `cursor:aiserver.v1.GrokBotService/${name}`;
  const wireRoutes = {
    [grokBot('ListGrokBotAgentFiles')]: ({ agentId }) => known.listGrokBotAgentFiles({ agentId }),
    [grokBot('DeleteGrokBotAgentFile')]: async ({ agentId, name }) => { await known.deleteGrokBotAgentFile({ agentId, name }); return {}; },
    [grokBot('ListGrokBotUserStoreFiles')]: () => ({ files: [] }),
    [grokBot('DeleteGrokBotUserStoreFile')]: () => ({}),
    [grokBot('GetGrokBotAgentPage')]: () => ({}),
    [grokBot('ListGrokBotAgentMeetings')]: () => ({ visible: false, meetings: [] }),
    [grokBot('HasGrokBotAgentPastMeetings')]: () => ({ hasPastMeetings: false }),
    [grokBot('ListGrokBotAgentPastMeetings')]: () => ({ meetings: [] }),
    // 1.11.0 lists a Bot's skills here (1.10 asked getGrokBotAgentBotSkills): the cloud has none.
    [grokBot('ListGrokBotAgentSkills')]: () => ({ skills: [] }),
    // 1.17.0's Bot pane lists the Bot's cloud routines (team automations): the cloud has none.
    [grokBot('ListGrokBotAgentRoutines')]: () => ({ routines: [] }),
    // Team memberships (1.9.0 read them through listCursorTeamMemberships): no teams.
    'cursor:aiserver.v1.DashboardService/GetTeams': () => ({ teams: [] }),
    // 1.11.0 reads and saves pinned Bots and sidebar sections through these two routes, which the
    // official main process answers itself (1.10 used get/setHostPinnedAgents and
    // get/setHostSidebarSections). The Host keeps both in its settings, as before. A save carries
    // either the pins or the sections, and the reply returns what the Host stored (the Host answers
    // a save with its settings; without them, what it accepted).
    'box:getHostSettings': async () => {
      const settings = await command('getHostSettings');
      return { pinnedAgentIds: settings?.pinnedAgentIds ?? [], sidebarSections: settings?.sidebarSections ?? [] };
    },
    'box:setHostSettings': async ({ pinnedAgentIds, sidebarSections }) => {
      if (Array.isArray(pinnedAgentIds) === Array.isArray(sidebarSections))
        throw new Error('A Host settings save carries either the pinned Bots or the sidebar sections');
      if (Array.isArray(pinnedAgentIds))
        return { pinnedAgentIds: (await command('setHostSettings', { pinnedAgentIds }))?.pinnedAgentIds ?? pinnedAgentIds };
      return { sidebarSections: (await command('setHostSettings', { sidebarSections }))?.sidebarSections ?? sidebarSections };
    },
    'cursor:aiserver.v1.AppPublishService/ListAppSecrets': () => ({ secrets: [] }),
    'cursor:aiserver.v1.AppPublishService/ListAvailableAppSecrets': () => ({ secrets: [] }),
  };
  Object.assign(known, settings);
  const supports = method => typeof method === 'string' && Object.hasOwn(known, method) && typeof known[method] === 'function';
  const call = async (method, args = {}) => {
    if (supports(method)) return known[method](args);
    if (
      /^(report|note|expose|log|setTitleBar|setUnreadFilter|setWindow|markGrokBotTerms)/.test(
        method,
      )
    )
      return null;
    console.error("[missing local method]", method);
    throw new Error(`Local desktop does not implement ${method}`);
  };
  // Passive compatibility notices above are not implemented capabilities.
  return Object.assign(call, { supports });
}
