import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, readFile, rm, rmdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { createGateway } from '../clients/desktop/gateway.mjs';
import { OFFICIAL_CHANGELOG_URL, createLocalServices, desktopEdges, experiments, probeLocalMethod } from '../clients/desktop/local-services.mjs';
import { subscribe } from '../clients/desktop/streams.mjs';

const turn = () => new Promise(resolve => setImmediate(resolve));
const config = { server: 'https://fixture.invalid', token: 'unused-fixture' };

function attach(gateway) {
  const replies = [];
  const port = Object.assign(new EventEmitter(), {
    start() {}, close() { this.emit('close'); }, postMessage(frame) { replies.push(frame); },
  });
  const dispose = gateway.attach(port);
  const send = data => port.emit('message', { data });
  return { port, replies, dispose, send,
    request: requestId => send({ kind: 'request', requestId, method: 'listAgents', args: {} }),
    cancel: requestId => send({ kind: 'cancel', requestId }) };
}

function delayedFetch(t) {
  const calls = [];
  t.mock.method(globalThis, 'fetch', (_url, { signal }) => {
    const { resolve, promise } = Promise.withResolvers();
    calls.push({ signal, finish: (value, status = 200) => resolve(Response.json(value, { status })) });
    return promise; // Deliberately let a response arrive after cancellation.
  });
  return calls;
}

