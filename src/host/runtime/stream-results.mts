import type { Message } from './model-common.mjs';

export type RequestId = string | number;
type Response = {
  id: RequestId; timestamp: Date; modelId: string; messages: Message[];
  supportsSelfSummary?: boolean; earlyCompactionContextTokenThreshold?: number;
};
type Usage = { promptTokens: number; completionTokens: number; totalTokens: number };
type ExtendedUsage = {
  inputTokens: number; outputTokens: number; maxTokens: number; cacheReadTokens?: number; cacheWriteTokens?: number;
};

export class MessageHistory {
  private messages: Message[];
  constructor(initial?: Message | Message[]) {
    this.messages = initial ? (Array.isArray(initial) ? [...initial] : [initial]) : [];
  }
  appendMessages(value: Message | Message[]) {
    this.messages.push(...(Array.isArray(value) ? value : [value]));
    return this;
  }
  getState() { return [...this.messages]; }
  getMessages() { return this.getState(); }
  clearMessages() { this.messages = []; }
}

/** The Harness reads these promises after consuming the stream. Handle early rejections here. */
export function streamResults<Metadata>() {
  const slots = {
    response: Promise.withResolvers<Response>(), usage: Promise.withResolvers<Usage>(),
    extendedUsage: Promise.withResolvers<ExtendedUsage>(), providerMetadata: Promise.withResolvers<Metadata>(),
    invocationId: Promise.withResolvers<RequestId>(),
  };
  const promises = {
    response: slots.response.promise, usage: slots.usage.promise, extendedUsage: slots.extendedUsage.promise,
    providerMetadata: slots.providerMetadata.promise, invocationId: slots.invocationId.promise,
  };
  for (const promise of Object.values(promises)) promise.catch(() => {});
  return { slots, promises };
}
