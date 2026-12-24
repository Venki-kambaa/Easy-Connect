import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveDateRange, startOfUtcDay, addUtcDays } from '../src/utils/dates.js';
import { leadCreateSchema, leadUpdateSchema, leadListQuerySchema, aiExtractSchema } from '../src/validators/schemas.js';

test('resolveDateRange returns UTC day boundaries', () => {
  const today = resolveDateRange('today');
  assert.ok(today.from instanceof Date);
  assert.equal(today.to.getTime() - today.from.getTime(), 24 * 60 * 60 * 1000);
  assert.equal(today.from.getUTCHours(), 0);

  const week = resolveDateRange('7d');
  assert.equal(week.to.getTime() - week.from.getTime(), 7 * 24 * 60 * 60 * 1000);
});

test('custom ranges require valid dates', () => {
  assert.throws(() => resolveDateRange('custom'));
  const range = resolveDateRange('custom', '2026-01-01T00:00:00.000Z', '2026-02-01T00:00:00.000Z');
  assert.equal(range.from.toISOString(), '2026-01-01T00:00:00.000Z');
});

test('startOfUtcDay and addUtcDays are stable', () => {
  const base = new Date('2026-12-10T23:45:00.000Z');
  assert.equal(startOfUtcDay(base).toISOString(), '2026-12-10T00:00:00.000Z');
  assert.equal(addUtcDays(startOfUtcDay(base), 1).toISOString(), '2026-12-11T00:00:00.000Z');
});

test('lead schema normalizes empty optional fields', () => {
  const parsed = leadCreateSchema.parse({
    name: 'Ravi',
    phone: ' +91 98765 43210 ',
    email: '',
    company: '',
    score: 250,
    dealValue: '1500',
    status: 'qualified'
  });
  assert.equal(parsed.email, null);
  assert.equal(parsed.company, null);
  assert.equal(parsed.score, 100);
  assert.equal(parsed.dealValue, 1500);
  assert.equal(parsed.status, 'qualified');
});

test('lead update schema is partial', () => {
  assert.deepEqual(leadUpdateSchema.parse({}), {});
  assert.equal(leadUpdateSchema.parse({ status: 'lost' }).status, 'lost');
});

test('lead list defaults pagination', () => {
  const query = leadListQuerySchema.parse({});
  assert.equal(query.page, 1);
  assert.equal(query.pageSize, 20);
  assert.equal(leadListQuerySchema.parse({ assigned: 'me' }).assigned, 'me');
});

test('AI extraction requires messages or transcript', () => {
  assert.throws(() => aiExtractSchema.parse({ messages: [] }));
  const parsed = aiExtractSchema.parse({ transcript: 'Customer: I need 50 boxes' });
  assert.equal(parsed.messages, undefined);
});
