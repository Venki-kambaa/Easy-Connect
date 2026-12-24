import { ZodError } from 'zod';
import { badGateway, badRequest } from '../../utils/errors.js';
import { getActiveAiProvider, getAiProviderConfig } from '../settings.service.js';
import { generateStructuredJson } from './providers.js';
import { buildExtractionPrompt, EXTRACTION_SYSTEM_PROMPT, GEMINI_RESPONSE_SCHEMA } from './gemini.schema.js';
import { sanitizeExtraction } from './extraction.schema.js';
import { extractPhoneFromText } from '../../utils/phone.js';

const MAX_TRANSCRIPT_CHARS = 60000;

function parseTranscriptLines(transcript) {
  const customerLines = [];
  const businessLines = [];
  for (const raw of String(transcript || '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const match = line.match(/^(customer|client|buyer|lead|prospect|us|agent|me|business|sales|rep|support)\s*:\s*(.+)$/i);
    if (match) {
      const speaker = match[1].toLowerCase();
      const text = match[2].trim();
      if (!text) continue;
      if (['us', 'agent', 'me', 'business', 'sales', 'rep', 'support'].includes(speaker)) {
        businessLines.push(text);
      } else {
        customerLines.push(text);
      }
    } else {
      customerLines.push(line);
    }
  }
  return { customerLines, businessLines };
}

function buildHeuristicExtraction({ messages, transcript, contact }) {
  const combinedText = messages.length
    ? messages.map((m) => m.text).filter(Boolean).join('\n')
    : transcript;
  const parsed = messages.length
    ? {
        customerLines: messages.filter((m) => m.from === 'customer' && m.text).map((m) => m.text.trim()),
        businessLines: messages.filter((m) => m.from === 'business' && m.text).map((m) => m.text.trim())
      }
    : parseTranscriptLines(transcript);
  const { customerLines, businessLines } = parsed;
  const customerText = customerLines.join('\n');

  const emailMatch = combinedText.match(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i);
  const budgetMatch = combinedText.match(/(?:budget|price|cost|inr|rs\.?|usd|\$|₹)\s*[:=-]?\s*([₹$]?\s?\d[\d,.]*(?:\s?(?:k|lakh|lakhs|inr|usd))?)/i);
  const qtyMatch = customerText.match(/\b(\d[\d,]*\s*(?:units?|pcs?|pieces?|boxes?|packs?|kg|liters?|litres?|ml|bottles?|sets?))\b/i);
  const timelineMatch = customerText.match(/\b(today|tomorrow|this week|next week|this month|next month|asap|urgent(?:ly)?|within \d+ (?:days?|weeks?|months?))\b/i);
  const nameMatch = customerText.match(/\b(?:my name is|i am|i'm|this is)\s+([A-Z][a-z]+(?:\s+[A-Z][a-z]+)?)\b/);
  const companyMatch = customerText.match(/\b(?:from|at|company)\s+([A-Z][A-Za-z0-9&., ]{2,35}?)(?=\s*(?:,|\.|and|looking|need|want|$))/);
  const productMatch = customerText.match(/\b(?:need|want|looking for|interested in|have|quote for|price of|buy)\s+(?:the\s+)?([A-Za-z0-9][A-Za-z0-9\s-]{2,45}?)(?=\s*(?:in stock|\?|,|\.|for |by |$))/i);

  const detectedPhone = contact?.phoneNumber || extractPhoneFromText(combinedText) || null;
  const summarySource = customerLines.slice(-4).join(' · ').slice(0, 400) || null;
  const questionsAsked = customerLines.filter((line) => line.includes('?')).slice(-5);
  const extractedProduct = productMatch ? productMatch[1].trim() : null;

  return {
    customer: {
      name: contact?.name || (nameMatch ? nameMatch[1].trim() : null),
      phone: detectedPhone,
      email: emailMatch ? emailMatch[0] : null,
      company: companyMatch ? companyMatch[1].trim() : null,
      location: null,
      city: null,
      country: null
    },
    enquiry: {
      productName: extractedProduct,
      serviceName: null,
      category: null,
      quantity: qtyMatch ? qtyMatch[1].trim() : null,
      budget: budgetMatch ? budgetMatch[1].trim() : null,
      requirements: summarySource,
      preferredDeliveryDate: null,
      purchaseTimeline: timelineMatch ? timelineMatch[1].trim() : null,
      questions: questionsAsked,
      objections: [],
      specialRequirements: []
    },
    sales: {
      leadSource: 'WhatsApp',
      leadType: null,
      customerIntent: extractedProduct ? `Inquiry about ${extractedProduct}` : (summarySource ? 'Product / service inquiry' : null),
      buyingInterest: qtyMatch || timelineMatch ? 'high' : null,
      priority: /\b(urgent|asap|immediately|today)\b/i.test(customerText) ? 'high' : 'medium',
      score: null,
      estimatedDealValue: null,
      recommendedNextAction: questionsAsked.length
        ? `Reply to customer question: ${questionsAsked[questionsAsked.length - 1].slice(0, 120)}`
        : 'Review chat details and follow up',
      followUpDate: null
    },
    intelligence: {
      summary: summarySource,
      needs: customerLines.slice(-3),
      productsDiscussed: extractedProduct ? [extractedProduct] : [],
      servicesDiscussed: [],
      questionsAsked,
      businessResponse: businessLines.length ? businessLines[businessLines.length - 1].slice(0, 400) : null,
      unresolvedQuestions: [],
      sentiment: 'neutral',
      purchaseReadiness: qtyMatch || timelineMatch ? 'high' : 'medium',
      nextAction: questionsAsked.length
        ? `Reply to customer question: ${questionsAsked[questionsAsked.length - 1].slice(0, 120)}`
        : 'Review chat details and follow up'
    },
    evidence: []
  };
}

export async function analyzeConversation({ messages = [], transcript, contact, model }) {
  const activeProvider = await getActiveAiProvider();
  const aiConfig = await getAiProviderConfig(activeProvider, { withSecret: true });
  const modelName = model || aiConfig.model;

  if (!messages.length && !transcript?.trim()) {
    throw badRequest('No conversation content provided', 'EMPTY_CONVERSATION');
  }

  let normalizedMessages = messages.slice(0, 200).map((message, index) => ({
    id: String(message.id || `m${index + 1}`).slice(0, 80),
    from: ['customer', 'business', 'system'].includes(message.from) ? message.from : 'customer',
    text: String(message.text || '').slice(0, 8000),
    timestamp: message.timestamp ? String(message.timestamp).slice(0, 80) : null
  }));

  let usableTranscript = transcript ? transcript.trim().slice(0, MAX_TRANSCRIPT_CHARS) : '';
  if (!normalizedMessages.length && usableTranscript) {
    normalizedMessages = [];
  }

  if (!aiConfig.configured) {
    const extraction = sanitizeExtraction(
      buildHeuristicExtraction({
        messages: normalizedMessages,
        transcript: usableTranscript,
        contact
      }),
      { validMessageIds: normalizedMessages.map((message) => message.id) }
    );
    return {
      extraction,
      meta: {
        provider: 'local-parser',
        model: 'local-parser',
        fallback: true,
        messageCount: normalizedMessages.length,
        usedTranscript: !normalizedMessages.length && Boolean(usableTranscript),
        usage: null,
        finishReason: 'LOCAL_FALLBACK',
        generatedAt: new Date().toISOString(),
        aiConfigured: false
      }
    };
  }

  const prompt = buildExtractionPrompt({
    messages: normalizedMessages,
    transcript: usableTranscript,
    contact,
    today: new Date().toISOString().slice(0, 10)
  });

  const result = await generateStructuredJson({
    provider: aiConfig.provider,
    model: modelName,
    apiKey: aiConfig.apiKey,
    baseUrl: aiConfig.baseUrl,
    systemInstruction: EXTRACTION_SYSTEM_PROMPT,
    prompt,
    responseSchema: GEMINI_RESPONSE_SCHEMA
  });

  let extraction;
  try {
    extraction = sanitizeExtraction(result.data, {
      validMessageIds: normalizedMessages.map((message) => message.id)
    });
  } catch (error) {
    if (error instanceof ZodError) {
      throw badGateway('AI response did not match the expected structure. Please re-analyze.', 'AI_INVALID_SHAPE', {
        issues: error.issues.map((issue) => ({ path: issue.path.join('.'), message: issue.message }))
      });
    }
    throw error;
  }

  return {
    extraction,
    meta: {
      provider: aiConfig.provider,
      model: result.model,
      messageCount: normalizedMessages.length,
      usedTranscript: !normalizedMessages.length && Boolean(usableTranscript),
      usage: result.usage,
      finishReason: result.finishReason,
      generatedAt: new Date().toISOString(),
      aiConfigured: Boolean(aiConfig.configured)
    }
  };
}
