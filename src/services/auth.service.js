import crypto from 'node:crypto';
import bcrypt from 'bcryptjs';
import { query, queryOne, withTransaction } from '../db/pool.js';
import { signAccessToken } from '../utils/jwt.js';
import { randomToken, sha256 } from '../utils/crypto.js';
import { consumeInviteInTransaction } from './user.service.js';
import { config } from '../config/env.js';
import { badRequest, conflict, unauthorized, forbidden } from '../utils/errors.js';
import { parseJson } from '../utils/json.js';

const BCRYPT_ROUNDS = 12;

async function getStoredProfileExtras(userId) {
  const row = await queryOne('SELECT setting_value FROM app_settings WHERE team_id=(SELECT team_id FROM users WHERE id=?) AND setting_key = ? LIMIT 1', [
    userId, `user_profile:${userId}`
  ]);
  return row ? parseJson(row.setting_value, {}) : {};
}

async function publicUser(row) {
  const extras = await getStoredProfileExtras(row.id);
  const permissions = (await query('SELECT permission FROM role_permissions WHERE role=?', [row.role])).map(item => item.permission);
  if (row.role === 'manager' && !permissions.includes('integrations.manage')) {
    permissions.push('integrations.manage');
  }
  return {
    id: row.id,
    name: row.name,
    email: row.email,
    role: row.role,
    permissions,
    isActive: Boolean(row.is_active),
    organizationId: row.organization_id,
    organizationName: row.organization_name,
    teamId: row.team_id,
    teamName: row.team_name ?? null,
    avatarUrl: extras.avatarUrl ?? null,
    phone: extras.phone ?? null,
    title: extras.title ?? null,
    bio: extras.bio ?? null,
    createdAt: row.created_at
  };
}

async function issueSession(connection, user) {
  const accessToken = signAccessToken(user);
  const refreshToken = randomToken(48);
  const tokenHash = sha256(refreshToken);
  const expiresAt = new Date(Date.now() + config.jwt.refreshTtlDays * 24 * 60 * 60 * 1000);
  await connection.execute(
    'INSERT INTO refresh_tokens (user_id, token_hash, expires_at) VALUES (?, ?, ?)',
    [user.id, tokenHash, expiresAt]
  );
  return { accessToken, refreshToken };
}

export async function registerUser({ name, email, password, teamName, inviteCode }) {
  const cleanInvite = String(inviteCode || '').trim();
  if (!cleanInvite && !config.allowPublicRegistration) {
    const hasUsers = await queryOne('SELECT id FROM users LIMIT 1');
    if (hasUsers) {
      throw forbidden('Public registration is disabled. Use an invite link from your administrator to join.', 'REGISTRATION_CLOSED');
    }
  }
  const normalizedEmail = String(email || '').trim().toLowerCase();
  const passwordHash = await bcrypt.hash(password, BCRYPT_ROUNDS);

  return withTransaction(async (connection) => {
    const [existingEmail] = await connection.query('SELECT id FROM users WHERE email = ? LIMIT 1', [normalizedEmail]);
    if (existingEmail.length) {
      throw conflict('An account with this email already exists', 'EMAIL_TAKEN');
    }

    const cleanTeam = String(teamName || '').trim();
    let teamId;
    let role;
    let managerId = null;

    if (cleanInvite) {
      const invite = await consumeInviteInTransaction(connection, cleanInvite, normalizedEmail);
      teamId = invite.teamId;
      role = invite.role;
      managerId = invite.managerId;
    } else {
      if (cleanTeam.length < 2) {
        throw badRequest(
          'Enter your organization name to create a workspace, or use an invite link to join an existing team.',
          'ORGANIZATION_REQUIRED'
        );
      }
      const [org] = await connection.execute(
        'INSERT IGNORE INTO organizations(name) VALUES (?)', [cleanTeam]
      );
      if (!org.affectedRows) {
        throw conflict(
          'An organization with this name already exists. Ask your administrator for an invite link to join.',
          'ORGANIZATION_EXISTS'
        );
      }
      const [teamResult] = await connection.execute(
        'INSERT INTO teams(organization_id,name) VALUES (?,?)', [org.insertId, cleanTeam]
      );
      teamId = teamResult.insertId;
      role = 'admin';
    }

    const [result] = await connection.execute(
      'INSERT INTO users (team_id, name, email, password_hash, role, manager_id) VALUES (?, ?, ?, ?, ?, ?)',
      [teamId, name, normalizedEmail, passwordHash, role, managerId]
    );

    const [rows] = await connection.execute(
      `SELECT u.*, t.name AS team_name, t.organization_id, o.name AS organization_name FROM users u LEFT JOIN teams t ON t.id = u.team_id LEFT JOIN organizations o ON o.id=t.organization_id WHERE u.id = ?`,
      [result.insertId]
    );
    const user = rows[0];
    const tokens = await issueSession(connection, user);
    return { user: await publicUser(user), ...tokens };
  });
}

