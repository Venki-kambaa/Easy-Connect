import { employeeScope } from './employee-report.service.js';
import { serializeByKey } from '../utils/serialize.js';
import { assertAssignee } from './user.service.js';
import crypto from 'node:crypto';
import { query, queryOne, withTransaction } from '../db/pool.js';
import { normalizePhone } from '../utils/phone.js';
import { badRequest, conflict, notFound } from '../utils/errors.js';
import {
  serializeActivity,
  serializeContact,
  serializeConversation,
  serializeExtraction,
  serializeFollowUp,
  serializeLead,
  serializeNote,
  serializeProduct
} from './serializers.js';

const LEAD_SELECT = `
  SELECT l.*, au.name AS assigned_user_name, cu.name AS created_by_name
  FROM team_leads l
  LEFT JOIN users au ON au.id = l.assigned_user_id
  LEFT JOIN users cu ON cu.id = l.created_by
`;

const COLUMN_BY_FIELD = {
  name: 'name',
  email: 'email',
  company: 'company',
  location: 'location',
  city: 'city',
  country: 'country',
  productService: 'product_service',
  category: 'category',
  quantity: 'quantity',
  budget: 'budget',
  requirements: 'requirements',
  timeline: 'timeline',
  status: 'status',
  priority: 'priority',
  score: 'score',
  intent: 'intent',
  source: 'source',
  leadType: 'lead_type',
  dealValue: 'deal_value',
  nextAction: 'next_action',
  assignedUserId: 'assigned_user_id',
  contactId: 'contact_id'
};

function assertDate(value, fallback = null) {
  if (!value) return fallback;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? fallback : date;
}


async function logActivity(connection, { leadId, contactId, userId, type, description, metadata }) {
  await connection.execute(
    `INSERT INTO activities (lead_id, contact_id, user_id, type, description, metadata)
     VALUES (?, ?, ?, ?, ?, ?)`,
    [leadId ?? null, contactId ?? null, userId ?? null, type, description, metadata ? JSON.stringify(metadata) : null]
  );
}

