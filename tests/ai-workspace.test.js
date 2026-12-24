import test from 'node:test';
import assert from 'node:assert/strict';

process.env.NODE_ENV = 'test';
process.env.SQLITE_PATH = ':memory:';
process.env.JWT_SECRET = 'test-secret-key-for-ai-workspace-tests-123456';

const { query, withTeam } = await import('../src/db/pool.js');
const {
  createAiSession,
  deleteAiSession,
  generateWordSalesReport,
  getAiSession,
  listAiArtifacts,
  listAiSessions,
  runAiModeChat
} = await import('../src/services/ai/workspace.service.js');

async function seedTeam(name, email) {
  const org = await query('INSERT INTO organizations (name) VALUES (?)', [`${name} Org`]);
  const team = await query('INSERT INTO teams (organization_id, name) VALUES (?, ?)', [org.insertId, name]);
  const admin = await query(
    "INSERT INTO users (team_id, name, email, password_hash, role) VALUES (?, 'Admin', ?, 'h', 'admin')",
    [team.insertId, email]
  );
  return {
    teamId: team.insertId,
    actor: {
      id: admin.insertId,
      team_id: team.insertId,
      organization_id: org.insertId,
      role: 'admin',
      name: 'Admin',
      permissions: ['sales.work', 'sales.assign', 'leads.delete', 'employees.manage', 'employees.supervise']
    }
  };
}

