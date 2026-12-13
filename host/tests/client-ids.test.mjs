import assert from 'node:assert/strict';
import test from 'node:test';
import { clientId } from '../server/public/ids.js';

test('client IDs work over insecure HTTP and use randomUUID when available', () => {
  const [a, b] = [clientId('provider', {}), clientId('provider', {})];
  assert.match(a, /^provider-[a-z0-9]+$/);
  assert.match(b, /^provider-[a-z0-9]+$/);
  assert.notEqual(a, b);
  assert.equal(clientId('profile', { randomUUID: () => '01234567-89ab-cdef-0123-456789abcdef' }), 'profile-01234567');
});