export async function loginUser({ email, password }) {
  const user = await queryOne(
    `SELECT u.*, t.name AS team_name, t.organization_id, o.name AS organization_name FROM users u LEFT JOIN teams t ON t.id = u.team_id LEFT JOIN organizations o ON o.id=t.organization_id WHERE u.email = ? LIMIT 1`,
    [email]
  );
  if (!user) throw unauthorized('Invalid email or password', 'INVALID_CREDENTIALS');
  if (!user.is_active) throw unauthorized('This account has been deactivated', 'ACCOUNT_DISABLED');

  const valid = await bcrypt.compare(password, user.password_hash);
  if (!valid) throw unauthorized('Invalid email or password', 'INVALID_CREDENTIALS');

  return withTransaction(async (connection) => {
    const [[current]] = await connection.query('SELECT session_version,is_active FROM users WHERE id=?', [user.id]);
    if (!current?.is_active || current.session_version !== user.session_version) throw unauthorized('Your account changed. Please sign in again.');
    const tokens = await issueSession(connection, user);
    return { user: await publicUser(user), ...tokens };
  });
}

export async function refreshSession(refreshToken) {
  const tokenHash = sha256(refreshToken);
  const record = await queryOne(
    `SELECT rt.*, u.team_id, u.name, u.email, u.role, u.is_active, u.session_version, t.name AS team_name, t.organization_id, o.name AS organization_name
     FROM refresh_tokens rt
     JOIN users u ON u.id = rt.user_id
     LEFT JOIN teams t ON t.id = u.team_id LEFT JOIN organizations o ON o.id=t.organization_id
     WHERE rt.token_hash = ? LIMIT 1`,
    [tokenHash]
  );
  if (!record || record.revoked_at || new Date(record.expires_at).getTime() < Date.now()) {
    throw unauthorized('Refresh token is invalid or expired', 'REFRESH_INVALID');
  }
  if (!record.is_active) throw unauthorized('This account has been deactivated', 'ACCOUNT_DISABLED');

  return withTransaction(async (connection) => {
    const [revoked] = await connection.execute('UPDATE refresh_tokens SET revoked_at = NOW() WHERE id = ? AND revoked_at IS NULL', [record.id]);
    if (!revoked.affectedRows) throw unauthorized('Session expired.', 'REFRESH_INVALID');
    const tokens = await issueSession(connection, {
      id: record.user_id,
      session_version: record.session_version,
      role: record.role,
      team_id: record.team_id,
      email: record.email,
      name: record.name
    });
    return {
      user: await publicUser({ ...record, id: record.user_id }),
      ...tokens
    };
  });
}

export async function logoutSession(refreshToken) {
  if (!refreshToken) return;
  await withTransaction(async (connection) => {
    await connection.execute(
      'UPDATE refresh_tokens SET revoked_at = NOW() WHERE token_hash = ? AND revoked_at IS NULL',
      [sha256(refreshToken)]
    );
  });
}

export async function getUserProfile(userId) {
  const user = await queryOne(
    `SELECT u.*, t.name AS team_name, t.organization_id, o.name AS organization_name FROM users u LEFT JOIN teams t ON t.id = u.team_id LEFT JOIN organizations o ON o.id=t.organization_id WHERE u.id = ? LIMIT 1`,
    [userId]
  );
  if (!user) throw unauthorized('User not found', 'USER_NOT_FOUND');
  return publicUser(user);
}

export function sanitizeTags(tags) {
  const parsed = parseJson(tags, []);
  return Array.isArray(parsed) ? parsed.filter((tag) => typeof tag === 'string').slice(0, 20) : [];
}

export function ensureStrongPassword(password) {
  if (!password || password.length < 8) {
    throw badRequest('Password must be at least 8 characters', 'WEAK_PASSWORD');
  }
}

