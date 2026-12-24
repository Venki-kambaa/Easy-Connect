import { query } from '../../db/pool.js';
import { getJsonSetting } from '../settings.service.js';

export const DEFAULT_MAPPINGS = [
  { crm_module: 'Leads', local_field: 'name', crm_field: 'Last_Name', transform: null, is_required: 1 },
  { crm_module: 'Leads', local_field: 'phone', crm_field: 'Phone', transform: null, is_required: 0 },
  { crm_module: 'Leads', local_field: 'email', crm_field: 'Email', transform: null, is_required: 0 },
  { crm_module: 'Leads', local_field: 'company', crm_field: 'Company', transform: 'company_or_default', is_required: 1 },
  { crm_module: 'Leads', local_field: 'city', crm_field: 'City', transform: null, is_required: 0 },
  { crm_module: 'Leads', local_field: 'country', crm_field: 'Country', transform: null, is_required: 0 },
  { crm_module: 'Leads', local_field: 'requirements', crm_field: 'Description', transform: null, is_required: 0 },
  { crm_module: 'Leads', local_field: 'source', crm_field: 'Lead_Source', transform: 'source_or_default', is_required: 0 },
  { crm_module: 'Leads', local_field: 'status', crm_field: 'Lead_Status', transform: 'lead_status', is_required: 0 }
];

export const DEFAULT_HUBSPOT_MAPPINGS = [
  { crm_module: 'Leads', local_field: 'name', crm_field: 'lastname', transform: null, is_required: 1 },
  { crm_module: 'Leads', local_field: 'phone', crm_field: 'phone', transform: null, is_required: 1 },
  { crm_module: 'Leads', local_field: 'phone', crm_field: 'mobilephone', transform: null, is_required: 0 },
  { crm_module: 'Leads', local_field: 'email', crm_field: 'email', transform: null, is_required: 0 },
  { crm_module: 'Leads', local_field: 'company', crm_field: 'company', transform: null, is_required: 0 },
  { crm_module: 'Leads', local_field: 'city', crm_field: 'city', transform: null, is_required: 0 },
  { crm_module: 'Leads', local_field: 'country', crm_field: 'country', transform: null, is_required: 0 }
];

function defaultsForProvider(provider) {
  return provider === 'hubspot' ? DEFAULT_HUBSPOT_MAPPINGS : DEFAULT_MAPPINGS;
}

export async function loadFieldMappings(provider = 'zoho', crmModule = 'Leads') {
  const rows = await query(
    `SELECT crm_module, local_field, crm_field, transform, is_required
     FROM team_crm_field_mappings WHERE provider = ? AND crm_module = ? ORDER BY id ASC`,
    [provider, crmModule]
  );
  if (rows.length) return rows;
  return defaultsForProvider(provider).filter((mapping) => mapping.crm_module === crmModule);
}

export async function loadAllFieldMappings(provider = 'zoho') {
  const rows = await query(
    `SELECT crm_module, local_field, crm_field, transform, is_required
     FROM team_crm_field_mappings WHERE provider = ? ORDER BY crm_module, id`,
    [provider]
  );
  return rows.length ? rows : defaultsForProvider(provider);
}

const LOCAL_VALUES = {
  name: (lead) => lead.name,
  phone: (lead) => lead.phone,
  email: (lead) => lead.email,
  company: (lead) => lead.company,
  location: (lead) => lead.location,
  city: (lead) => lead.city,
  country: (lead) => lead.country,
  productService: (lead) => lead.product_service,
  category: (lead) => lead.category,
  quantity: (lead) => lead.quantity,
  budget: (lead) => lead.budget,
  requirements: (lead) => lead.requirements,
  timeline: (lead) => lead.timeline,
  status: (lead) => lead.status,
  priority: (lead) => lead.priority,
  source: (lead) => lead.source,
  intent: (lead) => lead.customer_intent ?? lead.intent,
  score: (lead) => lead.score,
  dealValue: (lead) => lead.deal_value,
  chatMessages: (lead) => lead.chatMessages,
  conversationSummary: (lead) => lead.conversationSummary
};

