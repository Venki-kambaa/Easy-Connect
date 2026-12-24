import { Router } from 'express';
import crypto from 'node:crypto';
import { z } from 'zod';
import { queryOne } from '../db/pool.js';
import { asyncHandler, badRequest, forbidden, notFound } from '../utils/errors.js';
import { requireAuth, requirePermission } from '../middleware/auth.js';
import { validate } from '../middleware/validate.js';
import { getJsonSetting, setJsonSetting } from '../services/settings.service.js';
import { getCrmStatus } from '../services/crm/index.js';
import { CRM_PROVIDERS } from '../services/crm/providers-config.js';

const router = Router();
router.use(requireAuth);

const DEFAULT_PLANS = [
  {
    id: 'starter',
    name: 'Starter',
    tagline: 'For small teams getting started with WhatsApp CRM capture.',
    monthlyPrice: 0,
    annualPrice: 0,
    limits: { members: 3, crms: 1, leads: 500 },
    features: [
      'Up to 3 team members',
      '1 active CRM connection',
      'Manual & quick-save lead capture',
      'Basic duplicate lead prevention',
      'Standard email support'
    ]
  },
  {
    id: 'growth',
    name: 'Growth',
    tagline: 'For growing sales teams syncing chats & tickets across CRMs.',
    monthlyPrice: 29,
    annualPrice: 23,
    popular: true,
    limits: { members: 25, crms: 5, leads: 10000 },
    features: [
      'Up to 25 team members & managers',
      'All CRM integrations (HubSpot, Zoho, Freshdesk, Salesforce, monday.com)',
      'AI chat analysis & custom field mappings',
      'Multiple teams per organization',
      'Invite links & role-based access controls',
      'Priority support & daily retention automation'
    ]
  },
  {
    id: 'enterprise',
    name: 'Enterprise',
    tagline: 'Custom scale, dedicated infrastructure & security compliance.',
    monthlyPrice: null,
    annualPrice: null,
    limits: { members: null, crms: null, leads: null },
    features: [
      'Unlimited members, teams & organizations',
      'Custom CRM webhook & API integrations',
      'Dedicated database & queue deployment',
      'Extended audit logs & compliance controls',
      'SLA guarantee & dedicated onboarding'
    ]
  }
];

const DEFAULT_FAQS = [
  {
    id: 'phone-detection',
    q: 'Why is the phone number not detected for some saved contacts?',
    a: 'WhatsApp Web hides raw phone numbers for certain saved or privacy-protected contacts in the chat header. Open the contact’s name in WhatsApp to open Contact Info, then click Detect in Capture Contact — or enter the number manually with country code.'
  },
  {
    id: 'duplicate-prevention',
    q: 'How does EasyConnect prevent duplicate leads and CRM tickets?',
    a: 'Both manual and bulk lead creation check normalized phone number, contact ID, and case-insensitive email inside your team. When syncing to HubSpot, Zoho, or Freshdesk, EasyConnect searches existing records and updates linked tickets instead of creating duplicates.'
  },
  {
    id: 'multi-team',
    q: 'Can one organization run multiple teams with different CRMs?',
    a: 'Yes. Organization admins can create and switch between multiple teams in Team & Users. Each team has its own isolated leads, contacts, CRM credentials, active CRM target, and custom field mappings.'
  },
  {
    id: 'rbac-permissions',
    q: 'Who can manage CRM connections and invite teammates?',
    a: 'Both Administrators and Managers can configure CRM connections, field mappings, and create invite links for their team. Only Administrators can switch/create teams across the organization, delete members, or toggle Sales rep visibility settings.'
  },
  {
    id: 'retention-cleanup',
    q: 'Does daily backend cleanup delete records inside my CRM?',
    a: 'Never. The daily retention job only prunes expired auth tokens, completed follow-ups, applied AI drafts, routine logs, and conversations already synced cleanly to your CRM. Permanent records like leads, contacts, notes, users, and CRM configs are never auto-deleted.'
  },
  {
    id: 'theme-sync',
    q: 'How do I switch between Light and Dark themes?',
    a: 'Click the Sun/Moon icon in the side panel header, dashboard header, or WhatsApp Quick Actions bar — or pick your theme in Settings & AI → Appearance. The theme syncs live across every view.'
  }
];

