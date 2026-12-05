/**
 * Shared invoice-creation logic, used by both the manual "Create invoice"
 * button (src/routes/invoices.js) and the auto-invoice-on-approval hook
 * (src/routes/visits.js): once a manager or admin approves a job report, its
 * invoice is generated from the site's set price and emailed to the invoice
 * recipient (TOCS by default, see settings.js).
 */
const { q, q1, withTransaction } = require('./db');
const { year: businessYear, today: businessToday, fmtDate } = require('./time');
const {
  getSetting, getSettings, INVOICE_SETTING_KEYS, INVOICE_RECIPIENT_KEY, DEFAULT_INVOICE_RECIPIENT,
} = require('./settings');
const { logActivity } = require('./activity');

// Add `days` calendar days to a 'YYYY-MM-DD' date string, without any
// timezone drift (plain UTC-midnight arithmetic on the calendar date).
function addDays(dateStr, days) {
  const d = new Date(`${dateStr}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

async function nextInvoiceNumber() {
  // Per-year counter, atomically incremented-and-read in one statement — the
  // same INSERT ... ON CONFLICT ... RETURNING pattern already trusted
  // elsewhere in this codebase for race-safe counters (e.g. the unique
  // partial indexes on jobs/invoices), so concurrent creates never collide on
  // the UNIQUE number. invoice_seq itself is kept in the schema (unused for
  // new numbers) so already-issued numbers stay valid; see db.js.
  const year = businessYear();
  const { next_n } = await q1(
    `INSERT INTO invoice_number_counters (year) VALUES ($1)
     ON CONFLICT (year) DO UPDATE SET next_n = invoice_number_counters.next_n + 1
     RETURNING next_n`,
    [year]);
  return `INV-${year}-${String(next_n).padStart(4, '0')}`;
}

/**
 * Create an invoice for an approved visit, pre-filled with a gardening-fee
 * line item when the site's job has one set (an admin-only figure — see
 * jobs.js parseFee).
 *
 * @param {number} visitId
 * @param {{userId?: number|null}} opts  the creating staff member, or null
 *   for a system/automatic create (e.g. on job completion) — mirrors
 *   logActivity's own userId:null convention for cron/system actions.
 * @returns {Promise<
 *   {status: 'created', invoiceId: number, number: string} |
 *   {status: 'exists', invoiceId: number} |
 *   {status: 'not_approved'} |
 *   {status: 'not_found'}
 * >}
 */
// The contract a visit is billed under: its own, or (for visits booked
// without one) the site's active contract — so a visit with no contract link
// is still invoiced at the site's price per visit.
const VISIT_JOB = 'COALESCE(v.job_id, (SELECT aj.id FROM jobs aj WHERE aj.property_id = v.property_id AND aj.active ORDER BY aj.id DESC LIMIT 1))';

async function createInvoiceForVisit(visitId, { userId = null } = {}) {
  const visit = await q1(
    `SELECT v.*, j.gardening_fee FROM visits v LEFT JOIN jobs j ON j.id = ${VISIT_JOB} WHERE v.id = $1`,
    [visitId]);
  if (!visit) return { status: 'not_found' };
  // Only a job whose report a manager/admin has reviewed and approved is
  // billed — a completed-but-unreviewed job isn't invoiced yet.
  if (visit.status !== 'approved') return { status: 'not_approved' };
  // Don't create a second live invoice for the same job (voided ones don't
  // count). This check-then-insert still has a race window, closed below by
  // the uq_invoices_visit_open unique index + a 23505 catch.
  const existing = await q1(`SELECT i.id, i.number, i.status,
      COALESCE((SELECT SUM(quantity * unit_price) FROM invoice_items it WHERE it.invoice_id = i.id), 0)::float AS total
    FROM invoices i WHERE i.visit_id = $1 AND i.status <> 'void' LIMIT 1`, [visitId]);
  if (existing) {
    // A $0 draft (made before the site had a price) is replaced by a priced
    // invoice once there is one, instead of being sent out as a $0 bill.
    const priced = visit.gardening_fee != null && Number(visit.gardening_fee) > 0;
    if (!(priced && existing.status === 'draft' && !(existing.total > 0))) {
      return { status: 'exists', invoiceId: existing.id };
    }
    await voidInvoice(existing.id, { userId, reason: 'replaced: it was a $0 draft and the site now has a price' });
  }

  const number = await nextInvoiceNumber();
  const termsDays = Number(await getSetting('invoice_payment_terms_days')) || 14;
  const dueAt = addDays(businessToday(), termsDays);
  let invoiceId;
  try {
    // Invoice + its fee line are one unit: a failure partway through must
    // not leave a live invoice with zero line items.
    invoiceId = await withTransaction(async (tx) => {
      const { id } = await tx.q1(
        'INSERT INTO invoices (visit_id, number, created_by, due_at) VALUES ($1, $2, $3, $4) RETURNING id',
        [visitId, number, userId, dueAt]);
      if (visit.gardening_fee != null) {
        await tx.q('INSERT INTO invoice_items (invoice_id, description, quantity, unit_price) VALUES ($1, $2, $3, $4)',
          [id, 'Gardening fee', 1, visit.gardening_fee]);
      }
      return id;
    });
  } catch (e) {
    if (e.code === '23505') { // unique_violation: lost the race to a concurrent create
      const winner = await q1("SELECT id FROM invoices WHERE visit_id = $1 AND status <> 'void' LIMIT 1", [visitId]);
      if (winner) return { status: 'exists', invoiceId: winner.id };
    }
    throw e;
  }
  await logActivity(userId, 'invoice.create', 'invoice', invoiceId,
    `Created invoice ${number} for visit #${visitId}${userId ? '' : ' (auto, on job approval)'}`);
  return { status: 'created', invoiceId, number };
}

/**
 * Void an invoice (draft or sent). When it had already been sent to the
 * invoice recipient, they're emailed a short notice, so a re-issued invoice
 * for the same job isn't paid twice. Returns true when this call voided it.
 */
async function voidInvoice(invoiceId, { userId = null, reason = '' } = {}) {
  const row = await q1(`WITH old AS (SELECT id, status FROM invoices WHERE id = $1 FOR UPDATE)
    UPDATE invoices i SET status = 'void' FROM old
    WHERE i.id = old.id AND old.status IN ('draft', 'sent')
    RETURNING i.id, i.number, old.status AS was`, [invoiceId]);
  if (!row) return false;
  await logActivity(userId, 'invoice.status', 'invoice', row.id,
    `Invoice ${row.number || '#' + row.id} voided${reason ? ` (${reason})` : ''}`);
  if (row.was === 'sent') await emailVoidNotice(row.id, { userId, reason }).catch(() => {});
  return true;
}

/** Tell the invoice recipient that a sent invoice is cancelled. Best-effort. */
async function emailVoidNotice(invoiceId, { userId = null, reason = '' } = {}) {
  const { sendMail } = require('./email');
  const inv = await q1(`SELECT i.number, p.name AS property_name, v.scheduled_date
    FROM invoices i JOIN visits v ON v.id = i.visit_id JOIN properties p ON p.id = v.property_id WHERE i.id = $1`, [invoiceId]);
  if (!inv) return { ok: false };
  const to = await invoiceRecipient();
  const business = await getSettings(INVOICE_SETTING_KEYS);
  const businessName = business.invoice_business_name || 'GardeningMgt';
  const send = await sendMail({
    to,
    subject: `VOID: Invoice ${inv.number} – ${inv.property_name} – ${businessName}`,
    text: 'Hello,\n\n' +
      `Invoice ${inv.number} for the gardening service at ${inv.property_name} on ${inv.scheduled_date} ` +
      'has been cancelled (voided). Please do not pay it.' +
      (reason ? `\nReason: ${reason}.` : '') +
      '\n\nIf a replacement invoice is issued for this job, it will be sent separately.\n\n' +
      `Thank you,\n${businessName}`,
  }).catch((e) => {
    console.error(`[invoicing] void notice for ${inv.number} failed:`, e.message);
    return { ok: false };
  });
  await logActivity(userId, send.ok ? 'invoice.void_notice_sent' : 'invoice.void_notice_skipped', 'invoice', invoiceId,
    `Void notice for ${inv.number} ${send.ok ? `emailed to ${to}` : `not emailed — ${send.reason || 'send failed'}`}`);
  return send;
}

/** Full invoice header + line items + total, keyed by invoice id. */
async function invoiceWithItems(id) {
  // Header and line items are both keyed by the same id — fetch concurrently.
  const [invoice, items] = await Promise.all([
    q1(`
    SELECT inv.*, v.scheduled_date, v.duration_minutes, p.name AS property_name, p.address,
           p.contact_name, p.contact_email, p.billing_name, p.billing_address, p.billing_email,
           p.gst_applicable, u.name AS gardener_name
    FROM invoices inv
    JOIN visits v ON v.id = inv.visit_id
    JOIN properties p ON p.id = v.property_id
    LEFT JOIN users u ON u.id = v.gardener_id
    WHERE inv.id = $1`, [id]),
    q('SELECT * FROM invoice_items WHERE invoice_id = $1', [id]),
  ]);
  if (!invoice) return null;
  invoice.items = items;
  invoice.total = invoice.items.reduce((s, it) => s + it.quantity * it.unit_price, 0);
  return invoice;
}

/** The address invoices are emailed to: the admin setting, else TOCS. */
async function invoiceRecipient() {
  return ((await getSetting(INVOICE_RECIPIENT_KEY)) || '').trim() || DEFAULT_INVOICE_RECIPIENT;
}

/**
 * Email one invoice (PDF attached) to the invoice recipient and mark it
 * sent. Used right after auto-creation on approval, and by the "Email
 * invoice" button on the invoice page (e.g. to resend after fixing SMTP).
 *
 * @returns {Promise<{ok: boolean, to?: string, reason?: string}>}
 */
async function emailInvoice(invoiceId, { userId = null } = {}) {
  const { renderInvoicePdf } = require('./report'); // lazy: avoids a require cycle at module-load time
  const { sendMail } = require('./email');

  const invoice = await invoiceWithItems(invoiceId);
  if (!invoice) return { ok: false, reason: 'invoice not found' };
  if (invoice.status === 'void') return { ok: false, reason: 'invoice is void' };
  const to = await invoiceRecipient();

  const business = await getSettings(INVOICE_SETTING_KEYS);
  const businessName = business.invoice_business_name || 'GardeningMgt';
  const billTo = invoice.billing_name || invoice.property_name;
  const dueText = invoice.due_at ? fmtDate(invoice.due_at) : 'on receipt';
  const pdf = await renderInvoicePdf(invoice, business);

  // sendMail throws on a transport/auth error; treat that like any other
  // failed send so callers (incl. the manual "Email invoice" button) get a
  // result instead of an exception. Detail goes to the server log only.
  const send = await sendMail({
    to,
    subject: `Invoice ${invoice.number} – ${invoice.property_name} – ${businessName}`,
    text: 'Hello,\n\n' +
      `Please find attached invoice ${invoice.number} for the gardening service completed at ` +
      `${invoice.property_name}${invoice.address ? ` (${invoice.address})` : ''} on ${invoice.scheduled_date}.\n\n` +
      `Bill to: ${billTo}\n` +
      `Total: $${invoice.total.toFixed(2)}${invoice.gst_applicable ? ' (inc. GST)' : ''}\n` +
      `Due: ${dueText}\n\n` +
      `Thank you,\n${businessName}`,
    attachments: [{ filename: `${invoice.number}.pdf`, content: pdf, contentType: 'application/pdf' }],
  }).catch((e) => {
    console.error(`[invoicing] emailing invoice ${invoice.number} failed:`, e.message);
    return { ok: false, reason: 'send failed (see server logs)' };
  });

  if (send.ok) {
    // Draft -> sent; a paid invoice that's re-sent stays paid.
    await q(`UPDATE invoices SET status = CASE WHEN status = 'draft' THEN 'sent' ELSE status END,
               issued_at = COALESCE(issued_at, now()) WHERE id = $1`, [invoice.id]);
    await logActivity(userId, 'invoice.email_sent', 'invoice', invoice.id,
      `Invoice ${invoice.number} emailed to ${to}`);
    return { ok: true, to };
  }
  const reason = send.reason || 'SMTP not configured';
  await logActivity(userId, 'invoice.email_skipped', 'invoice', invoice.id,
    `Invoice ${invoice.number} not emailed to ${to} — ${reason}`);
  return { ok: false, to, reason };
}

/**
 * Best-effort: create (if not already existing) and email the invoice for a
 * just-approved visit, priced from the site's gardening_fee. Called from the
 * approve action in the background (see src/background.js's
 * runInBackground) — never blocks or fails the approval; any problem is
 * logged to the activity log rather than surfaced, mirroring
 * archiveToOneDrive's own error handling.
 */
async function autoInvoiceAndEmail(visitId) {
  try {
    // Only sites whose contract has a gardening fee are auto-invoiced: no fee
    // means nothing to bill (and no invoice number used up or $0 email sent).
    const fee = await q1(`SELECT j.gardening_fee, p.name AS property_name FROM visits v
      JOIN properties p ON p.id = v.property_id LEFT JOIN jobs j ON j.id = ${VISIT_JOB}
      WHERE v.id = $1`, [visitId]);
    if (!fee) return { status: 'not_found' };
    if (fee.gardening_fee == null || !(Number(fee.gardening_fee) > 0)) {
      // Recorded so the office can see which approved jobs weren't billed.
      await logActivity(null, 'invoice.skipped_no_price', 'visit', visitId,
        `No invoice for approved job #${visitId} (${fee.property_name}): the site has no price per visit set`);
      return { status: 'no_price' };
    }
    const result = await createInvoiceForVisit(visitId, { userId: null });
    if (result.status === 'not_found' || result.status === 'not_approved') return result; // nothing to invoice
    // Only a still-draft invoice needs sending — if it's already sent/paid/
    // void (e.g. staff acted on it manually before this background task ran),
    // leave it alone.
    // Two taps (or the approval and the "Create & send" button) can get here at
    // once: an advisory lock per invoice makes them take turns, and the one
    // that waited sees it was already sent instead of emailing it again.
    const sent = await withTransaction(async (tx) => {
      await tx.q("SELECT pg_advisory_xact_lock(hashtext('invoice-email'), $1)", [result.invoiceId]);
      const current = await tx.q1('SELECT status FROM invoices WHERE id = $1', [result.invoiceId]);
      if (!current || current.status !== 'draft') return 'already';
      return emailInvoice(result.invoiceId, { userId: null });
    });
    if (sent === 'already') return result;
    return { ...result, emailed: !!(sent && sent.ok) };
  } catch (e) {
    // Detail goes to server logs only, matching archiveToOneDrive's own
    // convention — SMTP error bodies can echo credentials/recipient details.
    console.error(`[invoicing] auto-invoice/email for visit #${visitId} failed:`, e.message);
    await logActivity(null, 'invoice.email_failed', 'invoice', null,
      `Auto-invoice/email failed for visit #${visitId} (see server logs)`).catch(() => {});
  }
}

module.exports = {
  nextInvoiceNumber, createInvoiceForVisit, invoiceWithItems,
  invoiceRecipient, emailInvoice, autoInvoiceAndEmail, voidInvoice, emailVoidNotice,
};