async function sendOtpEmail({ to, name, otp }) {
  const resendKey = process.env.RESEND_API_KEY?.trim();
  const from = process.env.EMAIL_FROM?.trim() || 'EasyConnect <onboarding@resend.dev>';
  if (resendKey) {
    const response = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${resendKey}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        from,
        to: [to],
        subject: 'EasyConnect password reset OTP',
        text: `Hi ${name || 'there'},\n\nYour EasyConnect password reset OTP is: ${otp}\n\nThis code expires in 10 minutes.`
      })
    });
    if (!response.ok) {
      const errText = await response.text().catch(() => '');
      throw new Error(`Email provider error (${response.status}): ${errText.slice(0, 200)}`);
    }
    return { deliveredViaEmail: true };
  }
  return { deliveredViaEmail: false };
}

export async function requestPasswordResetOtp(email) {
  const normalized = String(email || '').trim().toLowerCase();
  if (!normalized || !normalized.includes('@')) {
    throw badRequest('Enter a valid email address', 'INVALID_EMAIL');
  }

  if (!process.env.RESEND_API_KEY?.trim()) {
    throw badRequest('Password reset email is not configured. Contact your administrator.', 'RESET_UNAVAILABLE');
  }
  const genericResponse = {
    ok: true,
    message: 'If an account exists for that email, a 6-digit OTP has been sent.'
  };

  const user = await queryOne('SELECT id, team_id, name, email, is_active FROM users WHERE email = ? LIMIT 1', [normalized]);
  if (!user || !user.is_active) {
    return genericResponse;
  }

  const otp = String(crypto.randomInt(100000, 1000000));
  const payload = {
    codeHash: sha256(otp),
    expiresAt: Date.now() + 10 * 60 * 1000,
    attempts: 0
  };
  const key = `password_reset_otp:${user.id}`;

  await withTransaction((connection) =>
    connection.execute(
      `INSERT INTO app_settings (team_id, setting_key, setting_value) VALUES (?, ?, ?)
       ON DUPLICATE KEY UPDATE setting_value = VALUES(setting_value)`,
      [user.team_id, key, JSON.stringify(payload)]
    )
  );

  await sendOtpEmail({ to: user.email, name: user.name, otp });
  return genericResponse;
}

export async function resetPasswordWithOtp({ email, otp, newPassword }) {
  const normalized = String(email || '').trim().toLowerCase();
  const code = String(otp || '').trim();
  if (!normalized || !code) {
    throw badRequest('Email and OTP are required', 'MISSING_OTP');
  }
  ensureStrongPassword(newPassword);

  const user = await queryOne('SELECT id, team_id, is_active FROM users WHERE email = ? LIMIT 1', [normalized]);
  if (!user || !user.is_active) {
    throw badRequest('Invalid or expired OTP', 'INVALID_OTP');
  }

  const key = `password_reset_otp:${user.id}`;
  const row = await queryOne('SELECT setting_value FROM app_settings WHERE team_id=? AND setting_key = ? LIMIT 1', [user.team_id, key]);
  const stored = row ? parseJson(row.setting_value, null) : null;
  if (!stored || !stored.codeHash || Date.now() > Number(stored.expiresAt || 0)) {
    throw badRequest('OTP has expired. Request a new code.', 'OTP_EXPIRED');
  }

  if (Number(stored.attempts || 0) >= 5) {
    throw badRequest('Too many invalid OTP attempts. Request a new code.', 'OTP_LOCKED');
  }

  if (sha256(code) !== stored.codeHash) {
    const next = { ...stored, attempts: Number(stored.attempts || 0) + 1 };
    await withTransaction((connection) =>
      connection.execute('UPDATE app_settings SET setting_value = ? WHERE team_id=? AND setting_key = ?', [
        JSON.stringify(next), user.team_id,
        key
      ])
    );
    throw badRequest('Incorrect OTP code', 'INVALID_OTP');
  }

  const passwordHash = await bcrypt.hash(newPassword, BCRYPT_ROUNDS);
  await withTransaction(async (connection) => {
    const [consumed] = await connection.execute('DELETE FROM app_settings WHERE team_id=? AND setting_key = ? AND setting_value = ?', [user.team_id, key, row.setting_value]);
    if (!consumed.affectedRows) throw badRequest('This reset code is no longer valid.', 'INVALID_OTP');
    await connection.execute('UPDATE users SET password_hash = ?, session_version = session_version + 1 WHERE id = ?', [passwordHash, user.id]);
    await connection.execute('UPDATE refresh_tokens SET revoked_at = NOW() WHERE user_id = ? AND revoked_at IS NULL', [
      user.id
    ]);
  });

  return { ok: true, message: 'Password updated. You can now sign in.' };
}

