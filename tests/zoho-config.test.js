import test from 'node:test';
import assert from 'node:assert/strict';
import { zohoConfigSchema } from '../src/services/crm/zoho-config.js';

const configuration = {
  region: 'in',
  clientId: 'test-client',
  redirectUri: 'http://localhost:4000/api/crm/oauth/zoho/callback'
};

test('Zoho configuration accepts a local callback and optional secret', () => {
  assert.deepEqual(zohoConfigSchema.parse(configuration), configuration);
  assert.equal(zohoConfigSchema.parse({
    ...configuration,
    redirectUri: 'https://api.example.com/api/crm/oauth/zoho/callback'
  }).region, 'in');
});

test('Zoho configuration rejects unknown regions and invalid callback URLs', () => {
  assert.equal(zohoConfigSchema.safeParse({ ...configuration, region: 'unknown' }).success, false);
  for (const redirectUri of [
    'not a URL',
    'http://api.example.com/api/crm/oauth/zoho/callback',
    'https://api.example.com/wrong-path',
    'https://user@api.example.com/api/crm/oauth/zoho/callback'
  ]) {
    assert.equal(zohoConfigSchema.safeParse({ ...configuration, redirectUri }).success, false);
  }
});