async function insertProducts(connection, leadId, products) {
  if (!products?.length) return;
  for (const product of products) {
    await connection.execute(
      `INSERT INTO lead_products (lead_id, product_name, service_name, category, quantity, budget, requirements, delivery_date)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        leadId,
        product.productName ?? null,
        product.serviceName ?? null,
        product.category ?? null,
        product.quantity ?? null,
        product.budget ?? null,
        product.requirements ?? null,
        product.deliveryDate ?? null
      ]
    );
  }
}

async function findExistingTeamLead(connection, { contactId, phoneNormalized, email }) {
  if (phoneNormalized) {
    const [rows] = await connection.query(
      'SELECT id, name FROM team_leads WHERE phone_normalized = ? ORDER BY updated_at DESC, id DESC LIMIT 1',
      [phoneNormalized]
    );
    if (rows[0]) return { ...rows[0], matchedBy: 'phone' };
  }
  if (contactId) {
    const [rows] = await connection.query(
      'SELECT id, name FROM team_leads WHERE contact_id = ? ORDER BY updated_at DESC, id DESC LIMIT 1',
      [contactId]
    );
    if (rows[0]) return { ...rows[0], matchedBy: 'contact' };
  }
  const cleanEmail = email ? String(email).trim().toLowerCase() : '';
  if (cleanEmail) {
    const [rows] = await connection.query(
      'SELECT id, name FROM team_leads WHERE LOWER(TRIM(email)) = ? ORDER BY updated_at DESC, id DESC LIMIT 1',
      [cleanEmail]
    );
    if (rows[0]) return { ...rows[0], matchedBy: 'email' };
  }
  return null;
}

const captureInOrder = serializeByKey();

export async function createLead(input, actor) {
  const phone = input.phone ? normalizePhone(input.phone) : null;
  if (input.phone && !phone) {
    throw badRequest('Phone number is not valid', 'INVALID_PHONE');
  }

  let contactId = input.contactId ?? null;
  if (contactId) {
    const contact = await queryOne('SELECT id, wa_name, phone_normalized FROM team_contacts WHERE id = ?', [contactId]);
    if (!contact) throw badRequest('Contact not found', 'CONTACT_NOT_FOUND');
    if (phone && /^\d+$/.test(contact.phone_normalized) && contact.phone_normalized !== phone.normalized) {
      throw badRequest('The selected contact has a different phone number. Check the active chat.', 'CONTACT_PHONE_MISMATCH');
    }
  }

  if (input.assignedUserId) await assertAssignee(input.assignedUserId, actor);

  const normalizedEmail = input.email ? String(input.email).trim().toLowerCase() : '';
  const lockKey = phone?.normalized || (contactId ? `contact:${contactId}` : normalizedEmail ? `email:${normalizedEmail}` : null);

  const runCreate = async () => {
    const leadId = await withTransaction(async (connection) => {
      if (!contactId && phone) {
        const [rows] = await connection.execute('SELECT id FROM team_contacts WHERE phone_normalized = ?', [phone.normalized]);
        contactId = rows[0]?.id ?? null;
      }

      if (!input.allowDuplicate) {
        const duplicate = await findExistingTeamLead(connection, {
          contactId,
          phoneNormalized: phone?.normalized ?? null,
          email: normalizedEmail || null
        });
        if (duplicate) {
          throw conflict(
            `A lead for "${duplicate.name}" already exists (matched by ${duplicate.matchedBy}). Open the existing lead to update it instead of creating a duplicate.`,
            'DUPLICATE_LEAD',
            { leadId: duplicate.id, leadName: duplicate.name, matchedBy: duplicate.matchedBy }
          );
        }
      }

      const [result] = await connection.execute(
      `INSERT INTO leads (
        team_id, contact_id, name, phone, phone_normalized, email, company, location, city, country,
        product_service, category, quantity, budget, requirements, delivery_date, timeline,
        status, priority, score, intent, source, lead_type, deal_value, next_action, follow_up_at,
        tags, assigned_user_id, created_by
      ) VALUES (current_team(), ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        contactId,
        input.name,
        phone?.display ?? input.phone ?? null,
        phone?.normalized ?? null,
        input.email ?? null,
        input.company ?? null,
        input.location ?? null,
        input.city ?? null,
        input.country ?? null,
        input.productService ?? null,
        input.category ?? null,
        input.quantity ?? null,
        input.budget ?? null,
        input.requirements ?? null,
        input.deliveryDate ?? null,
        input.timeline ?? null,
        input.status || 'new',
        input.priority || 'medium',
        input.score ?? null,
        input.intent ?? null,
        input.source ?? 'WhatsApp',
        input.leadType ?? null,
        input.dealValue ?? null,
        input.nextAction ?? null,
        assertDate(input.followUpAt),
        input.tags ? JSON.stringify(input.tags) : null,
        input.assignedUserId ?? actor.id,
        actor.id
      ]
    );
    const newId = result.insertId;

    await insertProducts(connection, newId, input.products);

    let conversationContactId = contactId;
    if (input.conversation?.messages?.length && !conversationContactId) {
      if (phone) {
        const [contactResult] = await connection.execute(
          `INSERT INTO contacts (team_id, wa_name, phone_number, phone_normalized, first_interaction_at, last_interaction_at, assigned_user_id)
           VALUES (current_team(), ?, ?, ?, NOW(), NOW(), ?)`,
          [input.name || null, phone.display, phone.normalized, input.assignedUserId ?? actor.id]
        );
        conversationContactId = contactResult.insertId;
      } else {
        const email = input.email?.trim().toLowerCase();
        if (!email) throw badRequest('Enter a phone number or email before attaching a chat.', 'CHAT_IDENTITY_REQUIRED');
        const emailKey = 'email:' + crypto.createHash('sha256').update(email).digest('hex');
        const [existingByEmail] = await connection.execute(
          'SELECT id FROM team_contacts WHERE phone_normalized = ? LIMIT 1',
          [emailKey]
        );
        if (existingByEmail.length) {
          conversationContactId = existingByEmail[0].id;
        } else {
          const [contactResult] = await connection.execute(
            `INSERT INTO contacts (team_id, wa_name, phone_number, phone_normalized, first_interaction_at, last_interaction_at, assigned_user_id)
             VALUES (current_team(), ?, '', ?, NOW(), NOW(), ?)`,
            [input.name || 'WhatsApp Contact', emailKey, input.assignedUserId ?? actor.id]
          );
          conversationContactId = contactResult.insertId;
        }
      }
      await connection.execute('UPDATE leads SET contact_id = ? WHERE team_id IS current_team() AND id = ?', [conversationContactId, newId]);
    }

    if (input.conversation?.messages?.length && conversationContactId) {
      await connection.execute(
        `INSERT INTO conversations (contact_id, lead_id, captured_by, messages, summary, sentiment, purchase_readiness)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [
          conversationContactId,
          newId,
          actor.id,
          JSON.stringify(input.conversation.messages),
          input.conversation.summary ?? null,
          input.conversation.sentiment ?? null,
          input.conversation.purchaseReadiness ?? null
        ]
      );
      if (input.conversation.summary) {
        await connection.execute(
          'INSERT INTO notes (lead_id, contact_id, user_id, body, source) VALUES (?, ?, ?, ?, ?)',
          [newId, contactId, actor.id, input.conversation.summary, 'ai']
        );
      }
    }

    if (input.extractionId) {
      await connection.execute(
        `UPDATE extractions SET status = 'applied', lead_id = ? WHERE id = ? AND id IN (SELECT id FROM team_extractions)`,
        [newId, input.extractionId]
      );
    }

    await logActivity(connection, {
      leadId: newId,
      contactId,
      userId: actor.id,
      type: 'lead_created',
      description: `Lead "${input.name}" created`,
      metadata: { source: input.source || 'WhatsApp', status: input.status || 'new' }
    });

    return newId;
    });

    return getLeadDetail(leadId, actor);
  };

  if (lockKey) {
    return captureInOrder(`${actor?.team_id ?? 'global'}:${lockKey}`, runCreate);
  }
  return runCreate();
}

export async function bulkCreateLeads(items = [], actor) {
  const seenPhones = new Set();
  const seenEmails = new Set();
  const results = [];
  let created = 0;
  let skippedDuplicates = 0;
  let failed = 0;

  for (let index = 0; index < items.length; index += 1) {
    const item = items[index];
    const phone = item.phone ? normalizePhone(item.phone) : null;
    const email = item.email ? String(item.email).trim().toLowerCase() : '';

    if (phone?.normalized && seenPhones.has(phone.normalized)) {
      skippedDuplicates += 1;
      results.push({ index, ok: false, status: 'skipped_duplicate', matchedBy: 'batch_phone', name: item.name });
      continue;
    }
    if (email && seenEmails.has(email)) {
      skippedDuplicates += 1;
      results.push({ index, ok: false, status: 'skipped_duplicate', matchedBy: 'batch_email', name: item.name });
      continue;
    }

    try {
      const lead = await createLead(item, actor);
      if (phone?.normalized) seenPhones.add(phone.normalized);
      if (email) seenEmails.add(email);
      created += 1;
      results.push({ index, ok: true, status: 'created', leadId: lead.id, name: lead.name });
    } catch (error) {
      if (error?.code === 'DUPLICATE_LEAD') {
        if (phone?.normalized) seenPhones.add(phone.normalized);
        if (email) seenEmails.add(email);
        skippedDuplicates += 1;
        results.push({
          index,
          ok: false,
          status: 'skipped_duplicate',
          matchedBy: error.details?.matchedBy || 'existing',
          existingLeadId: error.details?.leadId ?? null,
          name: item.name,
          message: error.message
        });
      } else {
        failed += 1;
        results.push({ index, ok: false, status: 'failed', name: item.name, message: error.message });
      }
    }
  }

  return { total: items.length, created, skippedDuplicates, failed, results };
}

export async function updateLead(id, patch, actor) {
  const existing = await queryOne('SELECT * FROM team_leads WHERE id = ?', [id]);
  if (!existing) throw notFound('Lead not found', 'LEAD_NOT_FOUND');
  if (actor?.team_id != null) {
    const ownerId = existing.assigned_user_id ?? existing.created_by;
    if (ownerId != null) {
      const owner = await queryOne('SELECT team_id FROM users WHERE id = ? LIMIT 1', [ownerId]);
      if (owner && owner.team_id != null && owner.team_id !== actor.team_id) {
        throw notFound('Lead not found', 'LEAD_NOT_FOUND');
      }
    }
  }

  const assignee = patch.assignedUserId !== undefined && patch.assignedUserId !== existing.assigned_user_id
    ? await assertAssignee(patch.assignedUserId, actor, existing.assigned_user_id) : null;

  const fields = [];
  const params = [];
  const changed = [];

  for (const [field, column] of Object.entries(COLUMN_BY_FIELD)) {
    if (patch[field] === undefined) continue;
    let value = patch[field];
    if (field === 'deliveryDate' && value) value = value;
    if (field === 'followUpAt') continue;
    if (field === 'contactId' && value) {
      const contact = await queryOne('SELECT id FROM team_contacts WHERE id = ?', [value]);
      if (!contact) throw badRequest('Contact not found', 'CONTACT_NOT_FOUND');
    }
    if (value !== existing[column]) {
      fields.push(`${column} = ?`);
      params.push(value);
      changed.push(field);
    }
  }

  if (patch.phone !== undefined) {
    const normalized = patch.phone ? normalizePhone(patch.phone) : null;
    if (patch.phone && !normalized) throw badRequest('Phone number is not valid', 'INVALID_PHONE');
    if (normalized) {
      fields.push('phone = ?', 'phone_normalized = ?');
      params.push(normalized.display, normalized.normalized);
      changed.push('phone');
    } else {
      fields.push('phone = NULL', 'phone_normalized = NULL');
      changed.push('phone');
    }
  }

  if (patch.followUpAt !== undefined) {
    fields.push('follow_up_at = ?');
    params.push(assertDate(patch.followUpAt));
    changed.push('followUpAt');
  }

  if (patch.tags !== undefined) {
    fields.push('tags = ?');
    params.push(JSON.stringify(patch.tags ?? []));
    changed.push('tags');
  }

  await withTransaction(async (connection) => {
    if (fields.length) {
      params.push(id);
      await connection.execute(`UPDATE leads SET ${fields.join(', ')} WHERE team_id IS current_team() AND id = ?`, params);
    }

    if (patch.products !== undefined) {
      await connection.execute('DELETE FROM lead_products WHERE lead_id = ?', [id]);
      await insertProducts(connection, id, patch.products);
      changed.push('products');
    }

    if (patch.conversation?.messages?.length && existing.contact_id) {
      await connection.execute(
        `INSERT INTO conversations (contact_id, lead_id, captured_by, messages, summary, sentiment, purchase_readiness)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [
          existing.contact_id,
          id,
          actor.id,
          JSON.stringify(patch.conversation.messages),
          patch.conversation.summary ?? null,
          patch.conversation.sentiment ?? null,
          patch.conversation.purchaseReadiness ?? null
        ]
      );
      changed.push('conversation');
    }

    if (patch.status !== undefined && patch.status !== existing.status) {
      await logActivity(connection, {
        leadId: id,
        contactId: existing.contact_id,
        userId: actor.id,
        type: 'status_changed',
        description: `Status changed from ${existing.status} to ${patch.status}`,
        metadata: { from: existing.status, to: patch.status }
      });
    }
    if (patch.priority !== undefined && patch.priority !== existing.priority) {
      await logActivity(connection, {
        leadId: id,
        contactId: existing.contact_id,
        userId: actor.id,
        type: 'priority_changed',
        description: `Priority changed from ${existing.priority} to ${patch.priority}`,
        metadata: { from: existing.priority, to: patch.priority }
      });
    }
    if (
      patch.assignedUserId !== undefined &&
      String(patch.assignedUserId ?? '') !== String(existing.assigned_user_id ?? '')
    ) {
      await logActivity(connection, {
        leadId: id,
        contactId: existing.contact_id,
        userId: actor.id,
        type: 'assigned',
        description: assignee ? `Lead assigned to ${assignee.name}` : 'Lead unassigned',
        metadata: { assignedUserId: patch.assignedUserId ?? null }
      });
    }

    const otherFields = changed.filter(
      (field) => !['products', 'tags', 'status', 'priority', 'assignedUserId'].includes(field)
    );
    if (otherFields.length) {
      await logActivity(connection, {
        leadId: id,
        contactId: existing.contact_id,
        userId: actor.id,
        type: 'lead_updated',
        description: `Lead details updated: ${otherFields.join(', ')}`,
        metadata: { fields: otherFields }
      });
    }

    if (patch.extractionId) {
      await connection.execute(
        `UPDATE extractions SET status = 'applied', lead_id = ? WHERE id = ? AND id IN (SELECT id FROM team_extractions)`,
        [id, patch.extractionId]
      );
    }
  });

  return getLeadDetail(id, actor);
}

