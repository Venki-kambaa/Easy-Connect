import { badGateway, badRequest, serviceUnavailable } from '../../utils/errors.js';
import { generateJson, parseJsonFromText } from './gemini.client.js';

export const AI_PROVIDER_DEFS = {
  gemini: {
    id: 'gemini',
    label: 'Google Gemini',
    defaultModel: 'gemini-2.0-flash',
    defaultBaseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    requiresKey: true,
    supportsCustomBaseUrl: false,
    keyHint: 'Get an API key from Google AI Studio.'
  },
  openai: {
    id: 'openai',
    label: 'ChatGPT (OpenAI)',
    defaultModel: 'gpt-4o-mini',
    defaultBaseUrl: 'https://api.openai.com/v1',
    requiresKey: true,
    supportsCustomBaseUrl: true,
    keyHint: 'Found in OpenAI Platform → API Keys.'
  },
  openrouter: {
    id: 'openrouter',
    label: 'OpenRouter',
    defaultModel: 'openai/gpt-4o-mini',
    defaultBaseUrl: 'https://openrouter.ai/api/v1',
    requiresKey: true,
    supportsCustomBaseUrl: true,
    keyHint: 'Supports GPT, Claude, Gemini, Llama, DeepSeek & more via one key.'
  },
  anthropic: {
    id: 'anthropic',
    label: 'Claude (Anthropic)',
    defaultModel: 'claude-3-5-sonnet-latest',
    defaultBaseUrl: 'https://api.anthropic.com/v1',
    requiresKey: true,
    supportsCustomBaseUrl: true,
    keyHint: 'Found in Anthropic Console → API Keys.'
  },
  custom: {
    id: 'custom',
    label: 'Custom (OpenAI-Compatible)',
    defaultModel: 'llama3.1',
    defaultBaseUrl: 'http://localhost:11434/v1',
    requiresKey: false,
    supportsCustomBaseUrl: true,
    keyHint: 'Works with Groq, Together, Mistral, DeepSeek, or local Ollama/LM Studio.'
  }
};

export const AI_PROVIDERS = Object.keys(AI_PROVIDER_DEFS);

export function getAiProviderDef(provider) {
  const key = String(provider || 'gemini').trim().toLowerCase();
  return AI_PROVIDER_DEFS[key] || null;
}

async function safeJson(response) {
  try {
    return await response.json();
  } catch {
    return null;
  }
}

async function callOpenAiCompatible({
  providerLabel,
  baseUrl,
  apiKey,
  model,
  systemInstruction,
  prompt,
  fetchImpl = globalThis.fetch,
  timeoutMs = 45000
}) {
  const endpoint = `${String(baseUrl || '').replace(/\/+$/, '')}/chat/completions`;
  if (!/^https?:\/\//i.test(endpoint)) {
    throw badRequest('Invalid AI base URL. Must start with http:// or https://');
  }

  const doPost = async (withResponseFormat) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const headers = {
        'Content-Type': 'application/json',
        ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {})
      };
      if (baseUrl.includes('openrouter.ai')) {
        headers['HTTP-Referer'] = 'https://easyconnect.local';
        headers['X-Title'] = 'EasyConnect CRM';
      }
      const body = {
        model,
        temperature: 0.2,
        messages: [
          { role: 'system', content: systemInstruction },
          { role: 'user', content: `${prompt}\n\nRespond with valid JSON only.` }
        ],
        ...(withResponseFormat ? { response_format: { type: 'json_object' } } : {})
      };
      return await fetchImpl(endpoint, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: controller.signal
      });
    } catch (error) {
      if (error.name === 'AbortError') {
        throw badGateway(`${providerLabel} request timed out.`, 'AI_TIMEOUT');
      }
      throw badGateway(`${providerLabel} request failed: ${error.message}`, 'AI_NETWORK_ERROR');
    } finally {
      clearTimeout(timer);
    }
  };

  let response = await doPost(true);
  if (response.status === 400) {
    // Some OpenAI-compatible endpoints reject response_format: json_object.
    response = await doPost(false);
  }

  const payload = await safeJson(response);
  if (!response.ok) {
    const msg = payload?.error?.message || payload?.message || `${providerLabel} returned HTTP ${response.status}`;
    if (response.status === 429) throw badGateway(`${providerLabel} rate limit reached. Please retry shortly.`, 'AI_RATE_LIMITED');
    if (response.status === 401 || response.status === 403) throw badGateway(`${providerLabel} rejected the API key.`, 'AI_AUTH_ERROR');
    throw badGateway(msg, 'AI_UPSTREAM_ERROR');
  }

  const text = payload?.choices?.[0]?.message?.content;
  if (!text) throw badGateway(`${providerLabel} returned an empty response.`, 'AI_EMPTY_RESPONSE');

  return {
    data: parseJsonFromText(text),
    usage: payload?.usage ?? null,
    model: payload?.model || model,
    finishReason: payload?.choices?.[0]?.finish_reason ?? null
  };
}

