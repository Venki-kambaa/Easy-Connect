import { query } from '../db/pool.js';
import { parseJson } from '../utils/json.js';
import { encryptSecret } from '../utils/crypto.js';
import { getJsonSetting, getRepAccessSettings, setJsonSetting } from '../services/settings.service.js';
import { Router } from 'express';
import { asyncHandler, badRequest, forbidden, serviceUnavailable } from '../utils/errors.js';
import { validate } from '../middleware/validate.js';
import { requireAuth, requirePermission } from '../middleware/auth.js';
import { getPublicZohoConfig, saveZohoConfig, zohoConfigSchema } from '../services/crm/zoho-config.js';
import {
  CRM_PROVIDERS,
  getActiveCrmProvider,
  getPublicProviderConfig,
  saveProviderConfig,
  setActiveCrmProvider,
  testProviderConnection
} from '../services/crm/providers-config.js';
import {
  crmImportSchema,
  crmSearchQuerySchema,
  fieldMappingUpdateSchema
} from '../validators/schemas.js';
import {
  createZohoAuthUrl,
  disconnectCrm,
  getCrmStatus,
  getFieldMappings,
  handleZohoCallback,
  importCrmRecord,
  saveFieldMappings,
  searchCrm,
  syncAllLeads,
  testCrmConnection
} from '../services/crm/index.js';

const router = Router();

router.get(
  '/oauth/zoho/callback',
  asyncHandler(async (req, res) => {
    try {
      await handleZohoCallback({
        code: req.query.code,
        state: req.query.state,
        error: req.query.error,
        accountsServer: req.query['accounts-server']
      });
      res.redirect('/api/crm/oauth/result?status=success');
    } catch (error) {
      res.redirect(`/api/crm/oauth/result?status=error&message=${encodeURIComponent(error.message)}`);
    }
  })
);

router.get('/oauth/result', (req, res) => {
  const success = req.query.status === 'success';
  const message = success
    ? 'Zoho CRM is now connected. You can close this tab and return to the EasyConnect panel.'
    : `Connection failed: ${String(req.query.message || 'Unknown error')}`;
  res.type('html').send(`<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>EasyConnect — CRM connection</title>
    <style>
      body { font-family: system-ui, -apple-system, "Segoe UI", sans-serif; background:#f8fafc; color:#0f172a;
        display:flex; align-items:center; justify-content:center; min-height:100vh; margin:0; }
      .card { background:#fff; border:1px solid #e2e8f0; border-radius:16px; padding:40px; max-width:460px;
        box-shadow:0 10px 30px rgba(15,23,42,.08); text-align:center; }
      .badge { width:56px; height:56px; border-radius:50%; margin:0 auto 18px; display:flex; align-items:center;
        justify-content:center; font-size:26px; background:${success ? '#d1fae5' : '#fee2e2'}; }
      h1 { font-size:20px; margin:0 0 10px; }
      p { color:#475569; line-height:1.55; margin:0; font-size:14px; }
    </style>
  </head>
  <body>
    <div class="card">
      <div class="badge">${success ? '✓' : '!'}</div>
      <h1>${success ? 'CRM connected' : 'Could not connect CRM'}</h1>
      <p>${message.replace(/[<>&"]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;' })[c])}</p>
    </div>
  </body>
</html>`);
});

router.use(requireAuth);

router.get('/zoho/config', requirePermission('integrations.manage'), asyncHandler(async (_req, res) => {
  res.json({ configuration: await getPublicZohoConfig() });
}));

router.put('/zoho/config', requirePermission('integrations.manage'), validate({ body: zohoConfigSchema }), asyncHandler(async (req, res) => {
  res.json({ configuration: await saveZohoConfig(req.body) });
}));

router.get('/providers/:provider/config', requirePermission('integrations.manage'), asyncHandler(async (req, res) => {
  res.json({ configuration: await getPublicProviderConfig(req.params.provider) });
}));

router.put('/providers/:provider/config', requirePermission('integrations.manage'), asyncHandler(async (req, res) => {
  res.json({ configuration: await saveProviderConfig(req.params.provider, req.body) });
}));

