import { query, queryOne, withTransaction } from '../db/pool.js';
import { parseJson } from '../utils/json.js';
import { decryptSecret, encryptSecret } from '../utils/crypto.js';
import { badRequest } from '../utils/errors.js';
import { config } from '../config/env.js';
import { AI_PROVIDER_DEFS, AI_PROVIDERS, generateStructuredJson, getAiProviderDef } from './ai/providers.js';

export async function getSetting(key, fallback = null) {
  const row = await queryOne('SELECT setting_value FROM team_app_settings WHERE setting_key = ?', [key]);
  return row ? row.setting_value : fallback;
}

export async function getJsonSetting(key, fallback = null) {
  const raw = await getSetting(key, null);
  return raw === null ? fallback : parseJson(raw, fallback);
}

export async function setSetting(key, value) {
  await withTransaction((connection) =>
    connection.execute(
      `INSERT INTO app_settings (team_id, setting_key, setting_value) VALUES (current_team(), ?, ?)
       ON DUPLICATE KEY UPDATE setting_value = VALUES(setting_value)`,
      [key, value]
    )
  );
}

export async function setJsonSetting(key, value) {
  await setSetting(key, JSON.stringify(value));
}

export const DEFAULT_CHAT_SYNC_SETTINGS = {
  autoTrackEnabled: false,
  autoCreateLeads: true,
  autoSyncToCrm: false,
  aiAutoExtract: false,
  syncMode: 'auto', // 'auto' | 'approval'
  defaultRecordType: 'auto', // 'auto' | 'lead' | 'contact' | 'ticket' | 'deal'
  duplicateRule: 'update', // 'update' | 'skip' | 'flag'
  skipGroups: true,
  minMessages: 1,
  messageLimit: 20,
  includeTimestamps: true,
  syncIntervalSeconds: 15
};

const VALID_SYNC_MODES = new Set(['auto', 'approval']);
const VALID_RECORD_TYPES = new Set(['auto', 'lead', 'contact', 'ticket', 'deal']);
const VALID_DUPLICATE_RULES = new Set(['update', 'skip', 'flag']);

export async function getChatSyncSettings(userId) {
  const stored = await getJsonSetting(`chat_sync_settings:${userId}`, {});
  return {
    autoTrackEnabled: Boolean(stored?.autoTrackEnabled ?? DEFAULT_CHAT_SYNC_SETTINGS.autoTrackEnabled),
    autoCreateLeads: Boolean(stored?.autoCreateLeads ?? DEFAULT_CHAT_SYNC_SETTINGS.autoCreateLeads),
    autoSyncToCrm: Boolean(stored?.autoSyncToCrm ?? DEFAULT_CHAT_SYNC_SETTINGS.autoSyncToCrm),
    aiAutoExtract: Boolean(stored?.aiAutoExtract ?? DEFAULT_CHAT_SYNC_SETTINGS.aiAutoExtract),
    syncMode: VALID_SYNC_MODES.has(stored?.syncMode) ? stored.syncMode : DEFAULT_CHAT_SYNC_SETTINGS.syncMode,
    defaultRecordType: VALID_RECORD_TYPES.has(stored?.defaultRecordType)
      ? stored.defaultRecordType
      : DEFAULT_CHAT_SYNC_SETTINGS.defaultRecordType,
    duplicateRule: VALID_DUPLICATE_RULES.has(stored?.duplicateRule)
      ? stored.duplicateRule
      : DEFAULT_CHAT_SYNC_SETTINGS.duplicateRule,
    skipGroups: Boolean(stored?.skipGroups ?? DEFAULT_CHAT_SYNC_SETTINGS.skipGroups),
    minMessages: Math.max(1, Math.min(20, Number(stored?.minMessages ?? DEFAULT_CHAT_SYNC_SETTINGS.minMessages) || 1)),
    messageLimit: Math.max(5, Math.min(100, Number(stored?.messageLimit ?? DEFAULT_CHAT_SYNC_SETTINGS.messageLimit) || 20)),
    includeTimestamps: Boolean(stored?.includeTimestamps ?? DEFAULT_CHAT_SYNC_SETTINGS.includeTimestamps),
    syncIntervalSeconds: Math.max(5, Math.min(120, Number(stored?.syncIntervalSeconds ?? DEFAULT_CHAT_SYNC_SETTINGS.syncIntervalSeconds) || 15))
  };
}