export async function listLeads(queryParams, actor) {
  const conditions = [];
  const params = [];

  if (queryParams.status) {
    conditions.push('l.status = ?');
    params.push(queryParams.status);
  }
  if (queryParams.priority) {
    conditions.push('l.priority = ?');
    params.push(queryParams.priority);
  }
  if (queryParams.assigned === 'me') {
    conditions.push('l.assigned_user_id = ?');
    params.push(actor.id);
  } else if (queryParams.assigned === 'unassigned') {
    conditions.push('l.assigned_user_id IS NULL');
  } else if (typeof queryParams.assigned === 'number') {
    conditions.push('l.assigned_user_id = ?');
    params.push(queryParams.assigned);
  }
  if (queryParams.syncFailed) {
    conditions.push("l.crm_sync_status = 'failed'");
  }
  if (queryParams.followUpPending) {
    conditions.push(
      "EXISTS (SELECT 1 FROM team_follow_ups f WHERE f.lead_id = l.id AND f.status = 'pending')"
    );
  }
  if (queryParams.search) {
    const like = `%${queryParams.search}%`;
    conditions.push(
      '(l.name LIKE ? OR l.phone LIKE ? OR l.email LIKE ? OR l.company LIKE ? OR l.product_service LIKE ?)'
    );
    params.push(like, like, like, like, like);
  }
  if (actor?.team_id != null) {
    const isAdmin = actor.permissions?.includes('employees.manage');
    conditions.push(
      isAdmin
        ? '(COALESCE(l.assigned_user_id, l.created_by) IS NULL OR EXISTS (SELECT 1 FROM users tu WHERE tu.id = COALESCE(l.assigned_user_id, l.created_by) AND (tu.team_id = ? OR tu.team_id IS NULL)))'
        : 'EXISTS (SELECT 1 FROM users tu WHERE tu.id = COALESCE(l.assigned_user_id, l.created_by) AND tu.team_id = ?)'
    );
    params.push(actor.team_id);
  }

  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
  const offset = (queryParams.page - 1) * queryParams.pageSize;

  const countRows = await query(`SELECT COUNT(*) AS total FROM team_leads l ${where}`, params);
  const total = Number(countRows[0]?.total ?? 0);

  const rows = await query(
    `${LEAD_SELECT} ${where}
     ORDER BY l.updated_at DESC
     LIMIT ${Number(queryParams.pageSize)} OFFSET ${Number(offset)}`,
    params
  );

  const linksByLead = new Map();
  if (rows.length) {
    const placeholders = rows.map(() => '?').join(', ');
    const linkRows = await query(
      `SELECT lead_id, provider, record_id, record_url
       FROM team_lead_crm_links
       WHERE lead_id IN (${placeholders})
       ORDER BY provider ASC`,
      rows.map((row) => row.id)
    );
    for (const link of linkRows) {
      const list = linksByLead.get(link.lead_id) || [];
      list.push({
        provider: link.provider,
        recordId: link.record_id,
        recordUrl: link.record_url
      });
      linksByLead.set(link.lead_id, list);
    }
  }

  return {
    items: rows.map((row) => ({
      ...serializeLead(row),
      crmLinks: linksByLead.get(row.id) || []
    })),
    total,
    page: queryParams.page,
    pageSize: queryParams.pageSize,
    totalPages: Math.max(1, Math.ceil(total / queryParams.pageSize))
  };
}