router.post('/providers/:provider/test', requirePermission('integrations.manage'), asyncHandler(async (req, res) => {
  res.json(await testProviderConnection(req.params.provider));
}));

router.get('/custom', requirePermission('integrations.manage'), asyncHandler(async (_req, res) => {
  const stored = await getJsonSetting('custom_crm_config', null);
  res.json({
    configuration: {
      name: stored?.name || '',
      endpointUrl: stored?.endpointUrl || '',
      hasSecret: Boolean(stored?.encryptedApiToken),
      configured: Boolean(stored?.name && stored?.endpointUrl)
    }
  });
}));

router.put('/custom', requirePermission('integrations.manage'), asyncHandler(async (req, res) => {
  const name = String(req.body?.name || '').trim().slice(0, 80);
  const endpointUrl = String(req.body?.endpointUrl || '').trim().slice(0, 500);
  const apiToken = String(req.body?.apiToken || '').trim();
  if (!name) throw badRequest('Enter a name for your custom CRM.');
  let parsedUrl;
  try {
    parsedUrl = new URL(endpointUrl);
  } catch {
    throw badRequest('Enter a valid HTTPS API endpoint URL.');
  }
  const isLoopback = ['localhost', '127.0.0.1', '[::1]'].includes(parsedUrl.hostname);
  if (parsedUrl.protocol !== 'https:' && !(isLoopback && parsedUrl.protocol === 'http:')) {
    throw badRequest('Custom CRM endpoint must use HTTPS (HTTP allowed on localhost).');
  }
  if (apiToken && !process.env.CRYPTO_KEY?.trim()) {
    throw serviceUnavailable('Set a server encryption key before saving CRM credentials.', 'CRM_ENCRYPTION_NOT_CONFIGURED');
  }
  const previous = await getJsonSetting('custom_crm_config', null);
  const next = {
    name,
    endpointUrl,
    encryptedApiToken: apiToken ? encryptSecret(apiToken) : previous?.encryptedApiToken || null
  };
  await setJsonSetting('custom_crm_config', next);
  res.json({
    configuration: {
      name: next.name,
      endpointUrl: next.endpointUrl,
      hasSecret: Boolean(next.encryptedApiToken),
      configured: true
    }
  });
}));

async function redactCrmForUser(crm, user) {
  if (user?.permissions?.includes('integrations.manage')) return crm;
  const repAccess = await getRepAccessSettings();
  if (repAccess.allowRepCrmView) return crm;
  return {
    provider: crm.provider,
    label: crm.label,
    configured: Boolean(crm.configured),
    connected: Boolean(crm.connected)
  };
}

router.get(
  '/organization/configs',
  requirePermission('employees.manage'),
  asyncHandler(async (_req, res) => {
    const teams = await query('SELECT id, name, organization_id FROM org_teams ORDER BY name COLLATE NOCASE');
    const results = [];
    for (const team of teams) {
      const settingsRows = await query(
        `SELECT setting_key, setting_value FROM app_settings
         WHERE team_id = ? AND setting_key IN (
           'active_crm_provider',
           'zoho_oauth_config',
           'freshdesk_crm_config',
           'monday_crm_config',
           'hubspot_crm_config',
           'salesforce_crm_config',
           'pipedrive_crm_config'
         )`,
        [team.id]
      );
      const map = Object.fromEntries(settingsRows.map((r) => [r.setting_key, r.setting_value]));
      const zohoConn = await query(
        'SELECT api_domain, accounts_domain, expires_at FROM crm_connections WHERE team_id = ? AND provider = ? LIMIT 1',
        [team.id, 'zoho']
      );
      const zohoCfg = parseJson(map.zoho_oauth_config, null);
      const freshdeskCfg = parseJson(map.freshdesk_crm_config, null);
      const mondayCfg = parseJson(map.monday_crm_config, null);
      const hubspotCfg = parseJson(map.hubspot_crm_config, null);
      const salesforceCfg = parseJson(map.salesforce_crm_config, null);
      const pipedriveCfg = parseJson(map.pipedrive_crm_config, null);

      results.push({
        teamId: team.id,
        teamName: team.name,
        activeProvider: map.active_crm_provider || 'zoho',
        providers: {
          zoho: {
            configured: Boolean(zohoCfg?.clientId && zohoCfg?.encryptedClientSecret),
            connected: zohoConn.length > 0,
            region: zohoCfg?.region || null,
            apiDomain: zohoConn[0]?.api_domain || null
          },
          freshdesk: {
            configured: Boolean(freshdeskCfg?.domain && freshdeskCfg?.encryptedApiKey),
            domain: freshdeskCfg?.domain || null
          },
          monday: {
            configured: Boolean(mondayCfg?.encryptedApiToken),
            boardId: mondayCfg?.boardId || null
          },
          hubspot: {
            configured: Boolean(hubspotCfg?.encryptedApiToken)
          },
          salesforce: {
            configured: Boolean(salesforceCfg?.instanceUrl && salesforceCfg?.encryptedApiToken),
            instanceUrl: salesforceCfg?.instanceUrl || null
          },
          pipedrive: {
            configured: Boolean(pipedriveCfg?.encryptedApiToken)
          }
        }
      });
    }
    res.json({ teams: results });
  })
);