test('desktop IPC probes require a trusted window, a declaration and an installed own handler', async t => {
  const profile = await mkdtemp(path.join(os.tmpdir(), 'desktop-ipc-fixture-'));
  t.after(() => rmdir(profile));
  t.mock.method(console, 'error', () => {});
  let invoked = 0;
  const call = await createLocalServices(profile, {}, { settings: { fixtureView: () => ++invoked } });
  const declared = new Set(['fixtureView', 'unusedDeclaration', 'resolveAttachmentMedia', 'reportFixture', 'toString']);
  const probe = method => probeLocalMethod(true, declared, call, method);
  assert.deepEqual(probeLocalMethod(false, declared, call, 'fixtureView'), { ok: false, value: false });
  assert.deepEqual(probeLocalMethod(true, declared, null, 'fixtureView'), { ok: true, value: false });
  assert.deepEqual(probe('fixtureView'), { ok: true, value: true });
  for (const method of ['unusedDeclaration', 'getTimeZone', 'resolveAttachmentMedia', 'reportFixture', 'toString']) {
    assert.deepEqual(probe(method), { ok: true, value: false }, method);
  }
  assert.equal(invoked, 0, 'probing is side-effect free');
  assert.equal(await call('fixtureView'), 1);
  await assert.rejects(call('toString'), /does not implement/);
  assert.deepEqual(await call('getGrokBotUserSkills'), { heldOnBox: false, skills: [] });
  assert.deepEqual(await call('listPublicBotMarketplace'), { featuredListings: [], listings: [], hasMore: false });
  assert.deepEqual(await call('listGrokBotTeamAgents'), []);
  assert.deepEqual(await call('listCloudAgentPublishedApps'), { kind: 'off' });
  assert.deepEqual(await call('getCloudAgentPublishProposals'), { kind: 'off' });
  assert.deepEqual(await call('getLocalToolActionGrant'), { granted: false });
  assert.equal(await call('readDeviceToolPermission', { tool: 'notes' }), 'unavailable');
  assert.equal(await call('requestDeviceToolPermission', { tool: 'notes' }), 'unavailable');
  assert.equal(await call('readObsidianVault'), null);
  assert.equal(await call('chooseObsidianVault'), null);
  assert.equal(await call('clearObsidianVault'), null);
  assert.deepEqual(await call('readScmConnections'), { github: false, gitlab: false, bitbucket: false, 'azure-devops': false });
  // 1.3.0 main-edge reads answer with the official empty values.
  assert.deepEqual(await call('getBotPage', { agentId: 'a' }), {});
  assert.deepEqual(await call('getGrokBotAgentBotSkills', { agentId: 'a' }), []);
  assert.deepEqual(await call('getGrokBotAgentTemplateSkills', { agentId: 'a' }), []);
  assert.deepEqual(await call('getGrokBotAgentPreview', { agentId: 'a', maxPeople: 3 }), { people: [], stats: null, popularWithRoles: [] });
  assert.deepEqual(await call('browseGrokBotTeamAgents'), { kind: 'unranked' });
  assert.equal(await call('getPluginMcpServerLinks', { pluginId: '1' }), null);
  assert.equal(await call('getGrokBotAutomationPurchase', { agentId: 'a', automationId: 'b' }), null);
  assert.equal(await call('getGrokBotInviteByEmailEligibility'), 'unknown');
  assert.deepEqual(await call('listCursorTeamMembers', { teamId: 1 }), { members: [] });
  assert.deepEqual(await call('getMcpMarketplaceLinkNeeds'), { bitbucketServerHostIds: [] });
  assert.equal(await call('openBotDictationSettings'), null);
  for (const passive of ['reportComputerControl', 'reportInfoPaneToggled', 'reportTasksPanelOpened', 'reportTaskOpened'])
    assert.equal(await call(passive, {}), null, passive);
  // 1.4.0 main-edge reads answer with the official values for a client without the cloud service.
  assert.deepEqual(await call('getGrokBotXStatus', { agentId: 'a' }), { kind: 'unsupported' });
  assert.deepEqual(await call('listGrokBotMessagingTrustedGroups'), { kind: 'hidden' });
  assert.deepEqual(await call('getCursorMarketingIdentity'), { authId: 'grokbot-local-workspace', identity: { workspace: 'none' } });
  assert.deepEqual(await call('getMacAppIcons'), {});
  const clips = Array.from({ length: 101 }, (_, index) => ({ key: index.toString(16).padStart(32, '0'), variant: 'gif-128' }));
  assert.deepEqual(await call('prefetchAvatarClips', { objects: clips }), { accepted: clips.slice(0, 100) });
  assert.deepEqual(await call('prefetchAvatarClips', {}), { accepted: [] });
  assert.equal(await call('readCanvasPageAccess', { locator: { canvasId: 'c' } }), null);
  assert.equal(await call('setCustomerViewMode', { mode: 'off' }), null);
  assert.equal(await call('getVoiceCallEngine'), 'window');
  assert.deepEqual(await call('getCursorTeamInviteEligibility'), { kind: 'ineligible', reason: 'no_team' });
  assert.deepEqual(await call('getCursorPersonalPlanInviteEligibility'), { kind: 'ineligible' });
  // 1.7.0 reads: no team IP allowlist and no Okta Bot creation without a team.
  assert.deepEqual(await call('getTeamNetworkAccess'), { kind: 'admitted' });
  assert.deepEqual(await call('getOktaBotCreateAvailability'), { kind: 'unavailable' });
  // 1.13.1 reads a Bot's connections with other people's Bots; there is no cloud service for them.
  assert.deepEqual(await call('listGrokBotConnections'), { kind: 'unavailable' });
  // 1.14.0 reads: an OS notification permission the client cannot read, no cloud live internet
  // option and no local computer previews (each the official answer when there is nothing).
  assert.deepEqual(await call('getDesktopNotificationPermission'), { status: 'unknown', canOpenSettings: false });
  assert.deepEqual(await call('requestDesktopNotificationPermission'), { status: 'unknown', canOpenSettings: false });
  assert.equal(await call('openDesktopNotificationSettings'), false);
  assert.deepEqual(await call('getLiveInternetOptIn'), { available: false, optedIn: false });
  assert.deepEqual(await call('getLocalComputerPreviews'), { sessions: [] });
  assert.equal(await call('watchLocalComputerPreview', { conversationId: 'c', quality: 'thumbnail', watcherId: 'w' }), null);
  assert.equal(await call('unwatchLocalComputerPreview', { watcherId: 'w' }), null);
  // 1.9.0 reads: no proxy in front of this computer, no team marketplaces and no tailnet.
  assert.deepEqual(await call('getComputerProxyAccess'), { kind: 'reachable' });
  assert.deepEqual(await call('getMcpTeamCatalog'), []);
  assert.deepEqual(await call('getTeamTailnet'), { teams: [] });
  assert.deepEqual(await call('getPersonalTailnetExitNode'), { available: false, exitNodes: [] });
  const mirror = await call('getVoiceCallHostMirror');
  assert.deepEqual(mirror, { elapsedMs: 0, snapshot: { phase: 'idle', agentId: null, callId: null, startedAtMs: null,
    isMuted: false, isMicrophoneMissing: false, activity: 'quiet', turns: [], nudges: [], failure: null, fault: null } });
  mirror.snapshot.turns.push('changed');
  assert.deepEqual((await call('getVoiceCallHostMirror')).snapshot.turns, [], 'each mirror read is a fresh idle snapshot');
  // Spotlight stays off: its settings row stays hidden and the official engine choice is the app window.
  assert.equal(experiments.featureGates.sand_desktop_spotlight, false);
  // Cloud-only actions stay unimplemented so the renderer shows its own failure. 1.6.0 adds
  // redeploying a published cloud app, which needs an app the cloud service published; 1.7.0
  // adds cloud agent live previews, team vault credential moves and Okta Bot creation; 1.9.0 adds
  // meeting accounts, team placement of vault secrets and payments, and the personal tailnet exit node.
  for (const cloud of ['openGrokBotAddToX', 'uploadPluginZip', 'startPluginMcpConnectorSignIn', 'setGrokBotAutomationPurchase',
    'addGrokBotToX', 'deleteTeamBotAutomation', 'dismissGrokBotAgentSharedSection', 'dialVoiceCallHost', 'commandVoiceCallHost',
    'watchVoiceCallHostLevels', 'redeployCloudAgentPublishApp', 'getCloudAgentPublishStatus',
    'openCloudAgentLivePreview', 'closeCloudAgentLivePreview', 'assignGrokBotVaultCredentialTeam', 'moveGrokBotVaultCredentialTeam',
    'copyGrokBotVaultCredentialTeam', 'createOktaBot', 'findOktaCreatedBot', 'listGrokBotMeetingAccounts',
    'issueGrokBotMeetingLinkCode', 'assignGrokBotVaultSecretTeam', 'assignGrokBotPaymentsTeam', 'setPersonalTailnetExitNode',
    'addGrokBotAgentReferenceLink'])
    await assert.rejects(call(cloud, {}), /does not implement/, cloud);
});