export async function getLeadRow(id) {
  const row = await queryOne(`${LEAD_SELECT} WHERE l.id = ? LIMIT 1`, [id]);
  if (!row) throw notFound('Lead not found', 'LEAD_NOT_FOUND');
  return row;
}

export async function getLeadDetail(id, actor) {
  const row = await getLeadRow(id);
  if (actor?.team_id != null) {
    const ownerId = row.assigned_user_id ?? row.created_by;
    if (ownerId != null) {
      const owner = await queryOne('SELECT team_id FROM users WHERE id = ? LIMIT 1', [ownerId]);
      if (owner && owner.team_id != null && owner.team_id !== actor.team_id) {
        throw notFound('Lead not found', 'LEAD_NOT_FOUND');
      }
    }
  }
  const scope = employeeScope(actor);

  const [products, notes, activities, followUps, conversations, extractions, crmLinkRows] = await Promise.all([
    query('SELECT * FROM lead_products WHERE lead_id = ? ORDER BY id ASC', [id]),
    query(
      `SELECT n.*, u.name AS user_name FROM notes n LEFT JOIN users u ON u.id = n.user_id
       WHERE n.lead_id = ? ORDER BY n.created_at DESC LIMIT 100`,
      [id]
    ),
    query(
      `SELECT a.*, u.name AS user_name FROM team_activities a LEFT JOIN users u ON u.id = a.user_id
       WHERE a.lead_id = ? AND ${scope.sql} ORDER BY a.created_at DESC LIMIT 100`,
      [id, ...scope.params]
    ),
    query(
      `SELECT f.*, u.name AS user_name FROM team_follow_ups f LEFT JOIN users u ON u.id = f.user_id
       WHERE f.lead_id = ? ORDER BY f.due_at ASC`,
      [id]
    ),
    query(
      `SELECT c.*, u.name AS captured_by_name FROM conversations c
       LEFT JOIN users u ON u.id = c.captured_by
       WHERE c.lead_id = ? ORDER BY c.captured_at DESC LIMIT 10`,
      [id]
    ),
    query(
      `SELECT * FROM team_extractions WHERE lead_id = ? ORDER BY created_at DESC LIMIT 5`,
      [id]
    ),
    query(
      `SELECT provider, record_id, record_url FROM team_lead_crm_links WHERE lead_id = ? ORDER BY provider ASC`,
      [id]
    )
  ]);

  let contact = null;
  if (row.contact_id) {
    const contactRow = await queryOne(
      `SELECT c.*, u.name AS assigned_user_name FROM team_contacts c
       LEFT JOIN users u ON u.id = c.assigned_user_id WHERE c.id = ?`,
      [row.contact_id]
    );
    contact = contactRow ? serializeContact(contactRow) : null;
  }

  return {
    ...serializeLead(row),
    contact,
    crmLinks: crmLinkRows.map((link) => ({
      provider: link.provider,
      recordId: link.record_id,
      recordUrl: link.record_url
    })),
    products: products.map(serializeProduct),
    notes: notes.map(serializeNote),
    activities: activities.map(serializeActivity),
    followUps: followUps.map(serializeFollowUp),
    conversations: conversations.map(serializeConversation),
    extractions: extractions.map((extraction) => serializeExtraction(extraction))
  };
}