async function getLiveUsage(user) {
  const [membersRow, leadsRow, contactsRow, crmStatuses, orgTeamsRow] = await Promise.all([
    queryOne('SELECT COUNT(*) AS cnt FROM team_users WHERE is_active = 1'),
    queryOne(
      `SELECT COUNT(*) AS total,
              SUM(CASE WHEN crm_sync_status = 'synced' OR (crm_record_id IS NOT NULL AND crm_record_id != '') THEN 1 ELSE 0 END) AS synced
       FROM team_leads`
    ),
    queryOne('SELECT COUNT(*) AS cnt FROM team_contacts'),
    Promise.all(CRM_PROVIDERS.map((provider) => getCrmStatus(provider).catch(() => null))),
    user.organization_id
      ? queryOne('SELECT COUNT(*) AS cnt FROM teams WHERE organization_id = ?', [user.organization_id])
      : Promise.resolve({ cnt: 1 })
  ]);
  const connectedCrms = crmStatuses.filter((status) => status?.connected).length;

  return {
    activeMembers: Number(membersRow?.cnt || 0),
    totalLeads: Number(leadsRow?.total || 0),
    syncedLeads: Number(leadsRow?.synced || 0),
    totalContacts: Number(contactsRow?.cnt || 0),
    connectedCrms,
    totalTeams: Number(orgTeamsRow?.cnt || 1)
  };
}

async function getPlansData(user) {
  const [catalog, subscription, requests, usage] = await Promise.all([
    getJsonSetting('product_plan_catalog', null),
    getJsonSetting('subscription_plan', null),
    getJsonSetting('plan_requests', []),
    getLiveUsage(user)
  ]);

  const plans = Array.isArray(catalog) && catalog.length > 0 ? catalog : DEFAULT_PLANS;
  const currentPlan = subscription && typeof subscription === 'object'
    ? {
        planId: subscription.planId || 'starter',
        billingCycle: subscription.billingCycle || 'monthly',
        status: subscription.status || 'active',
        updatedAt: subscription.updatedAt || null,
        updatedBy: subscription.updatedBy || null
      }
    : { planId: 'starter', billingCycle: 'monthly', status: 'active', updatedAt: null, updatedBy: null };

  const activeDef = plans.find((p) => p.id === currentPlan.planId) || plans[0];

  return {
    plans,
    currentPlan: {
      ...currentPlan,
      name: activeDef?.name || 'Starter',
      limits: activeDef?.limits || { members: 3, crms: 1, leads: 500 }
    },
    usage,
    requests: Array.isArray(requests) ? requests : []
  };
}

const planRequestSchema = z.object({
  planId: z.string().min(1).max(40),
  billingCycle: z.enum(['monthly', 'annual']).default('annual'),
  seats: z.number().int().min(1).max(5000).default(10),
  contactEmail: z.string().email().max(180),
  notes: z.string().max(1000).optional().default('')
});

const planRequestPatchSchema = z.object({
  status: z.enum(['pending', 'contacted', 'approved', 'rejected'])
});

router.get(
  '/plans',
  asyncHandler(async (req, res) => {
    res.json(await getPlansData(req.user));
  })
);

router.post(
  '/plans/request',
  validate({ body: planRequestSchema }),
  asyncHandler(async (req, res) => {
    const data = await getPlansData(req.user);
    const plan = data.plans.find((p) => p.id === req.body.planId);
    if (!plan) throw badRequest('Unknown plan selected', 'PLAN_NOT_FOUND');

    const entry = {
      id: `REQ-${crypto.randomBytes(3).toString('hex').toUpperCase()}`,
      planId: plan.id,
      planName: plan.name,
      billingCycle: req.body.billingCycle,
      seats: req.body.seats,
      contactEmail: req.body.contactEmail.trim(),
      notes: String(req.body.notes || '').trim(),
      status: 'pending',
      requestedBy: {
        id: req.user.id,
        name: req.user.name,
        email: req.user.email,
        role: req.user.role
      },
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };

    const next = [entry, ...data.requests].slice(0, 50);
    await setJsonSetting('plan_requests', next);
    res.status(201).json({ request: entry, requests: next });
  })
);

router.patch(
  '/plans/request/:requestId',
  requirePermission('employees.manage'),
  validate({ body: planRequestPatchSchema }),
  asyncHandler(async (req, res) => {
    const requests = await getJsonSetting('plan_requests', []);
    const list = Array.isArray(requests) ? [...requests] : [];
    const idx = list.findIndex((item) => item.id === req.params.requestId);
    if (idx === -1) throw notFound('Plan request not found', 'PLAN_REQUEST_NOT_FOUND');

    list[idx] = {
      ...list[idx],
      status: req.body.status,
      updatedAt: new Date().toISOString(),
      reviewedBy: req.user.name
    };
    await setJsonSetting('plan_requests', list);

    if (req.body.status === 'approved') {
      await setJsonSetting('subscription_plan', {
        planId: list[idx].planId,
        billingCycle: list[idx].billingCycle,
        status: 'active',
        updatedAt: new Date().toISOString(),
        updatedBy: req.user.name
      });
    }

    res.json(await getPlansData(req.user));
  })
);

