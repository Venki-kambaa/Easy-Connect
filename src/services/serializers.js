import { parseJson } from '../utils/json.js';

export function dateOnly(value) {
  if (!value) return null;
  if (typeof value === 'string') return value.slice(0, 10);
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  return date.toISOString().slice(0, 10);
}

function iso(value) {
  if (!value) return null;
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

export function serializeUser(row) {
  if (!row) return null;
  return {
    id: row.id,
    name: row.name,
    email: row.email,
    role: row.role,
    isActive: row.is_active === undefined ? true : Boolean(row.is_active),
    teamId: row.team_id ?? null,
    teamName: row.team_name ?? null
  };
}

export function serializeContact(row) {
  if (!row) return null;
  return {
    id: row.id,
    waName: row.wa_name,
    phoneNumber: row.phone_number,
    profilePicUrl: row.profile_pic_url,
    firstInteractionAt: iso(row.first_interaction_at),
    lastInteractionAt: iso(row.last_interaction_at),
    isImportant: Boolean(row.is_important),
    tags: parseJson(row.tags, []),
    assignedUserId: row.assigned_user_id,
    assignedUserName: row.assigned_user_name ?? null,
    crmProvider: row.crm_provider,
    crmRecordId: row.crm_record_id,
    crmRecordUrl: row.crm_record_url,
    crmStatus: row.crm_status,
    leadCount: row.lead_count !== undefined ? Number(row.lead_count) : undefined,
    latestLeadStatus: row.latest_lead_status ?? undefined,
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at)
  };
}

export function serializeProduct(row) {
  return {
    id: row.id,
    leadId: row.lead_id,
    productName: row.product_name,
    serviceName: row.service_name,
    category: row.category,
    quantity: row.quantity,
    budget: row.budget,
    requirements: row.requirements,
    deliveryDate: dateOnly(row.delivery_date),
    createdAt: iso(row.created_at)
  };
}

export function serializeLead(row) {
  if (!row) return null;
  return {
    id: row.id,
    contactId: row.contact_id,
    name: row.name,
    phone: row.phone,
    email: row.email,
    company: row.company,
    location: row.location,
    city: row.city,
    country: row.country,
    productService: row.product_service,
    category: row.category,
    quantity: row.quantity,
    budget: row.budget,
    requirements: row.requirements,
    deliveryDate: dateOnly(row.delivery_date),
    timeline: row.timeline,
    status: row.status,
    priority: row.priority,
    score: row.score === null || row.score === undefined ? null : Number(row.score),
    intent: row.intent,
    source: row.source,
    leadType: row.lead_type,
    dealValue: row.deal_value === null || row.deal_value === undefined ? null : Number(row.deal_value),
    nextAction: row.next_action,
    followUpAt: iso(row.follow_up_at),
    tags: parseJson(row.tags, []),
    assignedUserId: row.assigned_user_id,
    assignedUserName: row.assigned_user_name ?? null,
    crmProvider: row.crm_provider,
    crmRecordId: row.crm_record_id,
    crmRecordUrl: row.crm_record_url,
    crmSyncStatus: row.crm_sync_status,
    crmSyncError: row.crm_sync_error,
    lastSyncedAt: iso(row.last_synced_at),
    createdBy: row.created_by,
    createdByName: row.created_by_name ?? null,
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at)
  };
}

export function serializeNote(row) {
  return {
    id: row.id,
    leadId: row.lead_id,
    contactId: row.contact_id,
    userId: row.user_id,
    userName: row.user_name ?? null,
    body: row.body,
    source: row.source,
    createdAt: iso(row.created_at)
  };
}

export function serializeActivity(row) {
  return {
    id: row.id,
    leadId: row.lead_id,
    contactId: row.contact_id,
    userId: row.user_id,
    userName: row.user_name ?? null,
    leadName: row.lead_name ?? null,
    type: row.type,
    description: row.description,
    metadata: parseJson(row.metadata, null),
    createdAt: iso(row.created_at)
  };
}

export function serializeFollowUp(row) {
  return {
    id: row.id,
    leadId: row.lead_id,
    leadName: row.lead_name ?? null,
    userId: row.user_id,
    userName: row.user_name ?? null,
    title: row.title,
    notes: row.notes,
    dueAt: iso(row.due_at),
    status: row.status,
    completedAt: iso(row.completed_at),
    createdAt: iso(row.created_at)
  };
}

export function serializeConversation(row) {
  return {
    id: row.id,
    contactId: row.contact_id,
    leadId: row.lead_id,
    capturedBy: row.captured_by,
    capturedByName: row.captured_by_name ?? null,
    messages: parseJson(row.messages, []),
    summary: row.summary,
    sentiment: row.sentiment,
    purchaseReadiness: row.purchase_readiness,
    capturedAt: iso(row.captured_at)
  };
}

export function serializeExtraction(row, { includeData = true } = {}) {
  return {
    id: row.id,
    contactId: row.contact_id,
    leadId: row.lead_id,
    conversationId: row.conversation_id,
    ...(includeData ? { data: parseJson(row.data, null) } : {}),
    model: row.model,
    status: row.status,
    createdBy: row.created_by,
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at)
  };
}
