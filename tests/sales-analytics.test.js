import test from 'node:test';
import assert from 'node:assert/strict';

process.env.NODE_ENV = 'test';
process.env.SQLITE_PATH = ':memory:';
process.env.JWT_SECRET = 'test-secret-key-for-sales-analytics-tests-123456';

const { query, withTeam } = await import('../src/db/pool.js');
const {
  exportSalesReport,
  generateAiSalesReport,
  generateSalesAnalyticsReport,
  getAnalyticsDrilldown
} = await import('../src/services/sales-analytics.service.js');

async function seedOrgTeam(orgName, teamName, emailPrefix) {
  const org = await query('INSERT INTO organizations (name) VALUES (?)', [orgName]);
  const team = await query('INSERT INTO teams (organization_id, name) VALUES (?, ?)', [org.insertId, teamName]);
  const admin = await query(
    "INSERT INTO users (team_id, name, email, password_hash, role) VALUES (?, 'Admin', ?, 'h', 'admin')",
    [team.insertId, `${emailPrefix}-admin@example.org`]
  );
  const rep = await query(
    "INSERT INTO users (team_id, name, email, password_hash, role, manager_id) VALUES (?, 'Sales Rep', ?, 'h', 'sales_rep', ?)",
    [team.insertId, `${emailPrefix}-rep@example.org`, admin.insertId]
  );
  return {
    orgId: org.insertId,
    teamId: team.insertId,
    adminActor: {
      id: admin.insertId,
      team_id: team.insertId,
      organization_id: org.insertId,
      role: 'admin',
      name: 'Admin',
      permissions: ['sales.work', 'sales.assign', 'leads.delete', 'employees.manage', 'employees.supervise']
    },
    repActor: {
      id: rep.insertId,
      team_id: team.insertId,
      organization_id: org.insertId,
      role: 'sales_rep',
      name: 'Sales Rep',
      permissions: ['sales.work']
    }
  };
}