router.get(
  '/active',
  asyncHandler(async (req, res) => {
    const activeProvider = await getActiveCrmProvider();
    res.json({ activeProvider, crm: await redactCrmForUser(await getCrmStatus(activeProvider), req.user) });
  })
);

router.put(
  '/active',
  requirePermission('integrations.manage'),
  asyncHandler(async (req, res) => {
    const activeProvider = await setActiveCrmProvider(req.body?.provider);
    res.json({ activeProvider, crm: await getCrmStatus(activeProvider) });
  })
);

router.get(
  '/status',
  asyncHandler(async (req, res) => {
    res.json({ crm: await redactCrmForUser(await getCrmStatus(), req.user) });
  })
);

router.post(
  '/oauth/zoho/start',
  requirePermission('integrations.manage'),
  asyncHandler(async (req, res) => {
    res.json(await createZohoAuthUrl(req.user));
  })
);

router.post(
  '/disconnect',
  requirePermission('integrations.manage'),
  asyncHandler(async (_req, res) => {
    res.json({ crm: await disconnectCrm() });
  })
);

router.post(
  '/test',
  requirePermission('integrations.manage'),
  asyncHandler(async (_req, res) => {
    res.json(await testCrmConnection());
  })
);

function resolveOptionalProvider(raw) {
  if (!raw) return undefined;
  const val = String(raw).trim().toLowerCase();
  return CRM_PROVIDERS.includes(val) ? val : undefined;
}

router.post(
  '/sync-all',
  requirePermission('crm.bulk'),
  asyncHandler(async (req, res) => {
    const provider = resolveOptionalProvider(req.body?.provider);
    if (provider && !req.user.permissions.includes('integrations.manage') && provider !== await getActiveCrmProvider()) {
      throw forbidden('Managers may only sync to the active CRM.');
    }
    res.json(await syncAllLeads(req.user, provider));
  })
);

router.get(
  '/search',
  validate({ query: crmSearchQuerySchema }),
  asyncHandler(async (req, res) => {
    res.json(await searchCrm(req.validatedQuery, req.user));
  })
);

router.post(
  '/import',
  validate({ body: crmImportSchema }),
  asyncHandler(async (req, res) => {
    res.status(201).json({ lead: await importCrmRecord(req.body, req.user) });
  })
);

router.get(
  '/field-mappings',
  requirePermission('integrations.manage'),
  asyncHandler(async (req, res) => {
    const provider = resolveOptionalProvider(req.query.provider) || (await getActiveCrmProvider());
    res.json({ provider, mappings: await getFieldMappings(provider) });
  })
);

router.put(
  '/field-mappings',
  requirePermission('integrations.manage'),
  validate({ body: fieldMappingUpdateSchema }),
  asyncHandler(async (req, res) => {
    const provider = resolveOptionalProvider(req.query.provider) || (await getActiveCrmProvider());
    res.json({ provider, mappings: await saveFieldMappings(req.body.mappings, req.user, provider) });
  })
);

export default router;
