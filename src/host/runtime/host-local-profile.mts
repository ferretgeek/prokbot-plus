import { sharingClient } from './sharing-client.mjs';
import { check } from '../server/security.mjs';

import type { Sharing } from '../server/sharing.mjs';

type View = ReturnType<Sharing['view']>;
type Source = { sourceAgentId: string };
type Draft = Source & { blob?: { contentType: string; bytes: Uint8Array } };
type Version = { shareId: string; version?: number };

const fields = ['shareId', 'name', 'title', 'description', 'avatarShape', 'avatarColor',
  'shareUrl', 'memory', 'skills', 'routines', 'plugins', 'published', 'version', 'activeVersion', 'active', 'sourceAgentId',
  'createdAtMs', 'updatedAtMs', 'visibility'] as const satisfies readonly (keyof View)[];
type Template = Pick<View, typeof fields[number]>;

function view(value: View) {
  return value == null ? value : Object.fromEntries(fields
    .filter(key => value[key] !== undefined)
    .map(key => [key, value[key]] as const)) as Template;
}

/** Preserve the original draft/review/publish protocol, with this Host as its destination. */
export async function localTemplates() {
  const request = await sharingClient();
  const cache = new Map<string, Template | null>();
  const remember = (input: View) => {
    const value = view(input);
    if (value?.sourceAgentId) cache.set(value.sourceAgentId, value);
    return value;
  };
  return {
    create: async (input: Draft) => {
      check(input.blob?.contentType === 'application/json', 400, 'Bot recipe is required');
      const bytes = Buffer.from(input.blob.bytes); check(bytes.length <= 10 * 1024 * 1024, 413, 'Bot recipe exceeds size limit');
      let recipe: unknown; try { recipe = JSON.parse(bytes.toString('utf8')); } catch { check(false, 400, 'Invalid Bot recipe'); }
      const created = remember(await request('create-bot', { sourceAgentId: input.sourceAgentId, recipe }));
      return { ...created, id: created.shareId };
    },
    getForSourceAgent: async (args: Source) => {
      const source = await request('get-source', args);
      const value = source == null ? source : remember(source);
      cache.set(args.sourceAgentId, value);
      return value;
    },
    peekForSourceAgent: ({ sourceAgentId }: Source) => cache.get(sourceAgentId),
    getExportPolicy: async () => 'team_only', peekExportPolicy: () => 'team_only', peekHasTeam: () => true,
    publish: async (args: Version & { memoryIndices?: number[] }) => remember(await request('publish', args)),
    getVersion: async (args: Version) => {
      const value = view(await request('get-version', args));
      return value == null ? value : { ...value, published: value.active === true };
    },
    delete: async (args: { shareId: string }) => { await request('delete', args); for (const [id, value] of cache) if (value?.shareId === args.shareId) cache.delete(id); },
    setVisibility: async (args: Version & { visibility: string }) => { check(args.visibility === 'team', 400, 'Packages are shared through this Host'); return view(await request('get-version', args)); },
  };
}