test('the coordinator port carries the workspace account reported to the renderer', async t => {
  const source = await readFile(new URL('../clients/desktop/main.mjs', import.meta.url), 'utf8');
  const handler = source.match(/^ipcMain\.handle\('sand:coordinator-port-request',[\s\S]*?^\}\);/m);
  assert.ok(handler, 'the Electron coordinator IPC handler is registered');
  const profile = await mkdtemp(path.join(os.tmpdir(), 'desktop-ipc-fixture-'));
  t.after(() => rmdir(profile));
  const call = await createLocalServices(profile, {}, {});
  const currentAccount = await call('getCursorAuthStatus');
  const port1 = new EventEmitter();
  const port2 = {};
  let sendPort;
  let received;
  const sender = { postMessage(channel, metadata, ports) { received = { channel, metadata, ports }; } };
  vm.runInNewContext(handler[0], {
    ipcMain: { handle(_channel, callback) { sendPort = callback; } },
    trusted: event => event.sender === sender,
    mainWindow: {}, config, ports: new Set(),
    gateway: { attach(port) { assert.equal(port, port1); return () => {}; } },
    MessageChannelMain: class { port1 = port1; port2 = port2; },
    auth: currentAccount,
  });
  sendPort({ sender });
  assert.equal(received.channel, 'sand:coordinator-port');
  assert.equal(received.ports[0], port2);
  assert.equal(received.metadata?.accountSlot, currentAccount.authId);
});

