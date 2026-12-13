import { join } from 'node:path';
import { readJson, writePrivate } from '../server/storage.mjs';
import { check } from '../server/security.mjs';
import { normalizeRecipe, shareDigest } from '../server/sharing-package.mjs';
import { readSkillMarkdown } from '../server/skill-markdown.mjs';

type Recipe = ReturnType<typeof normalizeRecipe>;
type Agent = { id: string; name: string };
type Workflow = { id: string; name: string; source: string; body?: string; disableModelInvocation?: boolean };
type Automation = { id: string; name: string; prompt: string; isEnabled: boolean };
type Request = { agentId: string; recipe: unknown; digest: string };
type Progress = {
  digest: string; contentDigest: string; skills: number[]; routines: number[]; memories: number[]; status: 'pending' | 'complete';
};
type Host = {
  transcript: {
    listAgentsSync(): Agent[];
    getAgentTranscript(id: string): Promise<unknown[]>;
    createAgent(profile: Recipe['profile'], origin: 'user', options: { agentId: string; isIntroductionSuppressed: boolean }): Promise<{ agent: Agent }>;
    getAgentWorkflows(id: string): Promise<Workflow[]>;
    importAgentSkillMarkdown(id: string, markdown: string, name: string): Promise<{ result?: { imported?: unknown[] } }>;
    getAgentAutomations(id: string): Promise<Automation[]>;
    createAgentAutomation(id: string, spec: {
      name: string; prompt: string; trigger: { type: 'cron'; schedule: string } | { type: 'webhook' }; isEnabled: false;
    }, origin: 'user'): Promise<Automation[]>;
    setAgentAutomationEnabled(id: string, automationId: string, enabled: boolean): Promise<unknown>;
  };
  requireHostExtensions(): { api(id: 'memory'): {
    options: { agentsRootDir: string };
    createAgentStore(path: string): {
      addMemory(content: string, time: number, kind: 'log' | 'profile'): unknown;
      setOnChange?(listener: undefined): void;
    };
  } };
};

/** The importer uses the shipped transcript, skills, automation and memory stores. */
export function decorateLocalSharingApi<A extends { getAgentWorkflows(args: { id: string }): Promise<{ id: string }[]> }>(
  { api, host, dataDir = process.env.GROKBOT_DATA_DIR ?? process.env.GROKBOT_STATE_DIR }: { api: A; host: Host; dataDir?: string },
) {
  const active = new Map<string, ReturnType<typeof perform>>();
  async function perform({ agentId, recipe: input, digest }: Request) {
    check(typeof agentId === 'string' && /^[a-f0-9]{8}-[a-f0-9-]{27}$/i.test(agentId), 400, 'Invalid imported Bot ID');
    check(typeof digest === 'string' && /^[a-f0-9]{64}$/.test(digest), 400, 'Invalid package digest');
    const recipe = normalizeRecipe(input);
    const contentDigest = shareDigest({ schemaVersion: 1, kind: 'bot', content: recipe });
    check(dataDir !== undefined, 500, 'Missing Host data directory');
    const path = join(dataDir, 'sharing-imports', `${agentId}.json`);
    let state = await readJson(path, null) as Progress | null;
    const manager = host.transcript;
    const existing = manager.listAgentsSync().find(agent => agent.id === agentId);
    if (state) check(state.digest === digest && state.contentDigest === contentDigest, 409, 'Imported Bot belongs to another package');
    else {
      check(!existing, 409, 'Bot ID already exists');
      state = { digest, contentDigest, skills: [], routines: [], memories: [], status: 'pending' };
      await writePrivate(path, JSON.stringify(state));
    }
    if (state.status === 'complete') {
      check(existing, 410, 'Imported Bot was deleted');
      return { agent: existing, transcript: await manager.getAgentTranscript(agentId), imported: true };
    }
    const created = existing ? { agent: existing } : await manager.createAgent(recipe.profile, 'user', { agentId, isIntroductionSuppressed: true });
    // Each import has a fresh identity. A failed setup is retained for the same request to resume.
    for (const [index, skill] of recipe.skills.entries()) if (!state.skills.includes(index)) {
      // Carry only the invocation restriction, not live sources or triggers.
      const parsed = readSkillMarkdown(skill.content);
      const body = parsed.body.trim();
      check(body, 400, 'Skill body is empty');
      const invocation = parsed.disableModelInvocation ? 'disable-model-invocation: true\n' : '';
      const markdown = `---\nname: ${JSON.stringify(skill.name)}\ndescription: ${JSON.stringify(skill.description)}\n${invocation}---\n\n${body}\n`;
      const prior = await manager.getAgentWorkflows(agentId);
      if (!prior.some(item => item.source === 'workflow' && item.name === skill.name && item.body?.trim() === body &&
        (item.disableModelInvocation === true) === parsed.disableModelInvocation)) {
        const result = await manager.importAgentSkillMarkdown(agentId, markdown, skill.name);
        check((result.result?.imported?.length ?? 0) > 0, 422, 'Skill could not be imported');
      }
      state.skills.push(index); await writePrivate(path, JSON.stringify(state));
    }
    for (const [index, routine] of recipe.routines.entries()) if (!state.routines.includes(index)) {
      const prior = await manager.getAgentAutomations(agentId);
      const found = prior.find(item => item.name === routine.name && item.prompt === routine.content);
      if (!found) {
        const result = await manager.createAgentAutomation(agentId, { name: routine.name, prompt: routine.content,
          trigger: routine.schedule ? { type: 'cron', schedule: routine.schedule } : { type: 'webhook' }, isEnabled: false }, 'user');
        check(result.length > prior.length, 422, 'Routine could not be imported');
      } else if (found.isEnabled) await manager.setAgentAutomationEnabled(agentId, found.id, false);
      state.routines.push(index); await writePrivate(path, JSON.stringify(state));
    }
    const memory = host.requireHostExtensions().api('memory');
    const store = memory.createAgentStore(join(memory.options.agentsRootDir, agentId));
    try {
      for (const [index, item] of recipe.memory.entries()) if (!state.memories.includes(index)) {
        const parsed = item.createdAt ? Date.parse(`${item.createdAt}T00:00:00Z`) : Date.now();
        store.addMemory(item.content, Number.isFinite(parsed) ? parsed : Date.now(), item.kind);
        state.memories.push(index); await writePrivate(path, JSON.stringify(state));
      }
    } finally { store.setOnChange?.(undefined); }
    state.status = 'complete'; await writePrivate(path, JSON.stringify(state));
    return { agent: created.agent, transcript: await manager.getAgentTranscript(agentId), imported: true };
  }
  return { ...api, getAgentWorkflows: async (args: { id: string }) => {
    check(dataDir !== undefined, 500, 'Missing Host data directory');
    const [workflows, shares] = await Promise.all([api.getAgentWorkflows(args), readJson(join(dataDir, 'sharing.json'), { items: [] }) as Promise<{ items: { id: string; kind: string; activeVersion?: number; workflowId?: string }[] }>]);
    const published = new Map(shares.items.filter(item => item.kind === 'skill' && item.activeVersion != null)
      .map(item => [item.workflowId, item.id]));
    return workflows.map(skill => published.has(skill.id) ? { ...skill, source: 'plugin',
      pluginId: published.get(skill.id), publishedByCurrentUser: true, shareUrl: "/admin?view=sharing" } : skill);
  }, importLocalSharedBot: (args: Request) => {
    const pending = active.get(args.agentId); if (pending) return pending;
    const promise = perform(args).finally(() => active.delete(args.agentId)); active.set(args.agentId, promise); return promise;
  } };
}
