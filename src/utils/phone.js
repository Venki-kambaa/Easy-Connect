/**
 * Normalizes a WhatsApp phone number without inventing a country code.
 * Returns null when the input cannot plausibly be a phone number.
 */
export function normalizePhone(input) {
  if (input === null || input === undefined) return null;
  let value = String(input).trim();
  if (!value) return null;

  // WhatsApp sometimes prefixes names: "John +1 555 010 1234"
  const phoneLike = extractPhoneFromText(value);
  if (phoneLike) value = phoneLike;

  value = value.replace(/[\s().\-–—/]/g, '');
  if (value.startsWith('00')) value = `+${value.slice(2)}`;
  if (!/^\+?\d{6,15}$/.test(value)) return null;

  const digits = value.replace(/\D/g, '');
  return {
    display: value.startsWith('+') ? `+${digits}` : digits,
    normalized: digits
  };
}

export function extractPhoneFromText(text) {
  if (!text) return null;
  const match = String(text).match(/(?:\+|00)?\d[\d\s().\-–—/]{5,18}\d/);
  if (!match) return null;
  const candidate = match[0].replace(/[\s().\-–—/]/g, '');
  const digits = candidate.replace(/\D/g, '');
  if (digits.length < 6 || digits.length > 15) return null;
  return candidate;
}

export function digitsOnly(value) {
  return String(value ?? '').replace(/\D/g, '');
}

export function maskPhone(value) {
  const digits = digitsOnly(value);
  if (digits.length < 4) return value || null;
  return `${'*'.repeat(Math.max(0, digits.length - 4))}${digits.slice(-4)}`;
}
