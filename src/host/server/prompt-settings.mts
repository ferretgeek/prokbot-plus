import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { JsonStore, readJson } from './storage.mjs';
import { check } from './security.mjs';

type CatalogEntry = {
  id: string;
  role: string;
  original: string;
  digest: string;
  observedAt: number;
  observed: boolean;
  source: string;
  preview?: { at: number; revision: number; base: unknown; sections: unknown; tools: unknown };
};
type Revision = {
  number: number;
  at: number;
  digest: string;
  action: 'edit' | 'restore-original' | 'restore-previous';
  content: string;
};
type PromptState = {
  version: 1;
  entries: Record<string, { revisions: Revision[] }>;
};

export const promptDigest = (value: string) => createHash('sha256').update(value).digest('hex');
export const promptId = (role: string, original: string) => `${role}-${promptDigest(original).slice(0, 24)}`;
export const promptRoles = ['parent', 'automation', 'generalPurpose', 'computerUse', 'browserUse', 'videoReview', 'watchVideo'];
export function validatePrompt(value: unknown) {
  check(typeof value === 'string' && value.trim().length > 0 && Buffer.byteLength(value) <= 200000 && !value.includes('\0'), 400, 'Invalid prompt content');
  return value;
}

/** The admin owns revisions; the Runner independently publishes original base-prompt variants. */
export class PromptSettings {
  readonly catalogPath: string;
  readonly store: JsonStore<PromptState>;

  constructor(directory: string) {
    this.catalogPath = join(directory, 'prompt-catalog.json');
    this.store = new JsonStore<PromptState>(join(directory, 'prompt-settings.json'), { version: 1, entries: {} });
  }
  async load() { await this.store.load(); return this; }
  async catalog() {
    const data = await readJson(this.catalogPath, { version: 1, entries: [] }) as { version?: unknown; entries?: unknown };
    check(data.version === 1 && Array.isArray(data.entries), 500, 'Invalid prompt catalog');
    // The Runner writes these entries independently of the admin revision store.
    return (data.entries as CatalogEntry[]).filter(item => promptRoles.includes(item.role) && item.id === promptId(item.role, item.original));
  }
  async list() {
    return (await this.catalog()).map(item => {
      const revision = this.store.value.entries[item.id]?.revisions.at(-1);
      return { id: item.id, role: item.role, digest: item.digest, observedAt: item.observedAt, observed: item.observed,
        source: item.source, previewAt: item.preview?.at ?? null, revision: revision?.number ?? 0, modified: Boolean(revision && revision.content !== item.original) };
    });
  }
  async get(id: string) {
    const original = (await this.catalog()).find(item => item.id === id); check(original, 404, 'Prompt not found');
    const revisions = this.store.value.entries[id]?.revisions ?? [];
    const current = revisions.at(-1);
    return { ...original, revision: current?.number ?? 0, content: current?.content ?? original.original,
      previous: revisions.length > 1 ? revisions.at(-2) : current ? { number: 0, content: original.original, action: 'original' } : null,
      revisions: revisions.map(({ content, ...item }) => item) };
  }
  async save(id: string, input: Record<string, unknown>) {
    const original = (await this.catalog()).find(item => item.id === id); check(original, 404, 'Prompt not found');
    check(input.digest === original.digest, 409, 'The original prompt changed; reload before saving');
    await this.store.mutate(state => {
      const entry = state.entries[id] ?? { revisions: [] };
      const current = entry.revisions.at(-1);
      check(input.expectedRevision === (current?.number ?? 0), 409, 'The prompt changed; reload before saving');
      let candidate = input.content;
      let action: Revision['action'] = 'edit';
      if (input.restore === 'original') { candidate = original.original; action = 'restore-original'; }
      else if (input.restore === 'previous') {
        check(current, 409, 'No previous version');
        candidate = entry.revisions.at(-2)?.content ?? original.original; action = 'restore-previous';
      } else check(input.restore === undefined, 400, 'Invalid restore target');
      const content = validatePrompt(candidate);
      if (content === (current?.content ?? original.original)) return;
      const revision = { number: (current?.number ?? 0) + 1, at: Date.now(), digest: promptDigest(content), action, content };
      entry.revisions.push(revision); entry.revisions = entry.revisions.slice(-30); state.entries[id] = entry;
    });
    return this.get(id);
  }
}
