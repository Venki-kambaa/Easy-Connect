import { query, queryOne, withTransaction } from '../db/pool.js';
import { notFound, badRequest } from '../utils/errors.js';
import { serializeExtraction } from './serializers.js';

export async function saveExtraction({ contactId, leadId, conversationId, data, model }, actor) {
  if (contactId) {
    const contact = await queryOne('SELECT id FROM team_contacts WHERE id = ?', [contactId]);
    if (!contact) throw badRequest('Contact not found', 'CONTACT_NOT_FOUND');
  }
  if (leadId) {
    const lead = await queryOne('SELECT id FROM team_leads WHERE id = ?', [leadId]);
    if (!lead) throw badRequest('Lead not found', 'LEAD_NOT_FOUND');
  }

  const id = await withTransaction(async (connection) => {
    const [result] = await connection.execute(
      `INSERT INTO extractions (contact_id, lead_id, conversation_id, data, model, created_by)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [contactId ?? null, leadId ?? null, conversationId ?? null, JSON.stringify(data), model ?? null, actor.id]
    );
    if (contactId) {
      await connection.execute(
        `INSERT INTO activities (contact_id, user_id, type, description, metadata)
         VALUES (?, ?, 'extraction_saved', 'AI extraction saved as draft', ?)`,
        [contactId, actor.id, JSON.stringify({ extractionId: result.insertId })]
      );
    }
    return result.insertId;
  });

  const row = await queryOne('SELECT * FROM team_extractions WHERE id = ?', [id]);
  return serializeExtraction(row);
}

export async function updateExtraction(id, patch, actor) {
  const existing = await queryOne('SELECT * FROM team_extractions WHERE id = ?', [id]);
  if (!existing) throw notFound('Extraction not found', 'EXTRACTION_NOT_FOUND');

  const fields = [];
  const params = [];
  if (patch.data !== undefined) {
    fields.push('data = ?');
    params.push(JSON.stringify(patch.data));
  }
  if (patch.status !== undefined) {
    fields.push('status = ?');
    params.push(patch.status);
  }
  if (patch.leadId !== undefined) {
    fields.push('lead_id = ?');
    params.push(patch.leadId);
  }
  if (fields.length) {
    params.push(id);
    await withTransaction((connection) =>
      connection.execute(`UPDATE extractions SET ${fields.join(', ')} WHERE id = ?`, params)
    );
  }
  const row = await queryOne('SELECT * FROM team_extractions WHERE id = ?', [id]);
  return serializeExtraction(row);
}

export async function listExtractions({ contactId, leadId, status }) {
  const conditions = [];
  const params = [];
  if (contactId) {
    conditions.push('contact_id = ?');
    params.push(contactId);
  }
  if (leadId) {
    conditions.push('lead_id = ?');
    params.push(leadId);
  }
  if (status) {
    conditions.push('status = ?');
    params.push(status);
  }
  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
  const rows = await query(`SELECT * FROM team_extractions ${where} ORDER BY created_at DESC LIMIT 20`, params);
  return rows.map((row) => serializeExtraction(row));
}

export async function getExtraction(id) {
  const row = await queryOne('SELECT * FROM team_extractions WHERE id = ?', [id]);
  if (!row) throw notFound('Extraction not found', 'EXTRACTION_NOT_FOUND');
  return serializeExtraction(row);
}