export async function saveChatSyncSettings(userId, patch = {}) {
  const current = await getChatSyncSettings(userId);
  const next = {
    ...current,
    ...(patch.autoTrackEnabled !== undefined ? { autoTrackEnabled: Boolean(patch.autoTrackEnabled) } : {}),
    ...(patch.autoCreateLeads !== undefined ? { autoCreateLeads: Boolean(patch.autoCreateLeads) } : {}),
    ...(patch.autoSyncToCrm !== undefined ? { autoSyncToCrm: Boolean(patch.autoSyncToCrm) } : {}),
    ...(patch.aiAutoExtract !== undefined ? { aiAutoExtract: Boolean(patch.aiAutoExtract) } : {}),
    ...(patch.syncMode !== undefined && VALID_SYNC_MODES.has(patch.syncMode) ? { syncMode: patch.syncMode } : {}),
    ...(patch.defaultRecordType !== undefined && VALID_RECORD_TYPES.has(patch.defaultRecordType)
      ? { defaultRecordType: patch.defaultRecordType }
      : {}),
    ...(patch.duplicateRule !== undefined && VALID_DUPLICATE_RULES.has(patch.duplicateRule)
      ? { duplicateRule: patch.duplicateRule }
      : {}),
    ...(patch.skipGroups !== undefined ? { skipGroups: Boolean(patch.skipGroups) } : {}),
    ...(patch.minMessages !== undefined ? { minMessages: Math.max(1, Math.min(20, Number(patch.minMessages) || 1)) } : {}),
    ...(patch.messageLimit !== undefined ? { messageLimit: Math.max(5, Math.min(100, Number(patch.messageLimit) || 20)) } : {}),
    ...(patch.includeTimestamps !== undefined ? { includeTimestamps: Boolean(patch.includeTimestamps) } : {}),
    ...(patch.syncIntervalSeconds !== undefined ? { syncIntervalSeconds: Math.max(5, Math.min(120, Number(patch.syncIntervalSeconds) || 15)) } : {})
  };
  await setJsonSetting(`chat_sync_settings:${userId}`, next);
  return next;
}

export async function getActiveAiProvider() {
  const value = String((await getSetting('active_ai_provider', 'gemini')) || 'gemini').trim().toLowerCase();
  return AI_PROVIDER_DEFS[value] ? value : 'gemini';
}

export async function setActiveAiProvider(provider) {
  const def = getAiProviderDef(provider);
  if (!def) throw badRequest(`Unsupported AI provider: ${provider}`);
  await setSetting('active_ai_provider', def.id);
  return def.id;
}

export async function getAiProviderConfig(provider, { withSecret = false } = {}) {
  const def = getAiProviderDef(provider);
  if (!def) throw badRequest(`Unsupported AI provider: ${provider}`);

  const stored = await getJsonSetting(`ai_provider_config:${def.id}`, null);
  let model = stored?.model || def.defaultModel;
  let baseUrl = stored?.baseUrl || def.defaultBaseUrl;
  let apiKey = '';

  if (stored?.encryptedApiKey) {
    try {
      apiKey = decryptSecret(stored.encryptedApiKey) || '';
    } catch {
      apiKey = '';
    }
  }

  // Backward-compatible fallback for legacy Gemini settings.
  if (def.id === 'gemini') {
    if (!stored?.model) {
      const legacyModel = await getSetting('ai_model', config.ai.defaultModel);
      if (legacyModel) model = legacyModel;
    }
    if (!apiKey) {
      const legacyEnc = await getSetting('gemini_api_key_enc', null);
      if (legacyEnc) {
        try {
          apiKey = decryptSecret(legacyEnc) || '';
        } catch {
          apiKey = '';
        }
      }
    }
    if (!apiKey && config.ai.apiKey) {
      apiKey = config.ai.apiKey;
    }
  }

  const configured = def.requiresKey ? Boolean(apiKey) : Boolean(baseUrl && model);
  return {
    provider: def.id,
    label: def.label,
    model,
    baseUrl,
    requiresKey: def.requiresKey,
    supportsCustomBaseUrl: def.supportsCustomBaseUrl,
    keyHint: def.keyHint,
    configured,
    hasApiKey: Boolean(apiKey),
    ...(withSecret ? { apiKey } : {})
  };
}