export function buildLeadDescription(lead, contact) {
  const parts = [];
  if (lead.requirements) parts.push(lead.requirements);
  const details = [];
  if (lead.product_service) details.push(`Product/Service: ${lead.product_service}`);
  if (lead.quantity) details.push(`Quantity: ${lead.quantity}`);
  if (lead.budget) details.push(`Budget: ${lead.budget}`);
  if (lead.timeline) details.push(`Timeline: ${lead.timeline}`);
  if (lead.next_action) details.push(`Next action: ${lead.next_action}`);
  details.push(`WhatsApp CRM lead #${lead.id}`);
  if (lead.phone || contact?.phone_number) details.push(`WhatsApp: ${lead.phone || contact.phone_number}`);
  if (!parts.length) parts.push('Lead captured from WhatsApp conversation.');
  parts.push(`— ${details.join(' | ')}`);
  return parts.join('\n\n').slice(0, 30000);
}

/**
 * Builds a CRM payload from local lead values using DB-configured mappings.
 * Unknown/missing values are skipped — never fabricated.
 */
export async function buildLeadCrmPayload(lead, contact, { provider = 'zoho', crmModule = 'Leads' } = {}) {
  const mappings = await loadFieldMappings(provider, crmModule);
  const statusMap = await getJsonSetting('zoho_lead_status_map', {});
  const payload = {};

  for (const mapping of mappings) {
    const getter = LOCAL_VALUES[mapping.local_field];
    let value = getter ? getter(lead) : lead[mapping.local_field];
    if ((value === undefined || value === null || value === '') && mapping.transform === 'company_or_default') {
      value = 'WhatsApp Lead';
    }
    if ((value === undefined || value === null || value === '') && mapping.transform === 'source_or_default') {
      value = 'WhatsApp';
    }
    if (mapping.transform === 'lead_status') {
      const mapped = statusMap?.[value];
      if (!mapped) continue;
      payload[mapping.crm_field] = mapped;
      continue;
    }
    if (value === undefined || value === null || value === '') continue;
    payload[mapping.crm_field] = value;
  }

  if (provider === 'zoho' && crmModule === 'Leads') {
    if (!payload.Last_Name) payload.Last_Name = String(lead.name || lead.phone || 'WhatsApp Lead').slice(0, 190);
    if (!payload.Company) payload.Company = lead.company || 'WhatsApp Lead';
    if (lead.chatMessages && !payload.Whatsapp_Chats) {
      payload.Whatsapp_Chats = lead.chatMessages;
    }
    payload.Description = buildLeadDescription(lead, contact);
  }

  return payload;
}

export async function validateRequiredMappings(lead, { provider = 'zoho', crmModule = 'Leads' } = {}) {
  const rows = await query(
    `SELECT local_field, crm_field, transform, is_required
     FROM team_crm_field_mappings WHERE provider = ? AND crm_module = ? AND is_required = 1`,
    [provider, crmModule]
  );
  if (!rows.length) return;
  const missing = [];
  const missingDetails = [];
  for (const row of rows) {
    const getter = LOCAL_VALUES[row.local_field];
    let value = getter ? getter(lead) : lead[row.local_field];
    if ((value === undefined || value === null || value === '') && (row.transform === 'company_or_default' || row.transform === 'source_or_default')) {
      continue;
    }
    if (value === undefined || value === null || String(value).trim() === '') {
      missing.push(`${row.local_field} (${row.crm_field})`);
      missingDetails.push({ localField: row.local_field, crmField: row.crm_field });
    }
  }
  if (missing.length) {
    const err = new Error(`Missing required CRM field(s): ${missing.join(', ')}`);
    err.code = 'CRM_REQUIRED_FIELDS_MISSING';
    err.status = 400;
    err.missingFields = missingDetails;
    throw err;
  }
}

export function normalizeCrmRecord(record, module) {
  if (!record) return null;
  const id = record.id;
  const name =
    record.Full_Name ||
    [record.First_Name, record.Last_Name].filter(Boolean).join(' ') ||
    record.Company ||
    record.Email ||
    record.Phone ||
    `Record #${id}`;
  return {
    id,
    module: module === 'Contacts' ? 'contacts' : 'leads',
    name,
    phone: record.Phone || record.Mobile || null,
    email: record.Email || null,
    company: record.Company || record.Account_Name?.name || null,
    owner: record.Owner?.name || null,
    createdTime: record.Created_Time || null,
    modifiedTime: record.Modified_Time || null,
    url: null
  };
}
