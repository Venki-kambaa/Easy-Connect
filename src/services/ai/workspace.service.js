import crypto from 'node:crypto';
import { query } from '../../db/pool.js';
import { badRequest, notFound } from '../../utils/errors.js';
import { getActiveAiProvider, getAiProviderConfig, getJsonSetting, setJsonSetting } from '../settings.service.js';
import { generateSalesAnalyticsReport, getAnalyticsDrilldown } from '../sales-analytics.service.js';
import { generateStructuredJson } from './providers.js';
import {
  correlateLocalWithCrm,
  detectMentionedProviders,
  findRepeatUnconvertedCustomers,
  getCrossCrmSummary
} from './crm-access.service.js';

const MAX_SESSIONS = 25;
const MAX_MESSAGES_PER_SESSION = 50;
const MAX_ARTIFACTS = 30;

function sessionsKey(userId) {
  return `ai_mode_sessions:${userId}`;
}

function artifactsKey(userId) {
  return `ai_mode_artifacts:${userId}`;
}

function inferRange(prompt, explicitRange) {
  if (explicitRange && ['today', '7d', '30d', 'all'].includes(explicitRange)) {
    return explicitRange;
  }
  const text = String(prompt || '').toLowerCase();
  if (/\b(today|this morning|right now|daily)\b/.test(text)) return 'today';
  if (/\b(week|7\s*days|last 7|past week|this week)\b/.test(text)) return '7d';
  if (/\b(month|30\s*days|last 30|past month|this month)\b/.test(text)) return '30d';
  return '30d';
}

