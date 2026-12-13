// The original language picker reloads the renderer after saving its setting.
// Preload supplies that resolved setting before any patched component renders.
type LocaleSource = () => string | undefined;
type LocaleHost = {
  window?: { localBot?: { locale?: string }; connection?: { locale?: string } };
  navigator?: { language?: string };
};
let getLocale: LocaleSource | null = null;
export function setLocaleSource(source: LocaleSource | null) { getLocale = source; }
export function grokText(zh: string, en: string) {
  const host = globalThis as LocaleHost;
  const locale = host.window?.localBot?.locale ?? host.window?.connection?.locale ?? getLocale?.() ?? host.navigator?.language ?? 'en';
  return /^zh\b/i.test(locale) ? zh : en;
}