export async function getLatestLeadForContact(contactId) {
  const row = await queryOne(
    `${LEAD_SELECT} WHERE l.contact_id = ? ORDER BY l.updated_at DESC LIMIT 1`,
    [contactId]
  );
  return row ? serializeLead(row) : null;
}

export async function addLeadNote(id, { body, source }, actor) {
  const lead = await queryOne('SELECT id, contact_id, name, assigned_user_id, created_by FROM team_leads WHERE id = ?', [id]);
  if (!lead) throw notFound('Lead not found', 'LEAD_NOT_FOUND');
  if (actor?.team_id != null) {
    const ownerId = lead.assigned_user_id ?? lead.created_by;
    if (ownerId != null) {
      const owner = await queryOne('SELECT team_id FROM users WHERE id = ? LIMIT 1', [ownerId]);
      if (owner && owner.team_id != null && owner.team_id !== actor.team_id) {
        throw notFound('Lead not found', 'LEAD_NOT_FOUND');
      }
    }
  }

  await withTransaction(async (connection) => {
    await connection.execute(
      'INSERT INTO notes (lead_id, contact_id, user_id, body, source) VALUES (?, ?, ?, ?, ?)',
      [id, lead.contact_id, actor.id, body, source || 'user']
    );
    await logActivity(connection, {
      leadId: id,
      contactId: lead.contact_id,
      userId: actor.id,
      type: 'note_added',
      description: source === 'ai' ? 'AI summary added to notes' : 'Note added',
      metadata: { source: source || 'user' }
    });
  });

  return getLeadDetail(id, actor);
}

