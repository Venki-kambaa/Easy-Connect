import { z } from 'zod';

const text = (max = 2000) =>
  z
    .union([z.string(), z.number(), z.null()])
    .optional()
    .transform((value) => {
      if (value === null || value === undefined) return null;
      const str = String(value).trim().slice(0, max);
      return str === '' ? null : str;
    });

const list = (maxItems = 25, maxLength = 500) =>
  z
    .union([z.array(z.union([z.string(), z.number()])), z.string(), z.null()])
    .optional()
    .transform((value) => {
      if (value === null || value === undefined) return [];
      const items = Array.isArray(value) ? value : [value];
      return items
        .map((item) => String(item).trim())
        .filter(Boolean)
        .slice(0, maxItems)
        .map((item) => item.slice(0, maxLength));
    });

const score = z
  .union([z.number(), z.string(), z.null()])
  .optional()
  .transform((value) => {
    if (value === null || value === undefined || value === '') return null;
    const n = Number(value);
    if (!Number.isFinite(n)) return null;
    return Math.round(Math.min(100, Math.max(0, n)));
  });

const money = z
  .union([z.number(), z.string(), z.null()])
  .optional()
  .transform((value) => {
    if (value === null || value === undefined || value === '') return null;
    const n = Number(String(value).replace(/[^0-9.-]/g, ''));
    if (!Number.isFinite(n) || n <= 0) return null;
    return Math.round(n * 100) / 100;
  });

const dateString = z
  .union([z.string(), z.null()])
  .optional()
  .transform((value) => {
    if (!value) return null;
    const textValue = String(value).trim();
    return /^\d{4}-\d{2}-\d{2}$/.test(textValue) ? textValue : null;
  });

const priority = z
  .union([z.string(), z.null()])
  .optional()
  .transform((value) => {
    const normalized = String(value ?? '').toLowerCase();
    return ['low', 'medium', 'high', 'urgent'].includes(normalized) ? normalized : null;
  });

const sentiment = z
  .union([z.string(), z.null()])
  .optional()
  .transform((value) => {
    const normalized = String(value ?? '').toLowerCase();
    return ['positive', 'neutral', 'negative', 'mixed'].includes(normalized) ? normalized : null;
  });

const readiness = z
  .union([z.string(), z.null()])
  .optional()
  .transform((value) => {
    const normalized = String(value ?? '').toLowerCase();
    return ['low', 'medium', 'high'].includes(normalized) ? normalized : null;
  });

export const extractionResponseSchema = z.object({
  customer: z
    .object({
      name: text(190),
      phone: text(40),
      email: text(190),
      company: text(190),
      location: text(190),
      city: text(120),
      country: text(120)
    })
    .default({}),
  enquiry: z
    .object({
      productName: text(255),
      serviceName: text(255),
      category: text(120),
      quantity: text(120),
      budget: text(120),
      requirements: text(4000),
      preferredDeliveryDate: text(120),
      purchaseTimeline: text(120),
      questions: list(),
      objections: list(),
      specialRequirements: list()
    })
    .default({}),
  sales: z
    .object({
      leadSource: text(120),
      leadType: text(80),
      customerIntent: text(190),
      buyingInterest: text(190),
      priority: priority,
      score: score,
      estimatedDealValue: money,
      recommendedNextAction: text(1000),
      followUpDate: dateString
    })
    .default({}),
  intelligence: z
    .object({
      summary: text(4000),
      needs: list(),
      productsDiscussed: list(),
      servicesDiscussed: list(),
      questionsAsked: list(),
      businessResponse: text(2000),
      unresolvedQuestions: list(),
      sentiment: sentiment,
      purchaseReadiness: readiness,
      nextAction: text(1000)
    })
    .default({}),
  evidence: z
    .array(
      z.object({
        field: text(120),
        messageIds: list(10, 80),
        quote: text(500)
      })
    )
    .optional()
    .default([]),
  explicitFields: z.array(z.string()).optional().default([]),
  suggestedFields: z.array(z.string()).optional().default([])
});

const SUGGESTION_ONLY = new Set([
  'sales.priority',
  'sales.score',
  'sales.estimatedDealValue',
  'sales.leadSource',
  'sales.customerIntent',
  'sales.buyingInterest',
  'sales.leadType',
  'sales.recommendedNextAction',
  'sales.followUpDate',
  'intelligence.summary',
  'intelligence.needs',
  'intelligence.productsDiscussed',
  'intelligence.servicesDiscussed',
  'intelligence.questionsAsked',
  'intelligence.businessResponse',
  'intelligence.unresolvedQuestions',
  'intelligence.sentiment',
  'intelligence.purchaseReadiness',
  'intelligence.nextAction'
]);

const PATH_SECTIONS = ['customer', 'enquiry', 'sales', 'intelligence'];

function collectPresentPaths(extraction) {
  const paths = new Set();
  for (const section of PATH_SECTIONS) {
    for (const [field, value] of Object.entries(extraction[section] ?? {})) {
      if (value === null || value === undefined) continue;
      if (Array.isArray(value) && value.length === 0) continue;
      paths.add(`${section}.${field}`);
    }
  }
  return paths;
}

/**
 * Validates and normalizes raw Gemini JSON into a predictable structure.
 * - Missing values become null / []
 * - Scores are clamped to 0..100
 * - Assessment fields are always labeled as AI suggestions, never stated facts
 * - explicitFields and suggestedFields are recomputed deterministically
 */
export function sanitizeExtraction(raw, { validMessageIds = [] } = {}) {
  const source = raw && typeof raw === 'object' ? raw : {};
  const parsed = extractionResponseSchema.parse({
    ...source,
    customer: source.customer ?? {},
    enquiry: source.enquiry ?? {},
    sales: source.sales ?? {},
    intelligence: source.intelligence ?? {},
    evidence: Array.isArray(source.evidence) ? source.evidence : [],
    explicitFields: Array.isArray(source.explicitFields) ? source.explicitFields : [],
    suggestedFields: Array.isArray(source.suggestedFields) ? source.suggestedFields : []
  });
  const present = collectPresentPaths(parsed);

  const explicit = new Set(
    parsed.explicitFields
      .map((path) => String(path).trim())
      .filter((path) => present.has(path) && !SUGGESTION_ONLY.has(path))
  );
  const suggested = new Set(
    parsed.suggestedFields.map((path) => String(path).trim()).filter((path) => present.has(path))
  );

  for (const path of present) {
    if (SUGGESTION_ONLY.has(path)) suggested.add(path);
  }
  for (const path of suggested) explicit.delete(path);

  const validIds = new Set(validMessageIds.map(String));
  const evidence = (parsed.evidence ?? [])
    .filter((item) => item && item.quote)
    .map((item) => ({
      field: item.field ?? null,
      quote: item.quote,
      messageIds: (item.messageIds ?? []).filter((id) => validIds.has(String(id)))
    }))
    .slice(0, 40);

  return {
    customer: parsed.customer,
    enquiry: parsed.enquiry,
    sales: parsed.sales,
    intelligence: parsed.intelligence,
    evidence,
    explicitFields: [...explicit].sort(),
    suggestedFields: [...suggested].sort()
  };
}

export { SUGGESTION_ONLY, PATH_SECTIONS };
