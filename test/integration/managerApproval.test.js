// Manager role + invoice-on-approval, end to end through the real routes:
//   - admins can create manager accounts; managers can't reach admin pages;
//   - only a manager/admin can approve (a supervisor gets 403);
//   - an unapproved (completed) job can't be invoiced;
//   - approving generates the invoice from the site's set price and emails it
//     (PDF attached) to the invoice recipient (admin@tocs.co by default, or
//     the admin's "Send invoices to" setting);
//   - an approval can't be withdrawn while its invoice is live;
//   - saving one settings card doesn't wipe the others.
// sendMail is stubbed on the shared module (invoicing.js requires it lazily).
// Runs only when TEST_DATABASE_URL is set.

const test = require('node:test');
const assert = require('node:assert');

const TEST_DB = process.env.TEST_DATABASE_URL;
const reason = 'set TEST_DATABASE_URL to run integration tests';

function extractCsrf(html) {
  const m = html.match(/name="csrf-token" content="([^"]+)"/);
  if (!m) throw new Error('no csrf-token meta tag found');
  return m[1];
}

test('manager role: approve job report -> invoice generated and emailed', { skip: !TEST_DB && reason }, async (t) => {
  process.env.DATABASE_URL = TEST_DB;
  process.env.DB_SKIP_INIT = '';
  process.env.SESSION_SECRET = 'test-secret-for-integration-tests';

  const email = require('../../src/email');
  const sent = [];
  email.sendMail = async (msg) => { sent.push(msg); return { ok: true, messageId: 'test' }; };

  const { ready, q, q1, pool } = require('../../src/db');
  await ready();
  t.after(() => pool.end());

  const request = require('supertest');
  const app = require('../../src/server');
  const bcrypt = require('bcryptjs');

  async function ensureUser(emailAddr, name, role) {
    const existing = await q1('SELECT id FROM users WHERE email = $1', [emailAddr]);
    if (existing) return existing.id;
    const { id } = await q1(
      'INSERT INTO users (name, email, password_hash, role) VALUES ($1, $2, $3, $4) RETURNING id',
      [name, emailAddr, bcrypt.hashSync('testpass123', 10), role]);
    return id;
  }
  async function login(emailAddr) {
    const agent = request.agent(app);
    const loginPage = await agent.get('/login');
    const res = await agent.post('/login').type('form')
      .send({ email: emailAddr, password: 'testpass123', _csrf: extractCsrf(loginPage.text) });
    assert.strictEqual(res.status, 302, `login as ${emailAddr} should succeed`);
    return { agent, csrf: extractCsrf((await agent.get('/')).text) };
  }
  async function waitFor(fn, label) {
    for (let i = 0; i < 50; i++) {
      const v = await fn();
      if (v) return v;
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error(`timed out waiting for ${label}`);
  }
  // A completed visit on a site whose job has a set price.
  async function completedVisit(name, fee) {
    const property = await q1('INSERT INTO properties (name, address) VALUES ($1, $2) RETURNING id',
      [name, `1 ${name} St, Sydney NSW 2000`]);
    const job = await q1(`INSERT INTO jobs (property_id, start_date, end_date, gardening_fee)
      VALUES ($1, CURRENT_DATE, CURRENT_DATE + 365, $2) RETURNING id`, [property.id, fee]);
    return q1(`INSERT INTO visits (job_id, property_id, scheduled_date, status, started_at, finished_at, duration_minutes)
      VALUES ($1, $2, CURRENT_DATE, 'completed', now() - interval '1 hour', now(), 60) RETURNING id`,
    [job.id, property.id]);
  }

  await ensureUser('mgr-admin@example.com', 'Mgr Admin', 'admin');
  await ensureUser('mgr-super@example.com', 'Mgr Super', 'supervisor');
  const admin = await login('mgr-admin@example.com');
  const sup = await login('mgr-super@example.com');

  // Unique per run, so the test also passes against a reused database.
  const managerEmail = `mgr-manager-${Date.now()}@example.com`;
  await t.test('admin can create a manager account from the users page', async () => {
    const res = await admin.agent.post('/admin/users').type('form').send({
      name: 'Mia Manager', email: managerEmail, password: 'testpass123', role: 'manager', _csrf: admin.csrf,
    });
    assert.strictEqual(res.headers.location, '/admin/users?created=1');
    const u = await q1('SELECT role FROM users WHERE email = $1', [managerEmail]);
    assert.strictEqual(u.role, 'manager');
  });

  const mgr = await login(managerEmail);

  await t.test('manager sees staff pages but not admin-only ones', async () => {
    assert.strictEqual((await mgr.agent.get('/invoices')).status, 200);
    assert.strictEqual((await mgr.agent.get('/reports')).status, 200);
    assert.strictEqual((await mgr.agent.get('/admin/users')).status, 403);
    assert.strictEqual((await mgr.agent.get('/admin/settings')).status, 403);
  });

  await t.test('a supervisor cannot approve a job report', async () => {
    const v = await completedVisit('Sup Site', 120);
    const res = await sup.agent.post(`/visits/${v.id}/approve`).type('form').send({ force: '1', _csrf: sup.csrf });
    assert.strictEqual(res.status, 403);
    const row = await q1('SELECT status FROM visits WHERE id = $1', [v.id]);
    assert.strictEqual(row.status, 'completed');
  });

  await t.test('a completed but unapproved job cannot be invoiced', async () => {
    const v = await completedVisit('Unapproved Site', 99);
    const res = await mgr.agent.post('/invoices').type('form').send({ visit_id: v.id, _csrf: mgr.csrf });
    assert.strictEqual(res.headers.location, '/invoices?error=notapproved');
    const { c } = await q1('SELECT COUNT(*)::int AS c FROM invoices WHERE visit_id = $1', [v.id]);
    assert.strictEqual(c, 0);
  });

  let approvedVisitId;
  let invoiceId;
  await t.test('manager approval generates the invoice from the set price and emails it to admin@tocs.co', async () => {
    const v = await completedVisit('Approved Site', 185.5);
    approvedVisitId = v.id;
    sent.length = 0;
    const res = await mgr.agent.post(`/visits/${v.id}/approve`).type('form').send({ force: '1', _csrf: mgr.csrf });
    assert.strictEqual(res.status, 302);
    const row = await q1('SELECT status, approved_by FROM visits WHERE id = $1', [v.id]);
    assert.strictEqual(row.status, 'approved');

    const inv = await waitFor(
      () => q1("SELECT id, status FROM invoices WHERE visit_id = $1 AND status = 'sent'", [v.id]), 'sent invoice');
    invoiceId = inv.id;
    const items = await q('SELECT description, quantity, unit_price FROM invoice_items WHERE invoice_id = $1', [inv.id]);
    assert.strictEqual(items.length, 1);
    assert.strictEqual(Number(items[0].unit_price), 185.5);

    assert.strictEqual(sent.length, 1, 'exactly one invoice email');
    assert.strictEqual(sent[0].to, 'admin@tocs.co');
    assert.match(sent[0].subject, /Approved Site/);
    assert.strictEqual(sent[0].attachments[0].contentType, 'application/pdf');
    assert.ok(sent[0].attachments[0].content.length > 500, 'a real PDF is attached');
  });

  await t.test('approval cannot be withdrawn while the invoice is live; voiding first allows it', async () => {
    let res = await mgr.agent.post(`/visits/${approvedVisitId}/unapprove`).type('form').send({ _csrf: mgr.csrf });
    assert.strictEqual(res.headers.location, `/visits/${approvedVisitId}?error=invoiced`);
    assert.strictEqual((await q1('SELECT status FROM visits WHERE id = $1', [approvedVisitId])).status, 'approved');

    await mgr.agent.post(`/invoices/${invoiceId}/status`).type('form').send({ status: 'void', _csrf: mgr.csrf });
    res = await mgr.agent.post(`/visits/${approvedVisitId}/unapprove`).type('form').send({ _csrf: mgr.csrf });
    assert.strictEqual(res.headers.location, `/visits/${approvedVisitId}`);
    assert.strictEqual((await q1('SELECT status FROM visits WHERE id = $1', [approvedVisitId])).status, 'completed');
  });

  await t.test('admin can change the invoice recipient without wiping other settings; resend uses it', async () => {
    await q("INSERT INTO settings (key, value) VALUES ('piq_base_url', 'https://piq.example.test') ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value");
    let res = await admin.agent.post('/admin/settings').type('form')
      .send({ invoice_recipient_email: 'not an email', _csrf: admin.csrf });
    assert.strictEqual(res.headers.location, '/admin/settings?error=recipient');

    res = await admin.agent.post('/admin/settings').type('form').send({
      invoice_recipient_email: 'accounts@tocs.test', smtp_host: '', smtp_port: '587', smtp_user: '',
      smtp_password: '', smtp_from_email: '', smtp_from_name: '', _csrf: admin.csrf,
    });
    assert.strictEqual(res.headers.location, '/admin/settings?saved=1');
    const piq = await q1("SELECT value FROM settings WHERE key = 'piq_base_url'");
    assert.strictEqual(piq.value, 'https://piq.example.test', 'saving the email card must not clear PIQ settings');

    // Re-approve -> fresh invoice to the new recipient.
    sent.length = 0;
    await mgr.agent.post(`/visits/${approvedVisitId}/approve`).type('form').send({ force: '1', _csrf: mgr.csrf });
    const inv = await waitFor(
      () => q1("SELECT id FROM invoices WHERE visit_id = $1 AND status = 'sent'", [approvedVisitId]), 'new invoice');
    assert.notStrictEqual(inv.id, invoiceId);
    assert.strictEqual(sent[0].to, 'accounts@tocs.test');

    // Manual resend from the invoice page.
    res = await mgr.agent.post(`/invoices/${inv.id}/email`).type('form').send({ _csrf: mgr.csrf });
    assert.strictEqual(res.headers.location, `/invoices/${inv.id}?emailed=1`);
    assert.strictEqual(sent.length, 2);

    await q("DELETE FROM settings WHERE key IN ('invoice_recipient_email', 'piq_base_url')");
  });

  await t.test('changed pages render', async () => {
    let res = await mgr.agent.get(`/visits/${approvedVisitId}`);
    assert.strictEqual(res.status, 200);
    assert.match(res.text, /Withdraw approval/, 'manager sees the withdraw-approval control');
    const inv = await q1("SELECT id FROM invoices WHERE visit_id = $1 AND status <> 'void'", [approvedVisitId]);
    res = await mgr.agent.get(`/invoices/${inv.id}`);
    assert.strictEqual(res.status, 200);
    assert.match(res.text, /Resend to admin@tocs\.co/);
    res = await admin.agent.get('/admin/settings');
    assert.strictEqual(res.status, 200);
    assert.match(res.text, /name="invoice_recipient_email"\s+value="admin@tocs\.co"/);
    res = await admin.agent.get('/admin/users');
    assert.strictEqual(res.status, 200);
    assert.match(res.text, /<option value="manager"/);
    const v = await completedVisit('Review Page Site', 80);
    res = await sup.agent.get(`/visits/${v.id}`);
    assert.match(res.text, /A manager approves jobs for payment/, 'supervisor sees no approve button');
    res = await mgr.agent.get(`/visits/${v.id}`);
    assert.match(res.text, /Approve &amp; invoice/);
  });

  await t.test('completing a job no longer creates an invoice by itself', async () => {
    const v = await completedVisit('Completed Only Site', 60);
    await q("UPDATE visits SET status = 'in_progress', finished_at = NULL WHERE id = $1", [v.id]);
    const { scheduled_date: d } = await q1("SELECT to_char(scheduled_date, 'YYYY-MM-DD') AS scheduled_date FROM visits WHERE id = $1", [v.id]);
    const res = await sup.agent.post(`/visits/${v.id}/update`).type('form')
      .send({ status: 'completed', scheduled_date: d, gardener_id: '', time_window: '', notes: '', duration_minutes: '60', _csrf: sup.csrf });
    assert.strictEqual(res.status, 302);
    await new Promise((r) => setTimeout(r, 500)); // give any background task time to run
    const { c } = await q1('SELECT COUNT(*)::int AS c FROM invoices WHERE visit_id = $1', [v.id]);
    assert.strictEqual(c, 0);
  });
});