test('1.10.0 wire calls reach the Host library and answer the cloud reads it moved off named methods', async t => {
  const profile = await mkdtemp(path.join(os.tmpdir(), 'desktop-ipc-fixture-'));
  t.after(() => rmdir(profile));
  const requests = [];
  const listing = { files: [{ name: 'a.txt', path: 'a.txt', sizeBytes: 3, contentType: 'text/plain', updatedAtMs: 1, etag: 'e' }], totalBytes: 3, canEdit: true };
  const request = async (pathname, body, signal, method) => { requests.push([pathname, body, method]); return method === 'GET' ? listing : {}; };
  const call = await createLocalServices(profile, {}, { request });
  // The renderer holds every wire call until the signed-in account reports a generation.
  assert.equal((await call('getCursorAuthStatus')).accountGeneration, 1);
  assert.equal((await call('listCursorAccounts')).accounts[0].accountGeneration, 1);
  const route = name => `cursor:aiserver.v1.GrokBotService/${name}`;
  const wire = (name, body, extra = {}) => call('wireCall', { agentId: 'bot-1', route: name.includes(':') ? name : route(name), body, ...extra });
  // The renderer reads the Bot library and removes files through these routes.
  assert.deepEqual(await wire('ListGrokBotAgentFiles', { agentId: 'bot-1', pageToken: '' }, { accountSlot: 's', accountGeneration: 1 }),
    { kind: 'reply', json: listing });
  assert.deepEqual(await wire('DeleteGrokBotAgentFile', { agentId: 'bot-1', name: 'a.txt' }), { kind: 'reply', json: {} });
  assert.deepEqual(requests, [['/local/files?agentId=bot-1', null, 'GET'], ['/local/files', { agentId: 'bot-1', name: 'a.txt' }, 'DELETE']]);
  // Host Bots keep no per-user store, page, meetings or app secrets: the official empty answers.
  assert.deepEqual(await wire('ListGrokBotUserStoreFiles', { agentId: 'bot-1' }), { kind: 'reply', json: { files: [] } });
  assert.deepEqual(await wire('DeleteGrokBotUserStoreFile', { agentId: 'bot-1', path: 'x' }), { kind: 'reply', json: {} });
  assert.deepEqual(await wire('GetGrokBotAgentPage', { agentId: 'bot-1' }), { kind: 'reply', json: {} });
  assert.deepEqual(await wire('ListGrokBotAgentMeetings', { agentId: 'bot-1', fresh: true }), { kind: 'reply', json: { visible: false, meetings: [] } });
  assert.deepEqual(await wire('HasGrokBotAgentPastMeetings', { agentId: 'bot-1' }), { kind: 'reply', json: { hasPastMeetings: false } });
  assert.deepEqual(await wire('ListGrokBotAgentPastMeetings', { agentId: 'bot-1', pageSize: 20 }), { kind: 'reply', json: { meetings: [] } });
  // 1.11.0 lists a Bot's skills through a route; the cloud keeps none for a Host Bot.
  assert.deepEqual(await wire('ListGrokBotAgentSkills', { agentId: 'bot-1', includeOtherSkillCounts: true }), { kind: 'reply', json: { skills: [] } });
  assert.deepEqual(await wire('cursor:aiserver.v1.DashboardService/GetTeams', {}), { kind: 'reply', json: { teams: [] } });
  for (const secrets of ['ListAppSecrets', 'ListAvailableAppSecrets'])
    assert.deepEqual(await wire(`cursor:aiserver.v1.AppPublishService/${secrets}`, { scope: {} }), { kind: 'reply', json: { secrets: [] } });
  assert.equal(requests.length, 2, 'only the library routes reach the Host');
  // Every other route is unserved, including names that only look like routes.
  for (const unserved of [route('UpdateGrokBotAgent'), 'cursor:aiserver.v1.DashboardService/GetAvailableMcpServers', 'toString', '__proto__', undefined])
    assert.deepEqual(await call('wireCall', { route: unserved, body: {} }), { kind: 'unserved', route: unserved });
  assert.deepEqual(await call('referenceWirePhotos', { urls: ['https://example.invalid/a.png'] }), []);
  assert.equal(await call('relayDesktopEdgeFailure', { edge: 'x' }), null);
});

