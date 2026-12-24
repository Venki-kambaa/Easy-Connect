import 'dotenv/config';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const defaultSqlitePath = path.resolve(__dirname, '../../data/easyconnect.db');

function env(name, fallback = '') {
  const value = process.env[name];
  return value === undefined || value === '' ? fallback : value;
}

function intEnv(name, fallback) {
  const parsed = Number.parseInt(env(name, String(fallback)), 10);
  return Number.isFinite(parsed) ? parsed : fallback;
}

const nodeEnv = process.env.RENDER === 'true' && process.env.NODE_ENV !== 'test'
  ? 'production'
  : env('NODE_ENV', 'development');
const backendUrl = env('BACKEND_URL', `http://localhost:${env('PORT', '4000')}`).replace(/\/$/, '');
const accountsDomain = env('ZOHO_ACCOUNTS_DOMAIN', 'https://accounts.zoho.com').replace(/\/$/, '');

export const config = {
  nodeEnv,
  isProduction: nodeEnv === 'production',
  port: intEnv('PORT', 4000),
  backendUrl,
  corsOrigins: env('CORS_ORIGINS', '')
    .split(',')
    .map((origin) => origin.trim())
    .filter(Boolean),
  allowedExtensionIds: env('ALLOWED_EXTENSION_IDS', '')
    .split(',')
    .map((id) => id.trim())
    .filter(Boolean),
  allowPublicRegistration: env('ALLOW_PUBLIC_REGISTRATION', nodeEnv === 'production' ? 'false' : 'true').toLowerCase() !== 'false',
  jwt: {
    secret: env('JWT_SECRET', 'insecure-development-secret-change-me'),
    accessTtl: env('ACCESS_TOKEN_TTL', '15m'),
    refreshTtlDays: intEnv('REFRESH_TOKEN_TTL_DAYS', 30)
  },
  db: {
    sqlitePath: env('SQLITE_PATH', defaultSqlitePath),
    host: env('DB_HOST', '127.0.0.1'),
    port: intEnv('DB_PORT', 3306),
    user: env('DB_USER', 'root'),
    password: env('DB_PASSWORD', ''),
    database: env('DB_NAME', 'whatsapp_crm'),
    connectionLimit: intEnv('DB_CONNECTION_LIMIT', 10)
  },
  cryptoKey: env('CRYPTO_KEY', 'insecure-development-crypto-key'),
  ai: {
    apiKey: env('GEMINI_API_KEY'),
    defaultModel: env('GEMINI_MODEL', 'gemini-2.0-flash')
  },
  zoho: {
    clientId: env('ZOHO_CLIENT_ID'),
    clientSecret: env('ZOHO_CLIENT_SECRET'),
    redirectUri: env('ZOHO_REDIRECT_URI', `${backendUrl}/api/crm/oauth/zoho/callback`),
    accountsDomain,
    apiDomain: env('ZOHO_API_DOMAIN', 'https://www.zohoapis.com').replace(/\/$/, '')
  }
};

export function assertProductionConfig() {
  if (!config.isProduction) return;
  const missing = [];
  if (!process.env.JWT_SECRET || process.env.JWT_SECRET.includes('change-me')) missing.push('JWT_SECRET');
  if (!process.env.CRYPTO_KEY || process.env.CRYPTO_KEY.includes('change-me')) missing.push('CRYPTO_KEY');
  if (missing.length) {
    throw new Error(`Missing or insecure production environment variables: ${missing.join(', ')}`);
  }
  if (!config.backendUrl.startsWith('https://')) {
    console.warn('Warning: BACKEND_URL should use https:// in production.');
  }
  if (!config.corsOrigins.length && !config.allowedExtensionIds.length) {
    console.warn('Warning: Configure CORS_ORIGINS or ALLOWED_EXTENSION_IDS in production.');
  }
}
