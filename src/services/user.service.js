import crypto from 'node:crypto';
import bcrypt from 'bcryptjs';
import { query, queryOne, withTransaction } from '../db/pool.js';
import { badRequest, conflict, forbidden, notFound } from '../utils/errors.js';
import { parseJson } from '../utils/json.js';

const inviteTeamSql = `SELECT t.name, o.name AS organization_name FROM teams t
  JOIN organizations o ON o.id=t.organization_id WHERE t.id=?`;
const INVITES_SETTING_KEY = 'team_invites';

function normalizeInviteCode(raw) {
  return String(raw || '').trim().toUpperCase();
}

function generateInviteCode() {
  return crypto.randomBytes(6).toString('hex').toUpperCase();
}

function isInviteExpired(invite) {
  if (!invite?.expiresAt) return false;
  return new Date(invite.expiresAt).getTime() <= Date.now();
}

function serializeInvite(invite, team) {
  const expired = isInviteExpired(invite);
  const exhausted = invite.maxUses > 0 && (invite.uses || 0) >= invite.maxUses;
  const status = invite.revokedAt ? 'revoked' : expired ? 'expired' : exhausted ? 'used_up' : 'active';
  return {
    id: invite.id,
    code: invite.code,
    role: invite.role,
    managerId: invite.managerId ?? null,
    email: invite.email || null,
    label: invite.label || null,
    maxUses: invite.maxUses ?? 0,
    uses: invite.uses ?? 0,
    expiresAt: invite.expiresAt || null,
    createdBy: invite.createdBy ?? null,
    createdByName: invite.createdByName || null,
    createdAt: invite.createdAt,
    revokedAt: invite.revokedAt || null,
    organizationName: team?.organization_name ?? null,
    teamName: team?.name ?? null,
    status
  };
}

function employee(row, showEmail = true) {
  return {
    id: row.id, managerId: row.manager_id ?? null, managerName: row.manager_name ?? null, teamId: row.team_id, name: row.name, role: row.role,
    ...(showEmail ? { email: row.email } : {}),
    isActive: Boolean(row.is_active), createdAt: row.created_at
  };
}

export async function listUsers(actor) {
  const supervisor = actor.permissions.includes('employees.supervise');
  const managedOnly = supervisor && !actor.permissions.includes('employees.manage');
  const members = await query(
    `SELECT id, team_id, manager_id, name, email, role, is_active, created_at,
      (SELECT p.name FROM users p WHERE p.id=users.manager_id AND p.team_id=users.team_id) AS manager_name FROM users
     WHERE team_id = ? AND (is_active = 1 OR ?) AND (? = 0 OR id = ? OR manager_id = ?)
     ORDER BY name COLLATE NOCASE`,
    [actor.team_id, supervisor, managedOnly, actor.id, actor.id]
  );
  const roles = await query('SELECT code, label FROM roles ORDER BY code');
  const grants = await query(`SELECT rp.role, p.code, p.label FROM role_permissions rp
    JOIN permissions p ON p.code = rp.permission ORDER BY p.label`);

  let reportingLine = null;
  if (actor.role !== 'admin') {
    const me = await queryOne(
      'SELECT id, role, manager_id FROM users WHERE id = ? AND team_id = ? LIMIT 1',
      [actor.id, actor.team_id]
    );
    let directSuperior = null;
    let managerInfo = null;
    let adminInfo = null;

    if (me?.manager_id) {
      const sup = await queryOne(
        'SELECT id, name, role, manager_id FROM users WHERE id = ? AND team_id = ? LIMIT 1',
        [me.manager_id, actor.team_id]
      );
      if (sup) {
        directSuperior = { id: sup.id, name: sup.name, role: sup.role };
        if (sup.role === 'manager') {
          managerInfo = { id: sup.id, name: sup.name };
          if (sup.manager_id) {
            const top = await queryOne(
              'SELECT id, name, role FROM users WHERE id = ? AND team_id = ? LIMIT 1',
              [sup.manager_id, actor.team_id]
            );
            if (top) adminInfo = { id: top.id, name: top.name };
          }
        } else if (sup.role === 'admin') {
          adminInfo = { id: sup.id, name: sup.name };
        }
      }
    }

    if (!adminInfo) {
      const fallbackAdmin = await queryOne(
        "SELECT id, name FROM users WHERE team_id = ? AND role = 'admin' AND is_active = 1 ORDER BY id ASC LIMIT 1",
        [actor.team_id]
      );
      if (fallbackAdmin) adminInfo = { id: fallbackAdmin.id, name: fallbackAdmin.name };
    }

    reportingLine = {
      superior: directSuperior,
      manager: managerInfo,
      admin: adminInfo
    };
  }

  return {
    users: members.map(row => employee(row, supervisor || row.id === actor.id)),
    roles: roles.map(role => {
      const rolePerms = grants.filter(g => g.role === role.code);
      if (role.code === 'manager' && !rolePerms.some(p => p.code === 'integrations.manage')) {
        rolePerms.push({ role: 'manager', code: 'integrations.manage', label: 'Manage CRM connections, mappings and AI settings' });
      }
      return { ...role, permissions: rolePerms };
    }),
    permissions: actor.permissions,
    reportingLine
  };
}

