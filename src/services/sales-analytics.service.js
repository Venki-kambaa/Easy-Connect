import { query, queryOne } from '../db/pool.js';
import { badRequest, forbidden } from '../utils/errors.js';
import { resolveDateRange } from '../utils/dates.js';
import { isPlaceholderContactName } from './lead.service.js';
import { getActiveAiProvider, getAiProviderConfig, getRepAccessSettings } from './settings.service.js';
import { generateStructuredJson } from './ai/providers.js';

const HIGH_INTENT_KEYWORDS = ['high', 'buy', 'purchase', 'ready', 'urgent', 'quote', 'pricing', 'order', 'hot', 'booking', 'interested'];
const NEGATIVE_INTENT_RE = /\b(not interested|no interest|low intent|low buying|not ready|unlikely|won't buy|wont buy|do not buy|cancel|just browsing|spam|wrong number|unsubscribed)\b/i;

function pct(num, den) {
  if (!den || den <= 0) return null;
  return Number(((num / den) * 100).toFixed(1));
}

function isHighIntent(lead) {
  const score = lead.score === null || lead.score === undefined ? null : Number(lead.score);
  if (score !== null && !Number.isNaN(score) && score >= 70) return true;
  const intentText = String(lead.intent || '').trim().toLowerCase();
  if (!intentText) return false;
  if (NEGATIVE_INTENT_RE.test(intentText)) return false;
  return HIGH_INTENT_KEYWORDS.some((kw) => new RegExp(`\\b${kw}\\b`, 'i').test(intentText));
}

function getMissingFields(lead) {
  const missing = [];
  if (isPlaceholderContactName(lead.name, lead.phone)) missing.push('name');
  if (!lead.phone || !String(lead.phone).trim()) missing.push('phone');
  if (!lead.email || !String(lead.email).trim()) missing.push('email');
  if (!lead.company || !String(lead.company).trim()) missing.push('company');
  return missing;
}

function csvCell(value) {
  if (value === null || value === undefined) return '';
  const str = String(value);
  const safe = /^[=+\-@\t\r]/.test(str) ? `'${str}` : str;
  return `"${safe.replace(/"/g, '""')}"`;
}

function sanitizeSpreadsheetFormula(value) {
  const str = String(value ?? '');
  return /^[=+\-@\t\r]/.test(str) ? `'${str}` : str;
}

function xmlEscape(value) {
  if (value === null || value === undefined) return '';
  return sanitizeSpreadsheetFormula(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function parseStrictIsoDate(raw) {
  if (!raw) return null;
  const match = String(raw).match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) throw badRequest(`Invalid date format: ${raw}. Use YYYY-MM-DD.`);
  const [, y, m, d] = match;
  const date = new Date(Date.UTC(Number(y), Number(m) - 1, Number(d)));
  if (
    date.getUTCFullYear() !== Number(y) ||
    date.getUTCMonth() !== Number(m) - 1 ||
    date.getUTCDate() !== Number(d)
  ) {
    throw badRequest(`Invalid calendar date: ${raw}.`);
  }
  return date;
}

function buildDateWindow(filters = {}) {
  if (filters.range === 'custom' && (filters.from || filters.to)) {
    const fromDate = parseStrictIsoDate(filters.from);
    const toDate = parseStrictIsoDate(filters.to);
    if (fromDate && toDate && fromDate.getTime() > toDate.getTime()) {
      throw badRequest('Start date must be on or before end date.', 'INVALID_DATE_RANGE');
    }
    return {
      from: fromDate ? fromDate.toISOString() : null,
      to: toDate ? new Date(toDate.getTime() + 86400000).toISOString() : null,
      range: 'custom'
    };
  }
  const resolved = resolveDateRange(filters.range || 'all');
  return { from: resolved.from, to: resolved.to, range: filters.range || 'all' };
}

async function assertAnalyticsAccess(actor) {
  if (actor.permissions?.includes('employees.supervise')) return;
  const repAccess = await getRepAccessSettings();
  if (!repAccess.allowRepOwnAnalytics) {
    throw forbidden('Only supervisors can view sales analytics and reports.');
  }
}

async function resolveScope(actor, filters = {}) {
  await assertAnalyticsAccess(actor);
  const isAdmin = Boolean(actor.permissions?.includes('employees.manage'));
  const isSupervisor = Boolean(actor.permissions?.includes('employees.supervise'));

  let orgTeams = [];
  let organization = null;
  if (actor.organization_id) {
    organization = await queryOne('SELECT id, name FROM organizations WHERE id = ? LIMIT 1', [actor.organization_id]);
    orgTeams = isAdmin
      ? await query('SELECT id, name FROM teams WHERE organization_id = ? ORDER BY name COLLATE NOCASE, id', [actor.organization_id])
      : await query('SELECT id, name FROM teams WHERE id = ? LIMIT 1', [actor.team_id]);
  } else {
    orgTeams = await query('SELECT id, name FROM teams WHERE id = ? LIMIT 1', [actor.team_id]);
  }

  let targetTeamId = actor.team_id;
  let allOrgTeams = false;
  if (filters.teamId === 'all' && isAdmin && actor.organization_id) {
    allOrgTeams = true;
    targetTeamId = null;
  } else if (filters.teamId && filters.teamId !== 'all') {
    const requested = Number(filters.teamId);
    const allowedTeam = orgTeams.find((t) => t.id === requested);
    if (!allowedTeam) throw forbidden('Requested team is outside your organization scope.');
    targetTeamId = allowedTeam.id;
  }

  const allowedTeamIds = allOrgTeams ? orgTeams.map((t) => t.id) : [targetTeamId];
  const teamPlaceholders = allowedTeamIds.map(() => '?').join(', ');

  let userWhere = `u.team_id IN (${teamPlaceholders})`;
  const userParams = [...allowedTeamIds];
  if (!isAdmin && isSupervisor) {
    userWhere += ' AND (u.id = ? OR u.manager_id = ?)';
    userParams.push(actor.id, actor.id);
  } else if (!isAdmin && !isSupervisor) {
    userWhere += ' AND u.id = ?';
    userParams.push(actor.id);
  }

  const users = await query(
    `SELECT u.id, u.name, u.email, u.role, u.team_id AS teamId, t.name AS teamName,
            u.manager_id AS managerId, u.is_active AS active
     FROM users u
     LEFT JOIN teams t ON t.id = u.team_id
     WHERE ${userWhere}
     ORDER BY u.name COLLATE NOCASE, u.id`,
    userParams
  );

  if (filters.employeeId) {
    const empId = Number(filters.employeeId);
    if (!users.some((u) => u.id === empId)) {
      throw forbidden('Requested team member is outside your reporting group.');
    }
  }
  if (filters.managerId) {
    const mgrId = Number(filters.managerId);
    if (!users.some((u) => u.id === mgrId)) {
      throw forbidden('Requested manager is outside your reporting group.');
    }
  }

  return {
    isAdmin,
    isSupervisor,
    organization,
    teams: orgTeams,
    allowedTeamIds,
    allOrgTeams,
    users
  };
}

function buildLeadMatchFilter(filters, basis, scope) {
  const conditions = [];
  const params = [];
  const teamPlaceholders = scope.allowedTeamIds.map(() => '?').join(', ');
  conditions.push(`l.team_id IN (${teamPlaceholders})`);
  params.push(...scope.allowedTeamIds);

  const personCol = basis === 'creator' ? 'l.created_by' : 'l.assigned_user_id';

  if (!scope.isAdmin) {
    const allowedIds = scope.users.map((u) => u.id);
    if (!allowedIds.length) {
      conditions.push('1 = 0');
    } else {
      const ph = allowedIds.map(() => '?').join(', ');
      conditions.push(`(${personCol} IN (${ph}) OR (l.assigned_user_id IN (${ph}) OR l.created_by IN (${ph})))`);
      params.push(...allowedIds, ...allowedIds, ...allowedIds);
    }
  }

  if (filters.employeeId) {
    conditions.push(`${personCol} = ?`);
    params.push(Number(filters.employeeId));
  } else if (filters.managerId) {
    const reportIds = scope.users
      .filter((u) => u.managerId === Number(filters.managerId))
      .map((u) => u.id);
    if (!reportIds.length) {
      conditions.push('1 = 0');
    } else {
      conditions.push(`${personCol} IN (${reportIds.map(() => '?').join(', ')})`);
      params.push(...reportIds);
    }
  }

  if (filters.crmProvider && filters.crmProvider !== 'all') {
    conditions.push('LOWER(COALESCE(l.crm_provider, \'\')) = ?');
    params.push(String(filters.crmProvider).toLowerCase());
  }

  if (filters.status && filters.status !== 'all') {
    if (filters.status === 'open') {
      conditions.push("l.status NOT IN ('converted', 'lost')");
    } else {
      conditions.push('l.status = ?');
      params.push(filters.status);
    }
  }

  if (filters.priority && filters.priority !== 'all') {
    conditions.push('l.priority = ?');
    params.push(filters.priority);
  }

  if (filters.conversionStatus && filters.conversionStatus !== 'all') {
    if (filters.conversionStatus === 'converted') {
      conditions.push("l.status = 'converted'");
    } else if (filters.conversionStatus === 'lost') {
      conditions.push("l.status = 'lost'");
    } else if (filters.conversionStatus === 'open') {
      conditions.push("l.status NOT IN ('converted', 'lost')");
    }
  }

  return { whereSql: conditions.join(' AND '), params, personCol };
}

function inWindow(dateStr, window) {
  if (!window.from && !window.to) return true;
  if (!dateStr) return false;
  const ts = Date.parse(String(dateStr).includes('T') ? dateStr : `${String(dateStr).replace(' ', 'T')}Z`);
  if (Number.isNaN(ts)) return false;
  if (window.from && ts < Date.parse(window.from)) return false;
  if (window.to && ts >= Date.parse(window.to)) return false;
  return true;
}

function toDayKey(dateStr) {
  if (!dateStr) return null;
  const d = new Date(String(dateStr).includes('T') ? dateStr : `${String(dateStr).replace(' ', 'T')}Z`);
  if (Number.isNaN(d.getTime())) return null;
  return d.toISOString().slice(0, 10);
}

async function fetchDataset(actor, filters = {}) {
  const scope = await resolveScope(actor, filters);
  const basis = filters.basis === 'creator' ? 'creator' : 'owner';
  const window = buildDateWindow(filters);
  const { whereSql, params, personCol } = buildLeadMatchFilter(filters, basis, scope);

  const allMatchingLeads = await query(
    `SELECT l.id, l.team_id AS teamId, l.contact_id AS contactId, l.name, l.phone, l.email,
            l.company, l.product_service AS productService, l.category, l.budget, l.deal_value AS dealValue,
            l.status, l.priority, l.score, l.intent, l.source, l.lead_type AS leadType,
            l.next_action AS nextAction, l.assigned_user_id AS assignedUserId, l.created_by AS createdBy,
            l.crm_provider AS crmProvider, l.crm_sync_status AS crmSyncStatus,
            l.crm_sync_error AS crmSyncError, l.crm_record_id AS crmRecordId,
            l.created_at AS createdAt, l.updated_at AS updatedAt,
            au.name AS assignedUserName, cu.name AS createdByName, t.name AS teamName,
            (SELECT COUNT(*) FROM leads prior
             WHERE prior.team_id = l.team_id
               AND prior.id < l.id
               AND ((l.contact_id IS NOT NULL AND prior.contact_id = l.contact_id)
                    OR (l.phone_normalized IS NOT NULL AND l.phone_normalized != '' AND prior.phone_normalized = l.phone_normalized))
            ) AS priorLeadCount
     FROM leads l
     LEFT JOIN users au ON au.id = l.assigned_user_id
     LEFT JOIN users cu ON cu.id = l.created_by
     LEFT JOIN teams t ON t.id = l.team_id
     WHERE ${whereSql}
     ORDER BY datetime(l.created_at) DESC, l.id DESC`,
    params
  );

  // Deduplicate strictly by lead.id
  const seenLeadIds = new Set();
  const uniqueLeads = [];
  for (const lead of allMatchingLeads) {
    if (seenLeadIds.has(lead.id)) continue;
    seenLeadIds.add(lead.id);
    uniqueLeads.push(lead);
  }

  // Leads created inside date window vs updated inside window
  const leadsCreated = uniqueLeads.filter((l) => inWindow(l.createdAt, window));
  const leadsUpdatedOnly = uniqueLeads.filter(
    (l) => !inWindow(l.createdAt, window) && inWindow(l.updatedAt, window)
  );
  const activeLeadIds = leadsCreated.map((l) => l.id);

  // Follow-ups, extractions, and conversations scoped to allowed teams/users
  const teamPh = scope.allowedTeamIds.map(() => '?').join(', ');
  const userIds = scope.users.map((u) => u.id);
  const userPh = userIds.length ? userIds.map(() => '?').join(', ') : 'NULL';

  const [followUps, extractions, conversations, crmActivities] = await Promise.all([
    uniqueLeads.length
      ? query(
          `SELECT f.id, f.lead_id AS leadId, f.user_id AS userId, f.title, f.status, f.due_at AS dueAt,
                  f.completed_at AS completedAt, f.created_at AS createdAt
           FROM follow_ups f
           JOIN leads l ON l.id = f.lead_id
           WHERE l.team_id IN (${teamPh})`,
          scope.allowedTeamIds
        )
      : Promise.resolve([]),
    userIds.length
      ? query(
          `SELECT e.id, e.lead_id AS leadId, e.created_by AS createdBy, e.model, e.status, e.created_at AS createdAt
           FROM extractions e
           WHERE e.created_by IN (${userPh})`,
          userIds
        )
      : Promise.resolve([]),
    userIds.length
      ? query(
          `SELECT c.id, c.lead_id AS leadId, c.contact_id AS contactId, c.captured_by AS capturedBy,
                  c.summary, c.sentiment, c.purchase_readiness AS purchaseReadiness, c.captured_at AS capturedAt
           FROM conversations c
           WHERE c.captured_by IN (${userPh})`,
          userIds
        )
      : Promise.resolve([]),
    userIds.length
      ? query(
          `SELECT a.id, a.lead_id AS leadId, a.user_id AS userId, a.type, a.description, a.created_at AS createdAt
           FROM activities a
           WHERE a.user_id IN (${userPh}) AND a.type IN ('crm_created', 'crm_updated', 'crm_sync_failed', 'crm_duplicate_skipped')`,
          userIds
        )
      : Promise.resolve([])
  ]);

  // Include follow-ups across ALL permission-scoped matching leads so pending tasks
  // on older leads are never silently dropped when filtering by "Today" / "7d".
  const scopedLeadIdSet = new Set(uniqueLeads.map((l) => l.id));
  const followUpsInScope = followUps.filter((f) => scopedLeadIdSet.has(f.leadId));
  const extractionsInWindow = extractions.filter(
    (e) => inWindow(e.createdAt, window) && (!filters.employeeId || e.createdBy === Number(filters.employeeId))
  );
  const conversationsInWindow = conversations.filter(
    (c) => inWindow(c.capturedAt, window) && (!filters.employeeId || c.capturedBy === Number(filters.employeeId))
  );
  const crmActivitiesInWindow = crmActivities.filter(
    (a) => inWindow(a.createdAt, window) && (!filters.employeeId || a.userId === Number(filters.employeeId))
  );

  return {
    scope,
    basis,
    window,
    personCol,
    leadsCreated,
    leadsUpdatedOnly,
    followUpsInScope,
    extractionsInWindow,
    conversationsInWindow,
    crmActivitiesInWindow
  };
}

function classifyLeads(leads, followUpsByLead) {
  let newCustomers = 0;
  let existingCustomers = 0;
  let crmSynced = 0;
  let crmPending = 0;
  let crmFailed = 0;
  let incomplete = 0;
  let highIntent = 0;
  let highPriority = 0;
  let converted = 0;
  let lost = 0;
  let open = 0;
  let withPendingFollowUp = 0;
  let missingEmail = 0;
  let missingCompany = 0;
  let missingPhone = 0;
  let missingName = 0;
  let dealValueKnownCount = 0;
  let totalDealValue = 0;

  for (const lead of leads) {
    if (Number(lead.priorLeadCount || 0) > 0) existingCustomers += 1;
    else newCustomers += 1;

    if (lead.crmSyncStatus === 'synced' && lead.crmRecordId) crmSynced += 1;
    else if (lead.crmSyncStatus === 'failed') crmFailed += 1;
    else crmPending += 1;

    const missing = getMissingFields(lead);
    if (missing.length > 0) {
      incomplete += 1;
      if (missing.includes('name')) missingName += 1;
      if (missing.includes('phone')) missingPhone += 1;
      if (missing.includes('email')) missingEmail += 1;
      if (missing.includes('company')) missingCompany += 1;
    }

    if (isHighIntent(lead)) highIntent += 1;
    if (lead.priority === 'high' || lead.priority === 'urgent') highPriority += 1;

    if (lead.status === 'converted') converted += 1;
    else if (lead.status === 'lost') lost += 1;
    else open += 1;

    const fups = followUpsByLead.get(lead.id) || [];
    if (fups.some((f) => f.status === 'pending')) withPendingFollowUp += 1;

    if (lead.dealValue !== null && lead.dealValue !== undefined && !Number.isNaN(Number(lead.dealValue))) {
      dealValueKnownCount += 1;
      totalDealValue += Number(lead.dealValue);
    }
  }

  return {
    totalLeads: leads.length,
    newCustomers,
    existingCustomers,
    crmSynced,
    crmPending,
    crmFailed,
    incomplete,
    highIntent,
    highPriority,
    converted,
    lost,
    open,
    withPendingFollowUp,
    conversionRate: pct(converted, leads.length),
    crmSyncRate: pct(crmSynced, leads.length),
    incompleteRate: pct(incomplete, leads.length),
    highIntentRate: pct(highIntent, leads.length),
    totalDealValue: dealValueKnownCount > 0 ? Number(totalDealValue.toFixed(2)) : null,
    dealValueKnownCount,
    missingBreakdown: {
      name: missingName,
      phone: missingPhone,
      email: missingEmail,
      company: missingCompany
    }
  };
}

export async function generateSalesAnalyticsReport(actor, filters = {}) {
  const data = await fetchDataset(actor, filters);
  const {
    scope,
    basis,
    window,
    leadsCreated,
    leadsUpdatedOnly,
    followUpsInScope,
    extractionsInWindow,
    conversationsInWindow,
    crmActivitiesInWindow
  } = data;

  const followUpsByLead = new Map();
  let pendingFollowUpsTotal = 0;
  let completedFollowUpsTotal = 0;
  for (const f of followUpsInScope) {
    const arr = followUpsByLead.get(f.leadId) || [];
    arr.push(f);
    followUpsByLead.set(f.leadId, arr);
    if (f.status === 'pending') pendingFollowUpsTotal += 1;
    if (f.status === 'completed') completedFollowUpsTotal += 1;
  }

  const kpis = {
    ...classifyLeads(leadsCreated, followUpsByLead),
    leadsUpdated: leadsUpdatedOnly.length,
    conversationsAnalyzed: extractionsInWindow.length,
    conversationsCaptured: conversationsInWindow.length,
    pendingFollowUps: pendingFollowUpsTotal,
    completedFollowUps: completedFollowUpsTotal,
    followUpCompletionRate: pct(completedFollowUpsTotal, completedFollowUpsTotal + pendingFollowUpsTotal),
    crmSyncEvents: crmActivitiesInWindow.length,
    crmSyncFailuresInWindow: crmActivitiesInWindow.filter((a) => a.type === 'crm_sync_failed').length
  };

  // Daily trend
  const dailyMap = new Map();
  for (const lead of leadsCreated) {
    const day = toDayKey(lead.createdAt);
    if (!day) continue;
    const entry = dailyMap.get(day) || { date: day, created: 0, converted: 0, synced: 0, failed: 0 };
    entry.created += 1;
    if (lead.status === 'converted') entry.converted += 1;
    if (lead.crmSyncStatus === 'synced' && lead.crmRecordId) entry.synced += 1;
    if (lead.crmSyncStatus === 'failed') entry.failed += 1;
    dailyMap.set(day, entry);
  }
  const dailyTrend = [...dailyMap.values()].sort((a, b) => a.date.localeCompare(b.date));

  // Product / service demand
  const productMap = new Map();
  for (const lead of leadsCreated) {
    const raw = String(lead.productService || lead.category || '').trim();
    if (!raw) continue;
    const key = raw.toLowerCase();
    const entry = productMap.get(key) || { name: raw, count: 0, converted: 0, highIntent: 0 };
    entry.count += 1;
    if (lead.status === 'converted') entry.converted += 1;
    if (isHighIntent(lead)) entry.highIntent += 1;
    productMap.set(key, entry);
  }
  const productDemand = [...productMap.values()]
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name))
    .slice(0, 12);
  const unspecifiedProductCount = leadsCreated.filter((l) => !String(l.productService || l.category || '').trim()).length;

  // CRM provider breakdown
  const providerMap = new Map();
  for (const lead of leadsCreated) {
    const key = lead.crmProvider ? String(lead.crmProvider).toLowerCase() : 'unassigned';
    const entry = providerMap.get(key) || { provider: key, total: 0, synced: 0, failed: 0, pending: 0 };
    entry.total += 1;
    if (lead.crmSyncStatus === 'synced' && lead.crmRecordId) entry.synced += 1;
    else if (lead.crmSyncStatus === 'failed') entry.failed += 1;
    else entry.pending += 1;
    providerMap.set(key, entry);
  }
  const crmBreakdown = [...providerMap.values()].sort((a, b) => b.total - a.total);

  // Team member comparison
  const memberRows = scope.users.map((u) => {
    const memberLeads = leadsCreated.filter((l) => (basis === 'creator' ? l.createdBy : l.assignedUserId) === u.id);
    const stats = classifyLeads(memberLeads, followUpsByLead);
    const memberFollowUps = followUpsInScope.filter((f) => f.userId === u.id);
    const pendingFu = memberFollowUps.filter((f) => f.status === 'pending').length;
    const completedFu = memberFollowUps.filter((f) => f.status === 'completed').length;
    const analyzed = extractionsInWindow.filter((e) => e.createdBy === u.id).length;
    const crmSyncedEvents = crmActivitiesInWindow.filter(
      (a) => a.userId === u.id && (a.type === 'crm_created' || a.type === 'crm_updated')
    ).length;
    const crmFailedEvents = crmActivitiesInWindow.filter(
      (a) => a.userId === u.id && a.type === 'crm_sync_failed'
    ).length;

    return {
      id: u.id,
      name: u.name,
      role: u.role,
      teamId: u.teamId,
      teamName: u.teamName || null,
      managerId: u.managerId,
      active: Boolean(u.active),
      leadsCount: stats.totalLeads,
      openLeads: stats.open,
      convertedLeads: stats.converted,
      lostLeads: stats.lost,
      conversionRate: stats.conversionRate,
      highIntentLeads: stats.highIntent,
      highPriorityLeads: stats.highPriority,
      crmSynced: stats.crmSynced,
      crmPending: stats.crmPending,
      crmFailed: stats.crmFailed,
      crmSyncRate: stats.crmSyncRate,
      incompleteLeads: stats.incomplete,
      conversationsAnalyzed: analyzed,
      crmSyncedEvents,
      crmFailedEvents,
      pendingFollowUps: pendingFu,
      completedFollowUps: completedFu,
      followUpCompletionRate: pct(completedFu, completedFu + pendingFu),
      pendingEnquiries: stats.open
    };
  }).sort((a, b) => b.leadsCount - a.leadsCount || a.name.localeCompare(b.name));

  // Unassigned bucket (admin only)
  let unassignedCount = null;
  if (scope.isAdmin && !filters.employeeId) {
    unassignedCount = leadsCreated.filter((l) => (basis === 'creator' ? l.createdBy : l.assignedUserId) == null).length;
  }

  // Team comparison (when admin views all org teams)
  const teamSummary = scope.teams.map((t) => {
    const tLeads = leadsCreated.filter((l) => l.teamId === t.id);
    const tStats = classifyLeads(tLeads, followUpsByLead);
    return {
      id: t.id,
      name: t.name,
      totalLeads: tStats.totalLeads,
      converted: tStats.converted,
      lost: tStats.lost,
      open: tStats.open,
      crmSynced: tStats.crmSynced,
      crmFailed: tStats.crmFailed,
      conversionRate: tStats.conversionRate,
      crmSyncRate: tStats.crmSyncRate
    };
  });

  // High-potential opportunities list
  const highPotentialOpportunities = leadsCreated
    .filter((l) => l.status !== 'converted' && l.status !== 'lost' && (isHighIntent(l) || l.priority === 'high' || l.priority === 'urgent'))
    .slice(0, 12)
    .map((l) => ({
      id: l.id,
      name: l.name,
      phone: l.phone,
      company: l.company,
      productService: l.productService || null,
      status: l.status,
      priority: l.priority,
      intent: l.intent || null,
      score: l.score ?? null,
      crmSyncStatus: l.crmSyncStatus || 'not_synced',
      assignedUserName: l.assignedUserName || null,
      createdAt: l.createdAt
    }));

  // Available CRM providers for filter dropdown
  const availableProviders = [...new Set(crmBreakdown.map((c) => c.provider).filter((p) => p && p !== 'unassigned'))];

  return {
    generatedAt: new Date().toISOString(),
    filters: {
      range: window.range,
      from: window.from,
      to: window.to,
      basis,
      teamId: scope.allOrgTeams ? 'all' : scope.allowedTeamIds[0] ?? null,
      employeeId: filters.employeeId ? Number(filters.employeeId) : null,
      crmProvider: filters.crmProvider || 'all',
      status: filters.status || 'all',
      priority: filters.priority || 'all',
      conversionStatus: filters.conversionStatus || 'all'
    },
    organization: scope.organization,
    teams: scope.teams,
    members: memberRows,
    teamSummary,
    unassignedCount,
    kpis,
    dailyTrend,
    productDemand,
    unspecifiedProductCount,
    crmBreakdown,
    highPotentialOpportunities,
    availableProviders,
    meta: {
      deduplicatedBy: 'leads.id',
      missingDataNote: 'Rates are null when the denominator is 0. Missing product/company/email fields are counted explicitly rather than estimated.'
    }
  };
}

