import { Router } from 'express';
import { z } from 'zod';
import { asyncHandler } from '../utils/errors.js';
import { validate } from '../middleware/validate.js';
import { requireAuth } from '../middleware/auth.js';
import { LEAD_STATUSES } from '../validators/schemas.js';
import {
  exportSalesReport,
  generateAiSalesReport,
  generateSalesAnalyticsReport,
  getAnalyticsDrilldown
} from '../services/sales-analytics.service.js';

const router = Router();
router.use(requireAuth);

const baseFilterSchema = z.object({
  range: z.enum(['today', '7d', '30d', 'all', 'custom']).default('all'),
  from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  teamId: z.string().regex(/^(all|\d+)$/).optional(),
  employeeId: z.coerce.number().int().positive().optional(),
  managerId: z.coerce.number().int().positive().optional(),
  basis: z.enum(['owner', 'creator']).default('owner'),
  crmProvider: z.string().max(40).optional(),
  status: z.enum(['all', 'open', ...LEAD_STATUSES]).default('all'),
  priority: z.enum(['all', 'low', 'medium', 'high', 'urgent']).default('all'),
  conversionStatus: z.enum(['all', 'open', 'converted', 'lost']).default('all')
});

const drilldownSchema = baseFilterSchema.extend({
  metric: z
    .enum([
      'all',
      'new_customers',
      'existing_customers',
      'crm_synced',
      'crm_pending',
      'crm_failed',
      'incomplete',
      'high_intent',
      'high_priority',
      'converted',
      'lost',
      'open',
      'pending_followups',
      'conversations',
      'updated',
      'product',
      'day'
    ])
    .default('all'),
  value: z.string().max(190).optional(),
  page: z.coerce.number().int().min(1).max(10000).default(1),
  pageSize: z.coerce.number().int().min(5).max(50).default(15)
});

const exportSchema = baseFilterSchema.extend({
  format: z.enum(['csv', 'excel']).default('csv')
});

router.get(
  '/report',
  validate({ query: baseFilterSchema }),
  asyncHandler(async (req, res) => {
    res.json(await generateSalesAnalyticsReport(req.user, req.validatedQuery));
  })
);

router.get(
  '/drilldown',
  validate({ query: drilldownSchema }),
  asyncHandler(async (req, res) => {
    res.json(await getAnalyticsDrilldown(req.user, req.validatedQuery));
  })
);

router.post(
  '/ai-report',
  validate({ body: baseFilterSchema }),
  asyncHandler(async (req, res) => {
    res.json(await generateAiSalesReport(req.user, req.body));
  })
);

router.get(
  '/export',
  validate({ query: exportSchema }),
  asyncHandler(async (req, res) => {
    const file = await exportSalesReport(req.user, req.validatedQuery, req.validatedQuery.format);
    res.setHeader('Content-Type', file.contentType);
    res.setHeader('Content-Disposition', `attachment; filename="${file.filename}"`);
    res.send(file.body);
  })
);

export default router;