async function authorize(connection, actor, permission) {
  const [rows] = await connection.query(`SELECT u.id FROM users u JOIN role_permissions rp ON rp.role=u.role
    WHERE u.id=? AND u.team_id=? AND u.is_active=1 AND u.session_version=? AND rp.permission=?`,
    [actor.id, actor.team_id, actor.session_version, permission]);
  if (!rows.length) throw forbidden('You do not have permission to manage this employee.');
}

async function audit(connection, actor, row, action, previous = null) {
  await connection.execute(`INSERT INTO employee_access_events
    (team_id,actor_id,employee_id,action,previous_role,current_role,active) VALUES (?,?,?,?,?,?,?)`,
    [actor.team_id, actor.id, row.id, action, previous, row.role, row.is_active]);
}

async function checkManager(connection, managerId, role, actor, id = null) {
  if (role === 'admin') {
    if (managerId != null) throw badRequest('Administrators cannot have a reporting person.', 'INVALID_MANAGER');
    return;
  }
  const required = role === 'manager' ? 'admin' : 'manager';
  const [people] = await connection.query(
    'SELECT id FROM users WHERE id=? AND team_id=? AND role=? AND is_active=1',
    [managerId, actor.team_id, required]);
  if (managerId === id || !people.length) {
    throw badRequest('Select an active ' + required + ' from this workspace.', 'INVALID_MANAGER');
  }
}

export async function createUser({ name, email, password, role, managerId = null }, actor) {
  const hash = await bcrypt.hash(password, 12);
  return withTransaction(async connection => {
    await authorize(connection, actor, 'employees.manage');
    await checkManager(connection, managerId, role, actor);
    const [rows] = await connection.query('SELECT id FROM users WHERE email = ?', [email]);
    if (rows.length) throw conflict('An account with this email already exists', 'EMAIL_TAKEN');
    const [result] = await connection.execute(
      'INSERT INTO users (team_id,name,email,password_hash,role,manager_id) VALUES (?,?,?,?,?,?)',
      [actor.team_id, name, email, hash, role, managerId]);
    const [[row]] = await connection.query('SELECT * FROM users WHERE id=?', [result.insertId]);
    await audit(connection, actor, row, 'created');
    return employee(row);
  });
}

