export const boot = globalThis.__grokbotAndroidBoot ?? {};
export function toBase64(input) {
    const bytes = toBytes(input);
    let binary = '';
    for (let offset = 0; offset < bytes.length; offset += 0x8000)
        binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
    return btoa(binary);
}
export function fromBase64(text) {
    const binary = atob(text);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index++)
        bytes[index] = binary.charCodeAt(index);
    return bytes;
}
export function toBytes(value) {
    if (value instanceof Uint8Array)
        return value;
    if (value instanceof ArrayBuffer)
        return new Uint8Array(value);
    if (ArrayBuffer.isView(value))
        return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
    if (Array.isArray(value))
        return Uint8Array.from(value);
    throw new TypeError('Expected bytes');
}
/** Older WebViews need explicit listener disposal when a request finishes without aborting. */
export function combineSignals(signals) {
    const list = signals.filter((signal) => Boolean(signal));
    if (list.length === 1)
        return { signal: list[0], dispose() { } };
    if (typeof AbortSignal.any === 'function')
        return { signal: AbortSignal.any(list), dispose() { } };
    const aborted = list.find(signal => signal.aborted);
    if (aborted)
        return { signal: aborted, dispose() { } };
    const controller = new AbortController();
    const dispose = () => { for (const signal of list)
        signal.removeEventListener('abort', abort); };
    function abort() { dispose(); controller.abort(this.reason); }
    for (const signal of list)
        signal.addEventListener('abort', abort, { once: true });
    return { signal: controller.signal, dispose };
}
export function timeout(ms) {
    if (typeof AbortSignal.timeout === 'function')
        return AbortSignal.timeout(ms);
    const controller = new AbortController();
    setTimeout(() => controller.abort(new DOMException('Timed out', 'TimeoutError')), ms);
    return controller.signal;
}