async function callAnthropic({
  baseUrl,
  apiKey,
  model,
  systemInstruction,
  prompt,
  fetchImpl = globalThis.fetch,
  timeoutMs = 45000
}) {
  if (!apiKey) {
    throw serviceUnavailable('Anthropic API key is not configured.', 'AI_NOT_CONFIGURED');
  }
  const endpoint = `${String(baseUrl || 'https://api.anthropic.com/v1').replace(/\/+$/, '')}/messages`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let response;
  try {
    response = await fetchImpl(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01'
      },
      body: JSON.stringify({
        model,
        max_tokens: 4096,
        temperature: 0.2,
        system: systemInstruction,
        messages: [{ role: 'user', content: `${prompt}\n\nRespond with valid JSON only.` }]
      }),
      signal: controller.signal
    });
  } catch (error) {
    if (error.name === 'AbortError') {
      throw badGateway('Claude request timed out.', 'AI_TIMEOUT');
    }
    throw badGateway(`Claude request failed: ${error.message}`, 'AI_NETWORK_ERROR');
  } finally {
    clearTimeout(timer);
  }

  const payload = await safeJson(response);
  if (!response.ok) {
    const msg = payload?.error?.message || `Claude returned HTTP ${response.status}`;
    if (response.status === 429) throw badGateway('Claude rate limit reached. Please retry shortly.', 'AI_RATE_LIMITED');
    if (response.status === 401 || response.status === 403) throw badGateway('Claude rejected the API key.', 'AI_AUTH_ERROR');
    throw badGateway(msg, 'AI_UPSTREAM_ERROR');
  }

  const text = (payload?.content || [])
    .filter((block) => block.type === 'text')
    .map((block) => block.text)
    .join('\n')
    .trim();
  if (!text) throw badGateway('Claude returned an empty response.', 'AI_EMPTY_RESPONSE');

  return {
    data: parseJsonFromText(text),
    usage: payload?.usage ?? null,
    model: payload?.model || model,
    finishReason: payload?.stop_reason ?? null
  };
}

export async function generateStructuredJson({
  provider = 'gemini',
  model,
  apiKey,
  baseUrl,
  systemInstruction,
  prompt,
  responseSchema,
  fetchImpl = globalThis.fetch
}) {
  const def = getAiProviderDef(provider);
  if (!def) throw badRequest(`Unsupported AI provider: ${provider}`);
  const effectiveModel = model || def.defaultModel;
  const effectiveBaseUrl = baseUrl || def.defaultBaseUrl;

  if (def.id === 'gemini') {
    return generateJson({
      model: effectiveModel,
      systemInstruction,
      prompt,
      responseSchema,
      apiKey,
      fetchImpl
    });
  }

  if (def.id === 'anthropic') {
    return callAnthropic({
      baseUrl: effectiveBaseUrl,
      apiKey,
      model: effectiveModel,
      systemInstruction,
      prompt,
      fetchImpl
    });
  }

  return callOpenAiCompatible({
    providerLabel: def.label,
    baseUrl: effectiveBaseUrl,
    apiKey,
    model: effectiveModel,
    systemInstruction,
    prompt,
    fetchImpl
  });
}