test('the 1.9.0 account menu opens the official release notes in the browser', async t => {
  const profile = await mkdtemp(path.join(os.tmpdir(), 'desktop-ipc-fixture-'));
  t.after(() => rmdir(profile));
  const opened = [];
  const call = await createLocalServices(profile, {}, { openExternal: async url => { opened.push(url); } });
  assert.equal(await call('openChangelog'), null);
  assert.deepEqual(opened, [OFFICIAL_CHANGELOG_URL]);
  assert.equal(new URL(OFFICIAL_CHANGELOG_URL).protocol, 'https:');
});

test('1.6.0 Spotlight additions stay on the Spotlight edge, which this client never opens', () => {
  const preload = 'Fc={getThemeState:t().noArgs};'
    + 'M=ge("main",{methods:{...Fc,redeployCloudAgentPublishApp:t().args({agentId:p(),slug:p()})}}),'
    + 'S=ge("spotlight",{methods:{readSettings:t().noArgs,addDesktopShortcut:t().noArgs,open:i().noArgs,'
    + 'reportSidebarCardAction:t().args({action:H("a sidebar card action",Ys)}),requestDismiss:i().args({trigger:H("a dismiss trigger",Ks)})}});';
  const { main, others } = desktopEdges(preload);
  assert.deepEqual([...main].sort(), ['getThemeState', 'redeployCloudAgentPublishApp']);
  assert.deepEqual([...others].map(([edge, names]) => [edge, [...names]]),
    [['spotlight', ['readSettings', 'addDesktopShortcut', 'open', 'reportSidebarCardAction', 'requestDismiss']]]);
  // The Spotlight card in the sidebar renders only with the Spotlight gate on.
  assert.equal(experiments.featureGates.sand_desktop_spotlight, false);
});

test('desktop edges keep inline panel and Spotlight declarations out of the main edge in either minified style', () => {
  for (const helper of ['t', 'n']) {
    const preload = `x=ge("desktop-mount",{methods:{mount:${helper}().args({at:o({x:y()})}),notePointerRegion:${helper}().noArgs},events:te()}),`
      + `Fc={getThemeState:${helper}().noArgs,mount:${helper}().noArgs},jc={setEnabled:${helper}().args({enabled:y()})};`
      + `M=ge("main",{methods:{...Fc,...jc}}),S=ge("spotlight",{methods:{readSettings:${helper}().noArgs,setEnabled:${helper}().args({enabled:y()})}});`;
    const { main, others } = desktopEdges(preload);
    assert.deepEqual([...main].sort(), ['getThemeState', 'mount', 'setEnabled'], helper);
    assert.deepEqual([...others].map(([edge, names]) => [edge, [...names]]),
      [['desktop-mount', ['mount', 'notePointerRegion']], ['spotlight', ['readSettings', 'setEnabled']]], helper);
  }
});

test('a 1.4.0 voice-host edge that spreads shared groups and repeats main reads leaves them on the main edge', () => {
  const preload = 'Zn={getThemeState:t().noArgs},nt={getLanguageState:t().noArgs};'
    + 'M=ge("main",{methods:{...Zn,...nt,getCursorStorageAllowed:t().noArgs,getVoiceCallEngine:t().noArgs}}),'
    + 'V=ge("voice-host",{methods:{...Zn,...nt,getCursorStorageAllowed:t().noArgs,noteReady:i().noArgs,publishElapsed:i().args({elapsedMs:R()})}});';
  const { main, others } = desktopEdges(preload);
  assert.deepEqual([...main].sort(), ['getCursorStorageAllowed', 'getLanguageState', 'getThemeState', 'getVoiceCallEngine']);
  assert.deepEqual([...others].map(([edge, names]) => [edge, [...names]]),
    [['voice-host', ['getCursorStorageAllowed', 'noteReady', 'publishElapsed']]]);
});

