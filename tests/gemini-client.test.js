import test from 'node:test';
import assert from 'node:assert/strict';
import { generateJson, parseJsonFromText } from '../src/services/ai/gemini.client.js';
import { AppError } from '../src/utils/errors.js';

function geminiResponse(payload, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => payload
  };
}

test('parseJsonFromText handles fenced and noisy JSON', () => {
  assert.deepEqual(parseJsonFromText('```json\n{"a":1}\n```'), { a: 1 });
  assert.deepEqual(parseJsonFromText('Here you go: {"a":2} thanks'), { a: 2 });
  assert.throws(() => parseJsonFromText('not json'), (error) => error.code === 'AI_INVALID_JSON');
});

test('generateJson returns parsed structured output', async () => {
  let captured;
  const result = await generateJson({
    model: 'gemini-2.0-flash',
    systemInstruction: 'system',
    prompt: 'prompt',
    responseSchema: { type: 'OBJECT' },
    apiKey: 'test-key',
    fetchImpl: async (url, init) => {
      captured = { url, init };
      return geminiResponse({
        candidates: [{ content: { parts: [{ text: '{"ok":true}' }] }, finishReason: 'STOP' }],
        usageMetadata: { totalTokenCount: 12 }
      });
    }
  });
  assert.deepEqual(result.data, { ok: true });
  assert.equal(result.usage.totalTokenCount, 12);
  assert.match(captured.url, /gemini-2\.0-flash:generateContent/);
  assert.equal(captured.init.headers['x-goog-api-key'], 'test-key');
});

test('generateJson maps rate limits to a retryable error', async () => {
  await assert.rejects(
    generateJson({
      model: 'gemini-2.0-flash',
      systemInstruction: 's',
      prompt: 'p',
      responseSchema: {},
      apiKey: 'key',
      fetchImpl: async () => geminiResponse({ error: { message: 'quota' } }, 429)
    }),
    (error) => error instanceof AppError && error.code === 'AI_RATE_LIMITED'
  );
});

test('generateJson rejects when AI is not configured', async () => {
  await assert.rejects(
    generateJson({
      model: 'gemini-2.0-flash',
      systemInstruction: 's',
      prompt: 'p',
      responseSchema: {},
      apiKey: '',
      fetchImpl: async () => geminiResponse({})
    }),
    (error) => error.code === 'AI_NOT_CONFIGURED'
  );
});
