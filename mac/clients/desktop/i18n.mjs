let getLocale = null;
export function setLocaleSource(source) { getLocale = source; }
export function grokText(zh, en) {
    const host = globalThis;
    const locale = host.window?.localBot?.locale ?? host.window?.connection?.locale ?? getLocale?.() ?? host.navigator?.language ?? 'en';
    return /^zh\b/i.test(locale) ? zh : en;
}