export async function saveAiProviderConfig(provider, { model, apiKey, baseUrl, setActive = true } = {}) {
  const def = getAiProviderDef(provider);
  if (!def) throw badRequest(`Unsupported AI provider: ${provider}`);

  const previous = await getJsonSetting(`ai_provider_config:${def.id}`, {});
  const next = {
    model: (model && String(model).trim()) || previous?.model || def.defaultModel,
    baseUrl:
      def.supportsCustomBaseUrl && baseUrl !== undefined
        ? String(baseUrl || '').trim().replace(/\/+$/, '') || def.defaultBaseUrl
        : previous?.baseUrl || def.defaultBaseUrl,
    encryptedApiKey: apiKey ? encryptSecret(String(apiKey).trim()) : previous?.encryptedApiKey || null
  };

  await setJsonSetting(`ai_provider_config:${def.id}`, next);
  if (def.id === 'gemini' && next.model) {
    await setSetting('ai_model', next.model);
  }
  if (setActive) {
    await setSetting('active_ai_provider', def.id);
  }
  return getAiProviderConfig(def.id);
}

export async function testAiProviderConnection(provider) {
  const target = provider || (await getActiveAiProvider());
  const cfg = await getAiProviderConfig(target, { withSecret: true });
  if (cfg.requiresKey && !cfg.apiKey) {
    return {
      ok: false,
      provider: cfg.provider,
      message: `Save your ${cfg.label} API key first.`
    };
  }
  try {
    const res = await generateStructuredJson({
      provider: cfg.provider,
      model: cfg.model,
      apiKey: cfg.apiKey,
      baseUrl: cfg.baseUrl,
      systemInstruction: 'Return JSON only: {"ok":true}',
      prompt: 'Reply with {"ok":true}',
      responseSchema: {
        type: 'OBJECT',
        properties: { ok: { type: 'BOOLEAN' } },
        required: ['ok']
      }
    });
    return {
      ok: true,
      provider: cfg.provider,
      model: res.model || cfg.model,
      message: `Connected to ${cfg.label} (${res.model || cfg.model}).`
    };
  } catch (error) {
    return {
      ok: false,
      provider: cfg.provider,
      message: error.message || `${cfg.label} connection test failed.`
    };
  }
}

export async function getAiModel() {
  const active = await getActiveAiProvider();
  const cfg = await getAiProviderConfig(active);
  return cfg.model;
}

export async function getAiApiKey() {
  const active = await getActiveAiProvider();
  const cfg = await getAiProviderConfig(active, { withSecret: true });
  return cfg.apiKey || '';
}

export async function saveAiApiKey(apiKey) {
  await saveAiProviderConfig('gemini', { apiKey, setActive: false });
}

export const DEFAULT_REP_ACCESS_SETTINGS = {
  allowRepCrmView: false,
  allowRepOwnAnalytics: false
};

export async function getRepAccessSettings() {
  const stored = await getJsonSetting('rep_access_settings', {});
  return {
    allowRepCrmView: Boolean(stored?.allowRepCrmView ?? DEFAULT_REP_ACCESS_SETTINGS.allowRepCrmView),
    allowRepOwnAnalytics: Boolean(stored?.allowRepOwnAnalytics ?? DEFAULT_REP_ACCESS_SETTINGS.allowRepOwnAnalytics)
  };
}

export async function saveRepAccessSettings(patch = {}) {
  const current = await getRepAccessSettings();
  const next = {
    allowRepCrmView: patch.allowRepCrmView !== undefined ? Boolean(patch.allowRepCrmView) : current.allowRepCrmView,
    allowRepOwnAnalytics: patch.allowRepOwnAnalytics !== undefined ? Boolean(patch.allowRepOwnAnalytics) : current.allowRepOwnAnalytics
  };
  await setJsonSetting('rep_access_settings', next);
  return next;
}

export async function getPublicSettings(userId) {
  const [activeProvider, workspaceName, statusMap, chatSync, repAccess, ...providerConfigs] = await Promise.all([
    getActiveAiProvider(),
    getSetting('workspace_name', 'WhatsApp CRM'),
    getJsonSetting('zoho_lead_status_map', {}),
    getChatSyncSettings(userId),
    getRepAccessSettings(),
    ...AI_PROVIDERS.map((p) => getAiProviderConfig(p))
  ]);
  const activeCfg = providerConfigs.find((c) => c.provider === activeProvider) || providerConfigs[0];
  return {
    ai: {
      provider: activeCfg.provider,
      label: activeCfg.label,
      model: activeCfg.model,
      baseUrl: activeCfg.baseUrl,
      configured: activeCfg.configured,
      providers: providerConfigs
    },
    crm: {
      provider: 'zoho',
      configured: Boolean(config.zoho.clientId && config.zoho.clientSecret)
    },
    zohoLeadStatusMap: statusMap,
    workspaceName,
    chatSync,
    repAccess
  };
}
