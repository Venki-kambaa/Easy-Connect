import { Router } from 'express';
import { asyncHandler, forbidden, notFound } from '../utils/errors.js';
import { validate } from '../middleware/validate.js';
import { requireAuth, requirePermission } from '../middleware/auth.js';
import {
  contactIdParamSchema,
  idParamSchema,
  leadCreateSchema,
  leadListQuerySchema,
  leadUpdateSchema,
  noteSchema
} from '../validators/schemas.js';
import { z } from 'zod';
import {
  addLeadNote,
  autoTrackChat,
  bulkCreateLeads,
  createLead,
  deleteLead,
  getLatestLeadForContact,
  getLeadDetail,
  listLeads,
  listLeadsNeedingName,
  updateLead
} from '../services/lead.service.js';
import { syncLead } from '../services/crm/index.js';
import { getChatSyncSettings } from '../services/settings.service.js';
import { analyzeConversation } from '../services/ai/extract.service.js';
import { query } from '../db/pool.js';
import { isTransientCrmError, logSyncStage, sanitizeErrorMessage } from '../utils/sync-logger.js';

const router = Router();

router.use(requireAuth);

router.get(
  '/',
  validate({ query: leadListQuerySchema }),
  asyncHandler(async (req, res) => {
    res.json(await listLeads(req.validatedQuery, req.user));
  })
);

router.get(
  '/needs-attention',
  asyncHandler(async (_req, res) => {
    const items = await listLeadsNeedingName();
    res.json({ items, count: items.length });
  })
);

router.get(
  '/auto-track/dashboard',
  asyncHandler(async (req, res) => {
    const [settings, attentionItems, allLeads, recentActivities, dupRows] = await Promise.all([
      getChatSyncSettings(req.user.id),
      listLeadsNeedingName(),
      query(
        `SELECT id, contact_id AS contactId, name, phone, email, company,
                status, priority, lead_type AS leadType, next_action AS nextAction,
                crm_provider AS crmProvider, crm_sync_status AS crmSyncStatus,
                crm_sync_error AS crmSyncError, crm_record_id AS crmRecordId,
                created_at AS createdAt, updated_at AS updatedAt
         FROM team_leads
         ORDER BY updated_at DESC, id DESC
         LIMIT 200`
      ),
      query(
        `SELECT id, lead_id AS leadId, contact_id AS contactId, type, description, created_at AS createdAt
         FROM team_activities
         ORDER BY id DESC
         LIMIT 20`
      ),
      query(
        `SELECT phone_normalized AS phone, COUNT(*) AS cnt
         FROM team_leads
         WHERE phone_normalized IS NOT NULL AND phone_normalized != ''
         GROUP BY phone_normalized
         HAVING COUNT(*) > 1`
      )
    ]);

    const syncedRecords = allLeads.filter((l) => l.crmSyncStatus === 'synced' && l.crmRecordId);
    const failedRecords = allLeads.filter((l) => l.crmSyncStatus === 'failed');
    const missingFieldRecords = failedRecords
      .filter((f) => /missing required/i.test(String(f.crmSyncError || '')))
      .map((f) => ({
        id: f.id,
        contactId: f.contactId,
        name: f.name,
        phone: f.phone,
        crmProvider: f.crmProvider,
        crmSyncStatus: f.crmSyncStatus,
        crmSyncError: f.crmSyncError,
        createdAt: f.createdAt,
        updatedAt: f.updatedAt,
        kind: 'lead',
        reason: 'missing_required_fields',
        key: `missing-${f.id}`
      }));
    const pendingRecords = allLeads.filter(
      (l) =>
        l.crmSyncStatus === 'pending' ||
        l.crmSyncStatus === 'not_synced' ||
        (!l.crmSyncStatus && !l.crmRecordId)
    );
    const duplicateCount = dupRows.reduce((sum, r) => sum + Math.max(0, Number(r.cnt || 0) - 1), 0);

    // Deduplicate leads that both need a real name and have missing required CRM fields
    const attentionKeys = new Set();
    const combinedAttention = [];
    for (const item of attentionItems) {
      const leadKey = item.kind === 'lead' ? `lead:${item.id}` : `contact:${item.contactId || item.id}`;
      if (attentionKeys.has(leadKey)) continue;
      attentionKeys.add(leadKey);
      combinedAttention.push(item);
    }
    for (const item of missingFieldRecords) {
      const leadKey = `lead:${item.id}`;
      if (attentionKeys.has(leadKey)) continue;
      attentionKeys.add(leadKey);
      combinedAttention.push(item);
    }

    res.json({
      counts: {
        totalTracked: allLeads.length,
        synced: syncedRecords.length,
        needsAttention: combinedAttention.length,
        pending: pendingRecords.length,
        failed: failedRecords.length,
        duplicates: duplicateCount
      },
      syncedRecords: syncedRecords.slice(0, 25),
      attentionRecords: combinedAttention.slice(0, 30),
      pendingRecords: pendingRecords.slice(0, 25),
      failedRecords: failedRecords.slice(0, 25),
      recentActivities,
      settings
    });
  })
);