function inferIntents(prompt) {
  const text = String(prompt || '').toLowerCase();
  const mentionedProviders = detectMentionedProviders(prompt);
  return {
    wantsPdf: /\bpdf\b|print/.test(text),
    wantsExcel: /\bexcel\b|\bxlsx?\b|spreadsheet/.test(text),
    wantsCsv: /\bcsv\b/.test(text),
    wantsWord: /\bword\b|\bdocx?\b/.test(text),
    wantsTeam: /\bteam|member|salesperson|sales rep|employee|leaderboard|ranking\b/.test(text),
    wantsCrm: /\bcrm|sync|fail|pending|upload|hubspot|zoho|freshdesk|salesforce|monday|pipedrive|ticket/.test(text) || mentionedProviders.length > 0,
    wantsCrossCrm: /\bcompare\b.*\b(zoho|hubspot|freshdesk|salesforce|monday|pipedrive|crm)/i.test(text) || mentionedProviders.length >= 2,
    wantsUnmatched: /\b(not available in|not in|missing from|unmatched|not synced to|only in whatsapp)\b/i.test(text),
    wantsRepeatCustomers: /\b(multiple times|enquired multiple|repeat|more than once|haven't converted|not converted)\b/i.test(text),
    wantsPeriodCompare: /\b(compare.*last month|vs\.?\s*last month|month over month|previous month)\b/i.test(text),
    wantsProduct: /\bproduct|service|demand|most requested|popular\b/.test(text),
    wantsSentiment: /\bsentiment|mood|objection|tone|happy|angry|positive|negative|conversation\b/.test(text),
    wantsFollowUp: /\bfollow[\s-]?up|reminder|task|overdue|pending call|haven't received\b/.test(text),
    wantsOpportunities: /\bhigh[\s-]?(potential|intent|priority|buying)|buying intent|hot lead|best lead|ready to buy|opportunit\b/.test(text),
    wantsReport: /\breport|summary|executive|performance|overview|daily|analysis|analyse|analyze\b/.test(text),
    wantsChart: /\bchart|graph|visuali[sz]e|plot|distribution|trend|funnel|pie|donut|bar|line|stacked\b/.test(text),
    mentionedProviders
  };
}

function rangeLabel(range) {
  if (range === 'today') return 'Today';
  if (range === '7d') return 'Last 7 days';
  if (range === '30d') return 'Last 30 days';
  return 'All time';
}

function xmlEscape(v) {
  return String(v ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export async function listAiSessions(userId) {
  const sessions = await getJsonSetting(sessionsKey(userId), []);
  if (!Array.isArray(sessions)) return [];
  return sessions.map((s) => ({
    id: s.id,
    title: s.title || 'New AI chat',
    updatedAt: s.updatedAt || s.createdAt,
    createdAt: s.createdAt,
    messageCount: Array.isArray(s.messages) ? s.messages.length : 0
  }));
}

export async function getAiSession(userId, sessionId) {
  const sessions = await getJsonSetting(sessionsKey(userId), []);
  const found = (Array.isArray(sessions) ? sessions : []).find((s) => s.id === sessionId);
  if (!found) throw notFound('AI chat session not found', 'SESSION_NOT_FOUND');
  return found;
}

export async function createAiSession(userId, title = 'New AI chat') {
  const sessions = await getJsonSetting(sessionsKey(userId), []);
  const list = Array.isArray(sessions) ? sessions : [];
  const now = new Date().toISOString();
  const session = {
    id: `ai_${crypto.randomUUID().slice(0, 12)}`,
    title: String(title || 'New AI chat').trim().slice(0, 80) || 'New AI chat',
    createdAt: now,
    updatedAt: now,
    messages: []
  };
  const next = [session, ...list].slice(0, MAX_SESSIONS);
  await setJsonSetting(sessionsKey(userId), next);
  return session;
}

export async function deleteAiSession(userId, sessionId) {
  const sessions = await getJsonSetting(sessionsKey(userId), []);
  const list = Array.isArray(sessions) ? sessions : [];
  const next = list.filter((s) => s.id !== sessionId);
  await setJsonSetting(sessionsKey(userId), next);
  return { deleted: next.length !== list.length };
}

export async function listAiArtifacts(userId) {
  const artifacts = await getJsonSetting(artifactsKey(userId), []);
  return Array.isArray(artifacts) ? artifacts : [];
}

async function saveAiArtifact(userId, artifact) {
  const artifacts = await getJsonSetting(artifactsKey(userId), []);
  const list = Array.isArray(artifacts) ? artifacts : [];
  const next = [artifact, ...list].slice(0, MAX_ARTIFACTS);
  await setJsonSetting(artifactsKey(userId), next);
}

async function getSentimentSummary(actor) {
  const isAdmin = Boolean(actor.permissions?.includes('employees.manage'));
  const isSupervisor = Boolean(actor.permissions?.includes('employees.supervise'));
  let where = 'c.lead_id IN (SELECT id FROM team_leads)';
  const params = [];
  if (!isAdmin && !isSupervisor) {
    where += ' AND c.captured_by = ?';
    params.push(actor.id);
  }
  const rows = await query(
    `SELECT COALESCE(NULLIF(TRIM(LOWER(c.sentiment)), ''), 'unspecified') AS sentiment,
            COUNT(*) AS cnt
     FROM conversations c
     WHERE ${where}
     GROUP BY COALESCE(NULLIF(TRIM(LOWER(c.sentiment)), ''), 'unspecified')
     ORDER BY cnt DESC`,
    params
  );
  return rows.map((r) => ({ label: r.sentiment, value: Number(r.cnt || 0) }));
}

function escapeRegex(value) {
  return String(value || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const GENERIC_NON_NAMES = new Set([
  'my', 'me', 'team', 'all', 'our', 'entire', 'today', 'week', 'month', 'daily', 'weekly', 'monthly',
  'sales', 'lead', 'leads', 'crm', 'zoho', 'hubspot', 'freshdesk', 'salesforce', 'monday', 'pipedrive',
  'report', 'reports', 'summary', 'analytics', 'performance', 'member', 'members', 'employee',
  'employees', 'salesperson', 'person', 'user', 'users', 'admin', 'manager', 'rep', 'everyone'
]);

/**
 * Resolves a single employee mentioned in the prompt (full name, unique first name,
 * or "my"/"me") strictly within the caller's RBAC-visible reporting group.
 */
async function resolveMentionedEmployee(actor, prompt) {
  const text = String(prompt || '');
  const lower = text.toLowerCase();

  // If explicitly asking for the whole team / comparison, do NOT lock to one person
  const explicitlyTeamWide =
    /\b(my team|our team|entire team|all team|whole team|team members|compare.*team|compare.*members|everyone|leaderboard|who generated the most|highest conversion|top salesperson)\b/i.test(text);
  if (explicitlyTeamWide) {
    return { employee: null, unmatchedName: null };
  }

  const isAdmin = Boolean(actor.permissions?.includes('employees.manage'));
  const isSupervisor = Boolean(actor.permissions?.includes('employees.supervise'));
  let visibleUsers = [];
  if (isAdmin) {
    visibleUsers = await query('SELECT id, name, role FROM users WHERE team_id = ? ORDER BY LENGTH(name) DESC', [actor.team_id]);
  } else if (isSupervisor) {
    visibleUsers = await query(
      'SELECT id, name, role FROM users WHERE team_id = ? AND (id = ? OR manager_id = ?) ORDER BY LENGTH(name) DESC',
      [actor.team_id, actor.id, actor.id]
    );
  } else {
    visibleUsers = [{ id: actor.id, name: actor.name, role: actor.role }];
  }

  // 1) Exact full name match (longest first)
  for (const user of visibleUsers) {
    const clean = String(user.name || '').trim();
    if (!clean) continue;
    if (new RegExp(`\\b${escapeRegex(clean)}\\b`, 'i').test(text)) {
      return { employee: user, unmatchedName: null };
    }
  }

  // 2) Unique first-name match (min 3 chars, not a generic word)
  const firstNameMatches = [];
  for (const user of visibleUsers) {
    const first = String(user.name || '').trim().split(/\s+/)[0] || '';
    if (first.length < 3 || GENERIC_NON_NAMES.has(first.toLowerCase())) continue;
    if (new RegExp(`\\b${escapeRegex(first)}\\b`, 'i').test(text)) {
      firstNameMatches.push(user);
    }
  }
  if (firstNameMatches.length === 1) {
    return { employee: firstNameMatches[0], unmatchedName: null };
  }

  // 3) Self-reference ("my report", "my leads", "for me")
  if (/\b(my report|my leads|my performance|my sales|my tasks|my follow[\s-]?ups|report for me|show me my)\b/i.test(lower)) {
    const self = visibleUsers.find((u) => u.id === actor.id) || { id: actor.id, name: actor.name, role: actor.role };
    return { employee: self, unmatchedName: null };
  }

  // 4) Detect explicit single-person pattern where name wasn't found in visible users
  const possMatch = text.match(/\b([A-Za-z][A-Za-z\s]{1,30}?)'s\s+(?:report|performance|leads|sales|stats|summary)\b/i);
  const forMatch = text.match(/\b(?:report|performance|leads|sales|stats|summary)\s+(?:for|of)\s+([A-Za-z][A-Za-z\s]{1,30}?)(?:\s+(?:today|this|last|in|for|with|and|on)\b|[?.!,]|$)/i);
  const candidate = (possMatch?.[1] || forMatch?.[1] || '').trim();
  const candWords = candidate.toLowerCase().split(/\s+/).filter(Boolean);
  if (candidate && candWords.some((w) => !GENERIC_NON_NAMES.has(w))) {
    return { employee: null, unmatchedName: candidate };
  }

  return { employee: null, unmatchedName: null };
}

function buildChartsAndTable(intents, report, sentimentData, matchedEmployee = null) {
  const charts = [];
  let table = null;
  const kpis = report?.kpis || null;

  if (!report || !kpis) return { charts, table };

  const wantsVisualOrFullReport = intents.wantsChart || intents.wantsReport;
  const scopeLabel = matchedEmployee ? matchedEmployee.name : null;

  // Funnel chart only for explicit report / chart requests
  if (wantsVisualOrFullReport) {
    charts.push({
      id: 'funnel-outcomes',
      type: 'funnel',
      title: scopeLabel ? `${scopeLabel} — Lead Funnel` : 'Lead Conversion Funnel',
      subtitle: rangeLabel(report.filters.range),
      data: [
        { label: 'Total Captured', value: kpis.totalLeads },
        { label: 'High Intent', value: kpis.highIntent },
        { label: 'CRM Synced', value: kpis.crmSynced },
        { label: 'Converted', value: kpis.converted }
      ]
    });
  }

  // Team comparison bar chart ONLY when NOT scoped to a single person
  if (!matchedEmployee && (intents.wantsChart || intents.wantsReport) && intents.wantsTeam && report.members?.length > 0) {
    const activeMembers = report.members.filter((m) => m.leadsCount > 0 || m.convertedLeads > 0).slice(0, 8);
    if (activeMembers.length > 0) {
      charts.push({
        id: 'bar-members',
        type: 'bar',
        title: 'Leads by Salesperson',
        subtitle: rangeLabel(report.filters.range),
        data: activeMembers.map((m) => ({
          label: m.name,
          value: m.leadsCount,
          meta: `${m.convertedLeads} conv · ${m.crmSynced} synced`
        }))
      });
    }
  }

  // Team comparison table ONLY when NOT scoped to a single person
  if (!matchedEmployee && (intents.wantsTeam || intents.wantsReport) && report.members?.length > 0) {
    const activeMembers = report.members.filter((m) => m.leadsCount > 0 || m.convertedLeads > 0).slice(0, 8);
    if (activeMembers.length > 1 && !table) {
      table = {
        title: 'Team Performance Comparison',
        columns: ['Member', 'Leads', 'Open', 'Converted', 'Conv %', 'CRM Synced', 'Pending Tasks'],
        rows: activeMembers.map((m) => [
          m.name,
          m.leadsCount,
          m.openLeads,
          m.convertedLeads,
          m.conversionRate === null ? 'N/A' : `${m.conversionRate}%`,
          m.crmSynced,
          m.pendingFollowUps
        ])
      };
    }
  }

  // CRM sync donut chart only when explicitly asking for chart or full report
  if (wantsVisualOrFullReport && intents.wantsCrm) {
    charts.push({
      id: 'donut-crm',
      type: 'donut',
      title: 'CRM Sync Status',
      subtitle: rangeLabel(report.filters.range),
      data: [
        { label: 'Synced', value: kpis.crmSynced, color: '#059669' },
        { label: 'Pending', value: kpis.crmPending, color: '#2563eb' },
        { label: 'Failed', value: kpis.crmFailed, color: '#e11d48' }
      ]
    });
  }

  // Daily trend line chart only for explicit chart/report requests
  if (wantsVisualOrFullReport && report.dailyTrend?.length > 1) {
    charts.push({
      id: 'line-trend',
      type: 'line',
      title: 'Daily Lead Trend',
      subtitle: `${report.dailyTrend.length} active day(s)`,
      data: report.dailyTrend.slice(-14).map((d) => ({
        label: d.date.slice(5),
        value: d.created,
        meta: `${d.converted} converted`
      }))
    });
  }

  // Product demand bar chart only when visualizing or generating report
  if (wantsVisualOrFullReport && intents.wantsProduct && report.productDemand?.length > 0) {
    charts.push({
      id: 'bar-products',
      type: 'bar',
      title: 'Product & Service Demand',
      subtitle: `${report.unspecifiedProductCount} unspecified`,
      data: report.productDemand.slice(0, 6).map((p) => ({
        label: p.name,
        value: p.count,
        meta: `${p.converted} converted`
      }))
    });
  }

  if (intents.wantsProduct && report.productDemand?.length > 0) {
    table = {
      title: 'Most Requested Products & Services',
      columns: ['Product / Service', 'Leads', 'Converted', 'High Intent'],
      rows: report.productDemand.slice(0, 10).map((p) => [p.name, p.count, p.converted, p.highIntent])
    };
  }

  // Sentiment donut chart when explicitly asking for sentiment analysis
  if (intents.wantsSentiment && sentimentData.length > 0) {
    const colorBySentiment = {
      positive: '#059669',
      neutral: '#64748b',
      negative: '#e11d48',
      mixed: '#d97706',
      unspecified: '#94a3b8'
    };
    charts.push({
      id: 'donut-sentiment',
      type: 'donut',
      title: 'Customer Sentiment',
      subtitle: 'From captured conversations',
      data: sentimentData.map((s) => ({
        label: s.label.charAt(0).toUpperCase() + s.label.slice(1),
        value: s.value,
        color: colorBySentiment[s.label] || '#4f46e5'
      }))
    });
  }

  return { charts: charts.slice(0, 4), table };
}

function buildDeterministicReply(prompt, intents, report, sentimentData, scopeNote, extras = {}) {
  if (!report) {
    return {
      reply: scopeNote || 'Analytics requires Manager or Admin access.',
      recommendations: ['Ask your admin to enable personal analytics in Settings & AI.'],
      followUps: ['How do I use Analyze Chat?']
    };
  }
  const { kpis, members, productDemand, highPotentialOpportunities } = report;
  const period = rangeLabel(report.filters.range);
  const q = String(prompt || '').toLowerCase();
  const recommendations = [];
  let reply = '';
  let followUps = [
    'Who generated the most leads?',
    'Which leads failed CRM sync?',
    'Show high-potential leads'
  ];

  const isConversionQ = /conversion rate|highest conversion|best conver/i.test(q);
  const isTopLeadsQ = /\b(most leads|top salesperson|top rep|best rep|who.*most|highest leads|leader)\b/i.test(q);
  const isIncompleteQ = /\b(incomplete|missing|no name|unnamed|without email|without phone)\b/i.test(q);
  const isNewVsExistingQ = /\bnew.*existing|existing.*new|repeat customer|returning\b/i.test(q);
  const isCountOnlyQ = /^\s*(how many|total|count of)\s+leads\b/i.test(q) && !intents.wantsCrm && !intents.wantsFollowUp;

  if (isConversionQ && members.length > 0) {
    const ranked = [...members]
      .filter((m) => m.leadsCount > 0 && m.conversionRate !== null)
      .sort((a, b) => b.conversionRate - a.conversionRate || b.convertedLeads - a.convertedLeads);
    if (!ranked.length) {
      reply = `${period}: No leads captured yet to calculate conversion rates.`;
    } else {
      const top3 = ranked.slice(0, 3)
        .map((m) => `${m.name}: ${m.conversionRate}% (${m.convertedLeads}/${m.leadsCount})`)
        .join(' · ');
      reply = `Highest conversion (${period}): ${top3}.`;
    }
    followUps = ['Compare all team members', 'Show converted leads count', 'Pending follow-ups?'];
  } else if (isTopLeadsQ && members.length > 0) {
    const ranked = [...members].filter((m) => m.leadsCount > 0).sort((a, b) => b.leadsCount - a.leadsCount);
    if (!ranked.length) {
      reply = `${period}: No leads captured yet.`;
    } else {
      const topVal = ranked[0].leadsCount;
      const leaders = ranked.filter((m) => m.leadsCount === topVal).map((m) => m.name);
      reply = leaders.length > 1
        ? `Tie for most leads (${period}): ${leaders.join(', ')} with ${topVal} lead(s) each.`
        : `${ranked[0].name} generated the most leads (${period}): ${topVal} lead(s), ${ranked[0].convertedLeads} converted.`;
    }
    followUps = ['Highest conversion rate?', 'Compare team members', 'Pending follow-ups?'];
  } else if (intents.wantsCrm) {
    const failedList = extras.failedLeads || [];
    if (kpis.crmFailed === 0) {
      reply = `CRM Sync (${period}): ${kpis.crmSynced} synced (${kpis.crmSyncRate ?? 'N/A'}%), ${kpis.crmPending} pending, 0 failed.`;
    } else {
      const samples = failedList.slice(0, 4)
        .map((l) => `${l.name}${l.crmSyncError ? ` (${String(l.crmSyncError).slice(0, 45)})` : ''}`)
        .join('; ');
      reply = `${kpis.crmFailed} lead(s) failed CRM sync (${kpis.crmSynced} synced, ${kpis.crmPending} pending).${samples ? `\nFailed: ${samples}.` : ''}`;
      recommendations.push('Fix missing required fields, then retry sync.');
    }
    followUps = ['Show incomplete leads', 'Generate today’s report', 'Open CRM status'];
  } else if (isIncompleteQ) {
    const b = kpis.missingBreakdown || {};
    reply = `${kpis.incomplete} incomplete lead(s) (${period}): missing name (${b.name ?? 0}), phone (${b.phone ?? 0}), email (${b.email ?? 0}), company (${b.company ?? 0}).`;
    if (kpis.incomplete > 0) recommendations.push('Complete missing names/emails before syncing to CRM.');
  } else if (isNewVsExistingQ) {
    reply = `${period}: ${kpis.newCustomers} new customer(s), ${kpis.existingCustomers} existing customer(s) (${kpis.totalLeads} total).`;
  } else if (intents.wantsFollowUp) {
    const pendingList = extras.pendingFollowUpLeads || [];
    if (kpis.pendingFollowUps === 0) {
      reply = `No pending follow-ups. (${kpis.completedFollowUps} completed.)`;
    } else {
      const names = pendingList.slice(0, 5).map((l) => l.name).join(', ');
      reply = `${kpis.pendingFollowUps} pending follow-up(s) (${kpis.followUpCompletionRate ?? 'N/A'}% done).${names ? `\nNeeds follow-up: ${names}.` : ''}`;
      recommendations.push('Prioritize high-intent leads with pending tasks.');
    }
    followUps = ['Show high-potential leads', 'Who has the most leads?', 'CRM sync failures?'];
  } else if (intents.wantsOpportunities) {
    if (!highPotentialOpportunities.length) {
      reply = `${period}: No open high-intent or high-priority leads found.`;
    } else {
      const list = highPotentialOpportunities.slice(0, 5)
        .map((o) => `${o.name}${o.productService ? ` (${o.productService})` : ''} — ${o.priority}`)
        .join('\n• ');
      reply = `${highPotentialOpportunities.length} high-potential lead(s) (${period}):\n• ${list}`;
      recommendations.push('Follow up with these leads first today.');
    }
    followUps = ['Pending follow-ups?', 'Top requested products?', 'Export Excel report'];
  } else if (intents.wantsProduct) {
    if (!productDemand.length) {
      reply = `${period}: No product/service details captured yet (${report.unspecifiedProductCount} unspecified).`;
      recommendations.push('Use Analyze Chat to extract product demand from WhatsApp.');
    } else {
      const top3 = productDemand.slice(0, 3)
        .map((p) => `${p.name} (${p.count})`)
        .join(', ');
      reply = `Top requested (${period}): ${top3}. (${report.unspecifiedProductCount} unspecified.)`;
    }
    followUps = ['Show high-potential leads', 'Conversion rate by member?', 'Export PDF report'];
  } else if (intents.wantsSentiment) {
    const totalSent = sentimentData.reduce((sum, s) => sum + s.value, 0);
    reply = totalSent > 0
      ? `Sentiment (${totalSent} chats): ${sentimentData.map((s) => `${s.label} ${s.value}`).join(' · ')}.`
      : 'No sentiment data yet — analyze a few WhatsApp chats first.';
    followUps = ['Show high-potential leads', 'Pending follow-ups?', 'Today’s lead summary'];
  } else if (isCountOnlyQ) {
    reply = `${period}: ${kpis.totalLeads} lead(s) (${kpis.newCustomers} new, ${kpis.existingCustomers} existing) · ${kpis.converted} converted · ${kpis.lost} lost · ${kpis.open} open.`;
  } else if (intents.wantsTeam && members.length > 0) {
    const active = members.filter((m) => m.leadsCount > 0).slice(0, 4);
    if (!active.length) {
      reply = `Team (${period}): 0 leads captured yet.`;
    } else {
      const lines = active
        .map((m) => `• ${m.name}: ${m.leadsCount} leads, ${m.convertedLeads} conv (${m.conversionRate ?? 'N/A'}%), ${m.crmSynced} synced`)
        .join('\n');
      reply = `Team (${period}) — ${kpis.totalLeads} total leads:\n${lines}`;
    }
  } else {
    reply = `${period}: ${kpis.totalLeads} leads (${kpis.converted} conv, ${kpis.conversionRate ?? 'N/A'}%) · ${kpis.crmSynced} synced · ${kpis.crmFailed} failed · ${kpis.pendingFollowUps} pending tasks.`;
    if (kpis.crmFailed > 0) recommendations.push(`Retry ${kpis.crmFailed} failed CRM sync(s).`);
    else if (kpis.incomplete > 0) recommendations.push(`Fill missing details on ${kpis.incomplete} incomplete lead(s).`);
    else if (kpis.pendingFollowUps > 0) recommendations.push(`Clear ${kpis.pendingFollowUps} pending follow-up(s).`);
  }

  if (scopeNote) reply = `${scopeNote}\n${reply}`;
  return { reply, recommendations, followUps };
}

export async function runAiModeChat(actor, input = {}) {
  const prompt = String(input.prompt || '').trim();
  if (!prompt) throw badRequest('Enter a message for AI Mode.');

  const range = inferRange(prompt, input.range);
  const intents = inferIntents(prompt);

  // Ensure session exists
  let session;
  if (input.sessionId) {
    try {
      session = await getAiSession(actor.id, input.sessionId);
    } catch {
      session = await createAiSession(actor.id, prompt.slice(0, 60));
    }
  } else {
    session = await createAiSession(actor.id, prompt.slice(0, 60));
  }

  // Pull real DB + connected CRM data (respecting RBAC & reporting exact source transparency)
  let report = null;
  let scopeNote = '';
  let sentimentData = [];
  let failedLeadsCount = 0;
  let failedLeads = [];
  let pendingFollowUpLeads = [];
  let crmCorrelation = null;
  let crossCrm = null;
  let repeatCustomers = [];
  let prevMonthReport = null;
  const sources = [];
  const queriedAt = new Date().toISOString();

  // Carry forward previous range for multi-turn follow-up prompts
  const priorTurns = (session.messages || []).slice(-4).map((m) => ({
    role: m.role,
    text: String(m.text || '').slice(0, 240)
  }));

  // Resolve if the user asked for a specific single person's report
  const { employee: matchedEmployee, unmatchedName } = await resolveMentionedEmployee(actor, prompt);
  const employeeFilter = matchedEmployee ? { employeeId: matchedEmployee.id } : {};

  if (unmatchedName) {
    const now = new Date().toISOString();
    const userMsg = { id: `m_${crypto.randomUUID().slice(0, 8)}`, role: 'user', text: prompt, range, createdAt: now };
    const aiMsg = {
      id: `m_${crypto.randomUUID().slice(0, 8)}`,
      role: 'assistant',
      text: `Couldn't find a team member named "${unmatchedName}" in your reporting group. Check the exact name in Team & Users.`,
      provider: 'easyconnect-bi-engine',
      aiGenerated: false,
      range,
      sourceTransparency: {
        queriedAt,
        range,
        partial: true,
        sources: [{ name: 'Team Directory', status: 'not_found', count: 0, partial: true }]
      },
      kpis: [],
      charts: [],
      table: null,
      recommendations: [],
      documents: [],
      actions: [],
      followUps: ['Compare all team members', 'Show my report'],
      createdAt: now
    };
    const allSessions = await getJsonSetting(sessionsKey(actor.id), []);
    const list = Array.isArray(allSessions) ? allSessions : [];
    const nextSession = {
      ...session,
      title: session.messages.length === 0 ? prompt.slice(0, 60) : session.title,
      updatedAt: now,
      messages: [...(session.messages || []), userMsg, aiMsg].slice(-MAX_MESSAGES_PER_SESSION)
    };
    await setJsonSetting(sessionsKey(actor.id), [nextSession, ...list.filter((s) => s.id !== nextSession.id)].slice(0, MAX_SESSIONS));
    return { session: nextSession, message: aiMsg };
  }

  try {
    report = await generateSalesAnalyticsReport(actor, { range, basis: 'owner', ...employeeFilter });
    sources.push({
      name: matchedEmployee ? `EasyConnect DB · ${matchedEmployee.name}` : 'EasyConnect DB',
      status: 'ok',
      count: report.kpis.totalLeads,
      partial: false
    });
    failedLeadsCount = report.kpis.crmFailed || 0;
    const lookups = [];
    if (intents.wantsSentiment) {
      lookups.push(getSentimentSummary(actor).then((r) => {
        sentimentData = r;
        sources.push({ name: 'WhatsApp Conversations', status: 'ok', count: r.reduce((s, x) => s + x.value, 0), partial: false });
      }));
    }
    if (intents.wantsCrm && failedLeadsCount > 0) {
      lookups.push(
        getAnalyticsDrilldown(actor, { range, metric: 'crm_failed', page: 1, pageSize: 5, ...employeeFilter })
          .then((r) => { failedLeads = r.leads || []; })
          .catch(() => {})
      );
    }
    if (intents.wantsFollowUp && report.kpis.pendingFollowUps > 0) {
      lookups.push(
        getAnalyticsDrilldown(actor, { range: 'all', metric: 'pending_followups', page: 1, pageSize: 5, ...employeeFilter })
          .then((r) => { pendingFollowUpLeads = r.leads || []; })
          .catch(() => {})
      );
    }
    if (intents.wantsRepeatCustomers) {
      lookups.push(
        findRepeatUnconvertedCustomers(actor)
          .then((rows) => { repeatCustomers = rows; })
          .catch((err) => {
            sources.push({ name: 'Repeat Customers', status: 'error', count: 0, error: String(err.message || 'Lookup failed'), partial: true });
          })
      );
    }
    if (intents.wantsUnmatched && intents.mentionedProviders.length > 0) {
      const targetProvider = intents.mentionedProviders[0];
      lookups.push(
        correlateLocalWithCrm(actor, targetProvider)
          .then((res) => {
            crmCorrelation = res;
            sources.push({
              name: res.label,
              status: res.status,
              count: res.exactMatchCount,
              error: res.error || (res.sampled ? 'Sampled top 25 live CRM records' : null),
              partial: Boolean(res.partial)
            });
          })
          .catch((err) => {
            sources.push({ name: targetProvider, status: 'error', count: 0, error: String(err.message || 'CRM correlation failed'), partial: true });
          })
      );
    } else if (intents.wantsCrossCrm || (intents.wantsCrm && intents.mentionedProviders.length > 0)) {
      lookups.push(
        getCrossCrmSummary(actor, intents.mentionedProviders.length ? intents.mentionedProviders : null)
          .then((res) => {
            crossCrm = res;
            for (const c of res.comparisons) {
              sources.push({
                name: c.label,
                status: c.status,
                count: c.linkedLeads,
                error: c.error || (c.sampled ? 'Sampled top 25 live CRM records' : null),
                partial: Boolean(c.partial || c.sampled)
              });
            }
          })
          .catch((err) => {
            sources.push({ name: 'CRM Summary', status: 'error', count: 0, error: String(err.message || 'CRM lookup failed'), partial: true });
          })
      );
    }
    if (intents.wantsPeriodCompare) {
      const now = new Date();
      const firstThisMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
      const firstLastMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1));
      const lastLastMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 0));
      lookups.push(
        Promise.all([
          generateSalesAnalyticsReport(actor, {
            range: 'custom',
            from: firstThisMonth.toISOString().slice(0, 10),
            to: now.toISOString().slice(0, 10),
            basis: 'owner',
            ...employeeFilter
          }),
          generateSalesAnalyticsReport(actor, {
            range: 'custom',
            from: firstLastMonth.toISOString().slice(0, 10),
            to: lastLastMonth.toISOString().slice(0, 10),
            basis: 'owner',
            ...employeeFilter
          })
        ])
          .then(([curMonth, prevMonth]) => {
            report = curMonth;
            prevMonthReport = prevMonth;
          })
          .catch((err) => {
            sources.push({ name: 'Period Comparison', status: 'error', count: 0, error: String(err.message || 'Comparison failed'), partial: true });
          })
      );
    }
    if (lookups.length) await Promise.all(lookups);
  } catch (err) {
    if (err.status === 403) {
      scopeNote = 'Team-wide analytics require Manager or Administrator access.';
      sources.push({ name: 'EasyConnect DB', status: 'forbidden', count: 0, partial: true });
    } else {
      throw err;
    }
  }

  const { charts, table } = buildChartsAndTable(intents, report, sentimentData, matchedEmployee);
  const fallback = buildDeterministicReply(prompt, intents, report, sentimentData, scopeNote, {
    failedLeads,
    pendingFollowUpLeads
  });

  if (matchedEmployee && report && !crmCorrelation && !crossCrm && !intents.wantsPeriodCompare) {
    const k = report.kpis;
    fallback.reply = `${matchedEmployee.name} (${rangeLabel(range)}): ${k.totalLeads} lead(s) (${k.newCustomers} new, ${k.existingCustomers} existing) · ${k.converted} converted (${k.conversionRate ?? 'N/A'}%) · ${k.crmSynced} CRM synced · ${k.crmFailed} failed · ${k.pendingFollowUps} pending task(s).`;
    fallback.followUps = [
      `Compare ${matchedEmployee.name}'s this month vs last month`,
      `Which leads failed sync for ${matchedEmployee.name}?`,
      'Compare all team members'
    ];
  }

  // Specialized crisp answers for cross-CRM, correlation, repeat customers, and period comparisons
  if (crmCorrelation) {
    if (crmCorrelation.status === 'not_connected') {
      fallback.reply = `${crmCorrelation.label} is not connected. Connect it in CRM Connections to compare records.`;
    } else {
      const sample = crmCorrelation.unmatchedLocal.slice(0, 5).map((l) => l.name).join(', ');
      const sampledNote = crmCorrelation.sampled ? ' (Live CRM match check sampled top 25 records.)' : '';
      fallback.reply = `${crmCorrelation.unmatchedCount} local/WhatsApp lead(s) not linked in ${crmCorrelation.label} (${crmCorrelation.exactMatchCount} exact, ${crmCorrelation.possibleMatchCount} possible, ${crmCorrelation.conflictCount} conflicts).${sample ? `\nUnmatched: ${sample}.` : ''}${sampledNote}${crmCorrelation.error ? `\nNote: ${crmCorrelation.error}` : ''}`;
    }
  } else if (crossCrm && crossCrm.comparisons.length === 0) {
    fallback.reply = 'No CRM platforms are currently connected. Connect a CRM in CRM Connections to run cross-CRM comparisons.';
  } else if (crossCrm && crossCrm.comparisons.length > 0) {
    const lines = crossCrm.comparisons.map((c) =>
      c.status === 'not_connected'
        ? `• ${c.label}: Not connected`
        : `• ${c.label}: ${c.linkedLeads} linked, ${c.unlinkedLocalLeads} local not linked${c.error ? ` (partial: ${c.error})` : ''}`
    );
    fallback.reply = `Cross-CRM Summary:\n${lines.join('\n')}`;
    if (crossCrm.comparisons.length >= 2) {
      charts.push({
        id: 'compare-crms',
        type: 'comparative',
        title: 'Cross-CRM Lead Comparison',
        subtitle: 'Linked vs not linked',
        seriesLabels: ['Linked', 'Unlinked'],
        data: crossCrm.comparisons.map((c) => ({
          label: c.label,
          a: c.linkedLeads,
          b: c.unlinkedLocalLeads
        }))
      });
    }
  } else if (intents.wantsRepeatCustomers && report) {
    if (!repeatCustomers.length) {
      fallback.reply = 'No repeat unconverted customers found.';
    } else {
      const list = repeatCustomers.slice(0, 5).map((r) => `${r.name} (${r.enquiries} enquiries)`).join(', ');
      fallback.reply = `${repeatCustomers.length} repeat unconverted customer(s): ${list}.`;
    }
  } else if (intents.wantsPeriodCompare && report && prevMonthReport) {
    const cur = report.kpis;
    const prev = prevMonthReport.kpis;
    const delta = cur.totalLeads - prev.totalLeads;
    const sign = delta > 0 ? '+' : '';
    fallback.reply = `This month (MTD) vs last month: ${cur.totalLeads} vs ${prev.totalLeads} leads (${sign}${delta}) · Converted: ${cur.converted} vs ${prev.converted}.`;
  }

  let reply = fallback.reply;
  let recommendations = fallback.recommendations;
  let followUps = fallback.followUps;
  let aiGenerated = false;
  let providerUsed = 'easyconnect-bi-engine';

  // Use configured AI provider ONLY for narrative synthesis, grounded in exact DB metrics
  if (report) {
    try {
      const activeProvider = await getActiveAiProvider();
      const cfg = await getAiProviderConfig(activeProvider, { withSecret: true });
      if (!cfg.requiresKey || cfg.apiKey) {
        const facts = {
          question: prompt,
          scope: matchedEmployee ? `SINGLE_PERSON_ONLY: ${matchedEmployee.name}` : 'TEAM_OR_SCOPE',
          period: rangeLabel(range),
          priorConversation: priorTurns,
          kpis: report.kpis,
          topMembers: (matchedEmployee ? report.members.filter((m) => m.id === matchedEmployee.id) : report.members.slice(0, 8)).map((m) => ({
            name: m.name,
            leads: m.leadsCount,
            converted: m.convertedLeads,
            conversionRate: m.conversionRate,
            crmSynced: m.crmSynced,
            crmFailed: m.crmFailed,
            pendingFollowUps: m.pendingFollowUps
          })),
          productDemand: report.productDemand.slice(0, 6),
          sentiment: sentimentData,
          highPotentialLeads: report.highPotentialOpportunities.slice(0, 5).map((o) => ({
            name: o.name,
            product: o.productService,
            priority: o.priority
          })),
          failedCrmLeads: failedLeads.slice(0, 5).map((l) => ({
            name: l.name,
            reason: l.crmSyncError || 'Sync failed'
          })),
          pendingFollowUpLeads: pendingFollowUpLeads.slice(0, 5).map((l) => l.name),
          ...(crmCorrelation ? { crmCorrelation: { provider: crmCorrelation.label, exact: crmCorrelation.exactMatchCount, possible: crmCorrelation.possibleMatchCount, unmatched: crmCorrelation.unmatchedCount, conflicts: crmCorrelation.conflictCount, error: crmCorrelation.error } } : {}),
          ...(crossCrm ? { crossCrm: crossCrm.comparisons } : {}),
          ...(repeatCustomers.length ? { repeatUnconvertedCustomers: repeatCustomers.slice(0, 5) } : {}),
          ...(prevMonthReport ? { previousMonthKpis: prevMonthReport.kpis } : {}),
          ...(input.contextText ? { attachedContext: String(input.contextText).slice(0, 3000) } : {})
        };
        const aiRes = await generateStructuredJson({
          provider: cfg.provider,
          model: cfg.model,
          apiKey: cfg.apiKey,
          baseUrl: cfg.baseUrl,
          systemInstruction:
            'You are EasyConnect AI Mode. Give SHORT, CRISP, DIRECT answers (1 to 3 concise sentences max) that immediately answer the exact question using ONLY the provided JSON database metrics. No filler, no fluff, never invent numbers or names. List specific lead/member names when asked "which" or "who". Return 0 to 2 short recommendations and 3 short follow-up questions.',
          prompt: `Answer this user request strictly from the database metrics below:\n${JSON.stringify(facts)}`,
          responseSchema: {
            type: 'OBJECT',
            properties: {
              reply: { type: 'STRING' },
              recommendations: { type: 'ARRAY', items: { type: 'STRING' } },
              followUps: { type: 'ARRAY', items: { type: 'STRING' } }
            },
            required: ['reply', 'recommendations', 'followUps']
          }
        });
        if (aiRes?.data?.reply) {
          reply = String(aiRes.data.reply);
          recommendations = Array.isArray(aiRes.data.recommendations) && aiRes.data.recommendations.length
            ? aiRes.data.recommendations.slice(0, 5)
            : fallback.recommendations;
          followUps = Array.isArray(aiRes.data.followUps) && aiRes.data.followUps.length
            ? aiRes.data.followUps.slice(0, 4)
            : fallback.followUps;
          aiGenerated = true;
          providerUsed = cfg.provider;
        }
      }
    } catch {
      /* graceful deterministic fallback */
    }
  }

  const wantsAnyExport = intents.wantsPdf || intents.wantsWord || intents.wantsExcel || intents.wantsCsv;
  const needsKpis = Boolean(report && (intents.wantsReport || wantsAnyExport));
  const needsDocs = Boolean(report && (intents.wantsReport || wantsAnyExport));

  const kpiCards = needsKpis
    ? [
        { label: 'Total Leads', value: report.kpis.totalLeads, tone: 'brand' },
        { label: 'Converted', value: report.kpis.converted, sub: report.kpis.conversionRate === null ? 'N/A' : `${report.kpis.conversionRate}%`, tone: 'emerald' },
        { label: 'CRM Synced', value: report.kpis.crmSynced, sub: `${report.kpis.crmFailed} failed`, tone: report.kpis.crmFailed > 0 ? 'rose' : 'emerald' },
        { label: 'Pending Tasks', value: report.kpis.pendingFollowUps, tone: 'amber' }
      ]
    : [];

  const documents = needsDocs
    ? [
        { format: 'pdf', label: 'PDF Report' },
        { format: 'word', label: 'Word (.doc)' },
        { format: 'excel', label: 'Excel (.xls)' },
        { format: 'csv', label: 'CSV' }
      ]
    : [];

  const actions = [];
  if (report && intents.wantsCrm && failedLeadsCount > 0) {
    actions.push({
      id: 'sync_crm_all',
      label: `Retry CRM sync (${failedLeadsCount} failed)`,
      type: 'confirm_sync',
      confirmMessage: `Sync eligible and failed leads to your connected CRM?`
    });
  }
  if (report && (intents.wantsReport || wantsAnyExport)) {
    actions.push({ id: 'open_analytics', label: 'Open Lead Analytics', type: 'console', target: 'analytics' });
    if (failedLeadsCount > 0 && !intents.wantsCrm) {
      actions.push({
        id: 'sync_crm_all',
        label: `Retry CRM sync (${failedLeadsCount} failed)`,
        type: 'confirm_sync',
        confirmMessage: `Sync eligible and failed leads to your connected CRM?`
      });
    }
  }

  const now = new Date().toISOString();
  const userMsg = {
    id: `m_${crypto.randomUUID().slice(0, 8)}`,
    role: 'user',
    text: prompt,
    range,
    createdAt: now
  };
  const sourceTransparency = {
    queriedAt,
    range,
    partial: sources.some((s) => s.partial || s.status === 'error' || s.status === 'partial_error'),
    sources
  };

  const aiMsg = {
    id: `m_${crypto.randomUUID().slice(0, 8)}`,
    role: 'assistant',
    text: reply,
    provider: providerUsed,
    aiGenerated,
    range,
    sourceTransparency,
    kpis: kpiCards,
    charts,
    table,
    recommendations,
    documents,
    actions,
    followUps,
    createdAt: now
  };

  // Persist session in team- & user-scoped app_settings
  const allSessions = await getJsonSetting(sessionsKey(actor.id), []);
  const list = Array.isArray(allSessions) ? allSessions : [];
  const nextSession = {
    ...session,
    title: session.messages.length === 0 ? prompt.slice(0, 60) : session.title,
    updatedAt: now,
    messages: [...(session.messages || []), userMsg, aiMsg].slice(-MAX_MESSAGES_PER_SESSION)
  };
  const updatedList = [nextSession, ...list.filter((s) => s.id !== nextSession.id)].slice(0, MAX_SESSIONS);
  await setJsonSetting(sessionsKey(actor.id), updatedList);

  if (intents.wantsReport || intents.wantsPdf || intents.wantsWord || intents.wantsExcel) {
    await saveAiArtifact(actor.id, {
      id: `art_${crypto.randomUUID().slice(0, 8)}`,
      sessionId: nextSession.id,
      title: `${rangeLabel(range)} Sales Report`,
      range,
      summary: reply.slice(0, 180),
      createdAt: now
    });
  }

  return { session: nextSession, message: aiMsg };
}

export async function generateWordSalesReport(actor, filters = {}) {
  const report = await generateSalesAnalyticsReport(actor, filters);
  const drill = await getAnalyticsDrilldown(actor, { ...filters, metric: 'all', page: 1, pageSize: 200 });
  const period = rangeLabel(report.filters.range);

  const memberRows = report.members
    .map(
      (m) => `<tr>
        <td>${xmlEscape(m.name)}</td>
        <td>${xmlEscape(m.role)}</td>
        <td style="text-align:right">${m.leadsCount}</td>
        <td style="text-align:right">${m.convertedLeads}</td>
        <td style="text-align:right">${m.conversionRate === null ? 'N/A' : `${m.conversionRate}%`}</td>
        <td style="text-align:right">${m.crmSynced}</td>
        <td style="text-align:right">${m.pendingFollowUps}</td>
      </tr>`
    )
    .join('');

  const productRows = report.productDemand
    .map(
      (p) => `<tr>
        <td>${xmlEscape(p.name)}</td>
        <td style="text-align:right">${p.count}</td>
        <td style="text-align:right">${p.converted}</td>
        <td style="text-align:right">${p.highIntent}</td>
      </tr>`
    )
    .join('');

  const leadRows = drill.leads
    .slice(0, 50)
    .map(
      (l) => `<tr>
        <td>${xmlEscape(l.name)}</td>
        <td>${xmlEscape(l.phone || '—')}</td>
        <td>${xmlEscape(l.status)}</td>
        <td>${xmlEscape(l.priority)}</td>
        <td>${xmlEscape(l.crmSyncStatus)}</td>
        <td>${xmlEscape(l.assignedUserName || 'Unassigned')}</td>
      </tr>`
    )
    .join('');

  const html = `<html xmlns:o="urn:schemas-microsoft-com:office:office" xmlns:w="urn:schemas-microsoft-com:office:word" xmlns="http://www.w3.org/TR/REC-html40">
<head><meta charset="utf-8"><title>EasyConnect Sales Report</title>
<style>
  body { font-family: Calibri, Arial, sans-serif; color: #0f172a; line-height: 1.4; }
  h1 { color: #1e293b; border-bottom: 2px solid #2563eb; padding-bottom: 6px; }
  h2 { color: #1e293b; margin-top: 20px; }
  table { border-collapse: collapse; width: 100%; margin-top: 8px; font-size: 11pt; }
  th, td { border: 1px solid #cbd5e1; padding: 6px 8px; text-align: left; }
  th { background: #f1f5f9; }
</style></head>
<body>
  <h1>EasyConnect Sales Performance Report</h1>
  <p><strong>Period:</strong> ${xmlEscape(period)} | <strong>Generated:</strong> ${xmlEscape(new Date().toLocaleString())}${report.organization ? ` | <strong>Organization:</strong> ${xmlEscape(report.organization.name)}` : ''}</p>
  <h2>Executive Summary</h2>
  <p>${report.kpis.totalLeads} lead(s) captured (${report.kpis.newCustomers} new, ${report.kpis.existingCustomers} existing), ${report.kpis.converted} converted (${report.kpis.conversionRate === null ? 'N/A' : `${report.kpis.conversionRate}%`}), ${report.kpis.crmSynced} synced to CRM (${report.kpis.crmFailed} failed), and ${report.kpis.pendingFollowUps} pending follow-up(s).</p>
  <h2>Team Member Performance</h2>
  <table><tr><th>Member</th><th>Role</th><th>Leads</th><th>Converted</th><th>Conv %</th><th>CRM Synced</th><th>Pending Tasks</th></tr>${memberRows || '<tr><td colspan="7">No data</td></tr>'}</table>
  <h2>Product &amp; Service Demand</h2>
  <table><tr><th>Product / Service</th><th>Leads</th><th>Converted</th><th>High Intent</th></tr>${productRows || '<tr><td colspan="4">No product data captured yet</td></tr>'}</table>
  <h2>Recent Leads (up to 50)</h2>
  <table><tr><th>Name</th><th>Phone</th><th>Status</th><th>Priority</th><th>CRM Status</th><th>Owner</th></tr>${leadRows || '<tr><td colspan="6">No leads</td></tr>'}</table>
</body></html>`;

  return {
    contentType: 'application/msword; charset=utf-8',
    filename: `easyconnect-sales-report-${report.filters.range}.doc`,
    body: html
  };
}