function validateAvatarUrl(value) {
  if (value === null || value === '') return null;
  const str = String(value).trim();
  if (/^data:image\/(png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/=]+$/i.test(str)) {
    if (str.length > 450000) {
      throw badRequest('Profile image is too large. Please choose an image under 300 KB.', 'IMAGE_TOO_LARGE');
    }
    return str;
  }
  try {
    const parsed = new URL(str);
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') return str.slice(0, 2000);
  } catch {
    /* invalid URL */
  }
  throw badRequest('Profile image must be a valid image upload or HTTP(S) URL.', 'INVALID_AVATAR');
}

export async function updateUserProfile(userId, patch = {}) {
  const user = await queryOne(
    `SELECT u.*, t.name AS team_name, t.organization_id, o.name AS organization_name FROM users u LEFT JOIN teams t ON t.id = u.team_id LEFT JOIN organizations o ON o.id=t.organization_id WHERE u.id = ? LIMIT 1`,
    [userId]
  );
  if (!user) throw unauthorized('User not found', 'USER_NOT_FOUND');

  const nextName = patch.name !== undefined ? String(patch.name).trim() : user.name;
  if (!nextName || nextName.length < 2) {
    throw badRequest('Name must be at least 2 characters.', 'INVALID_NAME');
  }

  const currentExtras = await getStoredProfileExtras(userId);
  const nextExtras = {
    avatarUrl: patch.avatarUrl !== undefined ? validateAvatarUrl(patch.avatarUrl) : (currentExtras.avatarUrl ?? null),
    phone: patch.phone !== undefined ? (String(patch.phone || '').trim().slice(0, 40) || null) : (currentExtras.phone ?? null),
    title: patch.title !== undefined ? (String(patch.title || '').trim().slice(0, 80) || null) : (currentExtras.title ?? null),
    bio: patch.bio !== undefined ? (String(patch.bio || '').trim().slice(0, 500) || null) : (currentExtras.bio ?? null)
  };

  await withTransaction(async (connection) => {
    if (nextName !== user.name) {
      await connection.execute('UPDATE users SET name = ?, updated_at = NOW() WHERE id = ?', [
        nextName.slice(0, 120),
        userId
      ]);
    }
    await connection.execute(
      `INSERT INTO app_settings (team_id, setting_key, setting_value) VALUES (?, ?, ?)
       ON DUPLICATE KEY UPDATE setting_value = VALUES(setting_value)`,
      [user.team_id, `user_profile:${userId}`, JSON.stringify(nextExtras)]
    );
  });

  return publicUser({ ...user, name: nextName.slice(0, 120) });
}

export async function changeUserPassword(userId, { currentPassword, newPassword } = {}) {
  if (!currentPassword || !newPassword) {
    throw badRequest('Current password and new password are required.', 'MISSING_PASSWORD');
  }
  ensureStrongPassword(newPassword);
  const user = await queryOne('SELECT id, password_hash, is_active FROM users WHERE id = ? LIMIT 1', [userId]);
  if (!user || !user.is_active) throw unauthorized('User not found', 'USER_NOT_FOUND');

  const valid = await bcrypt.compare(String(currentPassword), user.password_hash);
  if (!valid) throw badRequest('Current password is incorrect.', 'INVALID_PASSWORD');

  const passwordHash = await bcrypt.hash(String(newPassword), BCRYPT_ROUNDS);
  const tokens = await withTransaction(async (connection) => {
    await connection.execute(
      'UPDATE users SET password_hash = ?, session_version = session_version + 1, updated_at = NOW() WHERE id = ?',
      [passwordHash, userId]
    );
    await connection.execute('UPDATE refresh_tokens SET revoked_at = NOW() WHERE user_id = ? AND revoked_at IS NULL', [
      userId
    ]);
    const [rows] = await connection.query('SELECT id, team_id, email, name, role, session_version FROM users WHERE id = ?', [userId]);
    return rows[0] ? issueSession(connection, rows[0]) : null;
  });

  return { ok: true, message: 'Password updated successfully.', ...(tokens || {}) };
}
