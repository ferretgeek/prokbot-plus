import type { IncomingMessage, ServerResponse } from 'node:http';
import type { CursorPlugins } from './cursor-plugins.mjs';
import { jsonBody, sendJson, check } from './security.mjs';

const MAX_UPLOAD_BODY_BYTES = 48 * 1024 * 1024;

export async function cursorPluginAdmin(request: IncomingMessage, response: ServerResponse, path: string, cursorPlugins: CursorPlugins) {
  if (!path.startsWith('/admin/api/cursor-plugins')) return false;
  const method = request.method;
  let result: unknown;
  if (path === '/admin/api/cursor-plugins/preview' && method === 'POST') {
    result = cursorPlugins.preview(await jsonBody(request, MAX_UPLOAD_BODY_BYTES));
  } else if (path === '/admin/api/cursor-plugins/sync' && method === 'POST') {
    result = await cursorPlugins.sync();
  } else {
    const match = /^\/admin\/api\/cursor-plugins(?:\/([a-z0-9][a-z0-9-]{0,63}))?$/.exec(path);
    check(match, 404, 'Cursor plugin not found');
    const id = match[1];
    if (method === 'GET') result = id ? cursorPlugins.get(id) : cursorPlugins.list();
    else if (method === 'POST' && !id) result = await cursorPlugins.publish(await jsonBody(request, MAX_UPLOAD_BODY_BYTES));
    else if (method === 'PATCH' && id) result = await cursorPlugins.update(id, await jsonBody(request));
    else if (method === 'DELETE' && id) result = await cursorPlugins.remove(id);
    else check(false, 405, 'Method not allowed');
  }
  sendJson(response, method === 'POST' && path === '/admin/api/cursor-plugins' ? 201 : 200, result);
  return true;
}