router.post(
  '/',
  validate({ body: leadCreateSchema }),
  asyncHandler(async (req, res) => {
    res.status(201).json({ lead: await createLead(req.body, req.user) });
  })
);

router.post(
  '/bulk',
  validate({ body: z.object({ leads: z.array(leadCreateSchema).min(1).max(200) }) }),
  asyncHandler(async (req, res) => {
    res.json(await bulkCreateLeads(req.body.leads, req.user));
  })
);

router.get(
  '/by-contact/:contactId',
  validate({ params: contactIdParamSchema }),
  asyncHandler(async (req, res) => {
    const lead = await getLatestLeadForContact(req.validatedParams.contactId);
    res.json({ lead });
  })
);

router.get(
  '/:id',
  validate({ params: idParamSchema }),
  asyncHandler(async (req, res) => {
    res.json({ lead: await getLeadDetail(req.validatedParams.id, req.user) });
  })
);

router.patch(
  '/:id',
  validate({ params: idParamSchema, body: leadUpdateSchema }),
  asyncHandler(async (req, res) => {
    res.json({ lead: await updateLead(req.validatedParams.id, req.body, req.user) });
  })
);

router.delete(
  '/:id',
  requirePermission('leads.delete'),
  validate({ params: idParamSchema }),
  asyncHandler(async (req, res) => {
    await deleteLead(req.validatedParams.id, req.user);
    res.status(204).end();
  })
);

router.post(
  '/:id/notes',
  validate({ params: idParamSchema, body: noteSchema }),
  asyncHandler(async (req, res) => {
    res.status(201).json({ lead: await addLeadNote(req.validatedParams.id, req.body, req.user) });
  })
);

const autoTrackSchema = z.object({
  isGroup: z.boolean(),
  waName: z.string().trim().max(190).nullable().optional(),
  phoneNumber: z.string().trim().max(40).nullable().optional(),
  profilePicUrl: z.string().trim().max(1000).nullable().optional(),
  autoCreateLeads: z.boolean().optional(),
  autoSyncToCrm: z.boolean().optional(),
  messages: z
    .array(
      z.object({
        id: z.string().max(120).optional(),
        from: z.string().max(30),
        text: z.string().max(4000),
        timestamp: z.string().max(80).nullable().optional(),
        author: z.string().max(120).nullable().optional()
      })
    )
    .max(100)
    .optional()
});