export async function updateUser(id, patch, actor) {
  return withTransaction(async connection => {
    await authorize(connection, actor, 'employees.supervise');
    const [[target]] = await connection.query('SELECT * FROM users WHERE id=? AND team_id=?', [id, actor.team_id]);
    if (!target) throw notFound('Employee not found', 'USER_NOT_FOUND');
    if (target.role !== 'sales_rep' || target.manager_id !== actor.id || patch.role !== undefined || patch.managerId !== undefined) await authorize(connection, actor, 'employees.manage');
    const role = patch.role ?? target.role;
    const active = Number(patch.isActive ?? target.is_active);
    const name = patch.name ?? target.name;
    const managerId = patch.managerId !== undefined ? patch.managerId : role === target.role ? target.manager_id : null;
    const reassigned = managerId !== target.manager_id;
    if (patch.managerId !== undefined || role !== target.role || active) {
      await checkManager(connection, managerId, role, actor, id);
    }
    if (target.id === actor.id && (role !== target.role || active !== target.is_active)) throw badRequest('You cannot change your own role or access.', 'SELF_ACCESS');
    if (target.role !== 'sales_rep' && (role !== target.role || !active)) {
      const [reports] = await connection.query('SELECT id FROM users WHERE manager_id=? LIMIT 1', [id]);
      if (reports.length) throw conflict('Reassign direct reports before changing the role or access.', 'MANAGER_HAS_REPORTS');
    }
    const accessChanged = role !== target.role || active !== target.is_active;
    if (!accessChanged && !reassigned && name === target.name) return employee(target);
    if (target.role === 'admin' && target.is_active && (role !== 'admin' || !active)) {
      const [others] = await connection.query("SELECT id FROM users WHERE team_id=? AND role='admin' AND is_active=1 AND id<>?", [actor.team_id, id]);
      if (!others.length) throw badRequest('Keep an active administrator.', 'LAST_ADMIN');
    }
    await connection.execute('UPDATE users SET name=?, role=?, manager_id=?, is_active=?, session_version=session_version+?, updated_at=NOW() WHERE id=?',
      [name, role, managerId, active, Number(accessChanged), id]);
    if (accessChanged) {
      await connection.execute('UPDATE refresh_tokens SET revoked_at=NOW() WHERE user_id=? AND revoked_at IS NULL', [id]);
      await connection.execute('DELETE FROM app_settings WHERE team_id IS current_team() AND setting_key=?', ['password_reset_otp:' + id]);
    }
    const updated = { ...target, name, role, manager_id: managerId, is_active: active };
    const action = active !== target.is_active ? (active ? 'activated' : 'deactivated') : role !== target.role ? 'role changed' : reassigned ? 'reporting person changed' : 'renamed';
    await audit(connection, actor, updated, action, target.role);
    return employee(updated);
  });
}

export async function deleteUser(id, actor) {
  return withTransaction(async connection => {
    await authorize(connection, actor, 'employees.manage');
    const [[target]] = await connection.query('SELECT * FROM users WHERE id=? AND team_id=?', [id, actor.team_id]);
    if (!target) throw notFound('Employee not found', 'USER_NOT_FOUND');
    if (target.id === actor.id) {
      throw badRequest('You cannot delete your own account.', 'SELF_DELETE');
    }
    const [reports] = await connection.query('SELECT id FROM users WHERE manager_id=? LIMIT 1', [id]);
    if (reports.length) {
      throw conflict('Reassign direct reports before deleting this member.', 'MANAGER_HAS_REPORTS');
    }
    if (target.role === 'admin' && target.is_active) {
      const [others] = await connection.query("SELECT id FROM users WHERE team_id=? AND role='admin' AND is_active=1 AND id<>?", [actor.team_id, id]);
      if (!others.length) throw badRequest('Keep an active administrator.', 'LAST_ADMIN');
    }
    const [auditRows] = await connection.query(
      'SELECT id FROM employee_access_events WHERE employee_id=? OR actor_id=? LIMIT 1',
      [id, id]
    );
    if (auditRows.length) {
      throw conflict(
        'This member has security audit history and cannot be permanently deleted. Disable the account instead to preserve compliance records.',
        'USER_HAS_AUDIT_HISTORY'
      );
    }
    await connection.execute('DELETE FROM refresh_tokens WHERE user_id=?', [id]);
    await connection.execute('DELETE FROM oauth_states WHERE user_id=?', [id]);
    await connection.execute(
      `DELETE FROM app_settings WHERE team_id IS current_team() AND setting_key IN (?, ?, ?)`,
      [`user_profile:${id}`, `chat_sync_settings:${id}`, `password_reset_otp:${id}`]
    );
    await connection.execute('DELETE FROM users WHERE id=? AND team_id=?', [id, actor.team_id]);
    return { deleted: true, id: target.id, email: target.email };
  });
}

export async function getTeam(teamId) {
  const team = await queryOne('SELECT id, organization_id, name, created_at FROM org_teams WHERE id=?', [teamId]);
  return team ? { id: team.id, organizationId: team.organization_id, name: team.name, createdAt: team.created_at } : null;
}