export async function getAnalyticsDrilldown(actor, filters = {}) {
  const data = await fetchDataset(actor, filters);
  const metric = String(filters.metric || 'all');
  const metricValue = filters.value ? String(filters.value).trim() : '';
  const page = Math.max(1, Number(filters.page || 1));
  const pageSize = Math.min(500, Math.max(5, Number(filters.pageSize || 15)));

  const followUpsByLead = new Map();
  for (const f of data.followUpsInScope) {
    const arr = followUpsByLead.get(f.leadId) || [];
    arr.push(f);
    followUpsByLead.set(f.leadId, arr);
  }

  let matched = data.leadsCreated;
  switch (metric) {
    case 'new_customers':
      matched = matched.filter((l) => Number(l.priorLeadCount || 0) === 0);
      break;
    case 'existing_customers':
      matched = matched.filter((l) => Number(l.priorLeadCount || 0) > 0);
      break;
    case 'crm_synced':
      matched = matched.filter((l) => l.crmSyncStatus === 'synced' && l.crmRecordId);
      break;
    case 'crm_pending':
      matched = matched.filter((l) => !(l.crmSyncStatus === 'synced' && l.crmRecordId) && l.crmSyncStatus !== 'failed');
      break;
    case 'crm_failed':
      matched = matched.filter((l) => l.crmSyncStatus === 'failed');
      break;
    case 'incomplete':
      matched = matched.filter((l) => getMissingFields(l).length > 0);
      break;
    case 'high_intent':
      matched = matched.filter((l) => isHighIntent(l));
      break;
    case 'high_priority':
      matched = matched.filter((l) => l.priority === 'high' || l.priority === 'urgent');
      break;
    case 'converted':
      matched = matched.filter((l) => l.status === 'converted');
      break;
    case 'lost':
      matched = matched.filter((l) => l.status === 'lost');
      break;
    case 'open':
      matched = matched.filter((l) => l.status !== 'converted' && l.status !== 'lost');
      break;
    case 'pending_followups':
      matched = matched.filter((l) => (followUpsByLead.get(l.id) || []).some((f) => f.status === 'pending'));
      break;
    case 'product':
      if (metricValue) {
        const lower = metricValue.toLowerCase();
        matched = matched.filter((l) => String(l.productService || l.category || '').trim().toLowerCase() === lower);
      }
      break;
    case 'day':
      if (metricValue) matched = matched.filter((l) => toDayKey(l.createdAt) === metricValue);
      break;
    case 'updated':
      matched = data.leadsUpdatedOnly;
      break;
    case 'conversations': {
      const convLeadIds = new Set(data.conversationsInWindow.map((c) => c.leadId).filter(Boolean));
      matched = matched.filter((l) => convLeadIds.has(l.id));
      break;
    }
    default:
      break;
  }

  const total = matched.length;
  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  const safePage = Math.min(page, totalPages);
  const slice = matched.slice((safePage - 1) * pageSize, safePage * pageSize);

  // Fetch latest conversation summary for each sliced lead
  const sliceIds = slice.map((l) => l.id);
  const convRows = sliceIds.length
    ? await query(
        `SELECT lead_id AS leadId, summary, sentiment, purchase_readiness AS purchaseReadiness, captured_at AS capturedAt
         FROM conversations
         WHERE lead_id IN (${sliceIds.map(() => '?').join(', ')})
         ORDER BY captured_at DESC`,
        sliceIds
      )
    : [];
  const latestConv = new Map();
  for (const c of convRows) {
    if (!latestConv.has(c.leadId)) latestConv.set(c.leadId, c);
  }

  return {
    metric,
    total,
    page: safePage,
    totalPages,
    pageSize,
    leads: slice.map((l) => {
      const conv = latestConv.get(l.id) || null;
      const missingFields = getMissingFields(l);
      const pendingFollowUps = (followUpsByLead.get(l.id) || []).filter((f) => f.status === 'pending').length;
      return {
        id: l.id,
        name: l.name,
        phone: l.phone,
        email: l.email,
        company: l.company,
        productService: l.productService || null,
        status: l.status,
        priority: l.priority,
        score: l.score ?? null,
        intent: l.intent || null,
        crmProvider: l.crmProvider || null,
        crmSyncStatus: l.crmSyncStatus || 'not_synced',
        crmSyncError: l.crmSyncError || null,
        missingFields,
        pendingFollowUps,
        assignedUserName: l.assignedUserName || null,
        createdByName: l.createdByName || null,
        createdAt: l.createdAt,
        updatedAt: l.updatedAt,
        latestConversation: conv
      };
    })
  };
}

