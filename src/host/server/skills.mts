import { join, dirname } from 'node:path';
import { mkdir, chmod, readFile } from 'node:fs/promises';
import { JsonStore, writePrivate, readJson } from './storage.mjs';
import { check } from './security.mjs';
import { isRecord, digest, packageId, packagePath, validateFiles, textField } from './package-files.mjs';
import { readSkillMarkdown } from './skill-markdown.mjs';
import { type BotToggle, type SkillBotAccess, validateSkillBotIds } from './skill-bot-access.mjs';

type Fields = Record<string, unknown>;
type BotIds = string[] | null;
type Localized = { en: string; 'zh-CN': string };
type Copy = { name: string; description: string; localizedName?: Localized; localizedDescription?: Localized };
type Version = ReturnType<typeof validateSkill> & Copy & { at: number };
type Item = Copy & {
  id: string; source: string; enabled: boolean; baseline: string; current: string; previous?: string; versions: Version[];
};
type Catalog = { version: number; skills: Item[]; revision: number };
const LOCALES = ['en', 'zh-CN'] as const;

function optionalLocalized(value: unknown, fallback: string, max: number, label: string) {
  if (value === undefined || value === null) return undefined;
  check(isRecord(value), 400, `Invalid ${label}`);
  const result: Partial<Localized> = {};
  for (const locale of LOCALES) {
    if (value[locale] !== undefined && value[locale] !== '') result[locale] = textField(value[locale], max, label);
  }
  if (!Object.keys(result).length) return undefined;
  return { en: result.en ?? fallback, 'zh-CN': result['zh-CN'] ?? result.en ?? fallback };
}

function sameLocalized(left: Localized | undefined, right: Localized | undefined) {
  return !!left && !!right && LOCALES.every(locale => left[locale] === right[locale]);
}

function assignLocalized(target: Copy, localizedName: Localized | undefined, localizedDescription: Localized | undefined) {
  if (localizedName) target.localizedName = { ...localizedName }; else Reflect.deleteProperty(target, 'localizedName');
  if (localizedDescription) target.localizedDescription = { ...localizedDescription }; else Reflect.deleteProperty(target, 'localizedDescription');
}

// Localized copy belongs to the English text it translates; a rename by an older Host or the API drops it.
function localizedCopy({ name, description, localizedName, localizedDescription }: Copy) {
  return {
    ...(localizedName?.en === name ? { localizedName: { ...localizedName } } : {}),
    ...(localizedDescription?.en === description ? { localizedDescription: { ...localizedDescription } } : {}),
  };
}

function copyVersionMeta({ id, at, name, description, localizedName, localizedDescription }: Version) {
  return { id, at, name, description, ...localizedCopy({ name, description, localizedName, localizedDescription }) };
}

function copyItem({ versions, localizedName, localizedDescription, ...item }: Item) {
  return {
    ...item,
    ...localizedCopy({ ...item, localizedName, localizedDescription }),
    versions: versions.map(copyVersionMeta),
  };
}

export function validateSkill(input: unknown) {
  check(isRecord(input), 400, 'Invalid skill');
  const id = packageId(input.id);
  const name = textField(input.name, 100, 'skill name');
  const description = textField(input.description, 2000, 'skill description');
  const files = validateFiles(input.files);
  const markdown = files.find(file => file.path === 'SKILL.md' && file.encoding === 'utf8');
  check(markdown?.content.trim(), 400, 'SKILL.md is required');
  const requiresTools = input.requiresTools ?? [];
  check(Array.isArray(requiresTools) && requiresTools.length <= 100 && requiresTools.every((tool: unknown): tool is string =>
    typeof tool === 'string' && /^[A-Za-z][\w.-]{0,199}$/.test(tool)), 400, 'Invalid tool dependencies');
  return { id, name, description, files, requiresTools: [...new Set(requiresTools)] };
}

function sameAllowedBotIds(left: BotIds, right: BotIds) {
  if (left === null && right === null) return true;
  if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false;
  const rightSet = new Set(right);
  return left.every(id => rightSet.has(id));
}

function intersectAllowedBotIds(left: BotIds, right: BotIds) {
  if (left === null) return right === null ? null : [...right];
  if (right === null) return [...left];
  const rightSet = new Set(right);
  return left.filter(id => rightSet.has(id));
}