test('1.12.1 compact edge declarations keep each edge to its own list and the main edge to its methods', () => {
  // The 1.12.1 preload declares each edge once: edge("name",hasEvents,["method",flags,...]).
  const preload = 'var Tu=sr("bot-dictation-settings",!0,["readSnapshot",0,"writeSettings",2]);'
    + 'var bt=lr("main",!0,["openExternal",3,"getThemeState",0,"getLocalExecutionRiskAcknowledgment",0,"acceptLocalExecutionRisk",1]);'
    + 'var Rt=pr("floating-prompt",!0,["readState",0,"present",3]);var St=hr("spotlight",!1,["open",3]);';
  const { main, others } = desktopEdges(preload);
  assert.deepEqual([...main], ['openExternal', 'getThemeState', 'getLocalExecutionRiskAcknowledgment', 'acceptLocalExecutionRisk']);
  assert.deepEqual([...others].map(([edge, names]) => [edge, [...names]]),
    [['bot-dictation-settings', ['readSnapshot', 'writeSettings']], ['floating-prompt', ['readState', 'present']], ['spotlight', ['open']]]);
  assert.throws(() => desktopEdges('var M=lr("main",!0,["openExternal","x"]);'), /main edge/);
  assert.throws(() => desktopEdges('var S=hr("spotlight",!0,["open",3]);'), /no main edge/);
});

test('1.17.0 inline call popover edges next to compact ones stay out of the main edge', () => {
  // The call popover (and the older call bar) keep the inline declaration among compact edges.
  const preload = 'var bt=lr("main",!0,["openExternal",3,"getThemeState",0]);var St=hr("spotlight",!1,["open",3]);'
    + 'Rn=ie("call-popover",{methods:{readState:$().noArgs,choose:N().args({presentationId:$e}),readSettings:$().noArgs}}),'
    + 'Bn=ie("call-bar",{methods:{readState:$().noArgs}});';
  const { main, others } = desktopEdges(preload);
  assert.deepEqual([...main], ['openExternal', 'getThemeState']);
  assert.deepEqual([...others].map(([edge, names]) => [edge, [...names]]),
    [['spotlight', ['open']], ['call-popover', ['readState', 'choose', 'readSettings']], ['call-bar', ['readState']]]);
});

test('the saved account list names the active local account by id', async t => {
  const profile = await mkdtemp(path.join(os.tmpdir(), 'grokbot-accounts-'));
  t.after(() => rm(profile, { recursive: true, force: true }));
  const call = await createLocalServices(profile, {}, {});
  const { accounts, activeAccountId } = await call('listCursorAccounts');
  assert.deepEqual(accounts.map(account => account.id), [activeAccountId]);
});

test('desktop coordinator deduplicates in-flight IDs per port and cancellation wins over a late success', async t => {
  const calls = delayedFetch(t);
  const gateway = createGateway(config);
  t.after(() => gateway.close());
  const first = attach(gateway), second = attach(gateway);
  first.request('same'); first.request('same'); second.request('same');
  assert.equal(calls.length, 2, 'one Host command per active ID on each port');
  first.cancel('absent');
  assert.deepEqual(calls.map(call => call.signal.aborted), [false, false]);
  first.cancel('same'); first.cancel('same');
  assert.deepEqual(calls.map(call => call.signal.aborted), [true, false]);
  calls[1].finish(['second']); calls[0].finish(['stale']);
  await turn();
  assert.deepEqual(second.replies, [{ kind: 'reply', requestId: 'same', outcome: { status: 'ok', value: ['second'] } }]);
  assert.equal(first.replies.length, 1);
  assert.equal(first.replies[0].requestId, 'same');
  assert.equal(first.replies[0].outcome.status, 'failed');
  assert.equal(first.replies[0].outcome.failure.code, 'cancelled');
  first.request('same');
  assert.equal(calls.length, 3, 'a settled ID does not block a later request');
  calls[2].finish(['later']); await turn();
  assert.deepEqual(first.replies[1].outcome, { status: 'ok', value: ['later'] });
});

