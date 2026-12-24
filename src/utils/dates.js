const DAY_MS = 24 * 60 * 60 * 1000;

export function startOfUtcDay(date = new Date()) {
  const d = new Date(date);
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
}

export function addUtcDays(date, days) {
  return new Date(new Date(date).getTime() + days * DAY_MS);
}

/**
 * Resolves a dashboard range into [from, to) UTC boundaries.
 * `to` is exclusive.
 */
export function resolveDateRange(range = 'today', from, to) {
  const now = new Date();
  const today = startOfUtcDay(now);

  switch (range) {
    case 'today':
      return { range, from: today, to: addUtcDays(today, 1) };
    case 'yesterday':
      return { range, from: addUtcDays(today, -1), to: today };
    case '7d':
      return { range, from: addUtcDays(today, -6), to: addUtcDays(today, 1) };
    case '30d':
      return { range, from: addUtcDays(today, -29), to: addUtcDays(today, 1) };
    case 'custom': {
      if (!from || !to) {
        throw new Error('Custom range requires from and to');
      }
      const fromDate = new Date(from);
      const toDate = new Date(to);
      if (Number.isNaN(fromDate.getTime()) || Number.isNaN(toDate.getTime())) {
        throw new Error('Invalid custom range dates');
      }
      return { range, from: fromDate, to: toDate };
    }
    case 'all':
      return { range, from: null, to: null };
    default:
      return { range: 'today', from: today, to: addUtcDays(today, 1) };
  }
}

export function parseDateOnly(value) {
  if (!value) return null;
  if (value instanceof Date) return value;
  const str = String(value).slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(str)) return null;
  const date = new Date(`${str}T00:00:00.000Z`);
  return Number.isNaN(date.getTime()) ? null : str;
}

export function toMysqlDateTime(value) {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  return date.toISOString().slice(0, 19).replace('T', ' ');
}

export function isPast(value) {
  if (!value) return false;
  return new Date(value).getTime() < Date.now();
}
