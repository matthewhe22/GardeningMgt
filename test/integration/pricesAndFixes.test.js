// Prices per visit + the review fixes, end to end through the real routes:
//   - approving a job at a site with no price says so (no invoice, logged), and
//     once a price is set the manager can create & send the invoice;
//   - a $0 draft left from before is replaced when the site gets a price;
//   - withdrawing an approval voids its unsent draft invoice;
//   - voiding a sent invoice emails a VOID notice to the invoice recipient;
//   - prices: a manager sees and edits only their own sites, every change is
//     kept in the history, junk amounts are refused;
//   - passwords: change in Profile, "Forgot password?", admin invite links;
//   - pasting scope items the site already has doesn't duplicate them.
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

test('prices per visit, invoicing fixes, passwords, scope dedupe', { skip: !TEST_DB && reason }, async (t) => {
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
  const run = Date.now();

  async function ensureUser(emailAddr, name, role) {
    const { id } = await q1(
      'INSERT INTO users (name, email, password_hash, role) VALUES ($1, $2, $3, $4) RETURNING id',
      [name, emailAddr, bcrypt.hashSync('testpass123', 10), role]);
    return id;
  }
  async function login(emailAddr, password = 'testpass123') {
    const agent = request.agent(app);
    const loginPage = await agent.get('/login');
    const res = await agent.post('/login').type('form')
      .send({ email: emailAddr, password, _csrf: extractCsrf(loginPage.text) });
    if (res.status !== 302) return null;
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
  async function site(name, fee, ...managerIds) {
    const p = await q1('INSERT INTO properties (name, address) VALUES ($1, $2) RETURNING id',
      [`${name} ${run}`, `1 ${name} St, Sydney NSW 2000`]);
    for (const m of managerIds) await q('INSERT INTO property_managers (property_id, user_id) VALUES ($1, $2)', [p.id, m]);
    const job = await q1(`INSERT INTO jobs (property_id, start_date, end_date, gardening_fee)
      VALUES ($1, CURRENT_DATE, CURRENT_DATE + 365, $2) RETURNING id`, [p.id, fee]);
    return { id: p.id, jobId: job.id, name: `${name} ${run}` };
  }
  async function visitAt(s) {
    const v = await q1(`INSERT INTO visits (job_id, property_id, scheduled_date, status, started_at, finished_at, duration_minutes)
      VALUES ($1, $2, CURRENT_DATE, 'completed', now() - interval '1 hour', now(), 60) RETURNING id`, [s.jobId, s.id]);
    await q(`INSERT INTO photos (filename, mime, data, visit_id) VALUES ($1, 'image/jpeg', '\\x00', $2)`,
      [`pricetest-${run}-${v.id}.jpg`, v.id]);
    return v;
  }
  const liveInvoice = (visitId) => q1(`SELECT i.id, i.status,
      COALESCE((SELECT SUM(quantity * unit_price) FROM invoice_items it WHERE it.invoice_id = i.id), 0)::float AS total
    FROM invoices i WHERE i.visit_id = $1 AND i.status <> 'void'`, [visitId]);

  const adminEmail = `pr-admin-${run}@pr-test.dev`;
  await ensureUser(adminEmail, 'Pr Admin', 'admin');
  const m1Id = await ensureUser(`pr-m1-${run}@pr-test.dev`, 'Pr Manager 1', 'manager');
  const m2Id = await ensureUser(`pr-m2-${run}@pr-test.dev`, 'Pr Manager 2', 'manager');
  await ensureUser(`pr-sup-${run}@pr-test.dev`, 'Pr Super', 'supervisor');
  const admin = await login(adminEmail);
  const m1 = await login(`pr-m1-${run}@pr-test.dev`);
  const sup = await login(`pr-sup-${run}@pr-test.dev`);

  const unpriced = await site('Unpriced', null, m1Id);
  const priced = await site('Priced', 120, m1Id);
  const other = await site('Other', 99, m2Id);

  await t.test('approving at a site with no price: no invoice, and the page says why', async () => {
    const v = await visitAt(unpriced);
    const res = await m1.agent.post(`/visits/${v.id}/approve`).type('form').send({ _csrf: m1.csrf });
    assert.strictEqual(res.status, 302);
    await waitFor(() => q1("SELECT id FROM activity_log WHERE action = 'invoice.skipped_no_price' AND entity_id = $1", [v.id]), 'skip log');
    assert.strictEqual(await liveInvoice(v.id), null);
    const page = await m1.agent.get(`/review/${v.id}`);
    assert.match(page.text, /no price per visit/i);
    // Creating the invoice by hand still needs a price…
    let r = await m1.agent.post(`/visits/${v.id}/invoice`).type('form').send({ _csrf: m1.csrf });
    assert.match(r.headers.location, /error=noprice/);
    // …and works once one is set on the Prices page.
    r = await m1.agent.post('/prices').type('form').send({ [`price[j${unpriced.jobId}]`]: '135', _csrf: m1.csrf });
    assert.match(r.headers.location, /saved=1/);
    sent.length = 0;
    r = await m1.agent.post(`/visits/${v.id}/invoice`).type('form').send({ _csrf: m1.csrf });
    assert.match(r.headers.location, /invoiced=1/);
    const inv = await liveInvoice(v.id);
    assert.ok(inv, 'invoice created');
    assert.ok(Number(inv.total) > 0);
    assert.ok(sent.some((m) => /invoice/i.test(m.subject)), 'invoice emailed');
  });

  await t.test('a $0 draft left from before is replaced once the site has a price', async () => {
    const v = await visitAt(priced);
    await q("UPDATE visits SET status = 'approved', approved_at = now() WHERE id = $1", [v.id]);
    // A draft with no line items: a $0 invoice from before the site had a price.
    const old = await q1("INSERT INTO invoices (visit_id, number, status) VALUES ($1, $2, 'draft') RETURNING id", [v.id, `ZERO-${run}`]);
    const r = await m1.agent.post(`/visits/${v.id}/invoice`).type('form').send({ _csrf: m1.csrf });
    assert.match(r.headers.location, /invoiced=1/);
    assert.strictEqual((await q1('SELECT status FROM invoices WHERE id = $1', [old.id])).status, 'void');
    assert.ok(Number((await liveInvoice(v.id)).total) > 0);
  });

  await t.test('a visit booked without a contract link is invoiced at the site price', async () => {
    const v = await visitAt(priced);
    await q('UPDATE visits SET job_id = NULL WHERE id = $1', [v.id]);
    assert.match((await m1.agent.get(`/review/${v.id}`)).text, /\$120\.00/);
    await m1.agent.post(`/visits/${v.id}/approve`).type('form').send({ _csrf: m1.csrf });
    const inv = await waitFor(() => liveInvoice(v.id), 'invoice');
    assert.strictEqual(inv.total, 120);
  });

  await t.test('when the invoice email fails, the page says it was not sent', async () => {
    const v = await visitAt(priced);
    await q("UPDATE visits SET status = 'approved', approved_at = now() WHERE id = $1", [v.id]);
    const real = email.sendMail;
    email.sendMail = async () => ({ ok: false, reason: 'email not set up' });
    try {
      const r = await m1.agent.post(`/visits/${v.id}/invoice`).type('form').send({ _csrf: m1.csrf });
      assert.match(r.headers.location, /invoiced=unsent/);
      assert.match((await m1.agent.get(r.headers.location)).text, /couldn’t be emailed/);
      assert.strictEqual((await liveInvoice(v.id)).status, 'draft', 'invoice kept as a draft to resend');
    } finally { email.sendMail = real; }
  });

  await t.test('withdrawing an approval voids its unsent draft; voiding a sent invoice emails a VOID notice', async () => {
    const v = await visitAt(priced);
    await m1.agent.post(`/visits/${v.id}/approve`).type('form').send({ _csrf: m1.csrf });
    const inv = await waitFor(() => q1("SELECT id, number FROM invoices WHERE visit_id = $1 AND status = 'sent'", [v.id]), 'sent invoice');
    // While it's sent, the approval can't be withdrawn.
    let r = await m1.agent.post(`/visits/${v.id}/unapprove`).type('form').send({ _csrf: m1.csrf });
    assert.match(r.headers.location, /error=invoiced/);
    sent.length = 0;
    r = await admin.agent.post(`/invoices/${inv.id}/status`).type('form').send({ status: 'void', _csrf: admin.csrf });
    assert.strictEqual(r.status, 302);
    await waitFor(() => sent.find((m) => /^VOID/.test(m.subject) && m.subject.includes(inv.number)), 'void notice');

    // A draft (never sent) is voided quietly when the approval is withdrawn.
    await q("UPDATE visits SET status = 'approved' WHERE id = $1", [v.id]);
    const draft = await q1("INSERT INTO invoices (visit_id, number, status) VALUES ($1, $2, 'draft') RETURNING id", [v.id, `DRAFT-${run}`]);
    await q("INSERT INTO invoice_items (invoice_id, description, quantity, unit_price) VALUES ($1, 'Gardening', 1, 120)", [draft.id]);
    sent.length = 0;
    r = await m1.agent.post(`/visits/${v.id}/unapprove`).type('form').send({ _csrf: m1.csrf });
    assert.match(r.headers.location, /withdrawn=1/);
    assert.strictEqual((await q1('SELECT status FROM invoices WHERE id = $1', [draft.id])).status, 'void');
    assert.strictEqual((await q1('SELECT status FROM visits WHERE id = $1', [v.id])).status, 'completed');
    assert.ok(!sent.some((m) => /^VOID/.test(m.subject)), 'no notice for a draft nobody received');
  });

  await t.test('prices: a manager sees and edits only their own sites; history is kept', async () => {
    const page = await m1.agent.get('/prices');
    assert.strictEqual(page.status, 200);
    assert.ok(page.text.includes(priced.name));
    assert.ok(!page.text.includes(other.name), "another manager's site is not listed");
    assert.ok(!page.text.includes('Sync from PropertyIQ'), 'sync is admin-only');

    let r = await m1.agent.post('/prices').type('form').send({
      [`price[j${priced.jobId}]`]: '$140.50', [`price[j${other.jobId}]`]: '1', _csrf: m1.csrf,
    });
    assert.match(r.headers.location, /saved=1/);
    assert.strictEqual(Number((await q1('SELECT gardening_fee FROM jobs WHERE id = $1', [priced.jobId])).gardening_fee), 140.5);
    assert.strictEqual(Number((await q1('SELECT gardening_fee FROM jobs WHERE id = $1', [other.jobId])).gardening_fee), 99, 'not their site');
    const job = await q1('SELECT fee_source, fee_updated_by FROM jobs WHERE id = $1', [priced.jobId]);
    assert.deepStrictEqual([job.fee_source, job.fee_updated_by], ['manual', m1Id]);
    const h = await q1('SELECT old_fee, new_fee, user_id FROM job_fee_history WHERE job_id = $1 ORDER BY id DESC LIMIT 1', [priced.jobId]);
    assert.deepStrictEqual([Number(h.old_fee), Number(h.new_fee), h.user_id], [120, 140.5, m1Id]);

    r = await m1.agent.post('/prices').type('form').send({ [`price[j${priced.jobId}]`]: 'lots', _csrf: m1.csrf });
    assert.match(r.headers.location, /bad=/);
    assert.strictEqual(Number((await q1('SELECT gardening_fee FROM jobs WHERE id = $1', [priced.jobId])).gardening_fee), 140.5);

    // Managers can't set PIQ building ids, run the sync, or use another site's PIQ figure.
    await m1.agent.post('/prices').type('form').send({ [`building[p${priced.id}]`]: 'B1', _csrf: m1.csrf });
    assert.strictEqual((await q1('SELECT piq_building_id FROM properties WHERE id = $1', [priced.id])).piq_building_id, null);
    assert.strictEqual((await m1.agent.post('/prices/sync').type('form').send({ _csrf: m1.csrf })).status, 403);
    await q('UPDATE jobs SET piq_fee = 77 WHERE id = $1', [other.jobId]);
    assert.strictEqual((await m1.agent.post(`/prices/${other.jobId}/use-piq`).type('form').send({ _csrf: m1.csrf })).status, 404);

    // Adopting the PIQ figure on their own site switches it to PIQ.
    await q("UPDATE jobs SET piq_fee = 150, piq_fee_note = 'test' WHERE id = $1", [priced.jobId]);
    r = await m1.agent.post(`/prices/${priced.jobId}/use-piq`).type('form').send({ _csrf: m1.csrf });
    assert.match(r.headers.location, /saved=1/);
    const after = await q1('SELECT gardening_fee, fee_source FROM jobs WHERE id = $1', [priced.jobId]);
    assert.deepStrictEqual([Number(after.gardening_fee), after.fee_source], [150, 'piq']);

    // Admin sees every site and can link a PIQ building; supervisors have no Prices page.
    const all = await admin.agent.get('/prices');
    assert.ok(all.text.includes(other.name));
    r = await admin.agent.post('/prices').type('form').send({ [`building[p${priced.id}]`]: 'BLD-42', _csrf: admin.csrf });
    assert.strictEqual((await q1('SELECT piq_building_id FROM properties WHERE id = $1', [priced.id])).piq_building_id, 'BLD-42');
    r = await admin.agent.post('/prices').type('form').send({ [`building[p${priced.id}]`]: 'bad id!', _csrf: admin.csrf });
    assert.match(r.headers.location, /bad=/);
    assert.strictEqual((await sup.agent.get('/prices')).status, 403);
  });

  await t.test('PIQ sync without PropertyIQ set up says so', async () => {
    await q("DELETE FROM settings WHERE key IN ('piq_base_url', 'piq_client_id', 'piq_client_secret')");
    const r = await admin.agent.post('/prices/sync').type('form').send({ _csrf: admin.csrf });
    assert.match(r.headers.location, /error=piqoff/);
  });

  await t.test('PIQ sync when PropertyIQ cannot be reached says so instead of crashing', async () => {
    const http = require('http');
    const { setSetting } = require('../../src/settings');
    const closed = http.createServer();
    await new Promise((r) => closed.listen(0, '127.0.0.1', r));
    const port = closed.address().port;
    await new Promise((r) => closed.close(r));
    await site('PiqUnlinked', null); // no PIQ building yet, so the building list is needed
    await setSetting('piq_base_url', `http://127.0.0.1:${port}`);
    await setSetting('piq_client_id', 'cid');
    await setSetting('piq_client_secret', 'secret');
    const r = await admin.agent.post('/prices/sync').type('form').send({ _csrf: admin.csrf });
    assert.strictEqual(r.status, 302);
    assert.match(r.headers.location, /error=piqfail/);
    const page = await admin.agent.get(r.headers.location);
    assert.match(page.text, /Couldn.t reach PropertyIQ/);
    await q("DELETE FROM settings WHERE key IN ('piq_base_url', 'piq_client_id', 'piq_client_secret')");
  });

  await t.test('the contract form refuses a price that is not money instead of clearing it', async () => {
    const s = await site('ContractFee', 95);
    let r = await admin.agent.post(`/jobs/${s.jobId}/update`).type('form')
      .send({ frequency: 'weekly', active: 'on', gardening_fee: 'abc', _csrf: admin.csrf });
    assert.match(r.headers.location, /error=invalid/);
    r = await admin.agent.post(`/jobs/${s.jobId}/update`).type('form')
      .send({ frequency: 'weekly', active: 'on', gardening_fee: '99999999', _csrf: admin.csrf });
    assert.match(r.headers.location, /error=invalid/);
    assert.strictEqual(Number((await q1('SELECT gardening_fee FROM jobs WHERE id = $1', [s.jobId])).gardening_fee), 95);
    r = await admin.agent.post(`/jobs/${s.jobId}/update`).type('form')
      .send({ frequency: 'weekly', active: 'on', gardening_fee: '110.50', _csrf: admin.csrf });
    assert.strictEqual(r.headers.location, '/jobs');
    const j = await q1('SELECT gardening_fee, fee_source FROM jobs WHERE id = $1', [s.jobId]);
    assert.deepStrictEqual([Number(j.gardening_fee), j.fee_source], [110.5, 'manual']);
    await q('UPDATE jobs SET active = false WHERE id = $1', [s.jobId]);
  });

  await t.test('PIQ sync: price per visit from building invoices; a hand-set price is kept', async () => {
    const http = require('http');
    const { setSetting } = require('../../src/settings');
    const piqCosts = require('../../src/piqCosts');
    const txns = {
      'B-AUTO': [
        { date: '2026-01-10', amount: -150, description: 'Gardening maintenance' },
        { transactionDate: '2099-01-01', amount: -999, description: 'Lift repair' },
        { date: new Date().toISOString().slice(0, 10), amount: '-$172.50', supplier: { name: 'Green Garden Co' } },
      ],
      'B-MANUAL': [{ date: new Date().toISOString().slice(0, 10), amount: -180, description: 'garden' }],
      'B-NONE': [{ date: new Date().toISOString().slice(0, 10), amount: -500, supplierId: 502 }],
      // Only a supplier id on the invoice: matched through /api/suppliers.
      'B-BYID': [{ invoiceDate: new Date().toISOString().slice(0, 10), total: '99.00', supplierId: 501 }],
    };
    const asked = [];
    let tokenBody = null;
    const server = http.createServer((req, res) => {
      const url = new URL(req.url, 'http://x');
      res.setHeader('content-type', 'application/json');
      if (url.pathname === '/oauth/access_token' && req.method === 'POST') {
        let body = '';
        req.on('data', (c) => { body += c; });
        return req.on('end', () => {
          tokenBody = { query: url.search, type: req.headers['content-type'], form: Object.fromEntries(new URLSearchParams(body)) };
          res.end(JSON.stringify({ access_token: 'tok', expires_in: 3600 }));
        });
      }
      if (req.headers.authorization !== 'Bearer tok') { res.statusCode = 401; return res.end('{}'); }
      const page1 = url.searchParams.get('page') === '1';
      if (url.pathname === '/api/suppliers') {
        return res.end(JSON.stringify({ data: page1 ? [{ id: 501, name: 'Leafy Gardening Pty Ltd' }, { id: 502, name: 'Sparkle Cleaning' }] : [] }));
      }
      const m = url.pathname.match(/^\/api\/buildings\/([^/]+)\/invoices$/);
      if (m) {
        asked.push(url.pathname + url.search);
        return res.end(JSON.stringify({ data: page1 ? (txns[m[1]] || []) : [] }));
      }
      res.statusCode = 404; res.end('{}');
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    t.after(() => server.close());
    await setSetting('piq_base_url', `http://127.0.0.1:${server.address().port}`);
    await setSetting('piq_client_id', 'cid');
    await setSetting('piq_client_secret', 'secret');

    const auto = await site('PiqAuto', null);
    const manual = await site('PiqManual', 120);
    const none = await site('PiqNone', null);
    const byId = await site('PiqById', null);
    await q("UPDATE jobs SET fee_source = 'manual' WHERE id = $1", [manual.jobId]);
    for (const [s, b] of [[auto, 'B-AUTO'], [manual, 'B-MANUAL'], [none, 'B-NONE'], [byId, 'B-BYID']]) {
      await q('UPDATE properties SET piq_building_id = $1 WHERE id = $2', [b, s.id]);
    }

    const counts = await piqCosts.syncAll({ onlyJobIds: [auto.jobId, manual.jobId, none.jobId, byId.jobId] });
    assert.deepStrictEqual(
      [counts.updated, counts.suggested, counts.nodata, counts.failed], [2, 1, 1, 0], JSON.stringify(counts));
    assert.ok(asked.length && asked.every((u) => /^\/api\/buildings\/B-[A-Z]+\/invoices\?number=200&page=\d$/.test(u)), asked.join(' '));
    // The token is asked for as PIQ documents it: a form body, nothing secret in the URL.
    assert.strictEqual(tokenBody.query, '');
    assert.match(tokenBody.type, /application\/x-www-form-urlencoded/);
    assert.deepStrictEqual(tokenBody.form, { grant_type: 'client_credentials', client_id: 'cid', client_secret: 'secret', scope: 'buildings lots suppliers' });
    assert.strictEqual(Number((await q1('SELECT gardening_fee FROM jobs WHERE id = $1', [byId.jobId])).gardening_fee), 99);
    assert.match((await q1('SELECT piq_fee_note FROM jobs WHERE id = $1', [byId.jobId])).piq_fee_note, /Leafy Gardening/);

    const a = await q1('SELECT gardening_fee, fee_source, piq_fee FROM jobs WHERE id = $1', [auto.jobId]);
    assert.deepStrictEqual([Number(a.gardening_fee), a.fee_source, Number(a.piq_fee)], [172.5, 'piq', 172.5]);
    const mrow = await q1('SELECT gardening_fee, fee_source, piq_fee FROM jobs WHERE id = $1', [manual.jobId]);
    assert.deepStrictEqual([Number(mrow.gardening_fee), mrow.fee_source, Number(mrow.piq_fee)], [120, 'manual', 180],
      'hand-set price kept, PIQ figure noted');
    const n = await q1('SELECT gardening_fee, piq_fee, piq_fee_note FROM jobs WHERE id = $1', [none.jobId]);
    assert.strictEqual(n.gardening_fee, null);
    assert.match(n.piq_fee_note, /no gardening invoices/);
    const hist = await q1('SELECT source, new_fee FROM job_fee_history WHERE job_id = $1', [auto.jobId]);
    assert.deepStrictEqual([hist.source, Number(hist.new_fee)], ['piq', 172.5]);

    // A second sync with the same data changes nothing.
    const again = await piqCosts.syncAll({ onlyJobIds: [auto.jobId] });
    assert.strictEqual(again.unchanged, 1);

    // Preview shows what PIQ sent without saving anything.
    await q('UPDATE jobs SET gardening_fee = 1 WHERE id = $1', [auto.jobId]);
    const pv = await admin.agent.post('/prices/preview').type('form').send({ property_id: auto.id, _csrf: admin.csrf });
    assert.strictEqual(pv.status, 200);
    assert.match(pv.text, /\$172\.50 per visit/);
    assert.match(pv.text, /Green Garden Co/);
    assert.strictEqual(Number((await q1('SELECT gardening_fee FROM jobs WHERE id = $1', [auto.jobId])).gardening_fee), 1);

    // Nightly sync runs only when switched on.
    assert.strictEqual(await piqCosts.cronSync(), 'off');

    await q("DELETE FROM settings WHERE key IN ('piq_base_url', 'piq_client_id', 'piq_client_secret')");
  });

  await t.test('a junk id or date in a link is "not found" / "invalid", not a server error', async () => {
    for (const url of ['/visits/abc', '/visits/1.5', '/visits/99999999999999999999', '/invoices/abc', '/issues/1.5', '/jobs/site/abc', '/notifications/abc/open']) {
      const r = await admin.agent.get(url);
      assert.strictEqual(r.status, 404, url);
    }
    assert.strictEqual((await admin.agent.get('/visits?gardener_id=abc')).status, 200, 'a junk filter is ignored');
    const r = await admin.agent.post('/tasks/abc/status').type('form').send({ status: 'done', _csrf: admin.csrf });
    assert.strictEqual(r.status, 400);
    assert.strictEqual((await admin.agent.post('/routes/optimize-all').type('form').send({ date: 'bad', _csrf: admin.csrf })).status, 302);
  });

  await t.test('change my password in Profile', async () => {
    const id = await ensureUser(`pr-pw-${run}@pr-test.dev`, 'Pr Pw', 'gardener');
    const u = await login(`pr-pw-${run}@pr-test.dev`);
    const other = await login(`pr-pw-${run}@pr-test.dev`);
    let r = await u.agent.post('/profile/password').type('form')
      .send({ current: 'wrong', password: 'newpass456', password2: 'newpass456', _csrf: u.csrf });
    assert.match(r.headers.location, /pwerror=current/);
    r = await u.agent.post('/profile/password').type('form')
      .send({ current: 'testpass123', password: 'short', password2: 'short', _csrf: u.csrf });
    assert.match(r.headers.location, /pwerror=weak/);
    r = await u.agent.post('/profile/password').type('form')
      .send({ current: 'testpass123', password: 'newpass456', password2: 'newpass789', _csrf: u.csrf });
    assert.match(r.headers.location, /pwerror=match/);
    r = await u.agent.post('/profile/password').type('form')
      .send({ current: 'testpass123', password: 'newpass456', password2: 'newpass456', _csrf: u.csrf });
    assert.strictEqual(r.headers.location, '/profile?pw=1');
    assert.strictEqual((await u.agent.get('/profile')).status, 200, 'this device stays signed in');
    assert.strictEqual((await other.agent.get('/profile')).status, 302, 'other devices are signed out');
    assert.ok(await login(`pr-pw-${run}@pr-test.dev`, 'newpass456'));
    assert.strictEqual(await login(`pr-pw-${run}@pr-test.dev`, 'testpass123'), null);
    assert.ok(id);
  });

  await t.test('forgot password: emailed link works once', async () => {
    const addr = `pr-forgot-${run}@pr-test.dev`;
    await ensureUser(addr, 'Pr Forgot', 'supervisor');
    const agent = request.agent(app);
    const csrf = extractCsrf((await agent.get('/login')).text);
    sent.length = 0;
    let r = await agent.post('/forgot').type('form').send({ email: addr, _csrf: csrf });
    assert.strictEqual(r.status, 200);
    const unknown = await agent.post('/forgot').type('form').send({ email: `nobody-${run}@pr-test.dev`, _csrf: csrf });
    assert.strictEqual(unknown.text.replace(/csrf[^"]*"[^"]*"/g, ''), r.text.replace(/csrf[^"]*"[^"]*"/g, ''),
      'same answer for unknown emails');
    const mail = sent.find((m) => m.to === addr);
    assert.ok(mail, 'reset email sent');
    assert.strictEqual(sent.length, 1, 'nothing sent for an unknown email');
    const path = mail.text.match(/\/reset\/[A-Za-z0-9_-]+/)[0];
    assert.strictEqual((await agent.get(path)).status, 200);
    r = await agent.post(path).type('form').send({ password: 'resetpass1', password2: 'nomatch11', _csrf: csrf });
    assert.strictEqual(r.status, 400);
    r = await agent.post(path).type('form').send({ password: 'resetpass1', password2: 'resetpass1', _csrf: csrf });
    assert.strictEqual(r.headers.location, '/login?reset=1');
    assert.ok(await login(addr, 'resetpass1'));
    // Used once: it doesn't work again.
    const again = request.agent(app);
    const c2 = extractCsrf((await again.get('/login')).text);
    r = await again.post(path).type('form').send({ password: 'another12', password2: 'another12', _csrf: c2 });
    assert.strictEqual(r.status, 400);
    assert.ok(await login(addr, 'resetpass1'));
  });

  await t.test('admin invites a new user without choosing their password', async () => {
    const addr = `pr-invite-${run}@pr-test.dev`;
    sent.length = 0;
    let r = await admin.agent.post('/admin/users').type('form')
      .send({ name: 'Pr Invitee', email: addr, password: '', role: 'manager', send_invite: 'on', _csrf: admin.csrf });
    assert.strictEqual(r.headers.location, '/admin/users?invited=1');
    const mail = sent.find((m) => m.to === addr);
    assert.ok(mail && /account/i.test(mail.subject));
    const path = mail.text.match(/\/reset\/[A-Za-z0-9_-]+/)[0];
    const agent = request.agent(app);
    const csrf = extractCsrf((await agent.get('/login')).text);
    r = await agent.post(path).type('form').send({ password: 'welcome123', password2: 'welcome123', _csrf: csrf });
    assert.strictEqual(r.headers.location, '/login?reset=1');
    assert.ok(await login(addr, 'welcome123'));
    // …and can send a fresh link later.
    const id = (await q1('SELECT id FROM users WHERE email = $1', [addr])).id;
    r = await admin.agent.post(`/admin/users/${id}/send-reset`).type('form').send({ _csrf: admin.csrf });
    assert.strictEqual(r.headers.location, '/admin/users?linksent=1');
  });

  await t.test('scope items the site already has are not added again', async () => {
    let r = await sup.agent.post(`/jobs/${priced.jobId}/scope`).type('form')
      .send({ titles: 'Mow lawns\nTrim hedges', _csrf: sup.csrf });
    assert.strictEqual(r.headers.location, `/jobs/${priced.jobId}/scope`);
    r = await sup.agent.post(`/jobs/${priced.jobId}/scope`).type('form')
      .send({ titles: 'mow  LAWNS\nWeed beds\nWeed beds', _csrf: sup.csrf });
    assert.strictEqual(r.headers.location, `/jobs/${priced.jobId}/scope?msg=dupes`);
    const titles = (await q('SELECT title FROM job_scopes WHERE job_id = $1 ORDER BY position', [priced.jobId])).map((x) => x.title);
    assert.deepStrictEqual(titles, ['Mow lawns', 'Trim hedges', 'Weed beds']);
  });

  await t.test("a gardener's Today lists work to do first, numbered, and finished jobs last", async () => {
    const { today } = require('../../src/time');
    const gId = await ensureUser(`pr-g-${run}@pr-test.dev`, 'Pr Gardener', 'gardener');
    const g = await login(`pr-g-${run}@pr-test.dev`);
    const s = await site('Today Order', 100);
    const mk = (status, routeOrder, window) => q1(`INSERT INTO visits (job_id, property_id, gardener_id, scheduled_date, status, route_order, time_window)
      VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`, [s.jobId, s.id, gId, today(), status, routeOrder, window]);
    const done = await mk('completed', 1, '07:00-08:00');
    const later = await mk('scheduled', null, '13:00-14:00');
    const running = await mk('in_progress', null, '09:00-10:00');
    const html = (await g.agent.get('/')).text;
    const order = [...html.matchAll(/class="job-row[^"]*" href="\/visits\/(\d+)"/g)].map((m) => Number(m[1]))
      .filter((id) => [done.id, later.id, running.id].includes(id));
    assert.deepStrictEqual(order, [running.id, later.id, done.id]);
    assert.match(html, /route-no is-planned"[^>]*>1</);
    assert.match(html, /route-no is-planned"[^>]*>2</);
    assert.match(html, /job-row is-finished" href="\/visits\/\d+">\s*<span class="route-no is-done"/);
    assert.match(html, /1 of 3 done/);
  });

  await t.test('a new contract takes over a one-off visit already booked that day, not a second visit', async () => {
    const { today } = require('../../src/time');
    const p = await q1('INSERT INTO properties (name, address) VALUES ($1, $2) RETURNING id', [`One-off ${run}`, '2 One St, Sydney NSW 2000']);
    const oneOff = await q1(`INSERT INTO visits (property_id, scheduled_date, status) VALUES ($1, $2, 'scheduled') RETURNING id`, [p.id, today()]);
    const r = await admin.agent.post('/jobs').type('form')
      .send({ property_id: p.id, frequency: 'weekly', contract_years: 1, start_date: today(), _csrf: admin.csrf });
    assert.strictEqual(r.headers.location, '/jobs');
    const job = await q1('SELECT id FROM jobs WHERE property_id = $1 AND active', [p.id]);
    const sameDay = await q('SELECT id, job_id FROM visits WHERE property_id = $1 AND scheduled_date = $2', [p.id, today()]);
    assert.deepStrictEqual(sameDay.map((v) => [v.id, v.job_id]), [[oneOff.id, job.id]]);
    const booked = await q1('SELECT COUNT(*)::int AS n FROM visits WHERE job_id = $1', [job.id]);
    assert.ok(booked.n > 1, 'the rest of the schedule is booked as usual');
  });

  await t.test('reporting, assigning and resolving an issue notifies the right people', async () => {
    const gId = await ensureUser(`pr-gi-${run}@pr-test.dev`, 'Pr Issue Gardener', 'gardener');
    const g = await login(`pr-gi-${run}@pr-test.dev`);
    const s = await site('Issue Site', 100);
    const v = await q1(`INSERT INTO visits (job_id, property_id, gardener_id, scheduled_date) VALUES ($1, $2, $3, CURRENT_DATE) RETURNING id`, [s.jobId, s.id, gId]);
    let r = await g.agent.post(`/issues?_csrf=${g.csrf}`).field('_csrf', g.csrf)
      .field('title', 'Burst pipe').field('priority', 'urgent').field('visit_id', String(v.id));
    const issueId = Number((r.headers.location || '').match(/\/issues\/(\d+)/)[1]);
    const notes = await q(`SELECT u.role, n.message FROM notifications n JOIN users u ON u.id = n.user_id WHERE n.issue_id = $1`, [issueId]);
    assert.ok(notes.some((n) => n.role === 'admin') && notes.some((n) => n.role === 'supervisor'), 'office notified');
    assert.ok(notes.every((n) => n.role !== 'gardener'), 'not the reporter');
    assert.match(notes[0].message, /^Urgent issue at Issue Site \d+: "Burst pipe" — reported by Pr Issue Gardener\.$/);
    const mine = await q1(`SELECT n.id FROM notifications n JOIN users u ON u.id = n.user_id WHERE n.issue_id = $1 AND u.email = $2`, [issueId, adminEmail]);
    r = await admin.agent.get(`/notifications/${mine.id}/open`);
    assert.strictEqual(r.headers.location, `/issues/${issueId}`);
    assert.match((await admin.agent.get('/notifications')).text, /View issue/);
    r = await admin.agent.post(`/issues/${issueId}/update`).type('form')
      .send({ status: 'resolved', priority: 'urgent', assigned_to: m1Id, _csrf: admin.csrf });
    const after = await q(`SELECT user_id, message FROM notifications WHERE issue_id = $1 AND user_id IN ($2, $3) ORDER BY id`, [issueId, m1Id, gId]);
    assert.deepStrictEqual(after.map((n) => n.user_id), [m1Id, gId]);
    assert.match(after[1].message, /"Burst pipe", is resolved/);
  });

  await t.test('moving work between gardeners: stop numbers reset, a role change releases visits', async () => {
    const { today } = require('../../src/time');
    const g1 = await ensureUser(`pr-ga-${run}@pr-test.dev`, 'Pr Gardener A', 'gardener');
    const g2 = await ensureUser(`pr-gb-${run}@pr-test.dev`, 'Pr Gardener B', 'gardener');
    const s = await site('Move Site', 100);
    const mk = () => q1(`INSERT INTO visits (property_id, gardener_id, scheduled_date, route_order)
      VALUES ($1, $2, $3, 3) RETURNING id`, [s.id, g1, today()]);
    // Edit one visit: new gardener -> no stop number; same gardener and date -> kept.
    const a = await mk();
    await admin.agent.post(`/visits/${a.id}/update`).type('form').send({ gardener_id: g2, scheduled_date: today(), status: 'scheduled', status_was: 'scheduled', _csrf: admin.csrf });
    assert.strictEqual((await q1('SELECT route_order FROM visits WHERE id = $1', [a.id])).route_order, null);
    const b = await q1(`INSERT INTO visits (property_id, gardener_id, scheduled_date, route_order) VALUES ($1, $2, $3, 2) RETURNING id`, [s.id, g2, today()]);
    await admin.agent.post(`/visits/${b.id}/update`).type('form').send({ gardener_id: g2, scheduled_date: today(), status: 'scheduled', status_was: 'scheduled', notes: 'gate code 1234', _csrf: admin.csrf });
    assert.strictEqual((await q1('SELECT route_order FROM visits WHERE id = $1', [b.id])).route_order, 2);
    // Bulk reassign clears it too.
    const c = await mk();
    await admin.agent.post('/visits/bulk').type('form').send({ visit_ids: [c.id], bulk_action: 'reassign', gardener_id: g2, _csrf: admin.csrf });
    assert.deepStrictEqual(await q1('SELECT gardener_id, route_order FROM visits WHERE id = $1', [c.id]), { gardener_id: g2, route_order: null });
    // Gardener A becomes a supervisor: their upcoming visit is released.
    const d = await mk();
    const r = await admin.agent.post(`/admin/users/${g1}/update`).type('form')
      .send({ name: 'Pr Gardener A', email: `pr-ga-${run}@pr-test.dev`, role: 'supervisor', _csrf: admin.csrf });
    assert.match(r.headers.location, /unassigned=1/);
    assert.strictEqual((await q1('SELECT gardener_id FROM visits WHERE id = $1', [d.id])).gardener_id, null);
    // A standalone task can only go to an active gardener.
    const t1 = await admin.agent.post('/tasks').type('form').send({ title: 'Check sprinklers', assignee_id: g1, _csrf: admin.csrf });
    assert.strictEqual(t1.headers.location, '/tasks?error=assignee');
    const t2 = await admin.agent.post('/tasks').type('form').send({ title: 'Check sprinklers', assignee_id: g2, due_date: 'junk', _csrf: admin.csrf });
    assert.strictEqual(t2.headers.location, '/tasks');
  });

  await t.test("changing a contract's time window moves its upcoming visits", async () => {
    const { today } = require('../../src/time');
    const s = await site('Window Site', 100);
    await q("UPDATE jobs SET time_window = '08:00-10:00', frequency = 'weekly' WHERE id = $1", [s.jobId]);
    const same = await q1(`INSERT INTO visits (job_id, property_id, scheduled_date, time_window) VALUES ($1, $2, $3, '08:00-10:00') RETURNING id`, [s.jobId, s.id, today()]);
    const own = await q1(`INSERT INTO visits (job_id, property_id, scheduled_date, time_window) VALUES ($1, $2, ($3::date + 7), '14:00-15:00') RETURNING id`, [s.jobId, s.id, today()]);
    await admin.agent.post(`/jobs/${s.jobId}/update`).type('form')
      .send({ frequency: 'weekly', time_window: '09:00-11:00', active: 'on', gardening_fee: '100', _csrf: admin.csrf });
    assert.strictEqual((await q1('SELECT time_window FROM visits WHERE id = $1', [same.id])).time_window, '09:00-11:00');
    assert.strictEqual((await q1('SELECT time_window FROM visits WHERE id = $1', [own.id])).time_window, '14:00-15:00');
  });

  await t.test("a site's new address gets fresh map coordinates; a typed one or an unchanged address is kept", async () => {
    const http = require('http');
    const geo = http.createServer((req, res) => { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify([{ lat: '-37.5', lon: '145.5' }])); });
    await new Promise((r) => geo.listen(0, '127.0.0.1', r));
    const prev = process.env.GEOCODER_URL;
    process.env.GEOCODER_URL = `http://127.0.0.1:${geo.address().port}/search`;
    try {
      const p = await q1(`INSERT INTO properties (name, address, lat, lng) VALUES ($1, '1 Old St', -33.86, 151.2) RETURNING id`, [`Geo ${run}`]);
      const save = (body) => admin.agent.post(`/admin/properties/${p.id}/update`).type('form').send({ name: `Geo ${run}`, _csrf: admin.csrf, ...body });
      const at = async () => { const r = await q1('SELECT lat, lng FROM properties WHERE id = $1', [p.id]); return [Number(r.lat.toFixed(2)), Number(r.lng.toFixed(2))]; };
      await save({ address: '1 Old St', lat: '-33.86', lng: '151.2' });
      assert.deepStrictEqual(await at(), [-33.86, 151.2], 'same address: kept');
      await save({ address: '9 New Rd', lat: '-33.86', lng: '151.2' });
      assert.deepStrictEqual(await at(), [-37.5, 145.5], 'new address, old coordinates: looked up again');
      await save({ address: '10 Other Rd', lat: '-34', lng: '150' });
      assert.deepStrictEqual(await at(), [-34, 150], 'coordinates typed in: used');
      await save({ address: '10 Other Rd', lat: 'abc', lng: '999' });
      assert.deepStrictEqual(await at(), [-37.5, 145.5], 'not coordinates: looked up');
    } finally {
      if (prev == null) delete process.env.GEOCODER_URL; else process.env.GEOCODER_URL = prev;
      geo.close();
    }
  });

  await t.test('a visit moved to another gardener or day is reminded again', async () => {
    const { today } = require('../../src/time');
    const ga = await ensureUser(`pr-rem-a-${run}@pr-test.dev`, 'Pr Rem A', 'gardener');
    const gb = await ensureUser(`pr-rem-b-${run}@pr-test.dev`, 'Pr Rem B', 'gardener');
    const p = await q1('INSERT INTO properties (name, address) VALUES ($1, $2) RETURNING id', [`Rem ${run}`, '3 Rem St']);
    const v = await q1(`INSERT INTO visits (property_id, gardener_id, scheduled_date, reminder_sent_at) VALUES ($1, $2, $3, now()) RETURNING id`, [p.id, ga, today()]);
    const sent = async () => (await q1('SELECT reminder_sent_at FROM visits WHERE id = $1', [v.id])).reminder_sent_at;
    await admin.agent.post(`/visits/${v.id}/update`).type('form').send({ gardener_id: ga, scheduled_date: today(), status: 'scheduled', status_was: 'scheduled', notes: 'x', _csrf: admin.csrf });
    assert.ok(await sent(), 'nothing moved: still counts as reminded');
    await admin.agent.post('/visits/bulk').type('form').send({ visit_ids: [v.id], bulk_action: 'reassign', gardener_id: gb, _csrf: admin.csrf });
    assert.strictEqual(await sent(), null);
    await q('UPDATE visits SET reminder_sent_at = now() WHERE id = $1', [v.id]);
    await admin.agent.post(`/visits/${v.id}/reschedule`).type('form').send({ scheduled_date: '2030-01-02', _csrf: admin.csrf });
    assert.strictEqual(await sent(), null);
  });

  await t.test('a gardener finishes the running job before starting another (an old forgotten one does not block)', async () => {
    const { today } = require('../../src/time');
    const gId = await ensureUser(`pr-one-${run}@pr-test.dev`, 'Pr One At A Time', 'gardener');
    const g = await login(`pr-one-${run}@pr-test.dev`);
    const p = await q1('INSERT INTO properties (name, address) VALUES ($1, $2) RETURNING id', [`One ${run}`, '4 One St']);
    const mk = () => q1(`INSERT INTO visits (property_id, gardener_id, scheduled_date) VALUES ($1, $2, $3) RETURNING id`, [p.id, gId, today()]);
    const a = await mk(); const b = await mk();
    let r = await g.agent.post(`/visits/${a.id}/timer/start`).type('form').send({ _csrf: g.csrf });
    assert.match(r.headers.location, new RegExp(`^/visits/${a.id}`));
    r = await g.agent.post(`/visits/${b.id}/timer/start`).type('form').send({ _csrf: g.csrf });
    assert.strictEqual(r.headers.location, `/visits/${b.id}?error=otherrunning&running=${a.id}`);
    assert.match((await g.agent.get(r.headers.location)).text, new RegExp(`another job running. <a href="/visits/${a.id}">`));
    await q("UPDATE visits SET started_at = now() - interval '2 days' WHERE id = $1", [a.id]);
    r = await g.agent.post(`/visits/${b.id}/timer/start`).type('form').send({ _csrf: g.csrf });
    assert.doesNotMatch(r.headers.location, /otherrunning/);
  });
});
