import type { ServerResponse } from 'node:http';
import { join } from 'node:path';
import { JsonStore, readJson } from './storage.mjs';
import { check } from './security.mjs';
import { type Frequency, DEFAULT_NOTIFICATION_FREQUENCY, NOTIFICATION_FREQUENCIES } from '../clients/shared/notification-frequency.mjs';

function isFrequency(value: unknown): value is Frequency {
  return NOTIFICATION_FREQUENCIES.some(frequency => frequency === value);
}
function validate(input?: unknown) {
  const frequency = (input && typeof input === 'object' && 'frequency' in input ? input.frequency : null) ?? DEFAULT_NOTIFICATION_FREQUENCY;
  check(isFrequency(frequency), 400, 'Invalid notification frequency');
  return { frequency };
}
export async function readNotificationSettings(directory: string) {
  return validate(await readJson(join(directory, 'notification-settings.json'), null));
}
export class NotificationSettings {
  readonly store: JsonStore<{ version: number; frequency: Frequency }>;
  readonly clients = new Set<ServerResponse>();
  constructor(directory: string) {
    this.store = new JsonStore(join(directory, 'notification-settings.json'), { version: 1, ...validate() });
  }
  async load() { await this.store.load(); validate(this.store.value); return this; }
  current() { return validate(this.store.value); }
  async save(input: unknown) {
    check(input && typeof input === 'object' && !Array.isArray(input) && 'frequency' in input && isFrequency(input.frequency), 400, 'Invalid notification frequency');
    const settings = validate(input);
    await this.store.mutate(state => { Object.assign(state, settings); });
    for (const client of this.clients) this.send(client);
    return this.current();
  }
  send(response: ServerResponse) {
    if (response.destroyed || response.writableEnded) return;
    if (response.writableLength > 64 * 1024) return response.destroy();
    response.write(`event: notification-settings\ndata: ${JSON.stringify(this.current())}\n\n`);
  }
  subscribe(response: ServerResponse) {
    response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform', 'x-accel-buffering': 'no' });
    response.flushHeaders(); this.clients.add(response); this.send(response);
    const heartbeat = setInterval(() => {
      if (response.writableLength > 64 * 1024) response.destroy();
      else response.write(': heartbeat\n\n');
    }, 15000);
    heartbeat.unref();
    response.once('close', () => { clearInterval(heartbeat); this.clients.delete(response); });
  }
  close() { for (const client of this.clients) client.destroy(); }
}