router.post(
  '/auto-track',
  validate({ body: autoTrackSchema }),
  asyncHandler(async (req, res) => {
    const settings = await getChatSyncSettings(req.user.id);
    logSyncStage('capture_received', {
      teamId: req.user.team_id ?? null,
      userId: req.user.id,
      isGroup: req.body.isGroup,
      hasPhone: Boolean(req.body.phoneNumber),
      messageCount: (req.body.messages || []).length
    });
    if (!settings.autoTrackEnabled || (settings.skipGroups && req.body.isGroup)) {
      logSyncStage('eligibility_rejected', {
        teamId: req.user.team_id ?? null,
        userId: req.user.id,
        autoTrackEnabled: settings.autoTrackEnabled,
        skipGroups: settings.skipGroups,
        isGroup: req.body.isGroup
      }, 'warn');
      throw forbidden('Automatic tracking is disabled for this chat.', 'TRACKING_DISABLED');
    }
    const messages = (req.body.messages || []).slice(-settings.messageLimit)
      .map(message => settings.includeTimestamps ? message : { ...message, timestamp: null });
    const defaultRecordType =
      settings.defaultRecordType && settings.defaultRecordType !== 'auto'
        ? settings.defaultRecordType
        : null;
    const result = await autoTrackChat(
      {
        ...req.body,
        messages,
        defaultRecordType,
        autoCreateLeads: settings.autoCreateLeads && req.body.autoCreateLeads === true
      },
      req.user
    );
    logSyncStage('local_save', {
      teamId: req.user.team_id ?? null,
      leadId: result.lead?.id ?? null,
      created: Boolean(result.created),
      skipped: Boolean(result.skipped),
      needsNameAttention: Boolean(result.needsNameAttention)
    });

    // Stage 2: AI Understand (opt-in; gracefully falls back to local parser, never blocks capture)
    let aiInsights = null;
    if (settings.aiAutoExtract && result.lead?.id && messages.length > 0) {
      try {
        const analysis = await analyzeConversation({
          messages: messages.map((m, idx) => ({
            id: m.id || `m-${idx}`,
            from: ['business', 'agent'].includes(String(m.from || '').toLowerCase()) ? 'business' : 'customer',
            text: m.text,
            ...(m.timestamp ? { timestamp: m.timestamp } : {})
          })),
          contact: {
            name: req.body.waName || result.lead.name || null,
            phoneNumber: req.body.phoneNumber || result.lead.phone || null
          }
        });
        const ext = analysis?.extraction || {};
        const patch = {};
        if (!result.lead.email && ext.customer?.email) patch.email = ext.customer.email;
        if (!result.lead.company && ext.customer?.company) patch.company = ext.customer.company;
        if (!result.lead.productService && ext.enquiry?.productName) patch.productService = ext.enquiry.productName;
        if (!result.lead.requirements && ext.enquiry?.requirements) patch.requirements = ext.enquiry.requirements;
        if (!result.lead.budget && ext.enquiry?.budget) patch.budget = ext.enquiry.budget;
        if (!result.lead.quantity && ext.enquiry?.quantity) patch.quantity = ext.enquiry.quantity;
        if (!result.lead.timeline && ext.enquiry?.purchaseTimeline) patch.timeline = ext.enquiry.purchaseTimeline;
        if (!result.lead.intent && ext.sales?.customerIntent) patch.intent = ext.sales.customerIntent;
        if (!result.lead.nextAction && ext.intelligence?.nextAction) patch.nextAction = ext.intelligence.nextAction;
        if (ext.sales?.priority && result.lead.priority === 'medium') patch.priority = ext.sales.priority;
        if (settings.defaultRecordType && settings.defaultRecordType !== 'auto' && !result.lead.leadType) {
          patch.leadType = settings.defaultRecordType;
        } else if (!result.lead.leadType && ext.sales?.leadType) {
          patch.leadType = ext.sales.leadType;
        }

        if (Object.keys(patch).length > 0) {
          result.lead = await updateLead(result.lead.id, patch, req.user);
        }

        aiInsights = {
          provider: analysis?.meta?.provider || 'local-parser',
          summary: ext.intelligence?.summary || null,
          nextAction: ext.intelligence?.nextAction || null,
          buyingIntent: ext.sales?.buyingInterest || ext.intelligence?.purchaseReadiness || null,
          priority: ext.sales?.priority || null,
          recordType: patch.leadType || result.lead.leadType || 'lead'
        };
      } catch {
        // AI extraction is best-effort and must never break chat capture
      }
    }

    // Stage 3 & 4: Validate + Auto Sync (respecting approval mode)
    const approvalRequired = settings.syncMode === 'approval';
    const shouldSync =
      !approvalRequired &&
      settings.autoSyncToCrm &&
      req.body.autoSyncToCrm === true &&
      result.lead?.id;

    let synced = false;
    let skippedDuplicate = false;
    let syncError = null;
    let syncErrorCode = null;
    let retryable = false;
    let missingFields = [];
    logSyncStage('sync_decision', {
      teamId: req.user.team_id ?? null,
      leadId: result.lead?.id ?? null,
      shouldSync: Boolean(shouldSync),
      approvalRequired,
      autoSyncToCrm: settings.autoSyncToCrm,
      requestAutoSync: req.body.autoSyncToCrm === true
    });
    if (shouldSync) {
      try {
        const syncResult = await syncLead(result.lead.id, req.user);
        result.lead = await getLeadDetail(result.lead.id, req.user);
        if (syncResult?.skippedDuplicate) {
          skippedDuplicate = true;
          synced = false;
        } else {
          synced = Boolean(syncResult?.synced && syncResult?.crmRecordId);
        }
      } catch (err) {
        syncError = sanitizeErrorMessage(err.message);
        syncErrorCode = err.code || 'CRM_SYNC_FAILED';
        retryable = err.retryable !== undefined ? Boolean(err.retryable) : isTransientCrmError(err);
        missingFields = Array.isArray(err.missingFields) ? err.missingFields : [];
        logSyncStage('auto_track_sync_exception', {
          teamId: req.user.team_id ?? null,
          leadId: result.lead?.id ?? null,
          code: syncErrorCode,
          retryable,
          missingCount: missingFields.length,
          error: syncError
        }, 'warn');
      }
    }
    const needsAttention = syncErrorCode === 'CRM_REQUIRED_FIELDS_MISSING' && missingFields.length > 0;
    res.status(result.created ? 201 : 200).json({
      ...result,
      synced,
      skippedDuplicate,
      pendingApproval: Boolean(approvalRequired && settings.autoSyncToCrm && result.lead?.id),
      needsAttention,
      missingFields,
      syncErrorCode,
      syncError,
      retryable,
      aiInsights
    });
  })
);

router.post(
  '/:id/sync',
  validate({ params: idParamSchema }),
  asyncHandler(async (req, res) => {
    const result = await syncLead(req.validatedParams.id, req.user);
    res.json({ sync: result, lead: await getLeadDetail(req.validatedParams.id, req.user) });
  })
);

export default router;
