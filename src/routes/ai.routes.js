import { Router } from 'express';
import { z } from 'zod';
import { asyncHandler } from '../utils/errors.js';
import { validate } from '../middleware/validate.js';
import { requireAuth } from '../middleware/auth.js';
import { aiLimiter } from '../middleware/rateLimit.js';
import { aiExtractSchema } from '../validators/schemas.js';
import { analyzeConversation } from '../services/ai/extract.service.js';
import {
  createAiSession,
  deleteAiSession,
  generateWordSalesReport,
  getAiSession,
  listAiArtifacts,
  listAiSessions,
  runAiModeChat
} from '../services/ai/workspace.service.js';

const router = Router();

router.use(requireAuth);

router.post(
  '/extract',
  aiLimiter,
  validate({ body: aiExtractSchema }),
  asyncHandler(async (req, res) => {
    const result = await analyzeConversation(req.body);
    res.json(result);
  })
);

router.get(
  '/sessions',
  asyncHandler(async (req, res) => {
    const sessions = await listAiSessions(req.user.id);
    res.json({ sessions });
  })
);

router.post(
  '/sessions',
  validate({ body: z.object({ title: z.string().trim().max(80).optional() }).default({}) }),
  asyncHandler(async (req, res) => {
    const session = await createAiSession(req.user.id, req.body?.title);
    res.status(201).json({ session });
  })
);

router.get(
  '/sessions/:id',
  asyncHandler(async (req, res) => {
    const session = await getAiSession(req.user.id, req.params.id);
    res.json({ session });
  })
);

router.delete(
  '/sessions/:id',
  asyncHandler(async (req, res) => {
    const result = await deleteAiSession(req.user.id, req.params.id);
    res.json(result);
  })
);

router.get(
  '/artifacts',
  asyncHandler(async (req, res) => {
    const artifacts = await listAiArtifacts(req.user.id);
    res.json({ artifacts });
  })
);

router.post(
  '/chat',
  aiLimiter,
  validate({
    body: z.object({
      sessionId: z.string().max(64).optional().nullable(),
      prompt: z.string().trim().min(1).max(2000),
      range: z.enum(['auto', 'today', '7d', '30d', 'all']).optional(),
      contextText: z.string().max(6000).optional().nullable()
    })
  }),
  asyncHandler(async (req, res) => {
    const range = req.body.range === 'auto' ? undefined : req.body.range;
    const result = await runAiModeChat(req.user, {
      sessionId: req.body.sessionId || null,
      prompt: req.body.prompt,
      range,
      contextText: req.body.contextText || null
    });
    res.json(result);
  })
);

router.get(
  '/document',
  validate({
    query: z.object({
      format: z.enum(['word']).default('word'),
      range: z.enum(['today', '7d', '30d', 'all']).default('30d')
    })
  }),
  asyncHandler(async (req, res) => {
    const doc = await generateWordSalesReport(req.user, { range: req.validatedQuery.range });
    res.setHeader('Content-Type', doc.contentType);
    res.setHeader('Content-Disposition', `attachment; filename="${doc.filename}"`);
    res.send(doc.body);
  })
);

export default router;
