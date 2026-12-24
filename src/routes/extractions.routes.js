import { Router } from 'express';
import { z } from 'zod';
import { asyncHandler } from '../utils/errors.js';
import { validate } from '../middleware/validate.js';
import { requireAuth } from '../middleware/auth.js';
import { extractionCreateSchema, extractionUpdateSchema, idParamSchema } from '../validators/schemas.js';
import {
  getExtraction,
  listExtractions,
  saveExtraction,
  updateExtraction
} from '../services/extraction.service.js';

const router = Router();

router.use(requireAuth);

const listQuerySchema = z.object({
  contactId: z.coerce.number().int().positive().optional(),
  leadId: z.coerce.number().int().positive().optional(),
  status: z.enum(['draft', 'applied', 'discarded']).optional()
});

router.get(
  '/',
  validate({ query: listQuerySchema }),
  asyncHandler(async (req, res) => {
    res.json({ extractions: await listExtractions(req.validatedQuery) });
  })
);

router.post(
  '/',
  validate({ body: extractionCreateSchema }),
  asyncHandler(async (req, res) => {
    res.status(201).json({ extraction: await saveExtraction(req.body, req.user) });
  })
);

router.get(
  '/:id',
  validate({ params: idParamSchema }),
  asyncHandler(async (req, res) => {
    res.json({ extraction: await getExtraction(req.validatedParams.id) });
  })
);

router.patch(
  '/:id',
  validate({ params: idParamSchema, body: extractionUpdateSchema }),
  asyncHandler(async (req, res) => {
    res.json({ extraction: await updateExtraction(req.validatedParams.id, req.body, req.user) });
  })
);

export default router;
