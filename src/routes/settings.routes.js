import { Router } from 'express';
import { asyncHandler, forbidden } from '../utils/errors.js';
import { validate } from '../middleware/validate.js';
import { requireAuth, requirePermission } from '../middleware/auth.js';
import { getRetentionSummaryForTeam, runRetentionCleanup } from '../services/retention.service.js';
import { query } from '../db/pool.js';
import { aiSettingsSchema } from '../validators/schemas.js';
import { z } from 'zod';
import {
  getPublicSettings,
  getRepAccessSettings,
  saveAiProviderConfig,
  saveChatSyncSettings,
  saveRepAccessSettings,
  testAiProviderConnection
} from '../services/settings.service.js';
import { getCrmStatus, getFieldMappings } from '../services/crm/index.js';

const router = Router();

router.use(requireAuth);

router.get(
  '/',
  asyncHandler(async (req, res) => {
    const canManageIntegrations = req.user.permissions.includes('integrations.manage');
    const [settings, crm, allMappings] = await Promise.all([
      getPublicSettings(req.user.id),
      getCrmStatus(),
      getFieldMappings()
    ]);
    const fieldMappings = canManageIntegrations ? allMappings : [];
    const requiredFields = [
      ...new Set(
        (allMappings || [])
          .filter((row) => Boolean(row.isRequired ?? row.is_required))
          .map((row) => row.localField || row.local_field)
          .filter(Boolean)
      )
    ];
    const canViewCrmDetails = canManageIntegrations || Boolean(settings.repAccess?.allowRepCrmView);
    const safeCrm = canViewCrmDetails
      ? crm
      : { provider: crm.provider, label: crm.label, configured: Boolean(crm.configured), connected: Boolean(crm.connected) };
    res.json({
      settings: { ...settings, crm: { provider: safeCrm.provider, configured: safeCrm.configured } },
      crm: safeCrm,
      fieldMappings,
      requiredFields
    });
  })
);

router.patch(
  '/ai',
  validate({ body: aiSettingsSchema }),
  asyncHandler(async (req, res) => {
    if (!req.user.permissions.includes('integrations.manage')) throw forbidden('Only administrators and managers can change AI settings', 'ROLE_FORBIDDEN');
    const provider = req.body.provider || 'gemini';
    await saveAiProviderConfig(provider, {
      model: req.body.model,
      apiKey: req.body.apiKey,
      baseUrl: req.body.baseUrl,
      setActive: req.body.setActive ?? true
    });
    res.json({ settings: await getPublicSettings(req.user.id) });
  })
);

router.post(
  '/ai/test',
  asyncHandler(async (req, res) => {
    if (!req.user.permissions.includes('integrations.manage')) throw forbidden('Only administrators and managers can test AI settings', 'ROLE_FORBIDDEN');
    res.json(await testAiProviderConnection(req.body?.provider));
  })
);

const chatSyncSettingsSchema = z.object({
  autoTrackEnabled: z.boolean().optional(),
  autoCreateLeads: z.boolean().optional(),
  autoSyncToCrm: z.boolean().optional(),
  aiAutoExtract: z.boolean().optional(),
  syncMode: z.enum(['auto', 'approval']).optional(),
  defaultRecordType: z.enum(['auto', 'lead', 'contact', 'ticket', 'deal']).optional(),
  duplicateRule: z.enum(['update', 'skip', 'flag']).optional(),
  skipGroups: z.boolean().optional(),
  minMessages: z.number().int().min(1).max(20).optional(),
  messageLimit: z.number().int().min(5).max(100).optional(),
  includeTimestamps: z.boolean().optional(),
  syncIntervalSeconds: z.number().int().min(5).max(120).optional()
});

router.patch(
  '/chat-sync',
  validate({ body: chatSyncSettingsSchema }),
  asyncHandler(async (req, res) => {
    const chatSync = await saveChatSyncSettings(req.user.id, req.body);
    res.json({ chatSync, settings: await getPublicSettings(req.user.id) });
  })
);

const repAccessSchema = z.object({
  allowRepCrmView: z.boolean().optional(),
  allowRepOwnAnalytics: z.boolean().optional()
});

router.get(
  '/rep-access',
  asyncHandler(async (_req, res) => {
    res.json({ repAccess: await getRepAccessSettings() });
  })
);

router.patch(
  '/rep-access',
  requirePermission('employees.manage'),
  validate({ body: repAccessSchema }),
  asyncHandler(async (req, res) => {
    res.json({ repAccess: await saveRepAccessSettings(req.body) });
  })
);

router.get(
  '/retention/preview',
  requirePermission('employees.manage'),
  asyncHandler(async (req, res) => {
    res.json(await getRetentionSummaryForTeam(req.user.team_id));
  })
);

router.post(
  '/retention/run',
  requirePermission('employees.manage'),
  asyncHandler(async (req, res) => {
    const dryRun = Boolean(req.body?.dryRun);
    const report = await runRetentionCleanup({ dryRun, teamId: req.user.team_id });
    if (!dryRun) {
      await query(
        `INSERT INTO activities (user_id, type, description, metadata)
         VALUES (?, 'retention_cleanup', ?, ?)`,
        [
          req.user.id,
          `Manual retention cleanup removed ${report.total} expired backend records`,
          JSON.stringify({ total: report.total, removed: report.removed, policyDays: report.policyDays })
        ]
      );
    }
    res.json(report);
  })
);

export default router;