export async function deleteLead(id, actor) {
  if (!actor.permissions.includes('leads.delete')) {
    throw badRequest('Only managers and administrators can delete leads', 'ROLE_FORBIDDEN');
  }
  const lead = await queryOne('SELECT id, assigned_user_id, created_by FROM team_leads WHERE id = ?', [id]);
  if (!lead) throw notFound('Lead not found', 'LEAD_NOT_FOUND');
  if (actor?.team_id != null) {
    const ownerId = lead.assigned_user_id ?? lead.created_by;
    if (ownerId != null) {
      const owner = await queryOne('SELECT team_id FROM users WHERE id = ? LIMIT 1', [ownerId]);
      if (owner && owner.team_id != null && owner.team_id !== actor.team_id) {
        throw notFound('Lead not found', 'LEAD_NOT_FOUND');
      }
    }
  }
  await withTransaction((connection) => connection.execute('DELETE FROM leads WHERE team_id IS current_team() AND id = ?', [id]));
}

export async function logCrmActivity({ leadId, contactId, userId, type, description, metadata }) {
  await withTransaction((connection) =>
    logActivity(connection, { leadId, contactId, userId, type, description, metadata })
  );
}

const PLACEHOLDER_NAMES = new Set([
  'whatsapp contact',
  'whatsapp lead',
  'unnamed',
  'unnamed chat',
  'unnamed contact',
  'unnamed lead',
  'click here for contact info',
  'click here for group info',
  'tap here for contact info',
  'tap here for group info',
  'business account',
  'contact info',
  'profile details',
  '(you)'
]);

