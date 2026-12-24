export function parseJson(value, fallback = null) {
  if (value === null || value === undefined) return fallback;
  if (typeof value === 'object') return value;
  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
}

export function pick(object, keys) {
  const result = {};
  for (const key of keys) {
    if (object[key] !== undefined) result[key] = object[key];
  }
  return result;
}

export function toBoolean(value) {
  if (typeof value === 'boolean') return value;
  if (value === 'true' || value === '1' || value === 1) return true;
  if (value === 'false' || value === '0' || value === 0) return false;
  return Boolean(value);
}

export function cleanString(value, { max = 10000 } = {}) {
  if (value === null || value === undefined) return null;
  const text = String(value).replace(/\u0000/g, '').trim();
  if (!text) return null;
  return text.slice(0, max);
}

export function ensureArray(value) {
  return Array.isArray(value) ? value : [];
}
