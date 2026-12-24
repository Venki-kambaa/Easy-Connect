import { assertAssignee } from './user.service.js';
import { query, queryOne, withTransaction } from '../db/pool.js';
import { notFound, badRequest } from '../utils/errors.js';
import { serializeFollowUp } from './serializers.js';

const FOLLOW_UP_SELECT = `
  SELECT f.*, l.name AS lead_name, u.name AS user_name
  FROM team_follow_ups f
  LEFT JOIN team_leads l ON l.id = f.lead_id
  LEFT JOIN users u ON u.id = f.user_id
`;

async function recomputeNextFollowUp(connection, leadId) {
  const [rows] = await connection.query(
    `SELECT MIN(due_at) AS next_due FROM team_follow_ups WHERE lead_id = ? AND status = 'pending'`,
    [leadId]
  );
  const nextDue = rows[0]?.next_due ?? null;
  await connection.execute('UPDATE leads SET follow_up_at = ? WHERE team_id IS current_team() AND id = ?', [nextDue, leadId]);
}

export async function createFollowUp({ leadId, title, dueAt, notes, userId }, actor) {
  const lead = await queryOne('SELECT id, contact_id, name, assigned_user_id, created_by FROM team_leads WHERE id = ?', [leadId]);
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

  if (userId) await assertAssignee(userId, actor);
  const due = new Date(dueAt);
  if (Number.isNaN(due.getTime())) throw badRequest('Invalid due date', 'INVALID_DATE');

  const followUpId = await withTransaction(async (connection) => {
    const [result] = await connection.execute(
      `INSERT INTO follow_ups (lead_id, user_id, title, notes, due_at)
       VALUES (?, ?, ?, ?, ?)`,
      [leadId, userId ?? actor.id, title, notes ?? null, due]
    );
    await recomputeNextFollowUp(connection, leadId);
    await connection.execute(
      `INSERT INTO activities (lead_id, contact_id, user_id, type, description, metadata)
       VALUES (?, ?, ?, 'follow_up_scheduled', ?, ?)`,
      [
        leadId,
        lead.contact_id,
        actor.id,
        `Follow-up scheduled: ${title}`,
        JSON.stringify({ followUpId: result.insertId, dueAt: due.toISOString() })
      ]
    );
    return result.insertId;
  });

  const row = await queryOne(`${FOLLOW_UP_SELECT} WHERE f.id = ?`, [followUpId]);
  return serializeFollowUp(row);
}

export async function updateFollowUp(id, patch, actor) {
  const existing = await queryOne('SELECT * FROM team_follow_ups WHERE id = ?', [id]);
  if (!existing) throw notFound('Follow-up not found', 'FOLLOW_UP_NOT_FOUND');
  if (actor?.team_id != null) {
    const lead = await queryOne('SELECT assigned_user_id, created_by FROM team_leads WHERE id = ? LIMIT 1', [existing.lead_id]);
    const ownerId = lead?.assigned_user_id ?? lead?.created_by;
    if (ownerId != null) {
      const owner = await queryOne('SELECT team_id FROM users WHERE id = ? LIMIT 1', [ownerId]);
      if (owner && owner.team_id != null && owner.team_id !== actor.team_id) {
        throw notFound('Follow-up not found', 'FOLLOW_UP_NOT_FOUND');
      }
    }
  }

  const fields = [];
  const params = [];
  if (patch.title !== undefined) {
    fields.push('title = ?');
    params.push(patch.title);
  }
  if (patch.notes !== undefined) {
    fields.push('notes = ?');
    params.push(patch.notes);
  }
  if (patch.dueAt !== undefined) {
    const due = new Date(patch.dueAt);
    if (Number.isNaN(due.getTime())) throw badRequest('Invalid due date', 'INVALID_DATE');
    fields.push('due_at = ?');
    params.push(due);
  }
  if (patch.status !== undefined) {
    fields.push('status = ?');
    params.push(patch.status);
    fields.push('completed_at = ?');
    params.push(patch.status === 'done' ? new Date() : null);
  }

  await withTransaction(async (connection) => {
    if (fields.length) {
      params.push(id);
      await connection.execute(`UPDATE follow_ups SET ${fields.join(', ')} WHERE id = ?`, params);
    }
    await recomputeNextFollowUp(connection, existing.lead_id);
    await connection.execute(
      `INSERT INTO activities (lead_id, user_id, type, description, metadata)
       VALUES (?, ?, 'follow_up_updated', ?, ?)`,
      [
        existing.lead_id,
        actor.id,
        patch.status ? `Follow-up marked ${patch.status}` : 'Follow-up updated',
        JSON.stringify({ followUpId: id, ...(patch.status ? { status: patch.status } : {}) })
      ]
    );
  });

  const row = await queryOne(`${FOLLOW_UP_SELECT} WHERE f.id = ?`, [id]);
  return serializeFollowUp(row);
}

export async function listFollowUps({ status = 'pending', leadId }, actor) {
  const conditions = [];
  const params = [];
  if (status !== 'all') {
    conditions.push('f.status = ?');
    params.push(status);
  }
  if (leadId) {
    conditions.push('f.lead_id = ?');
    params.push(leadId);
  }
  if (actor?.team_id != null) {
    const isAdmin = actor.permissions?.includes('employees.manage');
    conditions.push(isAdmin ? '(u.team_id = ? OR u.team_id IS NULL)' : 'u.team_id = ?');
    params.push(actor.team_id);
  }
  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
  const rows = await query(
    `${FOLLOW_UP_SELECT} ${where} ORDER BY f.due_at ASC LIMIT 200`,
    params
  );
  return rows.map(serializeFollowUp);
}