export function isPlaceholderContactName(name, phone = '') {
  const clean = String(name || '').trim();
  if (!clean) return true;
  const lower = clean.toLowerCase();
  if (PLACEHOLDER_NAMES.has(lower)) return true;
  if (/^(click|tap) here for (contact|group) info$/i.test(clean)) return true;
  const nameDigits = clean.replace(/\D/g, '');
  const phoneDigits = String(phone || '').replace(/\D/g, '');
  if (nameDigits.length >= 6 && (nameDigits === phoneDigits || /^[+\d\s().\-–—/]+$/.test(clean))) {
    return true;
  }
  return false;
}

export async function listLeadsNeedingName() {
  const [leadRows, orphanContacts] = await Promise.all([
    query(
      `SELECT id, contact_id AS contactId, name, phone, crm_provider AS crmProvider,
              crm_sync_status AS crmSyncStatus, created_at AS createdAt, updated_at AS updatedAt
       FROM team_leads
       ORDER BY updated_at DESC, id DESC
       LIMIT 100`
    ),
    query(
      `SELECT c.id AS contactId, c.wa_name AS name, c.phone_number AS phone,
              c.crm_provider AS crmProvider, c.crm_status AS crmSyncStatus,
              c.created_at AS createdAt, c.last_interaction_at AS updatedAt
       FROM team_contacts c
       WHERE NOT EXISTS (SELECT 1 FROM team_leads l WHERE l.contact_id = c.id)
       ORDER BY c.last_interaction_at DESC, c.id DESC
       LIMIT 100`
    )
  ]);

  const leadsNeeding = leadRows
    .filter((row) => isPlaceholderContactName(row.name, row.phone))
    .map((row) => ({ ...row, kind: 'lead', key: `lead-${row.id}` }));

  const contactsNeeding = orphanContacts
    .filter((row) => isPlaceholderContactName(row.name, row.phone))
    .map((row) => ({ ...row, id: row.contactId, kind: 'contact', key: `contact-${row.contactId}` }));

  return [...leadsNeeding, ...contactsNeeding];
}

