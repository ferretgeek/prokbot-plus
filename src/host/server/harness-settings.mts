import { join } from 'node:path';
import { JsonStore } from './storage.mjs';
import { check } from './security.mjs';

export const defaultHarnessSettings = Object.freeze({ dreaming: false, browserUse: true, userForm: true,
  browserLoginImport: true, passkeys: true, macComputer: true, teachTask: true });
type HarnessOptions = Record<keyof typeof defaultHarnessSettings, boolean>;
type HarnessState = { version: 1; settings: HarnessOptions };

export function validateHarnessSettings(input: Record<string, unknown>) {
  const next: HarnessOptions = { ...defaultHarnessSettings };
  for (const key of Object.keys(defaultHarnessSettings)) {
    const value = input[key];
    if (value === undefined) continue;
    check(typeof value === 'boolean', 400, `Invalid ${key}`);
    next[key as keyof HarnessOptions] = value;
  }
  return next;
}
export class HarnessSettings {
  readonly store: JsonStore<HarnessState>;
  constructor(directory: string) { this.store = new JsonStore<HarnessState>(join(directory, 'harness-settings.json'),
    { version: 1, settings: { ...defaultHarnessSettings } }); }
  async load() { await this.store.load(); return this; }
  current() { return validateHarnessSettings(this.store.value.settings); }
  async save(input: Record<string, unknown>) {
    const settings = validateHarnessSettings(input);
    await this.store.mutate(state => { state.settings = settings; });
    return this.current();
  }
}