export class Skills {
  #queue: Promise<unknown> = Promise.resolve();
  declare dataDir: string;
  declare hostDataDir?: string;
  declare botAccess: SkillBotAccess | null;
  declare store: JsonStore<Catalog>;
  constructor(dataDir: string, { hostDataDir, botAccess }: { hostDataDir?: string; botAccess?: SkillBotAccess } = {}) {
    this.dataDir = dataDir; this.hostDataDir = hostDataDir; this.botAccess = botAccess ?? null;
    this.store = new JsonStore<Catalog>(join(dataDir, 'skill-catalog.json'), { version: 1, skills: [], revision: 0 });
  }
  #serialize<T>(fn: () => Promise<T>) {
    const run = this.#queue.then(fn, fn);
    this.#queue = run.catch(() => {});
    return run;
  }
  async load() { await this.store.load(); return this; }
  #withBotAccess(item: ReturnType<typeof copyItem>) {
    return this.botAccess && item.source === 'host'
      ? { ...item, allowedBotIds: this.botAccess.getAllowedBotIds('managed', item.id) }
      : item;
  }
  list() { return this.store.value.skills.map(item => this.#withBotAccess(copyItem(item))); }
  get(id: string, version?: string) {
    const item = this.store.value.skills.find(item => item.id === id);
    check(item, 404, 'Skill not found');
    const content = item.versions.find(entry => entry.id === (version ?? item.current));
    check(content, 404, 'Skill version not found');
    const { localizedName, localizedDescription, ...rest } = content;
    return { ...this.#withBotAccess(copyItem(item)), content: { ...rest, ...localizedCopy(content) } };
  }
  /** Seed a built-in Host skill once, or backfill its localization on existing unmodified entries.
   *  Existing entries are not read back, so a damaged entry cannot stop the admin service at startup. */
  async seed(input: unknown) {
    check(isRecord(input), 400, 'Invalid skill');
    const id = packageId(input.id);
    const existing = this.store.value.skills.find(item => item.id === id);
    if (!existing) { await this.publish(input, 'host'); return; }
    if (existing.source !== 'host') return;
    const name = textField(input.name, 100, 'skill name');
    const description = textField(input.description, 2000, 'skill description');
    const localizedName = optionalLocalized(input.localizedName, name, 100, 'skill name');
    const localizedDescription = optionalLocalized(input.localizedDescription, description, 2000, 'skill description');
    const needsUpdate = (target: Copy) =>
      (localizedName && target.name === name && !sameLocalized(target.localizedName, localizedName)) ||
      (localizedDescription && target.description === description && !sameLocalized(target.localizedDescription, localizedDescription));
    if (!needsUpdate(existing) && !existing.versions.some(needsUpdate)) return;
    await this.store.mutate(state => {
      const item = state.skills.find(entry => entry.id === id);
      if (!item || item.source !== 'host') return;
      let changed = false;
      const apply = (target: Copy) => {
        if (localizedName && target.name === name && !sameLocalized(target.localizedName, localizedName)) {
          target.localizedName = { ...localizedName }; changed = true;
        }
        if (localizedDescription && target.description === description && !sameLocalized(target.localizedDescription, localizedDescription)) {
          target.localizedDescription = { ...localizedDescription }; changed = true;
        }
      };
      apply(item);
      for (const version of item.versions) apply(version);
      if (changed) state.revision++;
    });
  }
  async publish(input: Fields, source = 'host') {
    const content = validateSkill(input);
    const revision = digest(JSON.stringify(content));
    const hasBotAccess = input.allowedBotIds !== undefined;
    if (hasBotAccess) check(source === 'host' && this.botAccess, 409, 'Manage bundled skills through their plugin');
    const allowedBotIds = hasBotAccess ? validateSkillBotIds(input.allowedBotIds) : undefined;
    const inputLocalizedName = optionalLocalized(input.localizedName, content.name, 100, 'skill name');
    const inputLocalizedDescription = optionalLocalized(input.localizedDescription, content.description, 2000, 'skill description');
    return this.#serialize(async () => {
      const existing = this.store.value.skills.find(item => item.id === content.id);
      if (existing) check(existing.source === source, 409, 'Skill belongs to another source');
      const priorRevisions = existing ? existing.versions.map(version => version.id).filter(id => id !== revision) : [];
      const access = source === 'host' && (hasBotAccess || !existing) ? this.botAccess : null;
      const previousBotAccess = access?.getAllowedBotIds('managed', content.id) ?? null;
      const targetBotAccess = allowedBotIds ?? null;
      // Narrow before writing catalog so removed Bots never see new content (and brand-new
      // restricted skills never appear as open); widen only after catalog write while capping
      // older revisions at the previous allowlist so newly added Bots never see cached/pinned old versions.
      const preBotAccess = intersectAllowedBotIds(previousBotAccess, targetBotAccess);
      let preWrittenVersion: number | null = null;
      let botAccessChanged = false;
      if (access && !sameAllowedBotIds(preBotAccess, previousBotAccess)) {
        await access.setAccess('managed', content.id, preBotAccess, { notify: false });
        preWrittenVersion = access.getEntryVersion('managed', content.id);
        botAccessChanged = true;
      }
      try {
        await this.store.mutate(state => {
          let item = state.skills.find(item => item.id === content.id);
          if (!item) {
            item = { id: content.id, source, name: content.name, description: content.description, enabled: input.enabled !== false, baseline: revision, current: revision, versions: [] };
            state.skills.push(item);
          }
          check(item.source === source, 409, 'Skill belongs to another source');
          let version = item.versions.find(entry => entry.id === revision);
          const localizedName = inputLocalizedName
            ?? (content.name === item.name ? item.localizedName : undefined)
            ?? (version?.name === content.name ? version.localizedName : undefined);
          const localizedDescription = inputLocalizedDescription
            ?? (content.description === item.description ? item.localizedDescription : undefined)
            ?? (version?.description === content.description ? version.localizedDescription : undefined);
          if (!version) {
            version = { ...content, id: revision, at: Date.now() };
            item.versions.push(version);
          }
          assignLocalized(version, localizedName, localizedDescription);
          item.previous = item.current === revision ? item.previous : item.current;
          item.current = revision; item.name = content.name; item.description = content.description;
          assignLocalized(item, localizedName, localizedDescription);
          if (typeof input.enabled === 'boolean') item.enabled = input.enabled;
          state.revision++;
        });
      } catch (error) {
        if (access && preWrittenVersion !== null) {
          await access.rollbackAccess('managed', content.id, preWrittenVersion, previousBotAccess).catch(() => {});
        }
        throw error;
      }
      if (access) {
        if (!sameAllowedBotIds(preBotAccess, targetBotAccess)) {
          await access.setAccess('managed', content.id, targetBotAccess, {
            notify: false,
            unretireRevision: revision,
            ...(priorRevisions.length && Array.isArray(previousBotAccess)
              ? { capRevisions: priorRevisions, capAllowedBotIds: previousBotAccess }
              : {}),
          });
          botAccessChanged = true;
        } else {
          await access.unretireManagedRevision(content.id, revision);
        }
      } else if (source === 'host' && this.botAccess) {
        await this.botAccess.unretireManagedRevision(content.id, revision);
      }
      if (botAccessChanged) try { await access?.onChanged?.(); } catch {}
      return this.get(content.id);
    });
  }
  async update(id: string, input: Fields) {
    check(isRecord(input), 400, 'Invalid skill update');
    return this.#serialize(async () => {
      if (input.allowedBotIds !== undefined) {
        check(Object.keys(input).length === 1, 400, '请单独更新 allowedBotIds');
        const item = this.store.value.skills.find(entry => entry.id === id); check(item, 404, 'Skill not found');
        check(item.source === 'host' && this.botAccess, 409, 'Manage bundled skills through their plugin');
        await this.botAccess.setAccess('managed', id, input.allowedBotIds, { unretireRevision: item.current });
        return this.get(id);
      }
      const { enabled, restore } = input;
      let restoredRevision: string | null = null;
      await this.store.mutate(state => {
        const item = state.skills.find(item => item.id === id); check(item, 404, 'Skill not found');
        check(item.source === 'host', 409, 'Manage bundled skills through their plugin');
        if (enabled !== undefined) { check(typeof enabled === 'boolean', 400, 'Invalid enabled state'); item.enabled = enabled; }
        if (restore) {
          const target = restore === 'baseline' ? item.baseline : restore === 'previous' ? item.previous : restore;
          const version = item.versions.find(version => version.id === target); check(version, 404, 'Skill version not found');
          item.previous = item.current; item.current = version.id; item.name = version.name; item.description = version.description;
          assignLocalized(item, version.localizedName, version.localizedDescription);
          restoredRevision = version.id;
        }
        state.revision++;
      });
      if (restoredRevision) await this.botAccess?.unretireManagedRevision(id, restoredRevision);
      return this.get(id);
    });
  }
  async setBotEnabled({ id, agentId, enabled, botIds }: BotToggle) {
    const access = this.botAccess;
    check(access, 409, 'Manage bundled skills through their plugin');
    return this.#serialize(async () => {
      const target = this.store.value.skills.find(item => item.id === id);
      check(target, 404, 'Skill not found');
      check(target.source === 'host', 409, 'Manage bundled skills through their plugin');
      return access.setEnabledForBot({
        source: 'managed',
        id,
        agentId,
        enabled,
        botIds,
        managedSkills: [target],
      });
    });
  }
  async setSourceEnabled(source: string, enabled: boolean) {
    await this.store.mutate(state => { for (const item of state.skills) if (item.source === source) item.enabled = enabled; state.revision++; });
  }
  async replaceSource(source: string, inputs: Fields[]) {
    check(source.startsWith('plugin:'), 400, 'Invalid skill source');
    const contents = inputs.map(input => {
      const content = validateSkill(input);
      return {
        content,
        enabled: input.enabled === true,
        localizedName: optionalLocalized(input.localizedName, content.name, 100, 'skill name'),
        localizedDescription: optionalLocalized(input.localizedDescription, content.description, 2000, 'skill description'),
      };
    });
    await this.store.mutate(state => {
      for (const item of state.skills) if (item.source === source) item.enabled = false;
      for (const { content, enabled, localizedName, localizedDescription } of contents) {
        const revision = digest(JSON.stringify(content));
        let item = state.skills.find(item => item.id === content.id);
        if (!item) { item = { id: content.id, source, name: content.name, description: content.description, enabled, baseline: revision, current: revision, versions: [] }; state.skills.push(item); }
        check(item.source === source, 409, 'Skill belongs to another source');
        let version = item.versions.find(version => version.id === revision);
        if (!version) { version = { ...content, id: revision, at: Date.now() }; item.versions.push(version); }
        assignLocalized(version, localizedName, localizedDescription);
        item.previous = item.current === revision ? item.previous : item.current;
        Object.assign(item, { current: revision, name: content.name, description: content.description, enabled });
        assignLocalized(item, localizedName, localizedDescription);
      }
      state.revision++;
    });
  }
  async remove(id: string) {
    return this.#serialize(async () => {
      const existing = this.store.value.skills.find(item => item.id === id);
      check(existing, 404, 'Skill not found');
      check(existing.source === 'host', 409, 'Manage bundled skills through their plugin');
      const removedVersions = existing.versions.map(version => version.id.slice(0, 12).toLowerCase());
      // Persist retirement before deleting from skill-catalog.json so a write failure never loses
      // the version list or leaves a retryable DELETE returning 404 without retired version records.
      const retired = this.botAccess
        ? await this.botAccess.retireManagedSkill(id, removedVersions, { notify: false })
        : { changed: false as const };
      try {
        await this.store.mutate(state => {
          const item = state.skills.find(item => item.id === id); check(item, 404, 'Skill not found');
          check(item.source === 'host', 409, 'Manage bundled skills through their plugin');
          state.skills = state.skills.filter(item => item.id !== id); state.revision++;
        });
      } catch (error) {
        if (retired.changed && this.botAccess) {
          await this.botAccess.rollbackAccess(
            'managed',
            id,
            retired.entryVersion,
            retired.previousAllowedBotIds,
            retired.previousExtras,
          ).catch(() => {});
        }
        throw error;
      }
      if (retired.changed && this.botAccess) try { await this.botAccess.onChanged?.(); } catch {}
      return { ok: true };
    });
  }
}