export function organizationInsights() {
  return query(`SELECT t.id, t.organization_id AS organizationId, t.name,
    (SELECT COUNT(*) FROM users WHERE team_id=t.id AND is_active=1) AS activeMembers,
    (SELECT COUNT(*) FROM contacts WHERE team_id=t.id) AS contacts,
    (SELECT COUNT(*) FROM leads WHERE team_id=t.id) AS leads,
    (SELECT COUNT(*) FROM leads WHERE team_id=t.id AND status NOT IN ('converted','lost')) AS openLeads,
    (SELECT COUNT(*) FROM leads WHERE team_id=t.id AND (crm_sync_status='synced' OR (crm_record_id IS NOT NULL AND crm_record_id!=''))) AS syncedLeads,
    (SELECT COUNT(*) FROM leads WHERE team_id=t.id AND status='converted') AS converted,
    (SELECT COUNT(*) FROM crm_connections WHERE team_id=t.id AND ((access_token IS NOT NULL AND access_token!='') OR provider='custom')) AS connectedCrms
    FROM org_teams t ORDER BY t.name COLLATE NOCASE`);
}

export async function inspectTeamDetails(teamId, actor) {
  if (actor.role !== 'admin') throw forbidden('Only administrators can inspect other teams.');
  const target = await queryOne(
    `SELECT t.id, t.organization_id AS organizationId, t.name,
      (SELECT COUNT(*) FROM users WHERE team_id=t.id AND is_active=1) AS activeMembers,
      (SELECT COUNT(*) FROM contacts WHERE team_id=t.id) AS contacts,
      (SELECT COUNT(*) FROM leads WHERE team_id=t.id) AS leads,
      (SELECT COUNT(*) FROM leads WHERE team_id=t.id AND status NOT IN ('converted','lost')) AS openLeads,
      (SELECT COUNT(*) FROM leads WHERE team_id=t.id AND (crm_sync_status='synced' OR (crm_record_id IS NOT NULL AND crm_record_id!=''))) AS syncedLeads,
      (SELECT COUNT(*) FROM leads WHERE team_id=t.id AND status='converted') AS converted,
      (SELECT COUNT(*) FROM crm_connections WHERE team_id=t.id AND ((access_token IS NOT NULL AND access_token!='') OR provider='custom')) AS connectedCrms
     FROM org_teams t WHERE t.id=?`,
    [teamId]
  );
  if (!target) throw notFound('Team not found in your organization.', 'TEAM_NOT_FOUND');

  const [members, recentLeads, crms] = await Promise.all([
    query(
      `SELECT id, name, email, role, is_active AS isActive, created_at AS createdAt
       FROM users WHERE team_id=? ORDER BY role ASC, name COLLATE NOCASE`,
      [teamId]
    ),
    query(
      `SELECT id, name, phone, email, company, status, priority,
              crm_provider AS crmProvider, crm_sync_status AS crmSyncStatus,
              created_at AS createdAt, updated_at AS updatedAt
       FROM leads WHERE team_id=? ORDER BY updated_at DESC, id DESC LIMIT 12`,
      [teamId]
    ),
    query(
      `SELECT provider, updated_at AS updatedAt
       FROM crm_connections
       WHERE team_id=? AND ((access_token IS NOT NULL AND access_token!='') OR provider='custom')
       ORDER BY updated_at DESC`,
      [teamId]
    )
  ]);

  const totalLeads = Number(target.leads || 0);
  const converted = Number(target.converted || 0);
  return {
    team: {
      ...target,
      activeMembers: Number(target.activeMembers || 0),
      contacts: Number(target.contacts || 0),
      leads: totalLeads,
      openLeads: Number(target.openLeads || 0),
      syncedLeads: Number(target.syncedLeads || 0),
      converted,
      connectedCrms: Number(target.connectedCrms || 0),
      conversionRate: totalLeads > 0 ? Math.round((converted / totalLeads) * 100) : 0
    },
    members: members.map((m) => ({ ...m, isActive: Boolean(m.isActive) })),
    recentLeads,
    crms
  };
}

async function manageTeam(teamId, name, actor) {
  if (actor.role !== 'admin') throw forbidden();
  return withTransaction(async connection => {
    await authorize(connection, actor, 'employees.manage');
    const [[home]] = await connection.query('SELECT organization_id FROM org_teams WHERE id=?', [actor.team_id]);
    if (!home) throw forbidden();
    if (teamId && !await getTeam(teamId)) throw notFound('Team not found', 'TEAM_NOT_FOUND');
    const [duplicate] = await connection.query(
      'SELECT id FROM org_teams WHERE name=? COLLATE NOCASE AND id<>?', [name, teamId ?? 0]);
    if (duplicate.length) throw conflict('Team name already in use.', 'TEAM_EXISTS');
    if (teamId) {
      await connection.execute('UPDATE teams SET name=?, updated_at=NOW() WHERE id=? AND organization_id=?',
        [name, teamId, home.organization_id]);
    } else {
      const [created] = await connection.execute('INSERT INTO teams(organization_id,name) VALUES (?,?)',
        [home.organization_id, name]);
      teamId = created.insertId;
    }
    return getTeam(teamId);
  });
}

