import { query, queryOne } from '../db/pool.js';
import { resolveDateRange } from '../utils/dates.js';
import { forbidden } from '../utils/errors.js';
import { getRepAccessSettings } from './settings.service.js';

// The employee being reported on is always joined as u. Never trust an ID from the UI for scope.
export function employeeScope(actor) {
  if (actor.permissions?.includes('employees.manage')) return { sql: 'u.team_id=?', params: [actor.team_id] };
  if (actor.permissions?.includes('employees.supervise')) {
    return { sql: 'u.team_id=? AND (u.id=? OR u.manager_id=?)', params: [actor.team_id, actor.id, actor.id] };
  }
  return { sql: 'u.id=?', params: [actor.id] };
}

const filters = {
  all: '1=1',
  crm: "a.type GLOB 'crm_*'",
  lead: "(a.type GLOB 'lead_*' OR a.type GLOB 'contact_*')",
  note: "(a.type LIKE '%note%' OR a.type GLOB 'follow_up*')"
};

export async function employeeReport(actor, {range, employeeId, managerId, unassigned: onlyUnassigned, status = 'all', filter, page = 1, view = 'activity', basis = 'owner'}) {
  const analytics = view === 'analytics' || view === 'leads';
  if (analytics && !actor.permissions.includes('employees.supervise')) {
    const repAccess = await getRepAccessSettings();
    if (!repAccess.allowRepOwnAnalytics) {
      throw forbidden('Only supervisors can view lead analytics.');
    }
  }
  if (view === 'access' && !actor.permissions.includes('employees.supervise')) {
    throw forbidden('Only supervisors can view account history.');
  }
  const scope = employeeScope(actor);
  const { from, to } = resolveDateRange(range);
  const dates = from ? [from, to] : [];
  const period = alias => from ? ' AND datetime(' + alias + '.created_at) >= datetime(?) AND datetime(' + alias + '.created_at) < datetime(?)' : '';
  if (analytics) {
    const employees = await query(`
      SELECT u.id, u.name, u.role, u.manager_id AS managerId, u.is_active AS active
      FROM users u WHERE ${scope.sql} ORDER BY u.name COLLATE NOCASE, u.id`, scope.params);
    if (employeeId && !employees.some(e => e.id === employeeId)) throw forbidden('Outside your reporting group.');
    const creator = basis === 'creator';
    const person = creator ? 'l.created_by' : 'l.assigned_user_id';
    // Attribute missing owners to a separate bucket only when the other
    // relationship establishes workspace membership for an administrator.
    const membership = actor.permissions.includes('employees.manage')
      ? `COALESCE(${person}, ${creator ? 'l.assigned_user_id' : 'l.created_by'})` : person;
    const params = [...scope.params, ...dates, ...(employeeId ? [employeeId] : [])];
    let source = `FROM team_leads l JOIN users u ON u.id=${membership}
      WHERE ${scope.sql} ${period('l')} ${employeeId ? 'AND ' + person + '=?' : ''}`;
    if (view === 'leads') {
      if (managerId) {
        if (!employees.some(e => e.id === managerId)) throw forbidden('Outside your reporting group.');
        source += ` AND ${person} IS NOT NULL AND u.manager_id=?`;
        params.push(managerId);
      }
      if (onlyUnassigned) source += ` AND ${person} IS NULL`;
      if (status === 'open') source += " AND l.status NOT IN ('converted','lost')";
      else if (status !== 'all') {
        source += ' AND l.status=?';
        params.push(status);
      }
      const pageSize = 10;
      const { total } = await queryOne(`SELECT COUNT(*) AS total ${source}`, params);
      const pages = Math.max(1, Math.ceil(total / pageSize));
      const current = Math.min(page, pages);
      const leads = await query(`
        SELECT l.id, l.name, l.phone, l.email, l.status, ${person} AS userId,
          strftime('%Y-%m-%dT%H:%M:%SZ',l.created_at) AS createdAt
        ${source} ORDER BY datetime(l.created_at) DESC, l.id DESC LIMIT ? OFFSET ?`,
        [...params, pageSize, (current - 1) * pageSize]);
      return { leads, total, page: current, pages, pageSize };
    }
    const rows = await query(`
      SELECT ${person} AS userId, l.status, COUNT(*) AS count
      ${source} GROUP BY ${person}, l.status`, params);
    return { employees: employeeId ? employees.filter(e => e.id === employeeId) : employees, rows };
  }
  const employees = await query(`
    SELECT u.id, u.name, u.role, u.is_active AS active, u.manager_id AS managerId,
      (SELECT COUNT(*) FROM team_leads l WHERE l.created_by=u.id ${period('l')}) AS created,
      (SELECT COUNT(*) FROM team_leads l WHERE l.assigned_user_id=u.id ${period('l')}) AS assigned,
      (SELECT COUNT(*) FROM team_leads l WHERE l.assigned_user_id=u.id AND l.status='converted' ${period('l')}) AS converted,
      (SELECT COUNT(*) FROM team_activities a WHERE a.user_id=u.id ${period('a')}) AS events
    FROM users u WHERE ${scope.sql} ORDER BY created DESC, u.name COLLATE NOCASE, u.id`,
    [...dates, ...dates, ...dates, ...dates, ...scope.params]);
  if (employeeId && !employees.some(e => e.id === employeeId)) throw forbidden('This employee is outside your reporting group.');
  const unassigned = actor.permissions.includes('employees.manage') ? await queryOne(`
    SELECT COUNT(*) AS count FROM team_leads l LEFT JOIN users u ON u.id=l.created_by
    WHERE (u.team_id=? OR l.created_by IS NULL) AND l.assigned_user_id IS NULL ${period('l')}`,
    [actor.team_id, ...dates]) : null;
  const pageSize = 10;
  const summary = { employees, unassigned: unassigned?.count ?? null, pageSize };
  if (view === 'summary') return { ...summary, activities: [], total: 0, page: 1, pages: 1 };

  // Access history is scoped to the employee whose account changed, not the administrator performing the change.
  const access = view === 'access';
  const source = access
    ? 'employee_access_events a JOIN users u ON u.id=a.employee_id AND u.team_id=a.team_id JOIN users author ON author.id=a.actor_id'
    : 'team_activities a JOIN users u ON u.id=a.user_id LEFT JOIN team_leads l ON l.id=a.lead_id';
  const columns = access
    ? 'author.name AS actor,u.name AS employee,a.action,a.previous_role AS previousRole,a.current_role AS currentRole,a.active'
    : 'a.user_id AS userId,u.name AS userName,a.lead_id AS leadId,l.name AS leadName,l.crm_provider AS crmProvider,a.metadata,a.type,a.description';
  const where = `${scope.sql} AND ${access ? '1=1' : filters[filter]} ${period('a')} ${employeeId ? 'AND u.id=?' : ''}`;
  const params = [...scope.params, ...dates, ...(employeeId ? [employeeId] : [])];
  const { total } = await queryOne(`SELECT COUNT(*) AS total FROM ${source} WHERE ${where}`, params);
  const pages = Math.max(1, Math.ceil(total/pageSize));
  const current = Math.min(page, pages);
  const rawActivities = await query(`
    SELECT a.id,${columns},strftime('%Y-%m-%dT%H:%M:%SZ',a.created_at) AS createdAt
    FROM ${source}
    WHERE ${where} ORDER BY datetime(a.created_at) DESC, a.id DESC LIMIT ? OFFSET ?`,
    [...params, pageSize, (current-1)*pageSize]);
  const activities = access
    ? rawActivities
    : rawActivities.map(({ metadata, crmProvider, ...rest }) => {
        let metaProvider = null;
        if (metadata) {
          try {
            const parsed = typeof metadata === 'string' ? JSON.parse(metadata) : metadata;
            metaProvider = parsed?.provider || parsed?.ticket?.crm || null;
          } catch {
            metaProvider = null;
          }
        }
        return { ...rest, crm: metaProvider || crmProvider || null };
      });
  return { ...summary, activities, total, page: current, pages };
}
