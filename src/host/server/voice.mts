import { randomUUID } from 'node:crypto';
import { WebSocketServer } from 'ws';
import { check, hash, secret } from './security.mjs';
import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import type { Speech } from './speech.mjs';
import type { VoiceConfig } from './voice-config.mjs';
import type { Auth } from './auth.mjs';
import type { DeviceConnections } from './proxy.mjs';
import { type VoiceAgent, type VoiceServices, VoiceSession } from './voice-session.mjs';

type VoiceOptions = VoiceServices & {
  config: Pick<VoiceConfig, 'resolveSynthesisConfig'>;
  speech: Pick<Speech, 'publicConfig'>;
  auth: Pick<Auth, 'device'>;
  connections: Pick<DeviceConnections, 'track'>;
};
type Ticket = {
  deviceId: string; agent: VoiceAgent; agentId: string; origin: string; expiresAt: number;
  clientAEC: boolean; bargeInMs: number; bufferedBargeIn: boolean; callId: string;
};

export class Voice {
  declare config: VoiceOptions['config'];
  declare speech: VoiceOptions['speech'];
  declare synthesis: VoiceOptions['synthesis'];
  declare hostCall: VoiceOptions['hostCall'];
  declare auth: VoiceOptions['auth'];
  declare connections: VoiceOptions['connections'];
  declare websockets: WebSocketServer;
  declare tickets: Map<string, Ticket>;
  declare sessions: Map<string, VoiceSession>;
  constructor({ config, speech, synthesis, hostCall, auth, connections }: VoiceOptions) {
    Object.assign(this, { config, speech, synthesis, hostCall, auth, connections });
    this.tickets = new Map(); this.sessions = new Map();
    this.websockets = new WebSocketServer({ noServer: true, maxPayload: 256 * 1024, perMessageDeflate: false,
      handleProtocols: protocols => [...protocols].find(value => value.startsWith('xai-client-secret.')) ?? false });
  }
  issue(deviceId: string, agent: VoiceAgent, origin: string, audioProcessing?: unknown) {
    check(agent && typeof agent.id === 'string', 400, 'Invalid voice Bot');
    this.config.resolveSynthesisConfig(agent);
    check(this.speech.publicConfig().enabled, 503, 'Speech recognition is not configured');
    for (const [key, item] of this.tickets) if (item.expiresAt <= Date.now() || item.deviceId === deviceId) this.tickets.delete(key);
    check(this.tickets.size < 64, 429, 'Too many pending voice sessions');
    const clientSecret = secret();
    const expiresAt = Date.now() + 60_000;
    const bufferedBargeIn = audioProcessing === 'native-aec3-buffered-v1';
    const clientAEC = bufferedBargeIn || audioProcessing === 'native-aec-v1' || audioProcessing === 'native-aec3-v1';
    const bargeInMs = audioProcessing === 'native-aec3-v1' ? 240 : 400;
    this.tickets.set(hash(clientSecret), { deviceId, agent, agentId: agent.id, origin, expiresAt, clientAEC, bargeInMs, bufferedBargeIn, callId: randomUUID() });
    const websocketUrl = new URL('/local/voice/realtime', origin); websocketUrl.protocol = websocketUrl.protocol === 'https:' ? 'wss:' : 'ws:';
    return { clientSecret, websocketUrl: websocketUrl.href, model: 'host-configured', expiresAtUnixSeconds: Math.floor(expiresAt / 1000) };
  }
  upgrade(request: IncomingMessage, socket: Duplex, head: Buffer) {
    const protocols = String(request.headers['sec-websocket-protocol'] ?? '').split(',').map(item => item.trim());
    const credentials = protocols.filter(item => /^xai-client-secret\.[A-Za-z0-9_-]{43}$/.test(item));
    check(credentials.length === 1, 401, 'Voice credential is required');
    const key = hash(credentials[0].slice('xai-client-secret.'.length));
    const ticket = this.tickets.get(key);
    const device = ticket && this.auth.device(ticket.deviceId);
    check(ticket && ticket.expiresAt > Date.now() && device, 401, 'Voice credential expired');
    const localDesktop = device.platform === 'desktop' && ['null', 'file://'].includes(request.headers.origin ?? '');
    check(!request.headers.origin || request.headers.origin === ticket.origin || localDesktop, 403, 'Voice origin does not match');
    check(this.sessions.size < 4 && !this.sessions.has(ticket.deviceId), 409, 'A voice call is already active');
    this.config.resolveSynthesisConfig(ticket.agent);
    this.tickets.delete(key);
    this.websockets.handleUpgrade(request, socket, head, ws => {
      this.connections.track(ticket.deviceId, socket);
      const session = new VoiceSession({ ...ticket, ws, speech: this.speech, synthesis: this.synthesis, hostCall: this.hostCall,
        onClose: () => this.sessions.delete(ticket.deviceId) });
      this.sessions.set(ticket.deviceId, session);
    });
  }
  async close() {
    this.tickets.clear();
    const pending = [...this.sessions.values()].map(session => { const promise = session.close('disconnected'); session.ws.terminate(); return promise; });
    await Promise.race([Promise.allSettled(pending), new Promise(resolve => { const timer = setTimeout(resolve, 3000); timer.unref(); })]);
    this.websockets.close();
  }
}
