import { assertAssignee } from './user.service.js';
import { query, queryOne, withTransaction } from '../db/pool.js';
import { normalizePhone } from '../utils/phone.js';
import { badRequest, notFound } from '../utils/errors.js';
import { serializeContact } from './serializers.js';

const CONTACT_WITH_LEADS = `
  SELECT c.*,
    (SELECT COUNT(*) FROM team_leads l WHERE l.contact_id = c.id) AS lead_count,
    (SELECT l.status FROM team_leads l WHERE l.contact_id = c.id ORDER BY l.updated_at DESC LIMIT 1) AS latest_lead_status,
    u.name AS assigned_user_name
  FROM team_contacts c
  LEFT JOIN users u ON u.id = c.assigned_user_id
`;

async function assertContactInTeam(contact, actor) {
  if (!contact || actor?.team_id == null) return;
  if (contact.assigned_user_id == null) return;
  const owner = await queryOne('SELECT team_id FROM users WHERE id = ? LIMIT 1', [contact.assigned_user_id]);
  if (owner && owner.team_id != null && owner.team_id !== actor.team_id) {
    throw notFound('Contact not found', 'CONTACT_NOT_FOUND');
  }
}

export async function captureContact({ waName, phoneNumber, profilePicUrl }, actor) {
  const phone = normalizePhone(phoneNumber);
  if (!phone) {
    throw badRequest(
      'A valid phone number is required. WhatsApp does not always expose the number for saved contacts; enter it manually.',
      'INVALID_PHONE'
    );
  }

  await withTransaction(async (connection) => {
    await connection.execute(
      `INSERT INTO contacts (team_id, wa_name, phone_number, phone_normalized, profile_pic_url, first_interaction_at, last_interaction_at, assigned_user_id)
       VALUES (current_team(), ?, ?, ?, ?, NOW(), NOW(), ?)
       ON DUPLICATE KEY UPDATE
         id = LAST_INSERT_ID(id),
         wa_name = COALESCE(VALUES(wa_name), wa_name),
         profile_pic_url = COALESCE(VALUES(profile_pic_url), profile_pic_url),
         assigned_user_id = COALESCE(assigned_user_id, VALUES(assigned_user_id)),
         last_interaction_at = NOW()`,
      [waName || null, phone.display, phone.normalized, profilePicUrl || null, actor?.id ?? null]
    );

    const [rows] = await connection.query('SELECT id FROM team_contacts WHERE phone_normalized = ? LIMIT 1', [
      phone.normalized
    ]);
    const contactId = rows[0]?.id;
    if (!contactId) throw new Error('Failed to capture contact');

    await connection.execute(
      `INSERT INTO activities (contact_id, user_id, type, description, metadata)
       VALUES (?, ?, 'contact_captured', ?, ?)`,
      [contactId, actor.id, `Contact captured from WhatsApp (${phone.display})`, JSON.stringify({ phone: phone.display })]
    );
    return contactId;
  });

  const contact = await queryOne(
    `${CONTACT_WITH_LEADS} WHERE c.phone_normalized = ? LIMIT 1`,
    [phone.normalized]
  );
  return serializeContact(contact);
}

export async function lookupContactByPhone(phoneNumber, actor) {
  const phone = normalizePhone(phoneNumber);
  if (!phone) return { contact: null, phone: null };
  const contact = await queryOne(
    `${CONTACT_WITH_LEADS} WHERE c.phone_normalized = ? LIMIT 1`,
    [phone.normalized]
  );
  if (contact && actor?.team_id != null && contact.assigned_user_id != null) {
    const owner = await queryOne('SELECT team_id FROM users WHERE id = ? LIMIT 1', [contact.assigned_user_id]);
    if (owner && owner.team_id != null && owner.team_id !== actor.team_id) {
      return { contact: null, phone: phone.display };
    }
  }
  return { contact: contact ? serializeContact(contact) : null, phone: phone.display };
}

