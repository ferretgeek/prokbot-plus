export type ShellEvent =
  | { type: 'focus'; payload: { focused: boolean } }
  | { type: 'system-theme'; payload: { dark: boolean } }
  | { type: 'focus-agent'; payload: { id: string } };
declare global {
  interface Window {
    __grokbotAndroid?: { back(): 'workspace' | 'exit' | 'handled'; event(event: ShellEvent): void };
  }
}

// The web bundle overlays native.js on the Android client and shares these WebView helpers.
export type Settings = Record<string, unknown> & {
  backgroundNotifications?: boolean; language?: string; theme?: string; realtimeVoice?: boolean;
  spellCheck?: boolean; botColor?: boolean; timeZone?: string | null;
};
export type Boot = {
  locale?: string; systemLocale?: string; systemDark?: boolean; appVersion?: string; client?: string;
  clientKind?: string; connectPage?: string; vncOrigin?: string; pendingAgent?: string | null;
  settings?: Settings; persistence?: Record<string, unknown>;
  connection?: { paired?: boolean; connected?: boolean; server?: string | null; error?: string; deviceId?: string | null };
};
export type NativeResult = {
  ok?: boolean; error?: string; settings?: Settings; id?: string; pendingAgent?: string | null;
  granted?: boolean; systemDark?: boolean;
};
export const boot: Boot = (globalThis as typeof globalThis & { __grokbotAndroidBoot?: Boot }).__grokbotAndroidBoot ?? {};

export function toBase64(input: unknown) {
  const bytes = toBytes(input);
  let binary = '';
  for (let offset = 0; offset < bytes.length; offset += 0x8000)
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
  return btoa(binary);
}

export function fromBase64(text: string) {
  const binary = atob(text);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

export function toBytes(value: unknown) {
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  if (Array.isArray(value)) return Uint8Array.from(value);
  throw new TypeError('Expected bytes');
}

/** Older WebViews need explicit listener disposal when a request finishes without aborting. */
export function combineSignals(signals: (AbortSignal | undefined | null)[]) {
  const list = signals.filter((signal): signal is AbortSignal => Boolean(signal));
  if (list.length === 1) return { signal: list[0], dispose() {} };
  if (typeof AbortSignal.any === 'function') return { signal: AbortSignal.any(list), dispose() {} };
  const aborted = list.find(signal => signal.aborted);
  if (aborted) return { signal: aborted, dispose() {} };
  const controller = new AbortController();
  const dispose = () => { for (const signal of list) signal.removeEventListener('abort', abort); };
  function abort(this: AbortSignal) { dispose(); controller.abort(this.reason); }
  for (const signal of list) signal.addEventListener('abort', abort, { once: true });
  return { signal: controller.signal, dispose };
}

export function timeout(ms: number) {
  if (typeof AbortSignal.timeout === 'function') return AbortSignal.timeout(ms);
  const controller = new AbortController();
  setTimeout(() => controller.abort(new DOMException('Timed out', 'TimeoutError')), ms);
  return controller.signal;
}
