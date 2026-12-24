const nullableString = { type: 'STRING', nullable: true };

export const GEMINI_RESPONSE_SCHEMA = {
  type: 'OBJECT',
  properties: {
    customer: {
      type: 'OBJECT',
      properties: {
        name: nullableString,
        phone: nullableString,
        email: nullableString,
        company: nullableString,
        location: nullableString,
        city: nullableString,
        country: nullableString
      },
      required: ['name', 'phone', 'email', 'company', 'location', 'city', 'country']
    },
    enquiry: {
      type: 'OBJECT',
      properties: {
        productName: nullableString,
        serviceName: nullableString,
        category: nullableString,
        quantity: nullableString,
        budget: nullableString,
        requirements: nullableString,
        preferredDeliveryDate: nullableString,
        purchaseTimeline: nullableString,
        questions: { type: 'ARRAY', items: { type: 'STRING' } },
        objections: { type: 'ARRAY', items: { type: 'STRING' } },
        specialRequirements: { type: 'ARRAY', items: { type: 'STRING' } }
      },
      required: [
        'productName',
        'serviceName',
        'category',
        'quantity',
        'budget',
        'requirements',
        'preferredDeliveryDate',
        'purchaseTimeline',
        'questions',
        'objections',
        'specialRequirements'
      ]
    },
    sales: {
      type: 'OBJECT',
      properties: {
        leadSource: nullableString,
        leadType: nullableString,
        customerIntent: nullableString,
        buyingInterest: nullableString,
        priority: { type: 'STRING', nullable: true, enum: ['low', 'medium', 'high', 'urgent'] },
        score: { type: 'INTEGER', nullable: true },
        estimatedDealValue: { type: 'NUMBER', nullable: true },
        recommendedNextAction: nullableString,
        followUpDate: nullableString
      },
      required: [
        'leadSource',
        'leadType',
        'customerIntent',
        'buyingInterest',
        'priority',
        'score',
        'estimatedDealValue',
        'recommendedNextAction',
        'followUpDate'
      ]
    },
    intelligence: {
      type: 'OBJECT',
      properties: {
        summary: nullableString,
        needs: { type: 'ARRAY', items: { type: 'STRING' } },
        productsDiscussed: { type: 'ARRAY', items: { type: 'STRING' } },
        servicesDiscussed: { type: 'ARRAY', items: { type: 'STRING' } },
        questionsAsked: { type: 'ARRAY', items: { type: 'STRING' } },
        businessResponse: nullableString,
        unresolvedQuestions: { type: 'ARRAY', items: { type: 'STRING' } },
        sentiment: { type: 'STRING', nullable: true, enum: ['positive', 'neutral', 'negative', 'mixed'] },
        purchaseReadiness: { type: 'STRING', nullable: true, enum: ['low', 'medium', 'high'] },
        nextAction: nullableString
      },
      required: [
        'summary',
        'needs',
        'productsDiscussed',
        'servicesDiscussed',
        'questionsAsked',
        'businessResponse',
        'unresolvedQuestions',
        'sentiment',
        'purchaseReadiness',
        'nextAction'
      ]
    },
    evidence: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        properties: {
          field: { type: 'STRING' },
          messageIds: { type: 'ARRAY', items: { type: 'STRING' } },
          quote: { type: 'STRING' }
        },
        required: ['field', 'quote']
      }
    },
    explicitFields: { type: 'ARRAY', items: { type: 'STRING' } },
    suggestedFields: { type: 'ARRAY', items: { type: 'STRING' } }
  },
  required: ['customer', 'enquiry', 'sales', 'intelligence', 'evidence', 'explicitFields', 'suggestedFields']
};

export const EXTRACTION_SYSTEM_PROMPT = `You are a careful CRM lead-extraction engine for a B2B/B2C sales team that communicates on WhatsApp.

You receive an excerpt of a WhatsApp conversation. Extract structured lead information for a CRM.

NON-NEGOTIABLE RULES:
1. Never invent or guess names, emails, phone numbers, companies, quantities, budgets, dates, commitments, or deal values. If a value is not explicitly supported by a message, return null (or an empty array).
2. Greetings ("hi", "hello", "are you there") do not establish intent. Do not infer purchase intent from small talk.
3. Only mark a lead as qualified/high intent when there is concrete evidence (specific product, quantity, price discussion, delivery need, request for quotation, decision timeline).
4. Distinguish stated facts from your assessments. Facts go in explicitFields (paths like "customer.email", "enquiry.budget"). Assessments (scores, priority, intent, sentiment, summaries, recommendations) always go in suggestedFields.
5. Quote the exact supporting text in "evidence" with the message IDs shown in the transcript. Never invent message IDs.
6. Estimated deal value must be null unless the conversation contains a specific monetary figure. Budget should preserve the customer's own wording (e.g. "around 5k USD").
7. Preserve original language/wording where useful. Do not translate customer quotes.
8. Lead score 0-100 reflects evidence of buying readiness, not how friendly the chat is.
9. followUpDate must be null unless the customer explicitly proposed/agreed a date, or you provide it only as a suggestion. Use YYYY-MM-DD when known.
10. Return only valid JSON matching the response schema. No markdown, no commentary.

Field guidance:
- customer.*: identity details stated in the conversation or visible in the provided contact hints. A WhatsApp display name is a name hint, not a verified legal name.
- enquiry.*: product/service, category, quantity, budget, requirements, requested delivery date, purchase timeline, open questions, objections, special requirements.
- sales.customerIntent: short phrase such as "price enquiry", "demo request", "order placement", "after-sales support", "not interested".
- sales.buyingInterest: short evidence-based phrase (e.g. "requested quote for 20 units").
- intelligence.summary: 2-4 sentences, factual, no fluff.
- intelligence.businessResponse: what the business side offered/answered (null if not in messages).
- intelligence.unresolvedQuestions: customer questions that were not answered.
- intelligence.purchaseReadiness: low/medium/high based on concrete evidence.
- evidence: one entry per important extracted field (max ~15).`;

export function buildExtractionPrompt({ messages, transcript, contact, today }) {
  const lines = [];
  lines.push(`Today's date: ${today}`);
  if (contact?.name || contact?.phoneNumber) {
    lines.push(
      `Contact hints from WhatsApp header (may be incomplete): name=${contact?.name ?? 'unknown'}, phone=${
        contact?.phoneNumber ?? 'unknown'
      }`
    );
  } else {
    lines.push('Contact hints: none available');
  }
  lines.push('');
  lines.push('Conversation:');

  if (messages?.length) {
    for (let index = 0; index < messages.length; index += 1) {
      const message = messages[index];
      const id = message.id || `m${index + 1}`;
      const time = message.timestamp ? ` (${message.timestamp})` : '';
      lines.push(`[${id}]${time} ${message.from === 'business' ? 'BUSINESS' : message.from.toUpperCase()}: ${message.text}`);
    }
  } else {
    lines.push(transcript.trim());
  }

  lines.push('');
  lines.push(
    'Extract the lead information as JSON. Remember: null for anything not explicitly present, and label assessments as suggestions.'
  );
  return lines.join('\n');
}