function buildDeterministicAiReport(report) {
  const { kpis, members, productDemand, crmBreakdown, highPotentialOpportunities, filters } = report;
  const periodLabel = filters.range === 'today' ? 'Today' : filters.range === '7d' ? 'Last 7 days' : filters.range === '30d' ? 'Last 30 days' : filters.range === 'custom' ? 'Selected custom range' : 'All time';

  const topMember = members.find((m) => m.leadsCount > 0) || null;
  const topProduct = productDemand[0] || null;
  const issues = [];
  const recommendations = [];

  if (kpis.crmFailed > 0) {
    issues.push(`${kpis.crmFailed} lead(s) failed CRM synchronization and need retry or field fixes.`);
    recommendations.push('Review the Failed queue in Auto Tracking, fix any missing mandatory CRM fields, and retry sync.');
  }
  if (kpis.crmPending > 0) {
    issues.push(`${kpis.crmPending} lead(s) are still pending CRM upload.`);
    recommendations.push('Enable Auto-sync to CRM or use the header Upload icon to push pending leads.');
  }
  if (kpis.incomplete > 0) {
    issues.push(`${kpis.incomplete} lead(s) have incomplete contact data (missing name: ${kpis.missingBreakdown.name}, phone: ${kpis.missingBreakdown.phone}, email: ${kpis.missingBreakdown.email}, company: ${kpis.missingBreakdown.company}).`);
    recommendations.push('Complete missing contact names/emails from WhatsApp Contact Info to improve CRM sync rates.');
  }
  if (kpis.pendingFollowUps > 0) {
    issues.push(`${kpis.pendingFollowUps} follow-up task(s) remain pending.`);
    recommendations.push('Prioritize overdue follow-ups on high-intent and high-priority open leads.');
  }
  if (!issues.length) {
    issues.push('No critical CRM sync or data-quality bottlenecks detected in this period.');
  }
  if (!recommendations.length) {
    recommendations.push('Maintain current follow-up cadence and keep using Analyze Chat on active sales conversations.');
  }
  if (highPotentialOpportunities.length > 0) {
    recommendations.push(`Focus immediate outreach on the ${highPotentialOpportunities.length} open high-intent/high-priority opportunity(ies).`);
  }

  return {
    provider: 'deterministic-analytics',
    aiGenerated: false,
    generatedAt: new Date().toISOString(),
    executiveSummary: `${periodLabel}: ${kpis.totalLeads} lead(s) captured (${kpis.newCustomers} new, ${kpis.existingCustomers} existing), ${kpis.converted} converted (${kpis.conversionRate === null ? 'N/A' : `${kpis.conversionRate}%`}), ${kpis.crmSynced} synced to CRM (${kpis.crmSyncRate === null ? 'N/A' : `${kpis.crmSyncRate}%`}), and ${kpis.pendingFollowUps} pending follow-up(s).`,
    keyIndicators: [
      `Total leads captured: ${kpis.totalLeads} (updated from earlier periods: ${kpis.leadsUpdated})`,
      `Conversion rate: ${kpis.conversionRate === null ? 'Not enough data' : `${kpis.conversionRate}%`} (${kpis.converted} converted, ${kpis.lost} lost, ${kpis.open} open)`,
      `CRM sync rate: ${kpis.crmSyncRate === null ? 'Not enough data' : `${kpis.crmSyncRate}%`} (${kpis.crmSynced} synced, ${kpis.crmPending} pending, ${kpis.crmFailed} failed)`,
      `Follow-up completion: ${kpis.followUpCompletionRate === null ? 'Not enough data' : `${kpis.followUpCompletionRate}%`} (${kpis.completedFollowUps} done, ${kpis.pendingFollowUps} pending)`
    ],
    performanceTrends: report.dailyTrend.length
      ? `Tracked activity across ${report.dailyTrend.length} day(s). Peak day: ${[...report.dailyTrend].sort((a, b) => b.created - a.created)[0].date} (${[...report.dailyTrend].sort((a, b) => b.created - a.created)[0].created} leads).`
      : 'No dated lead activity found in the selected period.',
    customerBehaviourInsights: kpis.totalLeads > 0
      ? `${kpis.highIntent} high-intent lead(s) (${kpis.highIntentRate ?? 0}%) and ${kpis.highPriority} high-priority lead(s). ${kpis.conversationsAnalyzed} conversation(s) were analyzed with AI/local extraction.`
      : 'Capture or analyze WhatsApp conversations to generate customer behaviour insights.',
    productDemandAnalysis: topProduct
      ? `Top demand: "${topProduct.name}" (${topProduct.count} lead(s), ${topProduct.converted} converted). ${report.unspecifiedProductCount} lead(s) have no product/service recorded yet.`
      : `No product/service fields recorded yet (${report.unspecifiedProductCount} unspecified).`,
    highPriorityOpportunities: highPotentialOpportunities.slice(0, 5).map(
      (o) => `${o.name}${o.productService ? ` — ${o.productService}` : ''} (${o.priority}${o.intent ? `, ${o.intent}` : ''})`
    ),
    issuesAndBottlenecks: issues,
    recommendations,
    highlights: [
      topMember ? `Top lead generator: ${topMember.name} (${topMember.leadsCount} leads, ${topMember.convertedLeads} converted).` : 'No member lead activity recorded in this period.',
      crmBreakdown.length ? `Active CRM destinations: ${crmBreakdown.map((c) => `${c.provider} (${c.total})`).join(', ')}.` : 'No CRM destinations linked yet.'
    ]
  };
}

