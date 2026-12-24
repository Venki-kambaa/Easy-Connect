const SECRET_KEY_RE = /(api[_-]?key|token|secret|password|authorization|cookie|credential|refresh[_-]?token|access[_-]?token)/i;
const BEARER_RE = /Bearer\s+[A-Za-z0-9._\-+=]+/gi;
const ZOHO_AUTH_RE = /Zoho-oauthtoken\s+[A-Za-z0-9._\-+=]+/gi;
const QUERY_TOKEN_RE = /([?&](?:api_token|api_key|access_token|token)=)[^&\s]+/gi;

export function sanitizeErrorMessage(message, maxLen = 1500) {
  return String(message || 'Unknown error')
    .replace(BEARER_RE, 'Bearer [REDACTED]')
    .replace(ZOHO_AUTH_RE, 'Zoho-oauthtoken [REDACTED]')
    .replace(QUERY_TOKEN_RE, '$1[REDACTED]')
    .slice(0, maxLen);
}

export function redactMeta(value, depth = 0) {
  if (depth > 4 || value === null || value === undefined) return value;
  if (typeof value === 'string') return sanitizeErrorMessage(value, 500);
  if (typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.slice(0, 20).map((item) => redactMeta(item, depth + 1));

  const out = {};
  for (const [key, val] of Object.entries(value)) {
    if (SECRET_KEY_RE.test(key)) {
      out[key] = '[REDACTED]';
    } else {
      out[key] = redactMeta(val, depth + 1);
    }
  }
  return out;
}

export function logSyncStage(stage, meta = {}, level = 'info') {
  if (process.env.NODE_ENV === 'test' && process.env.SYNC_DEBUG_LOGS !== '1') return;
  const entry = {
    ts: new Date().toISOString(),
    component: 'auto_track_sync',
    stage,
    ...redactMeta(meta)
  };
  const line = JSON.stringify(entry);
  if (level === 'error') console.error(line);
  else if (level === 'warn') console.warn(line);
  else console.log(line);
}

export function isTransientCrmError(error) {
  if (!error) return false;
  const status = Number(error.status || error.statusCode || 0);
  if ([408, 429, 500, 502, 503, 504].includes(status)) return true;
  const code = String(error.code || error.cause?.code || '').toUpperCase();
  if (['ECONNRESET', 'ETIMEDOUT', 'ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'UND_ERR_CONNECT_TIMEOUT'].includes(code)) {
    return true;
  }
  const msg = String(error.message || '').toLowerCase();
  if (
    msg.includes('rate limit') ||
    msg.includes('too many requests') ||
    msg.includes('timed out') ||
    msg.includes('timeout') ||
    msg.includes('fetch failed') ||
    msg.includes('temporarily unavailable')
  ) {
    return true;
  }
  return false;
}

export async function withTransientRetry(fn, { maxAttempts = 2, baseDelayMs = 250, onRetry } = {}) {
  let attempt = 0;
  let lastError = null;
  while (attempt < maxAttempts) {
    attempt += 1;
    try {
      const value = await fn(attempt);
      return { value, attempts: attempt };
    } catch (error) {
      lastError = error;
      const retryable = isTransientCrmError(error);
      if (!retryable || attempt >= maxAttempts) {
        error.attempts = attempt;
        error.retryable = retryable;
        throw error;
      }
      const delayMs = baseDelayMs * Math.pow(2, attempt - 1);
      if (typeof onRetry === 'function') onRetry({ attempt, nextAttempt: attempt + 1, delayMs, error });
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
  throw lastError;
}
