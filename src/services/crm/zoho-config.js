import { z } from 'zod';
import { config } from '../../config/env.js';
import { withTransaction } from '../../db/pool.js';
import { decryptSecret, encryptSecret } from '../../utils/crypto.js';
import { badRequest, conflict, serviceUnavailable } from '../../utils/errors.js';
import { getJsonSetting } from '../settings.service.js';

const SETTING_KEY = 'zoho_oauth_config';
export const accountsDomains = {
  us: 'https://accounts.zoho.com',
  in: 'https://accounts.zoho.in',
  eu: 'https://accounts.zoho.eu',
  au: 'https://accounts.zoho.com.au',
  jp: 'https://accounts.zoho.jp',
  ca: 'https://accounts.zohocloud.ca',
  sa: 'https://accounts.zoho.sa',
  uk: 'https://accounts.zoho.uk',
  cn: 'https://accounts.zoho.com.cn'
};

export const zohoConfigSchema = z.object({
  region: z.enum(['us', 'in', 'eu', 'au', 'jp', 'ca', 'sa', 'uk', 'cn']),
  clientId: z.string().trim().min(1).max(255),
  redirectUri: z.string().trim().max(1000).refine((value) => {
    if (!URL.canParse(value)) return false;
    const url = new URL(value);
    const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
    return (url.protocol === 'https:' || (loopback && url.protocol === 'http:')) &&
      !url.username && !url.password && !url.hash &&
      url.pathname === '/api/crm/oauth/zoho/callback';
  }, 'Use the EasyConnect OAuth callback URL with HTTPS or a local HTTP address'),
  clientSecret: z.string().trim().min(1).max(1000).optional()
});

function environmentSettings() {
  return {
    ...config.zoho,
    region: Object.keys(accountsDomains).find((key) => accountsDomains[key] === config.zoho.accountsDomain) ?? 'us'
  };
}

export async function getZohoConfig({ withSecret = false } = {}) {
  const stored = await getJsonSetting(SETTING_KEY);
  if (!stored) {
    const fallback = environmentSettings();
    return { ...fallback, hasClientSecret: Boolean(fallback.clientSecret) };
  }
  return {
    ...stored,
    accountsDomain: accountsDomains[stored.region],
    hasClientSecret: Boolean(stored.encryptedClientSecret),
    clientSecret: withSecret ? decryptSecret(stored.encryptedClientSecret) : undefined
  };
}

export async function getPublicZohoConfig() {
  const { region, clientId, redirectUri, hasClientSecret } = await getZohoConfig();
  return { region, clientId, redirectUri, hasClientSecret };
}

export async function saveZohoConfig({ region, clientId, redirectUri, clientSecret }) {
  if (!process.env.CRYPTO_KEY?.trim()) {
    throw serviceUnavailable('Set a server encryption key before saving CRM credentials.', 'CRM_ENCRYPTION_NOT_CONFIGURED');
  }
  await withTransaction(async (connection) => {
    const [connections] = await connection.execute(
      'SELECT id FROM team_crm_connections WHERE provider = ? FOR UPDATE', ['zoho']
    );
    if (connections.length) {
      throw conflict('Disconnect Zoho before changing its OAuth configuration.', 'CRM_DISCONNECT_REQUIRED');
    }
    const [rows] = await connection.execute(
      'SELECT setting_value FROM team_app_settings WHERE setting_key = ? FOR UPDATE', [SETTING_KEY]
    );
    const previous = rows.length ? JSON.parse(rows[0].setting_value) : null;
    const fallback = environmentSettings();
    const sameClient = (previous ?? fallback).clientId === clientId && (previous ?? fallback).region === region;
    let encryptedClientSecret = sameClient ? previous?.encryptedClientSecret : null;
    if (clientSecret) encryptedClientSecret = encryptSecret(clientSecret);
    if (!previous && !clientSecret && sameClient && fallback.clientSecret) {
      encryptedClientSecret = encryptSecret(fallback.clientSecret);
    }
    if (!encryptedClientSecret) throw badRequest('Enter the client secret for this Zoho application.');
    await connection.execute(
      `INSERT INTO app_settings (team_id, setting_key, setting_value) VALUES (current_team(), ?, ?)
       ON DUPLICATE KEY UPDATE setting_value = VALUES(setting_value)`,
      [SETTING_KEY, JSON.stringify({ region, clientId, redirectUri, encryptedClientSecret })]
    );
    await connection.execute('DELETE FROM oauth_states WHERE user_id IN (SELECT id FROM users WHERE team_id=current_team()) AND provider = ? AND used_at IS NULL', ['zoho']);
  });
  return getPublicZohoConfig();
}
