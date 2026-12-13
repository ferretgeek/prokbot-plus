export { boot, toBase64, fromBase64, toBytes, combineSignals, timeout } from './native-common.js';
export async function native(name, body = {}, { binary } = {}) {
    const response = await fetch(`/__native/${name}`, {
        method: 'POST', credentials: 'same-origin', cache: 'no-store',
        headers: { 'content-type': binary ? 'application/octet-stream' : 'application/json' },
        body: binary ?? JSON.stringify(body),
    });
    const value = await response.json().catch(() => null);
    if (!response.ok || value?.ok === false || !value)
        throw new Error(value?.error ?? `Invalid native response (HTTP ${response.status})`);
    return value;
}
export function log(...parts) {
    const message = parts.map(part => part instanceof Error ? `${part.name}: ${part.message}` :
        typeof part === 'string' ? part : JSON.stringify(part)).join(' ');
    void native('log', { message: message.slice(0, 4000) }).catch(() => { });
}
