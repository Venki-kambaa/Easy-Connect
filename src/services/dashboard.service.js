import { employeeScope } from './employee-report.service.js';
import { query } from '../db/pool.js';
import { resolveDateRange, startOfUtcDay, addUtcDays } from '../utils/dates.js';
import { badRequest } from '../utils/errors.js';
import { parseJson } from '../utils/json.js';
import { getCrmStatus } from './crm/index.js';

function rangeCondition(column, range, params) {
  if (!range.from || !range.to) return null;
  params.push(range.from, range.to);
  return `datetime(${column}) >= datetime(?) AND datetime(${column}) < datetime(?)`;
}

export async function getDashboardStats({ range, from, to }, actor) {
  const scope = employeeScope(actor);
  let resolved;
  try {
    resolved = resolveDateRange(range, from, to);
  } catch (error) {
    throw badRequest(error.message, 'INVALID_RANGE');
  }

  const today = startOfUtcDay(new Date());
  const tomorrow = addUtcDays(today, 1);

  const periodParams = [];
  const periodCond = rangeCondition('created_at', resolved, periodParams) || '1=1';

  const [
    totalLeadsRows,
    periodLeadsRows,
    todayLeadsRows,
    newLeadsRows,
    qualifiedRows,
    convertedRows,
    lostRows,
    existingCustomerRows,
    pendingFollowUpRows,
    overdueFollowUpRows,
    completedFollowUpRows,
    totalAnalysesRows,
    failedSyncRows,
    statusBreakdownRows
  ] = await Promise.all([
    query('SELECT COUNT(*) AS count FROM team_leads'),
    query(`SELECT COUNT(*) AS count FROM team_leads WHERE ${periodCond}`, periodParams),
    query('SELECT COUNT(*) AS count FROM team_leads WHERE datetime(created_at) >= datetime(?) AND datetime(created_at) < datetime(?)', [today, tomorrow]),
    query(`SELECT COUNT(*) AS count FROM team_leads WHERE status = 'new' AND ${periodCond}`, periodParams),
    query(
      `SELECT COUNT(*) AS count FROM team_leads WHERE status IN ('qualified', 'proposal', 'negotiation') AND ${periodCond}`,
      periodParams
    ),
    query(`SELECT COUNT(*) AS count FROM team_leads WHERE status = 'converted' AND ${periodCond}`, periodParams),
    query(`SELECT COUNT(*) AS count FROM team_leads WHERE status = 'lost' AND ${periodCond}`, periodParams),
    query('SELECT COUNT(*) AS count FROM team_contacts WHERE crm_record_id IS NOT NULL'),
    query("SELECT COUNT(*) AS count FROM team_follow_ups WHERE status = 'pending'"),
    query("SELECT COUNT(*) AS count FROM team_follow_ups WHERE status = 'pending' AND datetime(due_at) < datetime('now')"),
    query(`SELECT COUNT(*) AS count FROM team_follow_ups WHERE status = 'done' AND ${rangeCondition('COALESCE(completed_at, created_at)', resolved, []) || '1=1'}`, rangeCondition('COALESCE(completed_at, created_at)', resolved, []) ? [resolved.from, resolved.to] : []),
    query(`SELECT COUNT(*) AS count FROM team_extractions WHERE ${periodCond}`, periodParams),
    query("SELECT COUNT(*) AS count FROM team_leads WHERE crm_sync_status = 'failed'"),
    query(`SELECT status, COUNT(*) AS count FROM team_leads WHERE ${periodCond} GROUP BY status`, periodParams)
  ]);

  const recentParams = [];
  const recentCond = rangeCondition('c.last_interaction_at', resolved, recentParams) || '1=1';
  const activityParams = [];
  const activityCond = rangeCondition('a.created_at', resolved, activityParams) || '1=1';

  const [recentInteractions, recentActivities, crmLinkBreakdownRows, crmActivityRows] = await Promise.all([
    query(
      `SELECT c.*,
        (SELECT COUNT(*) FROM team_leads l WHERE l.contact_id = c.id) AS lead_count,
        (SELECT l.status FROM team_leads l WHERE l.contact_id = c.id ORDER BY l.updated_at DESC LIMIT 1) AS latest_lead_status,
        u.name AS assigned_user_name
       FROM team_contacts c
       LEFT JOIN users u ON u.id = c.assigned_user_id
       WHERE ${recentCond}
       ORDER BY c.last_interaction_at DESC
       LIMIT 8`,
      recentParams
    ),
    query(
      `SELECT a.*, u.name AS user_name, l.name AS lead_name
       FROM team_activities a
       LEFT JOIN users u ON u.id = a.user_id
       LEFT JOIN team_leads l ON l.id = a.lead_id
       WHERE ${activityCond} AND ${scope.sql}
       ORDER BY a.created_at DESC
       LIMIT 12`,
      [...activityParams, ...scope.params]
    ),
    query(
      `SELECT provider, COUNT(*) AS count
       FROM team_lead_crm_links
       GROUP BY provider
       ORDER BY count DESC, provider ASC`
    ),
    query(
      `SELECT a.id, a.lead_id, a.user_id, a.type, a.metadata, a.created_at,
              u.name AS user_name, l.name AS lead_name, l.status AS lead_status, l.priority AS lead_priority
       FROM team_activities a
       LEFT JOIN users u ON u.id = a.user_id
       LEFT JOIN team_leads l ON l.id = a.lead_id
       WHERE a.type IN ('crm_created', 'crm_updated') AND ${activityCond} AND ${scope.sql}
       ORDER BY a.created_at DESC`,
      [...activityParams, ...scope.params]
    )
  ]);

  const ticketsByCrm = {};
  const recentTickets = [];
  const seenTicketKeys = new Set();
  let totalTickets = 0;
  let createdTickets = 0;
  let updatedTickets = 0;

  for (const row of crmActivityRows) {
    const meta = parseJson(row.metadata, {});
    const ticket = meta?.ticket;
    if (!ticket?.ticketId) continue;
    totalTickets += 1;
    if (ticket.action === 'updated' || row.type === 'crm_updated') updatedTickets += 1;
    else createdTickets += 1;

    const crmKey = ticket.crm || meta.provider || 'crm';
    ticketsByCrm[crmKey] = (ticketsByCrm[crmKey] || 0) + 1;

    const dedupeKey = `${crmKey}:${ticket.ticketId}`;
    if (!seenTicketKeys.has(dedupeKey) && recentTickets.length < 10) {
      seenTicketKeys.add(dedupeKey);
      recentTickets.push({
        id: row.id,
        ticketId: ticket.ticketId,
        ticketName: ticket.ticketName || `Lead #${row.lead_id}`,
        ticketUrl: ticket.ticketUrl || null,
        action: ticket.action || (row.type === 'crm_updated' ? 'updated' : 'created'),
        leadId: ticket.leadId ?? row.lead_id,
        leadName: ticket.leadName || row.lead_name || `Lead #${row.lead_id}`,
        crm: crmKey,
        crmLabel: ticket.crmLabel || crmKey,
        createdBy: ticket.createdBy ?? row.user_id ?? null,
        createdByName: ticket.createdByName || row.user_name || 'System',
        createdAt: ticket.createdAt || row.created_at,
        status: ticket.status || row.lead_status || 'new',
        priority: ticket.priority || row.lead_priority || 'medium'
      });
    }
  }

  let crm;
  try {
    crm = await getCrmStatus();
  } catch {
    crm = { provider: 'zoho', connected: false };
  }

  const periodLeads = Number(periodLeadsRows[0]?.count ?? 0);
  const convertedLeads = Number(convertedRows[0]?.count ?? 0);
  const lostLeads = Number(lostRows[0]?.count ?? 0);
  const conversionRate = periodLeads > 0 ? Math.round((convertedLeads / periodLeads) * 1000) / 10 : 0;
  const statusBreakdown = {};
  for (const row of statusBreakdownRows) {
    statusBreakdown[row.status] = Number(row.count ?? 0);
  }

  return {
    range: resolved.range,
    from: resolved.from,
    to: resolved.to,
    totals: {
      totalLeads: Number(totalLeadsRows[0]?.count ?? 0),
      periodLeads,
      leadsToday: Number(todayLeadsRows[0]?.count ?? 0),
      newLeads: Number(newLeadsRows[0]?.count ?? 0),
      qualifiedLeads: Number(qualifiedRows[0]?.count ?? 0),
      convertedLeads,
      lostLeads,
      conversionRate,
      existingCustomers: Number(existingCustomerRows[0]?.count ?? 0),
      pendingFollowUps: Number(pendingFollowUpRows[0]?.count ?? 0),
      overdueFollowUps: Number(overdueFollowUpRows[0]?.count ?? 0),
      completedFollowUps: Number(completedFollowUpRows[0]?.count ?? 0),
      totalAnalyses: Number(totalAnalysesRows[0]?.count ?? 0),
      failedSync: Number(failedSyncRows[0]?.count ?? 0),
      totalTickets
    },
    statusBreakdown,
    crmBreakdown: crmLinkBreakdownRows.map((row) => ({
      provider: row.provider,
      count: Number(row.count ?? 0)
    })),
    ticketStats: {
      totalTickets,
      createdTickets,
      updatedTickets,
      byCrm: ticketsByCrm
    },
    recentTickets,
    recentInteractions: recentInteractions.map((row) => ({
      id: row.id,
      waName: row.wa_name,
      phoneNumber: row.phone_number,
      profilePicUrl: row.profile_pic_url,
      lastInteractionAt: row.last_interaction_at,
      isImportant: Boolean(row.is_important),
      tags: parseJson(row.tags, []),
      leadCount: Number(row.lead_count ?? 0),
      latestLeadStatus: row.latest_lead_status,
      assignedUserName: row.assigned_user_name
    })),
    recentActivities: recentActivities.map((row) => ({
      id: row.id,
      leadId: row.lead_id,
      contactId: row.contact_id,
      leadName: row.lead_name,
      userName: row.user_name,
      type: row.type,
      description: row.description,
      createdAt: row.created_at
    })),
    crm
  };
}
