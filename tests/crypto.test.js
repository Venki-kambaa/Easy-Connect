import test from 'node:test';
import assert from 'node:assert/strict';
import { encryptSecret, decryptSecret, sha256 } from '../src/utils/crypto.js';

test('encryptSecret/decryptSecret round-trips tokens', () => {
  const token = 'zoho-access-token-1000.abcdef123456';
  const encrypted = encryptSecret(token);
  assert.notEqual(encrypted, token);
  assert.match(encrypted, /^v1:/);
  assert.equal(decryptSecret(encrypted), token);
});

test('encryption is randomized per call', () => {
  const a = encryptSecret('same-value');
  const b = encryptSecret('same-value');
  assert.notEqual(a, b);
  assert.equal(decryptSecret(a), decryptSecret(b));
});

test('tampered ciphertext fails authentication', () => {
  const encrypted = encryptSecret('sensitive');
  const parts = encrypted.split(':');
  parts[3] = `${parts[3].slice(0, -2)}xx`;
  assert.throws(() => decryptSecret(parts.join(':')));
});

test('null values pass through', () => {
  assert.equal(encryptSecret(null), null);
  assert.equal(decryptSecret(null), null);
});

test('sha256 is stable', () => {
  assert.equal(sha256('abc'), sha256('abc'));
  assert.equal(sha256('abc').length, 64);
});
