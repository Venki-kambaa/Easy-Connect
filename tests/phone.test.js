import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizePhone, extractPhoneFromText, digitsOnly } from '../src/utils/phone.js';

test('normalizePhone accepts international formats', () => {
  assert.deepEqual(normalizePhone('+1 (555) 010-1234'), { display: '+15550101234', normalized: '15550101234' });
  assert.deepEqual(normalizePhone('00 44 20 7946 0958'), { display: '+442079460958', normalized: '442079460958' });
  assert.deepEqual(normalizePhone('98765 43210'), { display: '9876543210', normalized: '9876543210' });
});

test('normalizePhone extracts a number embedded in a WhatsApp header label', () => {
  assert.deepEqual(normalizePhone('John Doe +91 98765 43210'), {
    display: '+919876543210',
    normalized: '919876543210'
  });
});

test('normalizePhone rejects names, short strings and oversized values', () => {
  assert.equal(normalizePhone('Ravi Kumar'), null);
  assert.equal(normalizePhone('12345'), null);
  assert.equal(normalizePhone('1234567890123456'), null);
  assert.equal(normalizePhone(''), null);
  assert.equal(normalizePhone(null), null);
});

test('extractPhoneFromText does not invent numbers', () => {
  assert.equal(extractPhoneFromText('Order 24 units please'), null);
  assert.equal(extractPhoneFromText('Call me on 9876543210'), '9876543210');
});

test('digitsOnly strips everything else', () => {
  assert.equal(digitsOnly('+1 (555) 010-1234'), '15550101234');
});