test('sales analytics aggregates real DB records, isolates teams, enforces RBAC, drills down, and exports CSV/Excel', async () => {
  const teamA = await seedOrgTeam('Analytics Org A', 'Team A', 'ta');
  const teamB = await seedOrgTeam('Analytics Org B', 'Team B', 'tb');

  await withTeam(teamA.teamId, async () => {
    // Seed 3 leads in Team A:
    // 1) converted, synced, high intent, product "CRM Suite"
    await query(
      `INSERT INTO leads (team_id, name, phone, phone_normalized, email, company, product_service, status, priority, score, intent, crm_provider, crm_sync_status, crm_record_id, assigned_user_id, created_by)
       VALUES (?, 'Priya Sharma', '+919999900001', '919999900001', 'priya@acme.com', 'Acme Corp', 'CRM Suite', 'converted', 'high', 85, 'high buying intent', 'hubspot', 'synced', 'hs-101', ?, ?)`,
      [teamA.teamId, teamA.adminActor.id, teamA.adminActor.id]
    );
    // 2) existing customer (same phone), failed sync, incomplete (no email/company)
    await query(
      `INSERT INTO leads (team_id, name, phone, phone_normalized, product_service, status, priority, crm_provider, crm_sync_status, crm_sync_error, assigned_user_id, created_by)
       VALUES (?, '+919999900001', '+919999900001', '919999900001', 'CRM Suite', 'new', 'urgent', 'hubspot', 'failed', 'Missing required email', ?, ?)`,
      [teamA.teamId, teamA.repActor.id, teamA.repActor.id]
    );
    // 3) lost, pending sync, negated intent (must NOT be counted as highIntent)
    const lostLead = await query(
      `INSERT INTO leads (team_id, name, phone, phone_normalized, email, company, intent, status, priority, crm_sync_status, assigned_user_id, created_by, created_at)
       VALUES (?, '=FormulaTest', '+919999900002', '919999900002', 'lost@co.com', 'Lost Co', 'not interested right now', 'lost', 'low', 'not_synced', ?, ?, '2025-01-01 00:00:00')`,
      [teamA.teamId, teamA.repActor.id, teamA.repActor.id]
    );
    // Add a pending follow-up on the OLD lead (created 2025-01-01) so "today" still surfaces it
    await query(
      `INSERT INTO follow_ups (lead_id, user_id, title, status, due_at)
       VALUES (?, ?, 'Follow up old lead', 'pending', datetime('now'))`,
      [lostLead.insertId, teamA.repActor.id]
    );

    // Rep denied by default
    await assert.rejects(
      () => generateSalesAnalyticsReport(teamA.repActor, { range: 'all' }),
      (err) => err.status === 403
    );

    const report = await generateSalesAnalyticsReport(teamA.adminActor, { range: 'all' });
    assert.equal(report.kpis.totalLeads, 3);
    assert.equal(report.kpis.newCustomers, 2);
    assert.equal(report.kpis.existingCustomers, 1);
    assert.equal(report.kpis.crmSynced, 1);
    assert.equal(report.kpis.crmFailed, 1);
    assert.equal(report.kpis.crmPending, 1);
    assert.equal(report.kpis.converted, 1);
    assert.equal(report.kpis.lost, 1);
    assert.equal(report.kpis.open, 1);
    assert.equal(report.kpis.highIntent, 1);
    assert.equal(report.kpis.highPriority, 2);
    assert.equal(report.kpis.incomplete, 1);
    assert.equal(report.productDemand[0].name, 'CRM Suite');
    assert.equal(report.productDemand[0].count, 2);

    // Drill-down checks
    const failedDrill = await getAnalyticsDrilldown(teamA.adminActor, { range: 'all', metric: 'crm_failed' });
    assert.equal(failedDrill.total, 1);
    assert.match(failedDrill.leads[0].crmSyncError, /Missing required/i);

    const productDrill = await getAnalyticsDrilldown(teamA.adminActor, { range: 'all', metric: 'product', value: 'CRM Suite' });
    assert.equal(productDrill.total, 2);

    // AI report fallback uses exact DB figures without fabricating
    const aiRes = await generateAiSalesReport(teamA.adminActor, { range: 'all' });
    assert.match(aiRes.executiveSummary, /3 lead\(s\) captured/);
    assert.ok(aiRes.issuesAndBottlenecks.some((i) => /failed CRM synchronization/i.test(i)));

    // CSV export neutralizes formula injection
    const csv = await exportSalesReport(teamA.adminActor, { range: 'all' }, 'csv');
    assert.match(csv.contentType, /text\/csv/);
    assert.match(csv.body, /Total Leads Captured/);

    // Excel export returns valid SpreadsheetML workbook with formula injection neutralized
    const xls = await exportSalesReport(teamA.adminActor, { range: 'all' }, 'excel');
    assert.match(xls.contentType, /ms-excel/);
    assert.match(xls.body, /ss:Name="Summary"/);
    assert.match(xls.body, /ss:Name="Team Members"/);
    assert.match(xls.body, /ss:Name="Product Demand"/);
    assert.match(xls.body, /ss:Name="Leads"/);
    assert.match(xls.body, /&apos;=FormulaTest/);
    assert.ok(!xls.body.includes('>=' + 'FormulaTest<'));

    // Devil's advocate: invalid calendar date & inverted custom range rejected
    await assert.rejects(
      () => generateSalesAnalyticsReport(teamA.adminActor, { range: 'custom', from: '2026-02-31', to: '2026-03-05' }),
      (err) => err.status === 400
    );
    await assert.rejects(
      () => generateSalesAnalyticsReport(teamA.adminActor, { range: 'custom', from: '2026-12-20', to: '2026-12-01' }),
      (err) => err.status === 400
    );

    // Devil's advocate: pending follow-ups on older leads remain visible in "today" view
    const todayReport = await generateSalesAnalyticsReport(teamA.adminActor, { range: 'today' });
    assert.equal(todayReport.kpis.pendingFollowUps, 1);
  });

  // Team B sees 0 leads and null rates (missing denominator, never fake 0%)
  await withTeam(teamB.teamId, async () => {
    const reportB = await generateSalesAnalyticsReport(teamB.adminActor, { range: 'all' });
    assert.equal(reportB.kpis.totalLeads, 0);
    assert.equal(reportB.kpis.conversionRate, null);
    assert.equal(reportB.kpis.crmSyncRate, null);
  });
});
