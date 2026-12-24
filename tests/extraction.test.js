import test from 'node:test';
import assert from 'node:assert/strict';
import { sanitizeExtraction } from '../src/services/ai/extraction.schema.js';

const base = {
  customer: { name: 'Ravi', phone: '+91 98765 43210' },
  enquiry: { productName: 'Steel pipes', quantity: '500 units', budget: null },
  sales: { priority: 'HIGH', score: 140, recommendedNextAction: 'Send a quote', estimatedDealValue: '5,000 USD' },
  intelligence: { summary: 'Customer asked about steel pipes.', sentiment: 'positive' },
  evidence: [
    { field: 'enquiry.productName', messageIds: ['m1', 'm-unknown'], quote: 'I need steel pipes' }
  ],
  explicitFields: ['customer.name', 'sales.score', 'intelligence.summary', 'customer.email'],
  suggestedFields: ['sales.priority']
};

test('sanitizeExtraction normalizes values and clamps scores', () => {
  const result = sanitizeExtraction(base, { validMessageIds: ['m1', 'm2'] });
  assert.equal(result.sales.score, 100);
  assert.equal(result.sales.priority, 'high');
  assert.equal(result.sales.estimatedDealValue, 5000);
  assert.equal(result.customer.email, null);
  assert.deepEqual(result.enquiry.questions, []);
  assert.deepEqual(result.evidence[0].messageIds, ['m1']);
});

test('assessment fields are forced into suggestions and never explicit', () => {
  const result = sanitizeExtraction(base, { validMessageIds: ['m1'] });
  assert.ok(result.suggestedFields.includes('sales.score'));
  assert.ok(result.suggestedFields.includes('intelligence.summary'));
  assert.ok(result.suggestedFields.includes('sales.recommendedNextAction'));
  assert.ok(result.suggestedFields.includes('sales.estimatedDealValue'));
  assert.ok(!result.explicitFields.includes('sales.score'));
  assert.ok(!result.explicitFields.includes('intelligence.summary'));
  assert.ok(result.explicitFields.includes('customer.name'));
});

test('missing sections are filled with nulls and empty arrays', () => {
  const result = sanitizeExtraction({}, { validMessageIds: [] });
  assert.equal(result.customer.name, null);
  assert.equal(result.enquiry.budget, null);
  assert.equal(result.sales.score, null);
  assert.deepEqual(result.intelligence.needs, []);
  assert.deepEqual(result.evidence, []);
});

test('invalid enums become null instead of leaking raw values', () => {
  const result = sanitizeExtraction(
    { ...base, sales: { ...base.sales, priority: 'super-hot' }, intelligence: { summary: 'x', sentiment: 'angry' } },
    { validMessageIds: [] }
  );
  assert.equal(result.sales.priority, null);
  assert.equal(result.intelligence.sentiment, null);
});

test('negative or non-numeric deal values are dropped', () => {
  const result = sanitizeExtraction(
    { ...base, sales: { ...base.sales, estimatedDealValue: 'not a number' } },
    { validMessageIds: [] }
  );
  assert.equal(result.sales.estimatedDealValue, null);
});