/** Publish complete version directories first, then atomically expose an original-format index. */
export async function materializeSkills(dataDir: string, hostDataDir: string) {
  const catalog = await readJson(join(dataDir, 'skill-catalog.json'), { skills: [], revision: 0 }) as Pick<Catalog, "skills" | "revision">;
  const cacheDir = join(hostDataDir, 'managed-skills');
  const skills = [];
  const files = [];
  const versionsDir = join(cacheDir, 'skills');
  await mkdir(cacheDir, { recursive: true, mode: 0o755 });
  for (const item of catalog.skills.filter(item => item.enabled)) {
    const current = item.versions.find(version => version.id === item.current);
    check(current, 404, 'Skill version not found');
    // Stable catalog identity; immutable file paths keep in-flight reads on their selected version.
    const directory = join(versionsDir, `${item.id}-${item.current.slice(0, 12)}`);
    for (const file of current.files) {
      const filename = join(directory, packagePath(file.path));
      await mkdir(dirname(filename), { recursive: true, mode: 0o755 });
      const expected = Buffer.from(file.content, file.encoding);
      const previous = await readFile(filename).catch((error: unknown) => {
        if (!isRecord(error) || error.code !== 'ENOENT') throw error;
        return null;
      });
      if (!previous || !previous.equals(expected)) { await writePrivate(filename, expected); await chmod(filename, 0o444); }
      files.push({ filename, path: `${item.id}-${item.current.slice(0, 12)}/${file.path}`, sha256: file.sha256 });
    }
    const markdown = current.files.find(file => file.path === 'SKILL.md');
    check(markdown, 400, 'SKILL.md is required');
    const { body, disableModelInvocation } = readSkillMarkdown(markdown.content);
    skills.push({ id: item.id, name: current.name, description: current.description,
      body, disableModelInvocation, source: item.source,
      filePath: join(directory, 'SKILL.md'), requiresTools: current.requiresTools, revision: item.current });
  }
  const previous = await readJson(join(cacheDir, 'cache.json'), null);
  const unchanged = isRecord(previous) && JSON.stringify(previous.skills) === JSON.stringify(skills);
  const index = { fetchedAt: unchanged ? previous.fetchedAt : Date.now(), skills };
  if (!unchanged) await writePrivate(join(cacheDir, 'cache.json'), JSON.stringify(index));
  return { revision: catalog.revision, ...index, files, versionsDir };
}
