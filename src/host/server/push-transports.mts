import http2 from 'node:http2';
import { createHash, createPrivateKey, randomUUID, sign } from 'node:crypto';

import type { Notifications } from './notifications.mjs';
import type { PushSettings, parseBarkLink } from './push-config.mjs';

export type PushItem = ReturnType<Notifications['list']>[number];
type ApnsDevice = { token: string; environment?: string | null };
type BarkDevice = { bark: ReturnType<typeof parseBarkLink>; iconUrl?: string };
type TokenConfig = Pick<PushSettings, 'keyId' | 'teamId'> & { privateKey: string };
type Reply = { status: number | undefined; text: string };

export class PushError extends Error {
  readonly retryable;
  readonly invalidToken;
  constructor(reason: string, { retryable = false, invalidToken = false } = {}) {
    super(reason); this.retryable = retryable; this.invalidToken = invalidToken;
  }
}
const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
export function signApnsToken(config: TokenConfig, now = Date.now()) {
  const unsigned = `${b64({ alg: 'ES256', kid: config.keyId })}.${b64({ iss: config.teamId, iat: Math.floor(now / 1000) })}`;
  const signature = sign('sha256', Buffer.from(unsigned), { key: createPrivateKey(config.privateKey), dsaEncoding: 'ieee-p1363' });
  return `${unsigned}.${signature.toString('base64url')}`;
}
export function apnsPayload(item: PushItem) {
  const payload = { aps: { alert: { title: item.title, body: item.body }, sound: 'default', 'thread-id': item.agentId },
    notificationId: item.id, agentId: item.agentId, deepLink: item.deepLink };
  while (Buffer.byteLength(JSON.stringify(payload)) > 4096 && payload.aps.alert.body.length)
    payload.aps.alert.body = [...payload.aps.alert.body].slice(0, -100).join('');
  return JSON.stringify(payload);
}
export class PushTransports {
  readonly fetch;
  readonly connect;
  readonly sessions = new Map<string, http2.ClientHttp2Session>();
  readonly tokens = new Map<string, { value: string; created: number }>();
  readonly abort = new AbortController();
  constructor({ fetchImpl = fetch, connect = http2.connect } = {}) {
    this.fetch = fetchImpl; this.connect = connect;
  }
  async bark(device: BarkDevice, item: PushItem) {
    let response: Response;
    try {
      response = await this.fetch(device.bark.endpoint, { method: 'POST', redirect: 'error',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ device_key: device.bark.key, title: item.title, body: item.body,
          group: 'Grok Bot', ...(device.iconUrl ? { icon: device.iconUrl } : {}), url: item.deepLink, isArchive: '1' }),
        signal: AbortSignal.any([this.abort.signal, AbortSignal.timeout(15000)]) });
    } catch { throw new PushError('Bark 连接失败', { retryable: true }); }
    // Do not retain arbitrary response text, which may contain the credential URL.
    let raw = '';
    try {
      for await (const chunk of response.body ?? []) {
        raw += Buffer.from(chunk).toString('utf8');
        if (raw.length > 16384) throw new Error('oversize');
      }
    } catch { throw new PushError('Bark 响应无效', { retryable: true }); }
    let result: unknown;
    try { result = JSON.parse(raw); } catch {}
    const code = result && typeof result === 'object' && 'code' in result ? result.code : undefined;
    if (!response.ok || code !== 200)
      throw new PushError(`Bark 返回 ${response.status}${Number.isInteger(code) ? ` / ${code}` : ''}`, { retryable: response.status === 429 || response.status >= 500 });
    return { provider: 'bark', accepted: true };
  }
  session(config: PushSettings, environment?: string | null) {
    const origin = environment === 'development' ? 'https://api.sandbox.push.apple.com' : 'https://api.push.apple.com';
    const identity = createHash('sha256').update(`${config.mode}:${config.privateKey}:${config.certificate ?? ''}`).digest('hex');
    const id = `${origin}:${identity}`;
    const cached = this.sessions.get(id);
    if (cached && !cached.destroyed && !cached.closed) return cached;
    const session = this.connect(origin, config.mode === 'certificate' ? { cert: config.certificate, key: config.privateKey } : {});
    session.on('error', () => {});
    session.once('close', () => { if (this.sessions.get(id) === session) this.sessions.delete(id); });
    session.setTimeout?.(60000, () => session.close());
    this.sessions.set(id, session);
    return session;
  }
  token(config: TokenConfig) {
    const id = createHash('sha256').update(`${config.keyId}:${config.teamId}:${config.privateKey}`).digest('hex');
    const cached = this.tokens.get(id);
    if (cached && Date.now() - cached.created < 40 * 60000) return cached.value;
    this.tokens.clear();
    const value = signApnsToken(config); this.tokens.set(id, { value, created: Date.now() }); return value;
  }
  async apns(device: ApnsDevice, item: PushItem, config: PushSettings) {
    const headers: http2.OutgoingHttpHeaders = { ':method': 'POST', ':path': `/3/device/${device.token}`,
      'apns-topic': config.topic, 'apns-push-type': 'alert', 'apns-priority': '10',
      'apns-id': randomUUID(), 'apns-collapse-id': createHash('sha256').update(item.id).digest('hex'),
      'apns-expiration': String(Math.floor(Date.now() / 1000) + 86400), 'content-type': 'application/json' };
    if (config.mode === 'token') {
      if (!config.privateKey) throw new Error('Missing APNs private key');
      headers.authorization = `bearer ${this.token({ ...config, privateKey: config.privateKey })}`;
    }
    let reply: Reply;
    try {
      reply = await new Promise<Reply>((resolve, reject) => {
        const request = this.session(config, device.environment).request(headers);
        let status: number | undefined;
        let text = '';
        const timer = setTimeout(() => { request.destroy(); reject(new Error('timeout')); }, 15000);
        request.on('response', headers => { status = Number(headers[':status']); });
        request.on('data', (chunk: Buffer) => { text += chunk; if (text.length > 16384) request.destroy(new Error('oversize')); });
        request.on('end', () => { clearTimeout(timer); resolve({ status, text }); });
        request.on('error', error => { clearTimeout(timer); reject(error); });
        request.end(apnsPayload(item));
      });
    } catch { throw new PushError('APNs 连接失败', { retryable: true }); }
    if (reply.status === 200) return { provider: 'apns', accepted: true };
    let reason: unknown;
    try {
      const result: unknown = JSON.parse(reply.text);
      if (result && typeof result === 'object' && 'reason' in result) reason = result.reason;
    } catch {}
    const safeReason = typeof reason === 'string' && /^[A-Za-z]{1,80}$/.test(reason) ? reason : 'Unknown';
    if (safeReason === 'ExpiredProviderToken') this.tokens.clear();
    throw new PushError(`APNs ${reply.status} ${safeReason}`, {
      retryable: reply.status === 429 || (reply.status ?? 0) >= 500 || safeReason === 'ExpiredProviderToken',
      invalidToken: reply.status === 410 || ['BadDeviceToken', 'DeviceTokenNotForTopic'].includes(safeReason),
    });
  }
  close() { this.abort.abort(); for (const session of this.sessions.values()) session.destroy(); this.sessions.clear(); }
}