export async function getContactById(id, actor) {
  const contact = await queryOne(`${CONTACT_WITH_LEADS} WHERE c.id = ? LIMIT 1`, [id]);
  if (!contact) throw notFound('Contact not found', 'CONTACT_NOT_FOUND');
  await assertContactInTeam(contact, actor);
  const isAdmin = actor?.permissions?.includes('employees.manage');
  const leadTeamCond = actor?.team_id != null && !isAdmin
    ? ' AND EXISTS (SELECT 1 FROM users tu WHERE tu.id = COALESCE(assigned_user_id, created_by) AND tu.team_id = ?)'
    : actor?.team_id != null
      ? ' AND (COALESCE(assigned_user_id, created_by) IS NULL OR EXISTS (SELECT 1 FROM users tu WHERE tu.id = COALESCE(assigned_user_id, created_by) AND tu.team_id = ?))'
      : '';
  const leadTeamParams = actor?.team_id != null ? [id, actor.team_id] : [id];
  const leads = await query(
    `SELECT id, name, status, priority, product_service, updated_at
     FROM team_leads WHERE contact_id = ?${leadTeamCond} ORDER BY updated_at DESC LIMIT 10`,
    leadTeamParams
  );
  const notes = await query(
    `SELECT n.*, u.name AS user_name FROM notes n
     LEFT JOIN users u ON u.id = n.user_id
     WHERE n.contact_id = ? ORDER BY n.created_at DESC LIMIT 50`,
    [id]
  );
  return {
    ...serializeContact(contact),
    leads: leads.map((lead) => ({
      id: lead.id,
      name: lead.name,
      status: lead.status,
      priority: lead.priority,
      productService: lead.product_service,
      updatedAt: lead.updated_at
    })),
    notes: notes.map((note) => ({
      id: note.id,
      body: note.body,
      source: note.source,
      userName: note.user_name,
      createdAt: note.created_at
    }))
  };
}

export async function updateContact(id, patch, actor) {
  const contact = await queryOne('SELECT * FROM team_contacts WHERE id = ?', [id]);
  if (!contact) throw notFound('Contact not found', 'CONTACT_NOT_FOUND');
  await assertContactInTeam(contact, actor);

  if (patch.assignedUserId !== undefined && patch.assignedUserId !== contact.assigned_user_id) {
    await assertAssignee(patch.assignedUserId, actor, contact.assigned_user_id);
  }

  const fields = [];
  const params = [];
  if (patch.waName !== undefined) {
    fields.push('wa_name = ?');
    params.push(patch.waName);
  }
  if (patch.profilePicUrl !== undefined) {
    fields.push('profile_pic_url = ?');
    params.push(patch.profilePicUrl);
  }
  if (patch.assignedUserId !== undefined) {
    fields.push('assigned_user_id = ?');
    params.push(patch.assignedUserId);
  }
  if (patch.isImportant !== undefined) {
    fields.push('is_important = ?');
    params.push(patch.isImportant ? 1 : 0);
  }
  if (patch.tags !== undefined) {
    fields.push('tags = ?');
    params.push(JSON.stringify(patch.tags));
  }

  if (fields.length) {
    params.push(id);
    await withTransaction(async (connection) => {
      await connection.execute(`UPDATE contacts SET ${fields.join(', ')} WHERE team_id IS current_team() AND id = ?`, params);
      await connection.execute(
        `INSERT INTO activities (contact_id, user_id, type, description, metadata)
         VALUES (?, ?, 'contact_updated', ?, ?)`,
        [id, actor.id, 'Contact details updated', JSON.stringify({ fields: Object.keys(patch) })]
      );
    });
  }

  return getContactById(id, actor);
}

export async function addContactNote(id, { body, source }, actor) {
  const contact = await queryOne('SELECT id, wa_name, assigned_user_id FROM team_contacts WHERE id = ?', [id]);
  if (!contact) throw notFound('Contact not found', 'CONTACT_NOT_FOUND');
  await assertContactInTeam(contact, actor);
  await withTransaction(async (connection) => {
    await connection.execute(
      'INSERT INTO notes (contact_id, user_id, body, source) VALUES (?, ?, ?, ?)',
      [id, actor.id, body, source || 'user']
    );
    await connection.execute(
      `INSERT INTO activities (contact_id, user_id, type, description, metadata)
       VALUES (?, ?, 'note_added', ?, ?)`,
      [id, actor.id, 'Contact note added', JSON.stringify({ source: source || 'user' })]
    );
  });
  return getContactById(id, actor);
}
