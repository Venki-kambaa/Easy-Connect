import jwt from 'jsonwebtoken';
import { config } from '../config/env.js';
import { unauthorized } from './errors.js';

export function signAccessToken(user) {
  return jwt.sign(
    {
      sub: String(user.id),
      role: user.role,
      version: user.session_version ?? 0,
      teamId: user.team_id ?? null,
      email: user.email,
      name: user.name
    },
    config.jwt.secret,
    { expiresIn: config.jwt.accessTtl, issuer: 'whatsapp-crm-assistant', algorithm: 'HS256' }
  );
}

export function verifyAccessToken(token) {
  try {
    return jwt.verify(token, config.jwt.secret, { issuer: 'whatsapp-crm-assistant', algorithms: ['HS256'] });
  } catch {
    throw unauthorized('Session expired. Please sign in again.', 'TOKEN_INVALID');
  }
}

export function signOAuthState(payload) {
  return jwt.sign(payload, config.jwt.secret, { expiresIn: '10m', issuer: 'whatsapp-crm-oauth', algorithm: 'HS256' });
}

export function verifyOAuthState(token) {
  try {
    return jwt.verify(token, config.jwt.secret, { issuer: 'whatsapp-crm-oauth', algorithms: ['HS256'] });
  } catch {
    throw unauthorized('Invalid or expired OAuth state', 'OAUTH_STATE_INVALID');
  }
}
