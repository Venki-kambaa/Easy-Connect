import { config } from '../../config/env.js';
import { badGateway, serviceUnavailable } from '../../utils/errors.js';

const GEMINI_BASE = 'https://generativelanguage.googleapis.com/v1beta/models';

export async function generateJson({
  model,
  systemInstruction,
  prompt,
  responseSchema,
  apiKey = config.ai.apiKey,
  fetchImpl = globalThis.fetch,
  timeoutMs = 45000
}) {
  if (!apiKey) {
    throw serviceUnavailable(
      'Gemini is not configured on the server. Set GEMINI_API_KEY in the backend environment.',
      'AI_NOT_CONFIGURED'
    );
  }
  if (typeof fetchImpl !== 'function') {
    throw serviceUnavailable('Global fetch is unavailable', 'FETCH_UNAVAILABLE');
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  let response;
  try {
    response = await fetchImpl(`${GEMINI_BASE}/${encodeURIComponent(model)}:generateContent`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': apiKey
      },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: systemInstruction }] },
        contents: [{ role: 'user', parts: [{ text: prompt }] }],
        generationConfig: {
          temperature: 0.2,
          topP: 0.9,
          maxOutputTokens: 8192,
          responseMimeType: 'application/json',
          responseSchema
        },
        safetySettings: [
          { category: 'HARM_CATEGORY_HARASSMENT', threshold: 'BLOCK_MEDIUM_AND_ABOVE' },
          { category: 'HARM_CATEGORY_HATE_SPEECH', threshold: 'BLOCK_MEDIUM_AND_ABOVE' },
          { category: 'HARM_CATEGORY_SEXUALLY_EXPLICIT', threshold: 'BLOCK_MEDIUM_AND_ABOVE' },
          { category: 'HARM_CATEGORY_DANGEROUS_CONTENT', threshold: 'BLOCK_MEDIUM_AND_ABOVE' }
        ]
      }),
      signal: controller.signal
    });
  } catch (error) {
    if (error.name === 'AbortError') {
      throw badGateway('AI request timed out. Try fewer messages or retry.', 'AI_TIMEOUT');
    }
    throw badGateway(`AI request failed: ${error.message}`, 'AI_NETWORK_ERROR');
  } finally {
    clearTimeout(timer);
  }

  const payload = await safeJson(response);

  if (!response.ok) {
    const message = payload?.error?.message || `Gemini returned HTTP ${response.status}`;
    if (response.status === 429) {
      throw badGateway('Gemini rate limit reached. Please retry shortly.', 'AI_RATE_LIMITED');
    }
    if (response.status === 401 || response.status === 403) {
      throw badGateway('Gemini rejected the API key. Check GEMINI_API_KEY.', 'AI_AUTH_ERROR');
    }
    throw badGateway(message, 'AI_UPSTREAM_ERROR');
  }

  const candidate = payload?.candidates?.[0];
  if (!candidate) {
    throw badGateway('Gemini returned no candidates', 'AI_EMPTY_RESPONSE');
  }
  if (candidate.finishReason === 'SAFETY') {
    throw badGateway('The conversation was blocked by AI safety filters', 'AI_BLOCKED');
  }

  const textParts = candidate.content?.parts?.map((part) => part.text).filter(Boolean) ?? [];
  const text = textParts.join('\n').trim();
  if (!text) throw badGateway('Gemini returned an empty response', 'AI_EMPTY_RESPONSE');

  const parsed = parseJsonFromText(text);
  return {
    data: parsed,
    usage: payload.usageMetadata ?? null,
    model,
    finishReason: candidate.finishReason ?? null
  };
}

async function safeJson(response) {
  try {
    return await response.json();
  } catch {
    return null;
  }
}

export function parseJsonFromText(text) {
  const cleaned = String(text)
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/```$/i, '')
    .trim();
  try {
    return JSON.parse(cleaned);
  } catch {
    const start = cleaned.indexOf('{');
    const end = cleaned.lastIndexOf('}');
    if (start !== -1 && end > start) {
      try {
        return JSON.parse(cleaned.slice(start, end + 1));
      } catch {
        /* fall through */
      }
    }
    throw badGateway('AI returned invalid JSON. Please re-analyze.', 'AI_INVALID_JSON');
  }
}