export const createTeam = (name, actor) => manageTeam(null, name, actor);
export const updateTeam = (id, name, actor) => manageTeam(id, name, actor);

export async function switchTeam(targetTeamId, actor) {
  if (actor.role !== 'admin') throw forbidden('Only administrators can switch teams.');
  return withTransaction(async connection => {
    await authorize(connection, actor, 'employees.manage');
    const [[home]] = await connection.query('SELECT organization_id FROM org_teams WHERE id=?', [actor.team_id]);
    if (!home) throw forbidden();
    const [[target]] = await connection.query(
      'SELECT id, organization_id, name, created_at FROM teams WHERE id=? AND organization_id=?',
      [targetTeamId, home.organization_id]
    );
    if (!target) throw notFound('Team not found in your organization.', 'TEAM_NOT_FOUND');
    if (target.id !== actor.team_id) {
      // Carry admin profile extras (avatar, bio, phone, title) to the target team so they persist across switches
      const [profileRows] = await connection.query(
        'SELECT setting_value FROM app_settings WHERE team_id=? AND setting_key=? LIMIT 1',
        [actor.team_id, `user_profile:${actor.id}`]
      );
      if (profileRows.length) {
        await connection.execute(
          `INSERT INTO app_settings (team_id, setting_key, setting_value) VALUES (?, ?, ?)
           ON DUPLICATE KEY UPDATE setting_value = VALUES(setting_value)`,
          [target.id, `user_profile:${actor.id}`, profileRows[0].setting_value]
        );
      }
      await connection.execute('UPDATE users SET team_id=?, updated_at=NOW() WHERE id=?', [target.id, actor.id]);
    }
    return {
      id: target.id,
      organizationId: target.organization_id,
      name: target.name,
      createdAt: target.created_at
    };
  });
}

export async function assertAssignee(userId, actor, current = actor.id) {
  if (userId !== current && !actor.permissions?.includes('sales.assign')) {
    throw forbidden('Only managers and administrators can assign work.', 'ASSIGNMENT_DENIED');
  }
  if (userId == null) return null;
  const user = await queryOne('SELECT id, name, manager_id FROM users WHERE id=? AND team_id=? AND is_active=1', [userId, actor.team_id]);
  if (!user) throw badRequest('Choose an active employee on your team.', 'INVALID_ASSIGNEE');
  if (actor.role === 'manager' && user.id !== actor.id && user.manager_id !== actor.id) throw forbidden('Assign work to yourself or a direct report.');
  return user;
}

async function readTeamInvites(connection, teamId) {
  const [rows] = await connection.query(
    'SELECT setting_value FROM app_settings WHERE team_id = ? AND setting_key = ? LIMIT 1',
    [teamId, INVITES_SETTING_KEY]
  );
  const parsed = rows.length ? parseJson(rows[0].setting_value, []) : [];
  return Array.isArray(parsed) ? parsed : [];
}

async function writeTeamInvites(connection, teamId, invites) {
  await connection.execute(
    `INSERT INTO app_settings (team_id, setting_key, setting_value) VALUES (?, ?, ?)
     ON DUPLICATE KEY UPDATE setting_value = VALUES(setting_value)`,
    [teamId, INVITES_SETTING_KEY, JSON.stringify(invites.slice(0, 100))]
  );
}

