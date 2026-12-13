import assert from 'node:assert/strict';
import test from 'node:test';
import { installModelRejectionGuard, isContainedModelRejection } from '../runtime/model-rejection-guard.mjs';

test('model rejection guard contains local model adapter failures and rethrows unrelated rejections', () => {
  const upstream = Object.assign(new Error('quota'), { name: 'ModelRequestError', status: 429, code: 'API_KEY_QUOTA_EXHAUSTED' });
  const harness = Object.assign(new Error('failed'), { name: 'NonRetriableError', cause: upstream });
  assert.deepEqual([
    isContainedModelRejection(harness), isContainedModelRejection(upstream),
    isContainedModelRejection(new Error('unrelated')), isContainedModelRejection({ cause: { name: 'TypeError' } }),
  ], [true, true, false, false]);

  let listener;
  installModelRejectionGuard({ on(ev, cb) { assert.equal(ev, 'unhandledRejection'); listener = cb; } });
  const original = console.error, messages = [];
  console.error = m => messages.push(m);
  try { listener(harness); } finally { console.error = original; }
  assert.match(messages[0], /contained unhandled model rejection/);
  assert.throws(() => listener(new Error('unrelated defect')), /unrelated defect/);
});