const ticketCreateSchema = z.object({
  category: z.enum(['technical', 'crm', 'billing', 'feature']).default('technical'),
  priority: z.enum(['low', 'normal', 'high']).default('normal'),
  subject: z.string().trim().min(3).max(160),
  message: z.string().trim().min(5).max(3000),
  diagnostics: z.string().max(4000).nullable().optional()
});

const ticketPatchSchema = z.object({
  status: z.enum(['open', 'in_progress', 'resolved', 'closed'])
});

router.get(
  '/support',
  asyncHandler(async (req, res) => {
    const [ticketsRaw, faqsRaw, usage, crm] = await Promise.all([
      getJsonSetting('support_tickets', []),
      getJsonSetting('support_faqs', null),
      getLiveUsage(req.user),
      getCrmStatus()
    ]);

    const tickets = Array.isArray(ticketsRaw) ? ticketsRaw : [];
    const faqs = Array.isArray(faqsRaw) && faqsRaw.length > 0 ? faqsRaw : DEFAULT_FAQS;

    res.json({
      tickets,
      faqs,
      status: {
        apiOk: true,
        uptimeSeconds: Math.floor(process.uptime()),
        activeCrmProvider: crm?.provider || null,
        activeCrmLabel: crm?.label || 'Not configured',
        activeCrmConnected: Boolean(crm?.connected),
        connectedCrms: usage.connectedCrms,
        activeMembers: usage.activeMembers,
        totalLeads: usage.totalLeads,
        syncedLeads: usage.syncedLeads,
        checkedAt: new Date().toISOString()
      }
    });
  })
);

router.post(
  '/support/tickets',
  validate({ body: ticketCreateSchema }),
  asyncHandler(async (req, res) => {
    const existing = await getJsonSetting('support_tickets', []);
    const list = Array.isArray(existing) ? existing : [];

    const ticket = {
      id: `SUP-${crypto.randomBytes(3).toString('hex').toUpperCase()}`,
      category: req.body.category,
      priority: req.body.priority,
      subject: req.body.subject,
      message: req.body.message,
      diagnostics: req.body.diagnostics || null,
      status: 'open',
      createdBy: {
        id: req.user.id,
        name: req.user.name,
        email: req.user.email,
        role: req.user.role
      },
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };

    const next = [ticket, ...list].slice(0, 100);
    await setJsonSetting('support_tickets', next);
    res.status(201).json({ ticket, tickets: next });
  })
);

router.patch(
  '/support/tickets/:ticketId',
  validate({ body: ticketPatchSchema }),
  asyncHandler(async (req, res) => {
    const existing = await getJsonSetting('support_tickets', []);
    const list = Array.isArray(existing) ? [...existing] : [];
    const idx = list.findIndex((t) => t.id === req.params.ticketId);
    if (idx === -1) throw notFound('Support ticket not found', 'TICKET_NOT_FOUND');

    const isOwner = list[idx].createdBy?.id === req.user.id;
    const canManage = req.user.permissions.includes('employees.manage') || req.user.role === 'manager';
    if (!isOwner && !canManage) {
      throw forbidden('You do not have permission to update this ticket', 'ROLE_FORBIDDEN');
    }

    list[idx] = {
      ...list[idx],
      status: req.body.status,
      updatedAt: new Date().toISOString(),
      updatedBy: req.user.name
    };
    await setJsonSetting('support_tickets', list);
    res.json({ ticket: list[idx], tickets: list });
  })
);

router.delete(
  '/support/tickets/:ticketId',
  asyncHandler(async (req, res) => {
    const existing = await getJsonSetting('support_tickets', []);
    const list = Array.isArray(existing) ? existing : [];
    const target = list.find((t) => t.id === req.params.ticketId);
    if (!target) throw notFound('Support ticket not found', 'TICKET_NOT_FOUND');

    const isOwner = target.createdBy?.id === req.user.id;
    const isAdmin = req.user.permissions.includes('employees.manage');
    if (!isOwner && !isAdmin) {
      throw forbidden('You do not have permission to delete this ticket', 'ROLE_FORBIDDEN');
    }

    const next = list.filter((t) => t.id !== req.params.ticketId);
    await setJsonSetting('support_tickets', next);
    res.json({ ok: true, tickets: next });
  })
);

export default router;