export async function createInvite(input, actor) {
  return withTransaction(async connection => {
    await authorize(connection, actor, 'employees.supervise');
    const isAdmin = actor.permissions.includes('employees.manage');
    const role = isAdmin ? (input.role === 'manager' ? 'manager' : 'sales_rep') : 'sales_rep';
    let managerId = null;
    if (role === 'sales_rep') {
      managerId = isAdmin ? (input.managerId ?? null) : actor.id;
      if (managerId != null) await checkManager(connection, managerId, role, actor);
    } else if (role === 'manager' && isAdmin) {
      managerId = input.managerId ?? actor.id;
      if (managerId != null) await checkManager(connection, managerId, role, actor);
    }
    const maxUses = Math.max(0, Math.min(500, Number(input.maxUses ?? 0) || 0));
    const expiresInDays = input.expiresInDays ? Math.max(1, Math.min(365, Number(input.expiresInDays))) : 7;
    const expiresAt = expiresInDays ? new Date(Date.now() + expiresInDays * 24 * 60 * 60 * 1000).toISOString() : null;
    const invite = {
      id: crypto.randomUUID(),
      code: generateInviteCode(),
      role,
      managerId,
      email: input.email ? String(input.email).trim().toLowerCase() : null,
      label: input.label ? String(input.label).trim().slice(0, 80) : null,
      maxUses,
      uses: 0,
      expiresAt,
      createdBy: actor.id,
      createdByName: actor.name,
      createdAt: new Date().toISOString(),
      revokedAt: null
    };
    const invites = await readTeamInvites(connection, actor.team_id);
    invites.unshift(invite);
    await writeTeamInvites(connection, actor.team_id, invites);
    await connection.execute(
      `INSERT INTO app_settings (team_id, setting_key, setting_value) VALUES (?, ?, ?)
       ON DUPLICATE KEY UPDATE setting_value = VALUES(setting_value)`,
      [actor.team_id, `invite_code:${invite.code}`, JSON.stringify(invite)]
    );
    const [[team]] = await connection.query(inviteTeamSql, [actor.team_id]);
    return serializeInvite(invite, team);
  });
}

export async function listInvites(actor) {
  const isAdmin = actor.permissions.includes('employees.manage');
  const row = await queryOne(
    'SELECT setting_value FROM app_settings WHERE team_id = ? AND setting_key = ? LIMIT 1',
    [actor.team_id, INVITES_SETTING_KEY]
  );
  const team = await queryOne(inviteTeamSql, [actor.team_id]);
  const all = row ? parseJson(row.setting_value, []) : [];
  const filtered = (Array.isArray(all) ? all : []).filter(
    item => isAdmin || item.createdBy === actor.id
  );
  return filtered.map(item => serializeInvite(item, team));
}

export async function revokeInvite(inviteId, actor) {
  return withTransaction(async connection => {
    await authorize(connection, actor, 'employees.supervise');
    const isAdmin = actor.permissions.includes('employees.manage');
    const invites = await readTeamInvites(connection, actor.team_id);
    const index = invites.findIndex(item => item.id === inviteId);
    if (index === -1) throw notFound('Invite link not found', 'INVITE_NOT_FOUND');
    if (!isAdmin && invites[index].createdBy !== actor.id) {
      throw forbidden('You can only revoke invite links you created.');
    }
    invites[index] = { ...invites[index], revokedAt: new Date().toISOString() };
    await writeTeamInvites(connection, actor.team_id, invites);
    await connection.execute(
      `INSERT INTO app_settings (team_id, setting_key, setting_value) VALUES (?, ?, ?)
       ON DUPLICATE KEY UPDATE setting_value = VALUES(setting_value)`,
      [actor.team_id, `invite_code:${invites[index].code}`, JSON.stringify(invites[index])]
    );
    const [[team]] = await connection.query(inviteTeamSql, [actor.team_id]);
    return serializeInvite(invites[index], team);
  });
}

