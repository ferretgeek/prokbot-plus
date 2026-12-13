import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { startServer, tempDir } from './fixtures.mjs';
import { VoiceConfig } from '../server/voice-config.mjs';
import { VoiceSynthesis } from '../server/voice-synthesis.mjs';
import { selectVoiceCandidate } from '../server/voice-selection.mjs';

const key = 'fixture-voice-credential', pcm = Buffer.from([0, 0, 1, 0, 2, 0, 3, 0]);

test('OpenAI/Fish TTS persist keys privately, enforce origin/validation, and select Bot voices', async t => {
  const dir = await tempDir(t, 'grokbot-voice-test-'), config = await new VoiceConfig(dir).load();
  const synthesis = new VoiceSynthesis(config);
  t.after(() => synthesis.close());

  const received = [];
  const { origin } = await startServer(t, async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    received.push({ path: req.url, auth: req.headers.authorization, model: req.headers.model, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) });
    res.writeHead(200, { 'content-type': 'audio/pcm' });
    res.end(pcm);
  });

  await assert.rejects(config.save({ enabled: true, tts: { provider: 'openai', endpoint: `${origin}/v1/audio/speech`, model: '', voice: '' } }),
    err => err.status === 400 && err.message === 'Voice model is required');

  const saved = await config.save({
    enabled: true,
    tts: { provider: 'openai', endpoint: `${origin}/v1/audio/speech`, apiKey: key, model: 'gpt-4o-mini-tts', voice: 'alloy', speed: 1.25 },
  });
  assert.deepEqual([saved.tts.hasApiKey, Object.hasOwn(saved.tts, 'apiKey'), JSON.stringify(saved).includes(key)], [true, false, false]);
  assert.deepEqual(Buffer.concat(await Array.fromAsync(synthesis.stream('Hello'))), pcm);
  assert.deepEqual(received[0], {
    path: '/v1/audio/speech', auth: `Bearer ${key}`, model: undefined,
    body: { input: 'Hello', model: 'gpt-4o-mini-tts', voice: 'alloy', response_format: 'pcm', speed: 1.25 },
  });
  assert.match(await readFile(join(dir, 'voice.json'), 'utf8'), new RegExp(key));

  await config.save({ enabled: true, tts: { provider: 'fish', endpoint: `${origin}/v1/tts`, apiKey: key, referenceId: 'voice_test', model: 'fish-model', speed: 0.75, latency: 'low' } });
  assert.deepEqual(Buffer.concat(await Array.fromAsync(synthesis.stream('你好'))), pcm);
  assert.deepEqual(received[1].body, { text: '你好', format: 'pcm', sample_rate: 24000, latency: 'low', prosody: { speed: 0.75 }, reference_id: 'voice_test' });
  await assert.rejects(
    config.save({ enabled: true, tts: { provider: 'fish', endpoint: 'https://elsewhere.invalid/v1/tts', apiKeySource: 'speech', referenceId: 'v' } }),
    err => err.status === 400 && err.message === 'A Fish speech key with the same service origin is required',
  );

  await config.save({
    enabled: true,
    tts: { provider: 'openai', endpoint: `${origin}/v1/audio/speech`, apiKey: key, model: 'demo-tts', voice: 'alloy' },
    selection: { enabled: true, candidates: [
      { id: 'analyst', name: 'Analyst', provider: 'openai', voice: 'sage', keywords: ['research', 'analysis'], languages: ['en'] },
      { id: 'fish-only', name: 'Fish', provider: 'fish', referenceId: 'fish-ref', keywords: ['research'], languages: ['en'] },
    ] },
  });
  const selected = config.resolveSynthesisConfig({ name: 'Research Bot', description: 'Deep analysis.' });
  assert.deepEqual([selected.voice, Object.hasOwn(selected, 'selectedVoice')], ['sage', false]);
  assert.equal(selectVoiceCandidate({ enabled: true, candidates: [{ id: 'p', provider: 'openai', voice: 'sage', keywords: ['plugin'], languages: ['en'] }] },
    'openai', { name: '日常助手', purpose: 'plugin-auth', role: 'plugin' }), null);
  assert.equal(selectVoiceCandidate({ enabled: true, candidates: [
    { id: 'zulu', provider: 'openai', keywords: ['research'], languages: [] }, { id: 'alpha', provider: 'openai', keywords: ['research'], languages: [] },
  ] }, 'openai', { name: 'Research' }).candidate.id, 'alpha');

  await config.save({ enabled: true, tts: { voice: 'nova' } });
  await Array.fromAsync(synthesis.stream('First', { agent: { name: 'Research Bot' } }));
  await Array.fromAsync(synthesis.stream('Second'));
  assert.deepEqual(received.slice(2).map(r => r.body.voice), ['sage', 'nova']);
});