test('1.1.0 global search uses the Host search methods and reports one complete page', async t => {
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url, opts) => {
    requests.push({ path: new URL(url).pathname, body: JSON.parse(opts.body) });
    return Response.json([{ agentId: 'a', entryId: 'e' }]);
  });
  const gateway = createGateway(config);
  t.after(() => gateway.close());
  for (const method of ['searchMessages', 'searchFiles']) {
    assert.deepEqual(await gateway.command(method, { query: 'q', continuation: 'ignored' }),
      { matches: [{ agentId: 'a', entryId: 'e' }], coverage: { kind: 'complete' } });
  }
  assert.deepEqual(requests, [{ path: '/api/searchAgents', body: { query: 'q' } }, { path: '/api/searchMedia', body: { query: 'q' } }]);
  assert.equal(await gateway.command('noteTranscriptOpened', { agentId: 'a' }), null);
  assert.deepEqual(await gateway.command('takeTeachLearningPrompts'), []);
  assert.equal(requests.length, 2);
});

test('the default main Bot is the first visible Bot, as the client requires a non-empty ID', async t => {
  t.mock.method(globalThis, 'fetch', async url => {
    assert.equal(new URL(url).pathname, '/api/listAgents');
    return Response.json([{ id: 'hidden', isHiddenFromSidebar: true }, { id: 'visible' }]);
  });
  const gateway = createGateway(config);
  t.after(() => gateway.close());
  assert.deepEqual(await gateway.command('ensureDefaultMainAgent'), { outcome: 'present', agentId: 'visible' });
});

test('port and gateway teardown abort outstanding commands without posting stale replies', async t => {
  const calls = delayedFetch(t);
  const gateway = createGateway(config);
  t.after(() => gateway.close());
  const first = attach(gateway), second = attach(gateway);
  first.request('a'); first.request('b'); second.request('a');
  first.port.close(); first.dispose();
  assert.deepEqual(calls.map(call => call.signal.aborted), [true, true, false]);
  gateway.close();
  assert.equal(calls[2].signal.aborted, true);
  for (const call of calls) call.finish('after close');
  await turn();
  assert.deepEqual([...first.replies, ...second.replies], []);
  assert.equal(first.port.listenerCount('message') + second.port.listenerCount('message'), 0);
});

test('an explicit incompatible coordinator hello never acknowledges readiness or opens a Host stream', t => {
  const calls = delayedFetch(t), gw = createGateway(config);
  t.after(() => gw.close());
  for (const protocolVersion of [4, null, '3']) {
    const session = attach(gw);
    session.send({ kind: 'lifecycle', phase: 'hello', protocolVersion });
    session.request('after-mismatch');
    assert.equal(session.port.listenerCount('message'), 0);
    assert.deepEqual(session.replies, []);
  }
  assert.equal(calls.length, 0);
});

test('a repeated hello never sends a second ready, and renderer shutdown cancels only its own port', async t => {
  let revoked = 0;
  const calls = delayedFetch(t), gw = createGateway(config, () => { revoked++; });
  t.after(() => gw.close());
  const first = attach(gw), other = attach(gw);
  const hello = { kind: 'lifecycle', phase: 'hello', protocolVersion: 3 };
  first.send(hello); first.send(hello); other.send(hello);
  first.request('work');
  first.send({ kind: 'lifecycle', phase: 'shutdown', reason: 'requested', detail: null });
  first.request('after-shutdown');
  assert.equal(calls.length, 3, 'one stream per port, one legitimate command, no post-shutdown call');
  assert.deepEqual(calls.map(call => call.signal.aborted), [true, false, true]);
  calls[2].finish({ error: 'late' }, 401); await turn();
  assert.equal(revoked, 0, 'an abandoned window must not revoke a live sibling');
  assert.deepEqual(first.replies, [{ kind: 'lifecycle', phase: 'ready', protocolVersion: 3 }]);
  assert.deepEqual(other.replies, first.replies);
});

test('an error page or partial HTTP response cannot make the event transport online', async t => {
  const mock = t.mock.method(globalThis, 'fetch', () => { throw new Error('missing fixture'); });
  for (const [status, type] of [[200, 'text/html'], [200, 'text/event-stream-extra'], [200, ''], [206, 'text/event-stream']]) {
    const control = new AbortController(), stages = [];
    mock.mock.mockImplementation(async () => new Response(Buffer.from('data: {"fixture":true}\n\n'), { status,
      headers: type ? { 'Content-Type': type } : {} }));
    await subscribe(config, '/events', () => stages.push('frame'), control.signal, {
      onConnected: () => stages.push('online'), onDisconnected: () => { stages.push('down'); control.abort(); },
    });
    assert.deepEqual(stages, ['down'], `${status} ${type || '(no SSE type)'}`);
  }
});

