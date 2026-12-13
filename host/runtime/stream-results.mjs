export class MessageHistory {
    messages;
    constructor(initial) {
        this.messages = initial ? (Array.isArray(initial) ? [...initial] : [initial]) : [];
    }
    appendMessages(value) {
        this.messages.push(...(Array.isArray(value) ? value : [value]));
        return this;
    }
    getState() { return [...this.messages]; }
    getMessages() { return this.getState(); }
    clearMessages() { this.messages = []; }
}
/** The Harness reads these promises after consuming the stream. Handle early rejections here. */
export function streamResults() {
    const slots = {
        response: Promise.withResolvers(), usage: Promise.withResolvers(),
        extendedUsage: Promise.withResolvers(), providerMetadata: Promise.withResolvers(),
        invocationId: Promise.withResolvers(),
    };
    const promises = {
        response: slots.response.promise, usage: slots.usage.promise, extendedUsage: slots.extendedUsage.promise,
        providerMetadata: slots.providerMetadata.promise, invocationId: slots.invocationId.promise,
    };
    for (const promise of Object.values(promises))
        promise.catch(() => { });
    return { slots, promises };
}
