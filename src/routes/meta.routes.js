import { Router } from 'express';
import { asyncHandler } from '../utils/errors.js';
import { pingDatabase, queryOne } from '../db/pool.js';
import { config } from '../config/env.js';
import { CRM_PROVIDERS } from '../services/crm/providers-config.js';
import { getCrmStatus } from '../services/crm/index.js';

const router = Router();

router.get('/health', async (_req, res) => {
  let database = 'ok';
  let registrationOpen = false;
  try {
    await pingDatabase();
    registrationOpen = config.allowPublicRegistration || !(await queryOne('SELECT id FROM users LIMIT 1'));
  } catch {
    database = 'unavailable';
  }
  const crm = database === 'ok' ? await getCrmStatus().catch(() => null) : null;
  res.status(database === 'ok' ? 200 : 503).json({
    service: 'whatsapp-crm-backend',
    registrationOpen,
    status: database === 'ok' ? 'ok' : 'degraded',
    database,
    aiConfigured: Boolean(config.ai.apiKey),
    crmConfigured: Boolean(crm?.configured),
    time: new Date().toISOString()
  });
});

router.get(
  '/info',
  asyncHandler(async (_req, res) => {
    res.json({
      name: 'EasyConnect API',
      version: '1.0.0',
      aiProvider: 'gemini',
      crmProviders: CRM_PROVIDERS
    });
  })
);

export default router;