export async function lookupInviteByCode(rawCode) {
  const code = normalizeInviteCode(rawCode);
  if (!code || code.length < 6) {
    throw badRequest('Enter a valid invite code.', 'INVALID_INVITE');
  }
  // Direct indexed lookup by invite_code:<CODE> (O(1) instead of scanning all teams)
  let row = await queryOne(
    `SELECT s.team_id, s.setting_value, t.name AS team_name, o.name AS organization_name
     FROM app_settings s
     JOIN teams t ON t.id = s.team_id JOIN organizations o ON o.id = t.organization_id
     WHERE s.setting_key = ? AND s.team_id IS NOT NULL
     LIMIT 1`,
    [`invite_code:${code}`]
  );
  let match = row ? parseJson(row.setting_value, null) : null;

  // Backward-compatible fallback for older invites created before direct indexing
  if (!match) {
    const legacyRows = await query(
      `SELECT s.team_id, s.setting_value, t.name AS team_name, o.name AS organization_name
       FROM app_settings s
       JOIN teams t ON t.id = s.team_id JOIN organizations o ON o.id = t.organization_id
       WHERE s.setting_key = ? AND s.team_id IS NOT NULL`,
      [INVITES_SETTING_KEY]
    );
    for (const candidate of legacyRows) {
      const list = parseJson(candidate.setting_value, []);
      if (!Array.isArray(list)) continue;
      const found = list.find(item => normalizeInviteCode(item.code) === code);
      if (found) {
        row = candidate;
        match = found;
        break;
      }
    }
  }

  if (!match || !row) {
    throw notFound('Invite link not found or invalid.', 'INVITE_NOT_FOUND');
  }
  const expired = isInviteExpired(match);
  const exhausted = match.maxUses > 0 && (match.uses || 0) >= match.maxUses;
  const valid = !match.revokedAt && !expired && !exhausted;
  if (!valid) {
    throw badRequest(
      match.revokedAt ? 'This invite link has been revoked.' : expired ? 'This invite link has expired.' : 'This invite link has reached its usage limit.',
      'INVITE_INVALID'
    );
  }
  return {
    valid: true,
    code: match.code,
    organizationName: row.organization_name,
    teamName: row.team_name,
    role: match.role,
    emailLocked: Boolean(match.email),
    expiresAt: match.expiresAt || null
  };
}

export async function consumeInviteInTransaction(connection, rawCode, email) {
  const code = normalizeInviteCode(rawCode);
  if (!code || code.length < 6) {
    throw badRequest('Enter a valid invite code.', 'INVALID_INVITE');
  }
  // Direct locked lookup first
  const [directRows] = await connection.query(
    `SELECT s.team_id, s.setting_value, t.name AS team_name, o.name AS organization_name
     FROM app_settings s
     JOIN teams t ON t.id = s.team_id JOIN organizations o ON o.id = t.organization_id
     WHERE s.setting_key = ? AND s.team_id IS NOT NULL
     LIMIT 1 FOR UPDATE`,
    [`invite_code:${code}`]
  );

  let row = directRows[0] || null;
  let invite = row ? parseJson(row.setting_value, null) : null;

  if (!invite) {
    const [legacyRows] = await connection.query(
      `SELECT s.team_id, s.setting_value, t.name AS team_name, o.name AS organization_name
       FROM app_settings s
       JOIN teams t ON t.id = s.team_id JOIN organizations o ON o.id = t.organization_id
       WHERE s.setting_key = ? AND s.team_id IS NOT NULL FOR UPDATE`,
      [INVITES_SETTING_KEY]
    );
    for (const candidate of legacyRows) {
      const list = parseJson(candidate.setting_value, []);
      if (!Array.isArray(list)) continue;
      const found = list.find(item => normalizeInviteCode(item.code) === code);
      if (found) {
        row = candidate;
        invite = found;
        break;
      }
    }
  }

  if (!invite || !row) {
    throw notFound('Invite link not found or invalid.', 'INVITE_NOT_FOUND');
  }
  if (invite.revokedAt) throw badRequest('This invite link has been revoked.', 'INVITE_REVOKED');
  if (isInviteExpired(invite)) throw badRequest('This invite link has expired.', 'INVITE_EXPIRED');
  if (invite.maxUses > 0 && (invite.uses || 0) >= invite.maxUses) {
    throw badRequest('This invite link has reached its usage limit.', 'INVITE_EXHAUSTED');
  }
  if (invite.email && invite.email.toLowerCase() !== String(email || '').trim().toLowerCase()) {
    throw forbidden('This invite link is restricted to a different email address.', 'INVITE_EMAIL_MISMATCH');
  }

  const updated = { ...invite, uses: (invite.uses || 0) + 1 };
  await connection.execute(
    `INSERT INTO app_settings (team_id, setting_key, setting_value) VALUES (?, ?, ?)
     ON DUPLICATE KEY UPDATE setting_value = VALUES(setting_value)`,
    [row.team_id, `invite_code:${code}`, JSON.stringify(updated)]
  );
  const invites = await readTeamInvites(connection, row.team_id);
  const idx = invites.findIndex(item => normalizeInviteCode(item.code) === code);
  if (idx !== -1) {
    invites[idx] = updated;
    await writeTeamInvites(connection, row.team_id, invites);
  }
  return {
    teamId: row.team_id,
    organizationName: row.organization_name,
    teamName: row.team_name,
    role: updated.role || 'sales_rep',
    managerId: updated.managerId ?? null
  };
}
