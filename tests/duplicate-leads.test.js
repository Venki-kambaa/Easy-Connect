import test from 'node:test';
import assert from 'node:assert/strict';

process.env.NODE_ENV = 'test';
process.env.SQLITE_PATH = ':memory:';
process.env.JWT_SECRET = 'test-secret-key-for-duplicate-lead-tests-123456';

const { query, queryOne, withTeam } = await import('../src/db/pool.js');
const { createLead, bulkCreateLeads } = await import('../src/services/lead.service.js');

async function seedTeam(name, email) {
  const org = await query('INSERT INTO organizations (name) VALUES (?)', [`${name} Org`]);
  const team = await query('INSERT INTO teams (organization_id, name) VALUES (?, ?)', [org.insertId, name]);
  const user = await query(
    "INSERT INTO users (team_id, name, email, password_hash, role) VALUES (?, 'Admin', ?, 'hash', 'admin')",
    [team.insertId, email]
  );
  return {
    teamId: team.insertId,
    actor: {
      id: user.insertId,
      team_id: team.insertId,
      role: 'admin',
      name: 'Admin',
      permissions: ['sales.work', 'sales.assign', 'leads.delete', 'employees.manage', 'employees.supervise']
    }
  };
}

test('manual and bulk lead creation prevent duplicates within a team while isolating teams', async () => {
  const teamA = await seedTeam('Alpha', 'alpha@example.org');
  const teamB = await seedTeam('Beta', 'beta@example.org');

  await withTeam(teamA.teamId, async () => {
    const first = await createLead(
      { name: 'Priya', phone: '+91 98765 43210', email: 'priya@acme.com' },
      teamA.actor
    );
    assert.ok(first.id);

    // Duplicate phone blocked
    await assert.rejects(
      createLead({ name: 'Priya Duplicate Phone', phone: '919876543210' }, teamA.actor),
      (err) => err.code === 'DUPLICATE_LEAD' && err.details?.matchedBy === 'phone' && err.details?.leadId === first.id
    );

    // Duplicate email blocked
    await assert.rejects(
      createLead({ name: 'Priya Duplicate Email', email: 'PRIYA@ACME.COM' }, teamA.actor),
      (err) => err.code === 'DUPLICATE_LEAD' && err.details?.matchedBy === 'email' && err.details?.leadId === first.id
    );

    // Concurrent manual creations with the same phone create exactly ONE lead
    const concurrentResults = await Promise.allSettled([
      createLead({ name: 'Race User 1', phone: '+1 555 010 9999' }, teamA.actor),
      createLead({ name: 'Race User 2', phone: '+1 555 010 9999' }, teamA.actor)
    ]);
    assert.equal(concurrentResults.filter((r) => r.status === 'fulfilled').length, 1);
    assert.equal(concurrentResults.filter((r) => r.status === 'rejected' && r.reason?.code === 'DUPLICATE_LEAD').length, 1);

    // Bulk creation skips both existing DB duplicates and in-batch duplicates
    const bulk = await bulkCreateLeads(
      [
        { name: 'Priya Again', phone: '+91 98765 43210' },
        { name: 'Arun 1', phone: '+91 90000 11111', email: 'arun@acme.com' },
        { name: 'Arun Batch Dup', phone: '919000011111' },
        { name: 'Meena', email: 'meena@acme.com' },
        { name: 'Meena Email Dup', email: 'MEENA@ACME.COM' }
      ],
      teamA.actor
    );
    assert.equal(bulk.total, 5);
    assert.equal(bulk.created, 2);
    assert.equal(bulk.skippedDuplicates, 3);
    assert.equal(bulk.failed, 0);
  });

  // Separate team can still create a lead with the same phone number
  await withTeam(teamB.teamId, async () => {
    const betaLead = await createLead({ name: 'Priya Beta', phone: '+91 98765 43210' }, teamB.actor);
    assert.ok(betaLead.id);
    assert.equal((await queryOne('SELECT COUNT(*) AS n FROM team_leads')).n, 1);
  });
});
