import type { IncomingMessage, ServerResponse } from 'node:http';
import { check, jsonBody, sendJson, HttpError } from './security.mjs';
import { pluginAdmin } from './plugins-api.mjs';
import { cursorPluginAdmin } from './cursor-plugins-api.mjs';
import { webhookAdmin } from './webhooks-api.mjs';
import { sharingAdmin } from './sharing-api.mjs';
import { federationAdmin } from './federation-api.mjs';
import { mediaAdmin } from './media-api.mjs';
import { promptAdmin } from './prompt-api.mjs';

type AdminServices = Parameters<typeof mediaAdmin>[3] & {
  harness: import('./harness-settings.mjs').HarnessSettings;
  skills: import('./skills.mjs').Skills;
  skillBotAccess: import('./skill-bot-access.mjs').SkillBotAccess;
  botRoster(): Promise<{ connected: boolean; agents: { id: string; isGroup?: boolean }[] }>;
  executionNode: import('./execution-node.mjs').ExecutionNode;
  plugins: Parameters<typeof pluginAdmin>[3];
  cursorPlugins?: Parameters<typeof cursorPluginAdmin>[3];
  webhooks: Parameters<typeof webhookAdmin>[3];
  verifyAgent: Parameters<typeof webhookAdmin>[4];
  sharing: Parameters<typeof sharingAdmin>[3];
  federation: Parameters<typeof federationAdmin>[3];
  prompts: Parameters<typeof promptAdmin>[3];
};

/** Called after the common admin authentication and mutation-origin checks. */
export async function adminExtensions(request: IncomingMessage, response: ServerResponse, path: string, { harness, skills, skillBotAccess, botRoster, executionNode, plugins, cursorPlugins, webhooks, verifyAgent, sharing, federation, mediaSettings, webSettings, webServices, prompts }: AdminServices) {
  const method = request.method;
  if (await pluginAdmin(request, response, path, plugins)) return true;
  if (cursorPlugins && await cursorPluginAdmin(request, response, path, cursorPlugins)) return true;
  if (await webhookAdmin(request, response, path, webhooks, verifyAgent)) return true;
  if (await sharingAdmin(request, response, path, sharing)) return true;
  if (await federationAdmin(request, response, path, federation)) return true;
  if (await mediaAdmin(request, response, path, { mediaSettings, webSettings, webServices })) return true;
  if (await promptAdmin(request, response, path, prompts)) return true;
  if (path === '/admin/api/execution') {
    if (method === 'GET') { sendJson(response, 200, executionNode.publicConfig()); return true; }
    if (method === 'PUT') { sendJson(response, 200, await executionNode.save(await jsonBody(request))); return true; }
  }
  if (path === '/admin/api/execution/test' && method === 'POST') {
    sendJson(response, 200, await executionNode.test(await jsonBody(request))); return true;
  }
  if (path === '/admin/api/harness') {
    if (method === 'GET') { sendJson(response, 200, harness.current()); return true; }
    if (method === 'PUT') { sendJson(response, 200, await harness.save(await jsonBody(request))); return true; }
  }
  if (path === '/admin/api/private-skills' || path.startsWith('/admin/api/private-skills/')) {
    const rawId = path === '/admin/api/private-skills' ? null : path.slice('/admin/api/private-skills/'.length);
    let id = null;
    if (rawId !== null) {
      check(rawId && !rawId.includes('/'), 404, 'Skill not found');
      try { id = decodeURIComponent(rawId); } catch { throw new HttpError(400, 'Invalid skill ID'); }
    }
    if (method === 'GET') {
      sendJson(response, 200, id ? await skillBotAccess.getWorkflowSkill(id) : await skillBotAccess.listWorkflowSkills());
      return true;
    }
    if (method === 'PATCH' && id) {
      sendJson(response, 200, await skillBotAccess.setWorkflowAccess(id, await jsonBody(request)));
      return true;
    }
    throw new HttpError(405, 'Method not allowed');
  }
  const botSkills = /^\/admin\/api\/bots\/([A-Za-z0-9_-]{1,128})\/skills$/.exec(path);
  if (botSkills) {
    const agentId = botSkills[1];
    const roster = await botRoster();
    check(roster.connected, 503, 'Host 未连接，暂时无法读取 Bot 列表。');
    const agent = roster.agents.find(item => item.id === agentId);
    check(agent, 404, 'Bot 不存在');
    check(!agent.isGroup, 400, '群聊不支持按 Bot 配置技能');
    if (method === 'GET') {
      sendJson(response, 200, { agentId, skills: await skillBotAccess.listForBot(agentId, skills.list()) });
      return true;
    }
    if (method === 'PATCH') {
      const body = await jsonBody(request) as { source?: 'workflow' | 'managed'; id: string; enabled?: unknown };
      const botIds = roster.agents.filter(item => !item.isGroup).map(item => item.id);
      const source = body?.source ?? 'workflow';
      const updated = source === 'managed'
        ? await skills.setBotEnabled({ id: body?.id, agentId, enabled: body?.enabled, botIds })
        : await skillBotAccess.setEnabledForBot({ source, id: body?.id, agentId, enabled: body?.enabled, botIds });
      sendJson(response, 200, updated);
      return true;
    }
    throw new HttpError(405, 'Method not allowed');
  }
  if (!path.startsWith('/admin/api/skills')) return false;
  const match = /^\/admin\/api\/skills(?:\/([a-z][a-z0-9-]{0,63}))?$/.exec(path);
  if (!match) throw new HttpError(404, 'Skill not found');
  const id = match[1];
  let result: unknown;
  if (method === 'GET') result = id ? skills.get(id, new URL(request.url ?? '', 'http://local').searchParams.get('version') || undefined) : skills.list();
  else if (method === 'POST' && !id) result = await skills.publish(await jsonBody(request, 15 * 1024 * 1024));
  else if (method === 'PATCH' && id) result = await skills.update(id, await jsonBody(request));
  else if (method === 'DELETE' && id) result = await skills.remove(id);
  else throw new HttpError(405, 'Method not allowed');
  sendJson(response, method === 'POST' ? 201 : 200, result); return true;
}