test('AI Mode workspace persists sessions, returns real DB KPIs/charts, saves artifacts, exports Word, and isolates teams', async () => {
  const teamA = await seedTeam('AI Alpha', 'ai-alpha@example.org');
  const teamB = await seedTeam('AI Beta', 'ai-beta@example.org');

  await withTeam(teamA.teamId, async () => {
    await query(
      `INSERT INTO leads (team_id, name, phone, phone_normalized, product_service, status, priority, score, intent, crm_provider, crm_sync_status, crm_record_id, assigned_user_id, created_by)
       VALUES (?, 'Kiran Rao', '+919876500111', '919876500111', 'Enterprise Plan', 'converted', 'high', 88, 'high buying intent', 'hubspot', 'synced', 'hs-1', ?, ?)`,
      [teamA.teamId, teamA.actor.id, teamA.actor.id]
    );
    await query(
      `INSERT INTO leads (team_id, name, phone, phone_normalized, status, priority, crm_sync_status, crm_sync_error, assigned_user_id, created_by)
       VALUES (?, 'Deepa M', '+919876500222', '919876500222', 'new', 'high', 'failed', 'Missing email', ?, ?)`,
      [teamA.teamId, teamA.actor.id, teamA.actor.id]
    );

    const chatRes = await runAiModeChat(teamA.actor, {
      prompt: "Generate today's sales performance report for my team with charts and PDF"
    });
    assert.ok(chatRes.session.id);
    assert.equal(chatRes.session.messages.length, 2);
    assert.match(chatRes.message.text, /2 total leads|Total team leads: 2/i);
    assert.ok(chatRes.message.charts.length >= 2);
    assert.ok(chatRes.message.documents.some((d) => d.format === 'pdf'));
    assert.ok(chatRes.message.documents.some((d) => d.format === 'word'));
    assert.ok(chatRes.message.actions.some((a) => a.id === 'sync_crm_all'));

    // Crisp specific Q&A checks
    const topRes = await runAiModeChat(teamA.actor, {
      sessionId: chatRes.session.id,
      prompt: 'Which salesperson generated the most leads today?'
    });
    assert.match(topRes.message.text, /Admin generated the most leads.*2 lead/i);
    // Simple question should NOT attach KPI grids, charts, or export bars
    assert.equal(topRes.message.kpis.length, 0);
    assert.equal(topRes.message.charts.length, 0);
    assert.equal(topRes.message.documents.length, 0);

    const convRes = await runAiModeChat(teamA.actor, {
      sessionId: chatRes.session.id,
      prompt: 'Which team members have the highest conversion rate?'
    });
    assert.match(convRes.message.text, /Admin: 50% \(1\/2\)/i);

    const failRes = await runAiModeChat(teamA.actor, {
      sessionId: chatRes.session.id,
      prompt: 'Which leads failed CRM sync?'
    });
    assert.match(failRes.message.text, /1 lead\(s\) failed CRM sync/i);
    assert.match(failRes.message.text, /Deepa M/i);
    assert.match(failRes.message.text, /Missing email/i);

    const hotRes = await runAiModeChat(teamA.actor, {
      sessionId: chatRes.session.id,
      prompt: 'Which leads have high buying intent?'
    });
    assert.match(hotRes.message.text, /Deepa M/i);

    // Unified CRM transparency: not-connected CRM reported explicitly (never fabricated)
    const zohoRes = await runAiModeChat(teamA.actor, {
      sessionId: chatRes.session.id,
      prompt: 'Which WhatsApp leads are not available in Zoho CRM?'
    });
    assert.match(zohoRes.message.text, /Zoho CRM is not connected/i);
    assert.ok(Array.isArray(zohoRes.message.sourceTransparency?.sources));
    assert.ok(zohoRes.message.sourceTransparency.sources.some((s) => s.name === 'Zoho CRM' && s.status === 'not_connected'));

    // Repeat unconverted customer detection
    await query(
      `INSERT INTO leads (team_id, name, phone, phone_normalized, status, priority, assigned_user_id, created_by)
       VALUES (?, 'Deepa M', '+919876500222', '919876500222', 'contacted', 'medium', ?, ?)`,
      [teamA.teamId, teamA.actor.id, teamA.actor.id]
    );
    const repeatRes = await runAiModeChat(teamA.actor, {
      sessionId: chatRes.session.id,
      prompt: "Find customers who have enquired multiple times but haven't converted"
    });
    assert.match(repeatRes.message.text, /Deepa M/i);
    assert.match(repeatRes.message.text, /2 enquiries/i);

    // Period comparison (calendar MTD vs last month)
    const compareRes = await runAiModeChat(teamA.actor, {
      sessionId: chatRes.session.id,
      prompt: 'Compare this month with last month'
    });
    assert.match(compareRes.message.text, /This month \(MTD\) vs last month/i);

    // Regression: legacy crm_provider synced lead counted as exact match even without team_lead_crm_links row
    const { correlateLocalWithCrm, findRepeatUnconvertedCustomers } = await import('../src/services/ai/crm-access.service.js');
    const corr = await correlateLocalWithCrm(teamA.actor, 'hubspot');
    assert.equal(corr.exactMatchCount, 1);
    assert.equal(corr.exactMatches[0].name, 'Kiran Rao');

    // Regression: RBAC on repeat unconverted customers (rep with no leads sees 0)
    const otherRep = { id: 99999, team_id: teamA.teamId, role: 'sales_rep', permissions: ['sales.work'] };
    const repRepeat = await findRepeatUnconvertedCustomers(otherRep);
    assert.equal(repRepeat.length, 0);

    // Regression: cross-CRM comparison with 0 connected CRMs says so explicitly
    const noCrmRes = await runAiModeChat(teamA.actor, {
      sessionId: chatRes.session.id,
      prompt: 'Compare all connected CRMs'
    });
    assert.match(noCrmRes.message.text, /No CRM platforms are currently connected/i);

    // Regression: single person's report returns ONLY that person's data (no team table/chart leakage)
    const priyaUser = await query(
      "INSERT INTO users (team_id, name, email, password_hash, role, manager_id) VALUES (?, 'Priya Verma', 'priya@ai-alpha.org', 'h', 'sales_rep', ?)",
      [teamA.teamId, teamA.actor.id]
    );
    await query(
      `INSERT INTO leads (team_id, name, phone, phone_normalized, status, priority, crm_sync_status, assigned_user_id, created_by)
       VALUES (?, 'Priya Customer', '+919876500333', '919876500333', 'converted', 'high', 'synced', ?, ?)`,
      [teamA.teamId, priyaUser.insertId, priyaUser.insertId]
    );
    const priyaRes = await runAiModeChat(teamA.actor, {
      sessionId: chatRes.session.id,
      prompt: "Show me Priya Verma's report today"
    });
    assert.match(priyaRes.message.text, /Priya Verma \(Today\): 1 lead\(s\)/i);
    assert.equal(priyaRes.message.table, null);
    assert.ok(!priyaRes.message.charts.some((c) => c.id === 'bar-members'));
    assert.ok(priyaRes.message.sourceTransparency.sources.some((s) => s.name === 'EasyConnect DB · Priya Verma'));

    // Regression: unknown person name does NOT dump the whole team's report
    const unknownRes = await runAiModeChat(teamA.actor, {
      sessionId: chatRes.session.id,
      prompt: 'Show report for NonexistentPerson'
    });
    assert.match(unknownRes.message.text, /Couldn't find a team member named "NonexistentPerson"/i);
    assert.equal(unknownRes.message.kpis.length, 0);

    const sessions = await listAiSessions(teamA.actor.id);
    assert.equal(sessions.length, 1);

    const loaded = await getAiSession(teamA.actor.id, chatRes.session.id);
    assert.equal(loaded.messages.length, 22);

    const artifacts = await listAiArtifacts(teamA.actor.id);
    assert.equal(artifacts.length, 2);

    const wordDoc = await generateWordSalesReport(teamA.actor, { range: 'today' });
    assert.match(wordDoc.contentType, /msword/);
    assert.match(wordDoc.body, /EasyConnect Sales Performance Report/);
    assert.match(wordDoc.body, /Enterprise Plan/);

    const extra = await createAiSession(teamA.actor.id, 'Scratch');
    const del = await deleteAiSession(teamA.actor.id, extra.id);
    assert.equal(del.deleted, true);
  });

  // Team B has zero sessions and zero artifacts
  await withTeam(teamB.teamId, async () => {
    assert.equal((await listAiSessions(teamB.actor.id)).length, 0);
    assert.equal((await listAiArtifacts(teamB.actor.id)).length, 0);
  });
});
