import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { createDictation } from '../clients/desktop/dictation.mjs';

test('dictation sends 16 kHz mono WAV once, ignores silent/cancelled sessions, and aborts in-flight', async () => {
  const requests = [];
  const events = [];
  const d = createDictation({
    emit: v => events.push(v),
    request: async (endpoint, body) => (requests.push({ endpoint, body }), { text: ' 你好 ', provider: 'fixture' }),
  });
  const { sessionId } = d.startDictation({ language: 'zh' });
  d.pushDictationAudio({ sessionId, pcm16: new Uint8Array([1, 0, 2, 0]) });
  assert.deepEqual(await d.stopDictation({ sessionId }), { text: ' 你好 ' });
  const wav = Buffer.from(requests[0].body.audioBase64, 'base64');
  assert.deepEqual(
    [requests.length, requests[0].endpoint, requests[0].body.mimeType, wav.toString('ascii', 0, 4), wav.readUInt16LE(22), wav.readUInt32LE(24)],
    [1, '/local/audio/transcriptions', 'audio/wav', 'RIFF', 1, 16000],
  );
  const first = d.startDictation();
  d.pushDictationAudio({ sessionId: first.sessionId, pcm16: new Uint8Array([1, 0]) });
  const second = d.startDictation({});
  assert.deepEqual(events, [{ sessionId: first.sessionId, isEnded: true }]);
  d.cancelDictation(second);
  assert.deepEqual([await d.stopDictation(first), await d.stopDictation(second), requests.length], [{ text: '' }, { text: '' }, 1]);

  let seen;
  const d2 = createDictation({
    emit: () => {},
    request: (_e, _b, sig) => (seen = sig, new Promise((_r, rej) => sig.addEventListener('abort', () => rej(sig.reason)))),
  });
  const active = d2.startDictation();
  d2.pushDictationAudio({ sessionId: active.sessionId, pcm16: new Uint8Array([1, 0]) });
  const pending = d2.stopDictation(active);
  d2.cancelDictation(active);
  await assert.rejects(pending);
  assert.equal(seen.aborted, true);
  assert.doesNotMatch(
    await readFile(new URL('../clients/desktop/dictation.mjs', import.meta.url), 'utf8'),
    /\bBuffer\b|node:|AbortSignal\.(any|timeout)/,
  );
});
