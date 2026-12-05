// OC manager role + invoice-on-approval, end to end through the real routes.
// Site A is managed by manager 1, site B by manager 2, site C by nobody.
//   - a manager sees, is notified about, gets report emails for, and approves
//     ONLY their own sites' jobs; everything else 404s/403s;
//   - a manager has no access to the rest of the app;
//   - approving generates the invoice from the site's set price and emails it
//     (PDF attached) to the invoice recipient (admin@tocs.co by default);
//   - an approval can't be withdrawn while its invoice is live;
//   - saving one settings card doesn't wipe the others.
// sendMail is stubbed on the shared module BEFORE the app loads (jobReport.js
// destructures it at load time; invoicing.js requires it lazily).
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

test('OC manager: sees and approves only their own sites; approval invoices', { skip: !TEST_DB && reason }, async (t) => {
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
  const run = Date.now(); // unique names/emails, so a reused database is fine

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
    return { agent, csrf: extractCsrf((await agent.get('/profile')).text) };
  }
  async function waitFor(fn, label) {
    for (let i = 0; i < 50; i++) {
      const v = await fn();
      if (v) return v;
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error(`timed out waiting for ${label}`);
  }
  const siteManagers = async (propertyId) =>
    (await q('SELECT user_id FROM property_managers WHERE property_id = $1 ORDER BY user_id', [propertyId])).map((r) => r.user_id);
  async function site(name, ...managerIds) {
    const p = await q1('INSERT INTO properties (name, address) VALUES ($1, $2) RETURNING id',
      [`${name} ${run}`, `1 ${name} St, Sydney NSW 2000`]);
    for (const m of managerIds) await q('INSERT INTO property_managers (property_id, user_id) VALUES ($1, $2)', [p.id, m]);
    const job = await q1(`INSERT INTO jobs (property_id, start_date, end_date, gardening_fee)
      VALUES ($1, CURRENT_DATE, CURRENT_DATE + 365, 150) RETURNING id`, [p.id]);
    return { id: p.id, jobId: job.id, name: `${name} ${run}` };
  }
  async function visitAt(s, status = 'completed', gardenerId = null) {
    const v = await q1(`INSERT INTO visits (job_id, property_id, gardener_id, scheduled_date, status, started_at, finished_at, duration_minutes)
      VALUES ($1, $2, $3, CURRENT_DATE, $4, now() - interval '1 hour', CASE WHEN $4 = 'completed' THEN now() END, 60) RETURNING id`,
    [s.jobId, s.id, gardenerId, status]);
    await q(`INSERT INTO photos (filename, mime, data, visit_id) VALUES ($1, 'image/jpeg', '\\x00', $2)`,
      [`mgrtest-${run}-${v.id}.jpg`, v.id]);
    return v;
  }

  await ensureUser(`mgr-admin-${run}@mgr-test.dev`, 'Mgr Admin', 'admin');
  await ensureUser(`mgr-super-${run}@mgr-test.dev`, 'Mgr Super', 'supervisor');
  const gardenerId = await ensureUser(`mgr-gardener-${run}@mgr-test.dev`, 'Mgr Gardener', 'gardener');
  const admin = await login(`mgr-admin-${run}@mgr-test.dev`);
  const sup = await login(`mgr-super-${run}@mgr-test.dev`);
  const gardener = await login(`mgr-gardener-${run}@mgr-test.dev`);

  await t.test('admin can create manager accounts from the users page', async () => {
    for (const n of [1, 2]) {
      const res = await admin.agent.post('/admin/users').type('form').send({
        name: `Manager ${n}`, email: `mgr${n}-${run}@mgr-test.dev`, password: 'testpass123', role: 'manager', _csrf: admin.csrf,
      });
      assert.strictEqual(res.headers.location, '/admin/users?created=1');
    }
  });
  const m1Id = (await q1('SELECT id FROM users WHERE email = $1', [`mgr1-${run}@mgr-test.dev`])).id;
  const m2Id = (await q1('SELECT id FROM users WHERE email = $1', [`mgr2-${run}@mgr-test.dev`])).id;
  const m1 = await login(`mgr1-${run}@mgr-test.dev`);

  const siteA = await site('Alpha', m1Id);
  const siteB = await site('Bravo', m2Id);
  const siteAB = await site('Shared', m1Id, m2Id); // two OC managers

  await t.test('staff assign one or more OC managers on the Sites page (active managers only)', async () => {
    const p = await q1('INSERT INTO properties (name, address) VALUES ($1, $2) RETURNING id', [`Charlie ${run}`, '3 Charlie St']);
    let res = await sup.agent.post(`/admin/properties/${p.id}/update`).type('form')
      .send({ name: `Charlie ${run}`, address: '3 Charlie St', lat: '-33.8', lng: '151.2', manager_ids: [String(m1Id), String(m2Id)], _csrf: sup.csrf });
    assert.strictEqual(res.headers.location, '/admin/properties');
    assert.deepStrictEqual(await siteManagers(p.id), [m1Id, m2Id].sort((a, b) => a - b));
    // A single ticked box arrives as a plain string, not an array.
    res = await sup.agent.post(`/admin/properties/${p.id}/update`).type('form')
      .send({ name: `Charlie ${run}`, address: '3 Charlie St', lat: '-33.8', lng: '151.2', manager_ids: String(m1Id), _csrf: sup.csrf });
    assert.deepStrictEqual(await siteManagers(p.id), [m1Id]);
    res = await sup.agent.post(`/admin/properties/${p.id}/update`).type('form')
      .send({ name: `Charlie ${run}`, address: '3 Charlie St', lat: '-33.8', lng: '151.2', manager_ids: [String(m2Id), String(gardenerId)], _csrf: sup.csrf });
    assert.strictEqual(res.headers.location, '/admin/properties?error=manager', 'a gardener cannot be a site manager');
    assert.deepStrictEqual(await siteManagers(p.id), [m1Id], 'a rejected save changes nothing');
    // Unticking every box leaves the site with no OC manager.
    res = await sup.agent.post(`/admin/properties/${p.id}/update`).type('form')
      .send({ name: `Charlie ${run}`, address: '3 Charlie St', lat: '-33.8', lng: '151.2', _csrf: sup.csrf });
    assert.deepStrictEqual(await siteManagers(p.id), []);
    // Creating a site with two managers.
    res = await sup.agent.post('/admin/properties').type('form')
      .send({ name: `Delta ${run}`, address: '4 Delta St', lat: '-33.8', lng: '151.2', manager_ids: [String(m1Id), String(m2Id)], _csrf: sup.csrf });
    const delta = await q1('SELECT id FROM properties WHERE name = $1', [`Delta ${run}`]);
    assert.strictEqual((await siteManagers(delta.id)).length, 2);
    const page = await sup.agent.get('/admin/properties');
    assert.strictEqual(page.status, 200);
    assert.match(page.text, /OC manager: Manager 1/);
  });

  await t.test('a manager has no access outside /review', async () => {
    assert.strictEqual((await m1.agent.get('/')).headers.location, '/review');
    assert.strictEqual((await m1.agent.get('/visits')).headers.location, '/review');
    for (const path of ['/jobs', '/tasks', '/issues', '/photos', '/routes', '/reports', '/invoices',
      '/admin/properties', '/admin/users', '/admin/settings', '/admin/scopes']) {
      assert.strictEqual((await m1.agent.get(path)).status, 403, `${path} should be closed to managers`);
    }
    const v = await visitAt(siteA);
    const res = await m1.agent.post(`/visits/${v.id}/comments`).type('form').send({ body: 'hi', _csrf: m1.csrf });
    assert.strictEqual(res.status, 403, 'managers cannot use the gardener/staff visit actions');
  });

  await t.test('completing a job notifies and emails only that site\'s manager', async () => {
    await q(`INSERT INTO settings (key, value) VALUES ('smtp_host', 'smtp.test'), ('smtp_port', '587'), ('smtp_from_email', 'from@test.example')
             ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`);
    const vA = await visitAt(siteA, 'in_progress', gardenerId);
    const vB = await visitAt(siteB, 'in_progress', gardenerId);
    sent.length = 0;
    for (const v of [vA, vB]) {
      const res = await gardener.agent.post(`/visits/${v.id}/timer/stop`).type('form')
        .send({ confirm_photos: 'on', _csrf: gardener.csrf });
      assert.strictEqual(res.status, 302);
      assert.strictEqual((await q1('SELECT status FROM visits WHERE id = $1', [v.id])).status, 'completed');
    }
    const notes = async (uid) => (await q("SELECT visit_id FROM notifications WHERE user_id = $1 AND type = 'job_summary'", [uid]))
      .map((n) => n.visit_id);
    assert.deepStrictEqual(await notes(m1Id), [vA.id], 'manager 1 is notified about site A only');
    assert.deepStrictEqual(await notes(m2Id), [vB.id], 'manager 2 is notified about site B only');

    const reports = await waitFor(() => (sent.filter((m) => /^Job report/.test(m.subject)).length >= 2
      ? sent.filter((m) => /^Job report/.test(m.subject)) : null), 'two job report emails');
    const toFor = (s) => reports.find((m) => m.subject.includes(s.name)).to;
    assert.ok(toFor(siteA).includes(`mgr1-${run}@mgr-test.dev`));
    assert.ok(!toFor(siteA).includes(`mgr2-${run}@mgr-test.dev`));
    assert.ok(toFor(siteB).includes(`mgr2-${run}@mgr-test.dev`));
    assert.ok(!toFor(siteB).includes(`mgr1-${run}@mgr-test.dev`));
    await q("DELETE FROM settings WHERE key IN ('smtp_host', 'smtp_port', 'smtp_from_email')");
  });

  await t.test('the review list and pages show only the manager\'s own sites', async () => {
    const vA = await visitAt(siteA);
    const vB = await visitAt(siteB);
    const list = await m1.agent.get('/review');
    assert.strictEqual(list.status, 200);
    assert.ok(list.text.includes(siteA.name));
    assert.ok(!list.text.includes(siteB.name), 'another manager\'s site must not be listed');

    assert.strictEqual((await m1.agent.get(`/review/${vA.id}`)).status, 200);
    assert.strictEqual((await m1.agent.get(`/visits/${vA.id}`)).headers.location, `/review/${vA.id}`);
    assert.strictEqual((await m1.agent.get(`/visits/${vA.id}/report`)).status, 200);
    const photo = await q1('SELECT filename FROM photos WHERE visit_id = $1', [vA.id]);
    assert.strictEqual((await m1.agent.get(`/uploads/${photo.filename}`)).status, 200);

    assert.strictEqual((await m1.agent.get(`/review/${vB.id}`)).status, 404);
    assert.strictEqual((await m1.agent.get(`/visits/${vB.id}/report`)).status, 404);
    const photoB = await q1('SELECT filename FROM photos WHERE visit_id = $1', [vB.id]);
    assert.strictEqual((await m1.agent.get(`/uploads/${photoB.filename}`)).status, 404);
    const res = await m1.agent.post(`/visits/${vB.id}/approve`).type('form').send({ force: '1', _csrf: m1.csrf });
    assert.strictEqual(res.status, 404);
    assert.strictEqual((await q1('SELECT status FROM visits WHERE id = $1', [vB.id])).status, 'completed');
  });

  await t.test('a supervisor cannot approve; an admin can approve any site', async () => {
    const v = await visitAt(siteB);
    assert.strictEqual((await sup.agent.post(`/visits/${v.id}/approve`).type('form').send({ force: '1', _csrf: sup.csrf })).status, 403);
    const res = await admin.agent.post(`/visits/${v.id}/approve`).type('form').send({ force: '1', _csrf: admin.csrf });
    assert.strictEqual(res.headers.location, `/visits/${v.id}`);
    assert.strictEqual((await q1('SELECT status FROM visits WHERE id = $1', [v.id])).status, 'approved');
  });

  await t.test('a completed but unapproved job cannot be invoiced', async () => {
    const v = await visitAt(siteA);
    const res = await admin.agent.post('/invoices').type('form').send({ visit_id: v.id, _csrf: admin.csrf });
    assert.strictEqual(res.headers.location, '/invoices?error=notapproved');
  });

  await t.test('a site with two OC managers: both see, are notified about and get the report; either can approve, once', async () => {
    await q(`INSERT INTO settings (key, value) VALUES ('smtp_host', 'smtp.test'), ('smtp_port', '587'), ('smtp_from_email', 'from@test.example')
             ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`);
    const v = await visitAt(siteAB, 'in_progress', gardenerId);
    sent.length = 0;
    await gardener.agent.post(`/visits/${v.id}/timer/stop`).type('form').send({ confirm_photos: 'on', _csrf: gardener.csrf });
    for (const uid of [m1Id, m2Id]) {
      const n = await q1("SELECT 1 FROM notifications WHERE user_id = $1 AND visit_id = $2 AND type = 'job_summary'", [uid, v.id]);
      assert.ok(n, `manager ${uid} is notified`);
    }
    const report = await waitFor(() => sent.find((m) => /^Job report/.test(m.subject) && m.subject.includes(siteAB.name)), 'report email');
    assert.ok(report.to.includes(`mgr1-${run}@mgr-test.dev`) && report.to.includes(`mgr2-${run}@mgr-test.dev`));
    await q("DELETE FROM settings WHERE key IN ('smtp_host', 'smtp_port', 'smtp_from_email')");

    const m2 = await login(`mgr2-${run}@mgr-test.dev`);
    for (const m of [m1, m2]) {
      assert.ok((await m.agent.get('/review')).text.includes(siteAB.name));
      assert.strictEqual((await m.agent.get(`/review/${v.id}`)).status, 200);
    }

    sent.length = 0;
    // Both managers press Approve at the same moment: one approval, one invoice.
    const [r1, r2] = await Promise.all([
      m1.agent.post(`/visits/${v.id}/approve`).type('form').send({ _csrf: m1.csrf }),
      m2.agent.post(`/visits/${v.id}/approve`).type('form').send({ _csrf: m2.csrf }),
    ]);
    const locs = [r1.headers.location, r2.headers.location].sort();
    assert.deepStrictEqual(locs, [`/review/${v.id}?approved=1`, `/review/${v.id}?error=notcompleted`].sort());
    await waitFor(() => q1("SELECT id FROM invoices WHERE visit_id = $1 AND status = 'sent'", [v.id]), 'invoice');
    const { c } = await q1("SELECT COUNT(*)::int AS c FROM invoices WHERE visit_id = $1 AND status <> 'void'", [v.id]);
    assert.strictEqual(c, 1, 'exactly one invoice');
    assert.strictEqual(sent.filter((m) => /^Invoice /.test(m.subject)).length, 1, 'emailed once');
    const loser = r1.headers.location.includes('error') ? m1 : m2;
    assert.match((await loser.agent.get(`/review/${v.id}?error=notcompleted`)).text, /already approved by Manager/);
  });

  let approvedId;
  let invoiceId;
  await t.test('manager approval generates the invoice from the set price and emails it to admin@tocs.co', async () => {
    const v = await visitAt(siteA);
    approvedId = v.id;
    sent.length = 0;
    const res = await m1.agent.post(`/visits/${v.id}/approve`).type('form').send({ _csrf: m1.csrf });
    assert.strictEqual(res.headers.location, `/review/${v.id}?approved=1`);
    const row = await q1('SELECT status, approved_by FROM visits WHERE id = $1', [v.id]);
    assert.deepStrictEqual([row.status, row.approved_by], ['approved', m1Id]);

    const inv = await waitFor(
      () => q1("SELECT id FROM invoices WHERE visit_id = $1 AND status = 'sent'", [v.id]), 'sent invoice');
    invoiceId = inv.id;
    const items = await q('SELECT unit_price FROM invoice_items WHERE invoice_id = $1', [inv.id]);
    assert.deepStrictEqual(items.map((i) => Number(i.unit_price)), [150]);
    const mail = sent.find((m) => /^Invoice /.test(m.subject));
    assert.strictEqual(mail.to, 'admin@tocs.co');
    assert.strictEqual(mail.attachments[0].contentType, 'application/pdf');

    const page = await m1.agent.get(`/review/${v.id}`);
    // Invoiced: no Withdraw link that would only be refused; it says what to do instead.
    assert.doesNotMatch(page.text, />Withdraw approval</);
    assert.match(page.text, /ask the office to void invoice INV-/);
    assert.strictEqual((await m1.agent.get(`/invoices/${inv.id}/pdf`)).headers['content-type'], 'application/pdf');
    assert.strictEqual((await m1.agent.get(`/invoices/${inv.id}`)).status, 403, 'managers only get the PDF');
  });

  await t.test('another manager cannot download that invoice', async () => {
    const m2 = await login(`mgr2-${run}@mgr-test.dev`);
    assert.strictEqual((await m2.agent.get(`/invoices/${invoiceId}/pdf`)).status, 404);
  });

  await t.test('approval cannot be withdrawn while the invoice is live', async () => {
    let res = await m1.agent.post(`/visits/${approvedId}/unapprove`).type('form').send({ _csrf: m1.csrf });
    assert.strictEqual(res.headers.location, `/review/${approvedId}?error=invoiced`);
    await admin.agent.post(`/invoices/${invoiceId}/status`).type('form').send({ status: 'void', _csrf: admin.csrf });
    res = await m1.agent.post(`/visits/${approvedId}/unapprove`).type('form').send({ _csrf: m1.csrf });
    assert.strictEqual(res.headers.location, `/review/${approvedId}?withdrawn=1`);
    assert.strictEqual((await q1('SELECT status FROM visits WHERE id = $1', [approvedId])).status, 'completed');
  });

  await t.test('changing a manager to another role releases their sites', async () => {
    const res = await admin.agent.post(`/admin/users/${m2Id}/update`).type('form')
      .send({ name: 'Manager 2', email: `mgr2-${run}@mgr-test.dev`, role: 'supervisor', phone: '', _csrf: admin.csrf });
    assert.strictEqual(res.headers.location, '/admin/users?updated=1');
    assert.deepStrictEqual(await siteManagers(siteB.id), []);
    assert.deepStrictEqual(await siteManagers(siteAB.id), [m1Id], 'manager 1 stays on the shared site');
  });

  await t.test('admin can change the invoice recipient without wiping other settings', async () => {
    await q("INSERT INTO settings (key, value) VALUES ('piq_base_url', 'https://piq.example.test') ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value");
    let res = await admin.agent.post('/admin/settings').type('form')
      .send({ invoice_recipient_email: 'not an email', _csrf: admin.csrf });
    assert.strictEqual(res.headers.location, '/admin/settings?error=recipient');
    res = await admin.agent.post('/admin/settings').type('form')
      .send({ invoice_recipient_email: 'accounts@tocs.test', smtp_host: '', _csrf: admin.csrf });
    assert.strictEqual(res.headers.location, '/admin/settings?saved=1');
    assert.strictEqual((await q1("SELECT value FROM settings WHERE key = 'piq_base_url'")).value, 'https://piq.example.test');

    sent.length = 0;
    await m1.agent.post(`/visits/${approvedId}/approve`).type('form').send({ _csrf: m1.csrf });
    await waitFor(() => q1("SELECT id FROM invoices WHERE visit_id = $1 AND status = 'sent'", [approvedId]), 'new invoice');
    assert.strictEqual(sent.find((m) => /^Invoice /.test(m.subject)).to, 'accounts@tocs.test');
    await q("DELETE FROM settings WHERE key IN ('invoice_recipient_email', 'piq_base_url', 'smtp_host')");
  });

  await t.test('staff pages still render', async () => {
    for (const path of ['/', '/visits', '/invoices', '/admin/users', '/admin/settings', '/admin/properties']) {
      assert.strictEqual((await admin.agent.get(path)).status, 200, path);
    }
    const v = await visitAt(siteA);
    const res = await sup.agent.get(`/visits/${v.id}`);
    assert.match(res.text, /Manager 1 \(OC manager for this site\) approves this job/);
  });
});