export async function generateAiSalesReport(actor, filters = {}) {
  const report = await generateSalesAnalyticsReport(actor, filters);
  const fallback = buildDeterministicAiReport(report);

  try {
    const activeProvider = await getActiveAiProvider();
    const cfg = await getAiProviderConfig(activeProvider, { withSecret: true });
    if (cfg.requiresKey && !cfg.apiKey) {
      return { ...fallback, report };
    }

    const facts = {
      period: report.filters.range,
      organization: report.organization?.name || null,
      kpis: report.kpis,
      topMembers: report.members.slice(0, 10).map((m) => ({
        name: m.name,
        role: m.role,
        leads: m.leadsCount,
        converted: m.convertedLeads,
        conversionRate: m.conversionRate,
        crmSynced: m.crmSynced,
        crmFailed: m.crmFailed,
        pendingFollowUps: m.pendingFollowUps,
        conversationsAnalyzed: m.conversationsAnalyzed
      })),
      productDemand: report.productDemand.slice(0, 8),
      unspecifiedProductCount: report.unspecifiedProductCount,
      crmBreakdown: report.crmBreakdown,
      dailyTrend: report.dailyTrend.slice(-14),
      highPotentialOpportunities: report.highPotentialOpportunities.slice(0, 6).map((o) => ({
        name: o.name,
        company: o.company,
        productService: o.productService,
        status: o.status,
        priority: o.priority,
        intent: o.intent,
        score: o.score,
        crmSyncStatus: o.crmSyncStatus,
        assignedUserName: o.assignedUserName
      }))
    };

    const res = await generateStructuredJson({
      provider: cfg.provider,
      model: cfg.model,
      apiKey: cfg.apiKey,
      baseUrl: cfg.baseUrl,
      systemInstruction:
        'You are a senior sales analytics advisor. Write concise, accurate executive reports strictly grounded in the provided database JSON metrics. NEVER invent, estimate, or alter any numbers. Distinguish missing/null data from zero values.',
      prompt: `Generate a structured JSON sales report from these EXACT database metrics:\n${JSON.stringify(facts)}`,
      responseSchema: {
        type: 'OBJECT',
        properties: {
          executiveSummary: { type: 'STRING' },
          keyIndicators: { type: 'ARRAY', items: { type: 'STRING' } },
          performanceTrends: { type: 'STRING' },
          customerBehaviourInsights: { type: 'STRING' },
          productDemandAnalysis: { type: 'STRING' },
          highPriorityOpportunities: { type: 'ARRAY', items: { type: 'STRING' } },
          issuesAndBottlenecks: { type: 'ARRAY', items: { type: 'STRING' } },
          recommendations: { type: 'ARRAY', items: { type: 'STRING' } }
        },
        required: [
          'executiveSummary',
          'keyIndicators',
          'performanceTrends',
          'customerBehaviourInsights',
          'productDemandAnalysis',
          'issuesAndBottlenecks',
          'recommendations'
        ]
      }
    });

    const ai = res?.data || {};
    return {
      provider: cfg.provider,
      model: res?.model || cfg.model,
      aiGenerated: true,
      generatedAt: new Date().toISOString(),
      executiveSummary: ai.executiveSummary || fallback.executiveSummary,
      keyIndicators: Array.isArray(ai.keyIndicators) && ai.keyIndicators.length ? ai.keyIndicators : fallback.keyIndicators,
      performanceTrends: ai.performanceTrends || fallback.performanceTrends,
      customerBehaviourInsights: ai.customerBehaviourInsights || fallback.customerBehaviourInsights,
      productDemandAnalysis: ai.productDemandAnalysis || fallback.productDemandAnalysis,
      highPriorityOpportunities: Array.isArray(ai.highPriorityOpportunities) ? ai.highPriorityOpportunities : fallback.highPriorityOpportunities,
      issuesAndBottlenecks: Array.isArray(ai.issuesAndBottlenecks) && ai.issuesAndBottlenecks.length ? ai.issuesAndBottlenecks : fallback.issuesAndBottlenecks,
      recommendations: Array.isArray(ai.recommendations) && ai.recommendations.length ? ai.recommendations : fallback.recommendations,
      report
    };
  } catch {
    return { ...fallback, report };
  }
}

