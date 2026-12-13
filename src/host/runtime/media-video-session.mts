import { randomUUID } from 'node:crypto';
import { check } from '../server/security.mjs';

import type { Message } from './model-common.mjs';
import { MessageHistory, streamResults, type RequestId } from './stream-results.mjs';

type Kind = 'watchVideo' | 'videoReview';
type Video = { videoBase64: string; mimeType: string };
type Media = {
  analyze(kind: Kind, input: Video & { prompt: string }, options: { signal: AbortSignal }): Promise<{ text: string }>;
};

/** The original Task subagent owns attachment validation, scheduling and result delivery. */
export function createVideoAnalysisSession(media: Media, kind: Kind, onRequestId?: (id: string) => void) {
  const modelId = `host-${kind}`;
  class Executor extends MessageHistory {
    stream(ctx?: { signal?: AbortSignal }, invocationId?: RequestId) {
      const { slots, promises } = streamResults<{ host: { mediaKind: Kind; tokenUsageAvailable: false } }>();
      const abort = new AbortController();
      const signal = AbortSignal.any([abort.signal, ...(ctx?.signal ? [ctx.signal] : [])]);
      const messages = this.getMessages(); let settled = false;
      function fail(error: unknown) { if (settled) return; settled = true; for (const slot of Object.values(slots)) slot.reject(error); }
      async function* produce() {
        try {
          const videos: Video[] = [];
          const prompt: string[] = [];
          for (const message of messages) {
            const parts = typeof message.content === 'string' ? [{ type: 'text' as const, text: message.content }] : message.content ?? [];
            for (const part of parts) {
              if (part.type === 'text') prompt.push(`${message.role}: ${part.text}`);
              else if ('mimeType' in part && part.mimeType?.startsWith('video/')) {
                let value = part.image ?? part.data;
                if (typeof value === 'string' && value.startsWith('data:')) {
                  const match = /^data:(video\/[a-z0-9.+-]+);base64,([A-Za-z0-9+/]+=*)$/i.exec(value);
                  check(match, 400, 'Invalid video attachment'); value = match[2];
                } else if (ArrayBuffer.isView(value)) value = Buffer.from(value.buffer, value.byteOffset, value.byteLength).toString('base64');
                check(typeof value === 'string' && /^[A-Za-z0-9+/]+={0,2}$/.test(value), 400, 'Video analysis requires an inline video attachment');
                if (!videos.some(video => video.videoBase64 === value)) videos.push({ videoBase64: value, mimeType: part.mimeType });
              }
            }
          }
          check(videos.length > 0 && videos.length <= 4, 400, 'Video analysis requires one to four video attachments');
          const findings = [];
          for (const video of videos) {
            signal.throwIfAborted(); const result = await media.analyze(kind, { ...video, prompt: prompt.join('\n\n') }, { signal });
            findings.push(result.text);
          }
          const text = findings.map((value, index) => findings.length === 1 ? value : `Video ${index + 1}:\n${value}`).join('\n\n');
          const id = randomUUID();
          const timestamp = new Date(); try { onRequestId?.(id); } catch { /* observation */ }
          yield { type: 'text-delta', textDelta: text };
          const usage = { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
          slots.response.resolve({ id, timestamp, modelId, messages: [{ id, role: 'assistant', content: [{ type: 'text', text }] }] });
          slots.usage.resolve(usage); slots.extendedUsage.resolve({ inputTokens: 0, outputTokens: 0, maxTokens: 0 });
          slots.providerMetadata.resolve({ host: { mediaKind: kind, tokenUsageAvailable: false } });
          slots.invocationId.resolve(invocationId ?? id); settled = true;
          yield { type: 'finish', finishReason: 'stop', usage, response: { id, timestamp, modelId } };
        } catch (error) { fail(error); throw error; }
        finally { if (!settled) fail(new DOMException('Video analysis interrupted', 'AbortError')); }
      }
      const iterator = produce();
      const fullStream = {
        [Symbol.asyncIterator]() { return this; }, next: (value?: unknown) => iterator.next(value),
        return: (value?: undefined) => { abort.abort(); fail(new DOMException('Video analysis cancelled', 'AbortError')); return iterator.return(value); },
        throw: (error: unknown) => { abort.abort(error); fail(error); return iterator.throw(error); },
      };
      return { fullStream, ...promises };
    }
  }
  const getExecutor = (state?: Message | Message[]) => new Executor(state);
  return { getModelId: () => modelId, getResolvedModelId: () => modelId, getEarlyCompaction: () => undefined,
    getExecutor, getExecutorWithoutResolvedModelTracking: getExecutor };
}