test('baseline hello opens one event stream, forwards its payload, and a revoked device cannot use the port', async t => {
  let revoked = 0;
  const gw = createGateway(config, () => { revoked++; });
  let streamControl;
  const port = attach(gw), stream = new ReadableStream({ start(s) {
    streamControl = s;
    s.enqueue(Buffer.from('id: one\ndata: {"channel":"fixture","payload":{"visible":true}}\n\n'));
  } });
  t.after(() => { gw.close(); streamControl.close(); });
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url, opts) => {
    requests.push({ url, redirect: opts.redirect, authenticated: opts.headers.Authorization === `Bearer ${config.token}` });
    if (url.endsWith('/events')) return new Response(stream, { headers: { 'Content-Type': 'Text/Event-Stream; charset=utf-8' } });
    return Response.json({ error: 'revoked' }, { status: 401 });
  });
  port.send({ kind: 'lifecycle', phase: 'hello' });
  port.send({ kind: 'lifecycle', phase: 'hello', protocolVersion: 3 });
  await turn();
  assert.deepEqual(port.replies.filter(f => f.phase === 'ready').map(f => f.protocolVersion), [3]);
  assert.deepEqual(port.replies.filter(f => f.family === 'fixture').map(f => f.payload), [{ visible: true }]);
  assert.equal(gw.getState(), 'online');
  port.request('unauthorized'); for (let i = 0; i < 5; i++) await turn();
  port.request('after-close'); await turn();
  assert.equal(revoked, 1);
  assert.equal(gw.getState(), 'disconnected');
  assert.equal(port.replies.some(f => f.requestId === 'unauthorized'), false);
  assert.deepEqual(requests.map(r => r.url),
    [`${config.server}/events`, `${config.server}/api/listAgents`, `${config.server}/connect/status`]);
  assert.ok(requests.every(r => r.authenticated && r.redirect === 'error'));
});

test('a 401 from a Host feature fails only that request while the device is still accepted', async t => {
  let revoked = 0;
  const gw = createGateway(config, () => { revoked++; });
  t.after(() => gw.close());
  const urls = [];
  t.mock.method(globalThis, 'fetch', async url => {
    urls.push(url);
    if (url.endsWith('/connect/status')) return Response.json({ deviceId: 'fixture' });
    return Response.json({ error: '连接器授权已过期，请重新授权' }, { status: 401 });
  });
  const port = attach(gw);
  port.request('connector'); port.request('second-connector');
  for (let i = 0; i < 6; i++) await turn();
  assert.equal(revoked, 0);
  assert.notEqual(gw.getState(), 'disconnected');
  const failures = port.replies.filter(f => f.kind === 'reply').map(f => f.outcome.failure);
  assert.deepEqual(failures.map(f => [f.httpStatus, f.message]), [[401, '连接器授权已过期，请重新授权'], [401, '连接器授权已过期，请重新授权']]);
  assert.equal(urls.filter(url => url.endsWith('/connect/status')).length, 1, 'concurrent 401s share one device check');
  port.request('later'); for (let i = 0; i < 6; i++) await turn();
  assert.equal(port.replies.filter(f => f.kind === 'reply').length, 3, 'the gateway keeps serving requests');
});

test('a Host without the device status endpoint gets the original prompt to pair again', async t => {
  let prompted = 0;
  const gw = createGateway(config, () => { prompted++; });
  t.after(() => gw.close());
  t.mock.method(globalThis, 'fetch', async url => url.endsWith('/connect/status')
    ? new Response('not found', { status: 404 }) : Response.json({ error: 'unauthorized' }, { status: 401 }));
  const port = attach(gw);
  port.request('legacy'); for (let i = 0; i < 6; i++) await turn();
  assert.equal(prompted, 1);
  assert.notEqual(gw.getState(), 'disconnected');
  assert.equal(port.replies.find(f => f.requestId === 'legacy')?.outcome.failure.httpStatus, 401);
});