export async function exportSalesReport(actor, filters = {}, format = 'csv') {
  const EXPORT_LEAD_CAP = 500;
  const report = await generateSalesAnalyticsReport(actor, filters);
  const drill = await getAnalyticsDrilldown(actor, { ...filters, metric: 'all', page: 1, pageSize: EXPORT_LEAD_CAP });
  const truncatedNotice = drill.total > drill.leads.length
    ? `Showing first ${drill.leads.length} of ${drill.total} leads. Narrow filters to export all.`
    : null;

  if (format === 'excel') {
    const sheetRow = (cells) =>
      `<Row>${cells
        .map((c) => {
          const isNum = typeof c === 'number' && Number.isFinite(c);
          return `<Cell><Data ss:Type="${isNum ? 'Number' : 'String'}">${xmlEscape(c === null || c === undefined ? 'N/A' : c)}</Data></Cell>`;
        })
        .join('')}</Row>`;

    const summaryRows = [
      sheetRow(['Metric', 'Value']),
      sheetRow(['Generated At', report.generatedAt]),
      sheetRow(['Period', report.filters.range]),
      sheetRow(['Total Leads Captured', report.kpis.totalLeads]),
      sheetRow(['Leads Updated (from prior periods)', report.kpis.leadsUpdated]),
      sheetRow(['New Customers', report.kpis.newCustomers]),
      sheetRow(['Existing Customers', report.kpis.existingCustomers]),
      sheetRow(['Converted Leads', report.kpis.converted]),
      sheetRow(['Lost Leads', report.kpis.lost]),
      sheetRow(['Open Leads', report.kpis.open]),
      sheetRow(['Conversion Rate (%)', report.kpis.conversionRate ?? 'N/A']),
      sheetRow(['CRM Synced', report.kpis.crmSynced]),
      sheetRow(['CRM Pending', report.kpis.crmPending]),
      sheetRow(['CRM Failed', report.kpis.crmFailed]),
      sheetRow(['Incomplete Leads', report.kpis.incomplete]),
      sheetRow(['High-Intent Leads', report.kpis.highIntent]),
      sheetRow(['High-Priority Leads', report.kpis.highPriority]),
      sheetRow(['Pending Follow-ups', report.kpis.pendingFollowUps]),
      sheetRow(['Completed Follow-ups', report.kpis.completedFollowUps]),
      sheetRow(['Conversations Analyzed', report.kpis.conversationsAnalyzed])
    ].join('');

    const memberRowsXml = [
      sheetRow(['Name', 'Role', 'Team', 'Leads', 'Open', 'Converted', 'Lost', 'Conversion %', 'CRM Synced', 'CRM Failed', 'Pending Follow-ups', 'Analyzed']),
      ...report.members.map((m) =>
        sheetRow([
          m.name,
          m.role,
          m.teamName || '',
          m.leadsCount,
          m.openLeads,
          m.convertedLeads,
          m.lostLeads,
          m.conversionRate ?? 'N/A',
          m.crmSynced,
          m.crmFailed,
          m.pendingFollowUps,
          m.conversationsAnalyzed
        ])
      )
    ].join('');

    const productRowsXml = [
      sheetRow(['Product / Service', 'Leads', 'Converted', 'High Intent']),
      ...report.productDemand.map((p) => sheetRow([p.name, p.count, p.converted, p.highIntent]))
    ].join('');

    const leadRowsXml = [
      sheetRow(['ID', 'Name', 'Phone', 'Email', 'Company', 'Product', 'Status', 'Priority', 'CRM Provider', 'CRM Status', 'Owner', 'Created']),
      ...(truncatedNotice ? [sheetRow(['NOTE', truncatedNotice, '', '', '', '', '', '', '', '', '', ''])] : []),
      ...drill.leads.map((l) =>
        sheetRow([
          l.id,
          l.name,
          l.phone || '',
          l.email || '',
          l.company || '',
          l.productService || '',
          l.status,
          l.priority,
          l.crmProvider || '',
          l.crmSyncStatus,
          l.assignedUserName || '',
          l.createdAt || ''
        ])
      )
    ].join('');

    const xml = `<?xml version="1.0"?>
<?mso-application progid="Excel.Sheet"?>
<Workbook xmlns="urn:schemas-microsoft-com:office:spreadsheet"
 xmlns:ss="urn:schemas-microsoft-com:office:spreadsheet">
 <Worksheet ss:Name="Summary"><Table>${summaryRows}</Table></Worksheet>
 <Worksheet ss:Name="Team Members"><Table>${memberRowsXml}</Table></Worksheet>
 <Worksheet ss:Name="Product Demand"><Table>${productRowsXml}</Table></Worksheet>
 <Worksheet ss:Name="Leads"><Table>${leadRowsXml}</Table></Worksheet>
</Workbook>`;

    return {
      contentType: 'application/vnd.ms-excel; charset=utf-8',
      filename: `easyconnect-sales-report-${report.filters.range}.xls`,
      body: xml
    };
  }

  // Default: CSV
  const lines = [
    ['Section', 'Metric / Name', 'Value 1', 'Value 2', 'Value 3', 'Value 4', 'Value 5', 'Value 6'].map(csvCell).join(','),
    ['Summary', 'Total Leads Captured', report.kpis.totalLeads, '', '', '', '', ''].map(csvCell).join(','),
    ['Summary', 'New vs Existing', `New: ${report.kpis.newCustomers}`, `Existing: ${report.kpis.existingCustomers}`, '', '', '', ''].map(csvCell).join(','),
    ['Summary', 'CRM Status', `Synced: ${report.kpis.crmSynced}`, `Pending: ${report.kpis.crmPending}`, `Failed: ${report.kpis.crmFailed}`, `Incomplete: ${report.kpis.incomplete}`, '', ''].map(csvCell).join(','),
    ['Summary', 'Outcomes', `Converted: ${report.kpis.converted}`, `Lost: ${report.kpis.lost}`, `Open: ${report.kpis.open}`, `Rate: ${report.kpis.conversionRate === null ? 'N/A' : `${report.kpis.conversionRate}%`}`, '', ''].map(csvCell).join(','),
    ['Summary', 'Engagement', `High Intent: ${report.kpis.highIntent}`, `High Priority: ${report.kpis.highPriority}`, `Pending Follow-ups: ${report.kpis.pendingFollowUps}`, `Analyzed: ${report.kpis.conversationsAnalyzed}`, '', ''].map(csvCell).join(','),
    '',
    ['Member', 'Role', 'Leads', 'Open', 'Converted', 'Lost', 'Conversion %', 'CRM Synced'].map(csvCell).join(','),
    ...report.members.map((m) =>
      [
        m.name,
        m.role,
        m.leadsCount,
        m.openLeads,
        m.convertedLeads,
        m.lostLeads,
        m.conversionRate === null ? 'N/A' : `${m.conversionRate}%`,
        m.crmSynced
      ]
        .map(csvCell)
        .join(',')
    ),
    '',
    ['Product / Service', 'Leads', 'Converted', 'High Intent'].map(csvCell).join(','),
    ...report.productDemand.map((p) => [p.name, p.count, p.converted, p.highIntent].map(csvCell).join(','))
  ];

  return {
    contentType: 'text/csv; charset=utf-8',
    filename: `easyconnect-sales-report-${report.filters.range}.csv`,
    body: lines.join('\n')
  };
}