export async function autoTrackChat(input, actor) {
  const phone = normalizePhone(input.phoneNumber);
  if (!phone || input.isGroup) {
    throw badRequest('Automatic capture needs an individual WhatsApp number. Enter a verified number manually for this chat.', 'CHAT_PHONE_REQUIRED');
  }
  return captureInOrder(`${actor?.team_id}:${phone.normalized}`, () => trackNumber(input, actor, phone));
}

async function trackNumber(input, actor, phone) {
  const rawName = String(input.waName || '').trim();
  const needsName = isPlaceholderContactName(rawName, phone?.display || phone?.normalized || '');
  const cleanName = needsName ? (phone?.display || 'WhatsApp Contact') : rawName;
  const messages = Array.isArray(input.messages) ? input.messages : [];

  const contact = await withTransaction(async connection => {
    await connection.execute(
      `INSERT INTO contacts (team_id, wa_name, phone_number, phone_normalized, profile_pic_url, first_interaction_at, last_interaction_at, assigned_user_id)
       VALUES (current_team(), ?, ?, ?, ?, NOW(), NOW(), ?)
       ON DUPLICATE KEY UPDATE
         wa_name = COALESCE(VALUES(wa_name), wa_name),
         profile_pic_url = COALESCE(VALUES(profile_pic_url), profile_pic_url),
         last_interaction_at = NOW()`,
      [cleanName, phone.display, phone.normalized, input.profilePicUrl || null, actor.id]
    );
    const [rows] = await connection.execute('SELECT id FROM team_contacts WHERE phone_normalized = ?', [phone.normalized]);
    return rows[0];
  });

  let existingLead = null;
  if (contact?.id) {
    existingLead = await queryOne(
      'SELECT id FROM team_leads WHERE contact_id = ? ORDER BY updated_at DESC, id DESC LIMIT 1',
      [contact.id]
    );
  }
  if (!existingLead) {
    existingLead = await queryOne(
      'SELECT id FROM team_leads WHERE phone_normalized = ? ORDER BY updated_at DESC, id DESC LIMIT 1',
      [phone.normalized]
    );
  }

  let lead = null;
  let created = false;
  if (!existingLead) {
    if (input.autoCreateLeads === false) {
      return { lead: null, created: false, skipped: true, reason: 'autoCreateLeads disabled' };
    }
    lead = await createLead(
      {
        contactId: contact?.id ?? null,
        name: cleanName,
        phone: phone?.display ?? null,
        source: 'WhatsApp',
        status: 'new',
        priority: 'medium',
        ...(input.defaultRecordType ? { leadType: input.defaultRecordType } : {}),
        conversation: messages.length ? { messages } : undefined
      },
      actor
    );
    created = true;
  } else {
    if (messages.length && contact?.id) {
      const latestConv = await queryOne(
        'SELECT id FROM conversations WHERE lead_id = ? ORDER BY captured_at DESC LIMIT 1',
        [existingLead.id]
      );
      await withTransaction(async (connection) => {
        if (latestConv) {
          await connection.execute(
            'UPDATE conversations SET messages = ?, captured_at = NOW() WHERE id = ?',
            [JSON.stringify(messages), latestConv.id]
          );
        } else {
          await connection.execute(
            'INSERT INTO conversations (contact_id, lead_id, captured_by, messages) VALUES (?, ?, ?, ?)',
            [contact.id, existingLead.id, actor.id, JSON.stringify(messages)]
          );
        }
      });
    }
    lead = await getLeadDetail(existingLead.id, actor);
  }

  return { lead, created, skipped: false, needsNameAttention: needsName };
}
