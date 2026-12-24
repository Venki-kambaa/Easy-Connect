import { withOrganization, withTeam, query, queryOne } from '../db/pool.js';
import { verifyAccessToken } from '../utils/jwt.js';
import { asyncHandler } from '../utils/errors.js';
import { unauthorized, forbidden } from '../utils/errors.js';

export const requireAuth = asyncHandler(async (req, _res, next) => {
  const header = req.headers.authorization || '';
  const [scheme, token] = header.split(' ');
  if (scheme !== 'Bearer' || !token) {
    throw unauthorized('Missing bearer token');
  }

  const payload = verifyAccessToken(token);
  const user = await queryOne(
    `SELECT u.id, u.team_id, t.organization_id, u.name, u.email, u.role, u.is_active, u.session_version
     FROM users u LEFT JOIN teams t ON t.id=u.team_id WHERE u.id=? LIMIT 1`,
    [payload.sub]
  );
  if (!user) throw unauthorized('User no longer exists', 'USER_NOT_FOUND');
  if (!user.is_active) throw unauthorized('This account has been deactivated', 'ACCOUNT_DISABLED');

  if ((payload.version ?? 0) !== user.session_version) throw unauthorized('Your access changed. Sign in again.', 'SESSION_REVOKED');
  user.permissions = (await query('SELECT permission FROM role_permissions WHERE role = ?', [user.role])).map(row => row.permission);
  if (user.role === 'manager' && !user.permissions.includes('integrations.manage')) {
    user.permissions.push('integrations.manage');
  }
  if (!user.permissions.includes('sales.work')) throw forbidden('This role has no workspace access.');
  req.user = user;
  if (!user.organization_id) throw forbidden('Workspace access required');
  const limit = user.role === 'admin' ? null : user.team_id;
  withTeam(user.team_id, () => withOrganization(user.organization_id, next, limit));
});

export function requirePermission(permission) {
  return (req, _res, next) => {
    if (!req.user || !req.user.permissions.includes(permission)) {
      return next(forbidden('Insufficient role for this action', 'ROLE_FORBIDDEN'));
    }
    next();
  };
}
