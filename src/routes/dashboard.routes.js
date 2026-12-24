import { z } from 'zod';
import { employeeReport } from '../services/employee-report.service.js';
import { Router } from 'express';
import { asyncHandler } from '../utils/errors.js';
import { validate } from '../middleware/validate.js';
import { requireAuth } from '../middleware/auth.js';
import { dashboardQuerySchema, LEAD_STATUSES } from '../validators/schemas.js';
import { getDashboardStats } from '../services/dashboard.service.js';

const router = Router();

router.use(requireAuth);

router.get(
  '/stats',
  validate({ query: dashboardQuerySchema }),
  asyncHandler(async (req, res) => {
    res.json(await getDashboardStats(req.validatedQuery, req.user));
  })
);

router.get('/employees', validate({ query: z.object({
  view: z.enum(['summary','activity','access','analytics','leads']).default('activity'),
  managerId: z.coerce.number().int().positive().optional(),
  unassigned: z.literal('1').optional(),
  status: z.enum(['all','open', ...LEAD_STATUSES]).default('all'),
  basis: z.enum(['owner','creator']).default('owner'),
  range: z.enum(['today','7d','30d','all']).default('all'),
  employeeId: z.coerce.number().int().positive().optional(),
  filter: z.enum(['all','crm','lead','note']).default('all'),
  page: z.coerce.number().int().min(1).max(1000000).default(1)
}) }), asyncHandler(async (req, res) => {
  res.json(await employeeReport(req.user, req.validatedQuery));
}));

export default router;
