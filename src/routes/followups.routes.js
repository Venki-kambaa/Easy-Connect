import { Router } from 'express';
import { asyncHandler } from '../utils/errors.js';
import { validate } from '../middleware/validate.js';
import { requireAuth } from '../middleware/auth.js';
import { followUpCreateSchema, followUpListQuerySchema, followUpUpdateSchema, idParamSchema } from '../validators/schemas.js';
import { createFollowUp, listFollowUps, updateFollowUp } from '../services/followup.service.js';

const router = Router();

router.use(requireAuth);

router.get(
  '/',
  validate({ query: followUpListQuerySchema }),
  asyncHandler(async (req, res) => {
    res.json({ followUps: await listFollowUps(req.validatedQuery, req.user) });
  })
);

router.post(
  '/',
  validate({ body: followUpCreateSchema }),
  asyncHandler(async (req, res) => {
    res.status(201).json({ followUp: await createFollowUp(req.body, req.user) });
  })
);

router.patch(
  '/:id',
  validate({ params: idParamSchema, body: followUpUpdateSchema }),
  asyncHandler(async (req, res) => {
    res.json({ followUp: await updateFollowUp(req.validatedParams.id, req.body, req.user) });
  })
);

export default router;
