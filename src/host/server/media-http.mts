import http from 'node:http';
import https from 'node:https';
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { check, HttpError } from './security.mjs';

export type Fields = Record<string, unknown>;
export function isObject(value: unknown): value is Fields {
  return value !== null && typeof value === 'object';
}
export function isList(value: unknown): value is unknown[] {
  return Array.isArray(value);
}
export function serviceUrl(value: unknown) {
  let url: URL;
  try { url = new URL(String(value)); } catch { throw new HttpError(400, 'Invalid service URL'); }
  check(['http:', 'https:'].includes(url.protocol) && !url.username && !url.password && !url.search && !url.hash,
    400, 'Invalid service URL');
  return url.href.replace(/\/$/, '');
}
export async function boundedBody(response: Response | http.IncomingMessage, limit = 8 * 1024 * 1024,
  message = 'Service response is too large') {
  const parts: Uint8Array[] = [];
  let size = 0;
  try {
    const stream: AsyncIterable<Uint8Array> | null = 'body' in response ? response.body : response;
    if (!stream) throw new TypeError('Missing response body');
    for await (const chunk of stream) {
      size += chunk.length; check(size <= limit, 502, message); parts.push(chunk);
    }
    return Buffer.concat(parts);
  } catch (error) { if ('destroy' in response) response.destroy(); throw error; }
}
/** `form` sends multipart FormData (fetch sets the boundary); `body` sends JSON. */
export async function serviceJson(url: string, { apiKey, signal, body, form, method, limit }: {
  apiKey?: string; signal?: AbortSignal; body?: unknown; form?: FormData; method?: string; limit?: number;
} = {}) {
  const response = await fetch(url, { method: method ?? (body === undefined && form === undefined ? 'GET' : 'POST'),
    redirect: 'error', signal, headers: { accept: 'application/json',
      ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
      ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    ...(form !== undefined ? { body: form } : body === undefined ? {} : { body: JSON.stringify(body) }) });
  if (!response.ok) {
    await response.body?.cancel();
    throw Object.assign(new HttpError(502, `Service returned HTTP ${response.status}`), { upstreamStatus: response.status });
  }
  let data: unknown;
  try { data = JSON.parse((await boundedBody(response, limit)).toString('utf8')); }
  catch (error) { if (isObject(error) && error.status) throw error; throw new HttpError(502, 'Service returned invalid JSON'); }
  check(isObject(data), 502, 'Service returned invalid JSON'); return data;
}

function publicAddress(address: string) {
  const value = address.toLowerCase();
  if (isIP(value) === 4) {
    const [a, b] = value.split('.').map(Number);
    return ![0, 10, 127].includes(a) && a < 224 && !(a === 169 && b === 254)
      && !(a === 172 && b >= 16 && b <= 31) && !(a === 192 && b === 168)
      && !(a === 100 && b >= 64 && b <= 127) && !(a === 198 && [18, 19].includes(b));
  }
  return isIP(value) === 6 && !/^(::|f[cd]|fe[89ab]|ff)/.test(value);
}

/** Provider output URLs never receive provider credentials or access private networks. */
export async function downloadMedia(value: unknown, { signal, maxBytes = 64 * 1024 * 1024, redirects = 3 }: {
  signal?: AbortSignal; maxBytes?: number; redirects?: number;
} = {}): Promise<{ bytes: Buffer; mimeType: string }> {
  let url: URL;
  try { url = new URL(String(value)); } catch { throw new HttpError(502, 'Invalid media URL'); }
  check(['https:', 'http:'].includes(url.protocol) && !url.username && !url.password, 502, 'Invalid media URL');
  const hostname = url.hostname.replace(/^\[|\]$/g, '');
  const addresses = isIP(hostname) ? [{ address: hostname, family: isIP(hostname) }] : await lookup(hostname, { all: true });
  check(addresses.length && addresses.every(item => publicAddress(item.address)), 502, 'Media URL must use a public address');
  const selected = addresses[0];
  const response = await new Promise<http.IncomingMessage>((resolve, reject) => {
    const req = (url.protocol === 'https:' ? https : http).get(url, { signal,
      lookup: (_host, options, done) => options.all ? done(null, [selected]) : done(null, selected.address, selected.family),
      headers: { accept: 'image/*,video/*' } }, resolve);
    req.once('error', reject);
  });
  if ([301, 302, 303, 307, 308].includes(response.statusCode ?? 0)) {
    response.resume(); check(redirects > 0 && response.headers.location, 502, 'Too many media redirects');
    return downloadMedia(new URL(response.headers.location, url).href, { signal, maxBytes, redirects: redirects - 1 });
  }
  if (response.statusCode !== 200) { response.resume(); throw new HttpError(502, `Media download returned HTTP ${response.statusCode}`); }
  return { bytes: await boundedBody(response, maxBytes), mimeType: String(response.headers['content-type'] ?? '').split(';')[0] };
}

export type InputSchema = Fields & {
  type?: string | string[]; enum?: unknown[]; minimum?: number; maximum?: number;
  minLength?: number; maxLength?: number; minItems?: number; maxItems?: number;
  items?: InputSchema; required?: string[]; additionalProperties?: boolean; properties?: Record<string, InputSchema>;
};

export function checkSchema(value: unknown, schema?: InputSchema, path = 'input', depth = 0) {
  check(depth <= 12, 400, 'Input schema is too deep');
  if (!schema || typeof schema !== 'object') return;
  if (schema.enum) check(schema.enum.some(item => JSON.stringify(item) === JSON.stringify(value)), 400, `Invalid ${path}`);
  const valueType = typeof value;
  const types = Array.isArray(schema.type) ? schema.type : [schema.type];
  if (schema.type) check(types.some(type => type === 'null' ? value === null : type === 'array' ? Array.isArray(value)
    : type === 'integer' ? Number.isInteger(value) : type === 'object' ? value && typeof value === 'object' && !Array.isArray(value)
    : valueType === type), 400, `Invalid ${path}`);
  if (typeof value === 'number') check(Number.isFinite(value) && (schema.minimum === undefined || value >= schema.minimum)
    && (schema.maximum === undefined || value <= schema.maximum), 400, `Invalid ${path}`);
  if (typeof value === 'string') check((schema.minLength === undefined || value.length >= schema.minLength)
    && (schema.maxLength === undefined || value.length <= schema.maxLength), 400, `Invalid ${path}`);
  if (isList(value)) {
    check(value.length <= (schema.maxItems ?? 100) && value.length >= (schema.minItems ?? 0), 400, `Invalid ${path}`);
    value.forEach((item, index) => checkSchema(item, schema.items, `${path}[${index}]`, depth + 1));
  } else if (isObject(value)) {
    for (const key of schema.required ?? []) check(Object.hasOwn(value, key), 400, `${path}.${key} is required`);
    for (const [key, item] of Object.entries(value)) {
      check(schema.additionalProperties !== false || Object.hasOwn(schema.properties ?? {}, key), 400, `Unknown ${path}.${key}`);
      checkSchema(item, schema.properties?.[key], `${path}.${key}`, depth + 1);
    }
  }
}
