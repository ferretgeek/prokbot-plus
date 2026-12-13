export type StreamConfig = { server: string; token: string };
type StreamOptions = {
  lastId?: string;
  onConnected?(): void;
  onDisconnected?(error: unknown): void;
  onUnauthorized?(): void;
};
type Consume<T> = (frame: { data: T; id?: string; event?: string }) => void | Promise<void>;

const FIRST_RETRY_MS = 500;
const MAX_RETRY_MS = 10000;
const STABLE_STREAM_MS = 30000;

function retryDelay(milliseconds: number, signal: AbortSignal) {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<void>((resolve, reject) => {
    const abort = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', abort);
      resolve();
    }, milliseconds);
    signal.addEventListener('abort', abort, { once: true });
  });
}

export async function readSse<T = unknown>(body: AsyncIterable<Uint8Array> | Iterable<Uint8Array>, consume: Consume<T>) {
  let buffer = '';
  const decoder = new TextDecoder();
  for await (const chunk of body) {
    buffer += decoder.decode(chunk, { stream: true });
    if (buffer.length > 16 * 1024 * 1024) throw new Error('事件超过大小限制');
    while (true) {
      const boundary = /\r?\n\r?\n/.exec(buffer);
      if (!boundary) break;
      const block = buffer.slice(0, boundary.index);
      buffer = buffer.slice(boundary.index + boundary[0].length);
      const lines = block.split(/\r?\n/);
      const data = lines.filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n');
      if (!data) continue;
      await consume({ data: JSON.parse(data),
        id: lines.find(line => line.startsWith('id:'))?.slice(3).trim(),
        event: lines.find(line => line.startsWith('event:'))?.slice(6).trim() });
    }
  }
}

export async function subscribe<T = unknown>(config: StreamConfig, endpoint: string, consume: Consume<T>,
  signal: AbortSignal, options: StreamOptions = {}) {
  let retryMs = FIRST_RETRY_MS;
  let lastId = options.lastId ?? '';
  while (!signal.aborted) {
    let openedAt: number | undefined;
    const request = new AbortController();
    const abort = () => request.abort(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    const timeout = setTimeout(() => request.abort(), 15000);
    try {
      signal.throwIfAborted();
      const response = await fetch(`${config.server}${endpoint}`, {
        headers: { Accept: 'text/event-stream', Authorization: `Bearer ${config.token}`, ...(lastId ? { 'Last-Event-ID': lastId } : {}) },
        signal: request.signal, redirect: 'error',
      });
      clearTimeout(timeout);
      request.signal.throwIfAborted();
      if (response.status === 401) { options.onUnauthorized?.(); return; }
      if (response.status !== 200 || !response.body) throw new Error(`HTTP ${response.status}`);
      const mediaType = response.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase();
      if (mediaType !== 'text/event-stream') throw new Error('Expected a text/event-stream response');
      openedAt = performance.now();
      options.onConnected?.();
      await readSse<T>(response.body, async frame => {
        request.signal.throwIfAborted();
        await consume(frame);
        if (frame.id !== undefined && !frame.id.includes('\0')) lastId = frame.id;
      });
      throw new Error('事件连接结束');
    } catch (error) {
      if (signal.aborted) return;
      // A proxy can repeatedly send 200 and close, even after an initial snapshot.
      if (openedAt !== undefined && performance.now() - openedAt >= STABLE_STREAM_MS) retryMs = FIRST_RETRY_MS;
      options.onDisconnected?.(error);
    } finally {
      clearTimeout(timeout);
      signal.removeEventListener('abort', abort);
      request.abort();
    }
    try { await retryDelay(retryMs, signal); }
    catch { return; }
    retryMs = Math.min(retryMs * 2, MAX_RETRY_MS);
  }
}
