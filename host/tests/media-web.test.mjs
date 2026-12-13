import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { tempDir } from './fixtures.mjs';
import { mediaInput, sizeForAspect, submitMedia } from '../server/media-providers.mjs';
import { describeMediaModels } from '../server/media-settings.mjs';
import { createVideoAnalysisSession } from '../runtime/media-video-session.mjs';
import { WebServices } from '../runtime/web-services.mjs';

const json = (status, value) => new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });
function stubFetch(t, replies) {
  const orig = globalThis.fetch, reqs = [];
  globalThis.fetch = async (url, options) => { reqs.push({ url, options }); return replies.shift()(); };
  t.after(() => { globalThis.fetch = orig; });
  return reqs;
}
const flexible = ['auto', '1024x1024', '1536x1024', '1024x1536', '1536x1152', '1152x1536', '1536x864', '864x1536'];
const imageSchema = {
  type: 'object', additionalProperties: false,
  properties: { prompt: { type: 'string' }, images: { type: 'array', items: { type: 'string' } }, size: { type: 'string', enum: flexible }, quality: { type: 'string', enum: ['high'] } },
};

test('OpenAI image sizing, edits vs generations endpoints, Anthropic web tools, and video cancellation', async t => {
  assert.deepEqual([sizeForAspect('16:9'), sizeForAspect('9:16', flexible)], ['1536x1024', '864x1536']);
  assert.throws(() => sizeForAspect('0:1'), /Invalid aspect ratio/);

  const listed = { model: 'gpt-image-x', parameters: { size: '1024x1024', quality: 'high' }, inputSchema: imageSchema };
  assert.equal(mediaInput(listed, { prompt: 'cat', aspectRatio: '9:16' }, 'openai-images').size, '864x1536');
  assert.equal(mediaInput(listed, { prompt: 'cat', aspectRatio: '9:16', parameters: { size: '1024x1024' } }, 'openai-images').size, '1024x1024');
  assert.throws(() => mediaInput(listed, { prompt: 'cat', parameters: { size: '777x777' } }, 'openai-images'), /Invalid input.size/);
  const ratioModel = { parameters: {}, inputSchema: { type: 'object', properties: { prompt: { type: 'string' }, aspect_ratio: { type: 'string' } } } };
  assert.deepEqual(mediaInput(ratioModel, { prompt: 'cat', aspectRatio: '4:3' }, 'wavespeed'), { prompt: 'cat', aspect_ratio: '4:3' });
  const desc = describeMediaModels([{ id: 'img', name: 'Image', description: 'd', parameters: {}, inputSchema: imageSchema }]);
  assert.ok(/"size"/.test(desc) && !/"images"/.test(desc));

  const ok = () => json(200, { data: [{ b64_json: 'aGVsbG8=' }] });
  const reqs = stubFetch(t, [ok, ok]), provider = { adapter: 'openai-images', baseUrl: 'https://api.example.com/v1', apiKey: 'k' };
  const editRes = await submitMedia(provider, listed, mediaInput(listed, {
    prompt: 'add a hat', aspectRatio: '1:1',
    references: [{ mimeType: 'image/png', data: 'iVBORw0KGgo=' }, { mimeType: 'image/jpeg', data: '/9j/4AAQ' }],
  }, 'openai-images'));
  const form = reqs[0].options.body;
  assert.ok(reqs[0].url.endsWith('/images/edits') && form instanceof FormData && !reqs[0].options.headers['content-type']);
  assert.deepEqual(form.getAll('image[]').map(f => [f.name, f.type]), [['reference-1.png', 'image/png'], ['reference-2.jpeg', 'image/jpeg']]);
  assert.deepEqual(editRes, { status: 'completed', outputs: [{ base64: 'aGVsbG8=', mimeType: 'image/png' }] });
  const plain = { model: 'gpt-image-x', parameters: {} };
  await submitMedia(provider, plain, mediaInput(plain, { prompt: 'cat', aspectRatio: '3:4' }, 'openai-images'));
  assert.deepEqual([reqs[1].url, JSON.parse(reqs[1].options.body)], ['https://api.example.com/v1/images/generations', { prompt: 'cat', size: '1024x1536', model: 'gpt-image-x', n: 1 }]);

  // Anthropic web tools: auto fallback, partial max_uses_exceeded, non-retried 400, and concurrent retry.
  const makeWeb = async model => {
    const dir = await tempDir(t, 'web-test-');
    await writeFile(join(dir, 'web-services.json'), JSON.stringify({
      version: 1, models: [], defaults: { search: 'a', fetch: 'a' },
      providers: [{ id: 'a', name: 'A', adapter: 'anthropic-tools', baseUrl: 'https://api.example.com/v1', apiKey: 'k', enabled: true, model }],
    }));
    return new WebServices(dir);
  };
  const hit = (title, url, text) => ({ content: [{ type: 'server_tool_use' }, { type: 'web_search_tool_result', content: [{ type: 'web_search_result', title, url }] }, { type: 'text', text }] });
  const web = await makeWeb('thinking-model');
  const webReqs = stubFetch(t, [
    () => json(400, { error: { type: 'invalid_request_error', message: 'does not accept a forced tool choice' } }),
    () => json(200, hit('Source', 'https://example.com/a', 'Answer')),
    () => json(200, hit('Source', 'https://example.com/a', 'Answer')),
    () => json(200, { content: [...hit('Hit', 'https://example.com/hit', 'Found').content, { type: 'web_search_tool_result', content: { type: 'web_search_tool_result_error', error_code: 'max_uses_exceeded' } }] }),
    () => json(200, { content: [{ type: 'web_search_tool_result', content: { type: 'web_search_tool_result_error', error_code: 'unavailable' } }] }),
  ]);
  assert.deepEqual(await web.invoke('search', 'news'), { answer: 'Answer', documents: [{ title: 'Source', url: 'https://example.com/a', text: '' }] });
  await web.invoke('search', 'more');
  assert.deepEqual(webReqs.map(r => JSON.parse(r.options.body).tool_choice), [{ type: 'tool', name: 'web_search' }, { type: 'auto' }, { type: 'auto' }]);
  assert.equal((await web.invoke('search', 'parallel')).answer, 'Found');
  await assert.rejects(web.invoke('search', 'fail'), /Native web search failed/);

  const errReqs = stubFetch(t, [() => json(400, { error: { message: 'invalid model' } })]);
  await assert.rejects((await makeWeb('other-model')).invoke('fetch', 'https://example.com/'), /HTTP 400/);
  assert.equal(errReqs.length, 1);

  const conc = await makeWeb('concurrent-model'), orig = globalThis.fetch, bodies = [];
  t.after(() => { globalThis.fetch = orig; });
  globalThis.fetch = async (_u, opts) => {
    const body = JSON.parse(opts.body); bodies.push(body);
    if (body.tool_choice.type === 'tool') { await new Promise(r => setTimeout(r, bodies.length === 1 ? 20 : 5)); return json(400, { error: { message: 'does not accept a forced tool choice' } }); }
    const name = body.tools[0].name;
    const content = name === 'web_search' ? [{ type: 'web_search_result', title: 'S', url: 'https://example.com/s' }] : { type: 'web_fetch_result', content: { source: { data: 'page text' } } };
    return json(200, { content: [{ type: `${name}_tool_result`, content }, { type: 'text', text: 'ok' }] });
  };
  const [search, page] = await Promise.all([conc.invoke('search', 'news'), conc.invoke('fetch', 'https://example.com/')]);
  assert.deepEqual([search.documents.length, page.content, bodies.filter(b => b.tool_choice.type === 'auto').length], [1, 'page text', 2]);

  const videoReqs = [];
  const session = createVideoAnalysisSession({ async analyze(kind, input) { videoReqs.push({ kind, ...input }); return { text: 'scene' }; } }, 'watchVideo');
  const file = { type: 'file', mimeType: 'video/mp4', data: 'data:video/mp4;base64,YQ==' };
  const { fullStream, ...results } = session.getExecutor({ role: 'user', content: [{ type: 'text', text: 'describe' }, file, file] }).stream();
  assert.deepEqual((await fullStream.next()).value, { type: 'text-delta', textDelta: 'scene' });
  assert.deepEqual(videoReqs, [{ kind: 'watchVideo', mimeType: 'video/mp4', videoBase64: 'YQ==', prompt: 'user: describe' }]);
  await fullStream.return();
  for (const res of Object.values(results)) await assert.rejects(res, { name: 'AbortError' });
});
