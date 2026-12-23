/**
 * Quotation Maker — Google Apps Script backend
 *
 * Setup:
 *  1. Open your Google Sheet, then Extensions > Apps Script.
 *  2. Paste this file into Code.gs and save.
 *  3. Change ADMIN_KEY below to a private password.
 *  4. Deploy > New deployment > Web app.
 *     Execute as: Me. Who has access: Anyone.
 *  5. Copy the Web app URL (ends with /exec) into config.js as `endpoint`.
 *
 * The script creates two sheets on first use:
 *  - Quotations: one row per quotation, confirmation and payment check.
 *  - Settings: company profile (name, logo, QR code, currency).
 *
 * Payment flow (no bank API):
 *  - Client clicks "Pay via QR", pays by scanning the QR code on the payment page.
 *  - Client confirms with name, email, payment reference number and receipt image.
 *  - Row status becomes "Awaiting check".
 *  - The script emails the admin (Gmail) with the details and the receipt image.
 *  - The script also emails the client to confirm that the receipt was received.
 *  - Admin checks the reference in the banking app, then marks the row "Paid"
 *    from the dashboard. The client gets a follow-up email.
 *  - Admin clicks "Mark as complete" when the order is done. The client gets
 *    one more email. paidAt, completedAt and status are written to the sheet.
 */

var CONFIG = {
  ADMIN_KEY: 'change-this-admin-key',
  LINK_TTL_MINUTES: 30,
  SHEET_QUOTES: 'Quotations',
  SHEET_SETTINGS: 'Settings',
  MAX_IMAGE_CHARS: 49000,
  NOTIFY_EMAIL: '' // Leave empty to email the Google account that owns this script.
};

var QUOTE_HEADERS = [
  'id', 'quoteNo', 'date', 'createdAt', 'client', 'currency', 'total', 'items',
  'openedAt', 'expiresAt', 'status', 'confirmName', 'confirmEmail', 'confirmedAt',
  'paymentRef', 'receiptImage', 'paidAt', 'completedAt'
];

var SETTING_DEFAULTS = { companyName: '', mailSender: '', logo: '', qrImage: '', qrLabel: 'Scan to pay', currency: '₱' };
var IMAGE_RE = /^data:image\/(png|jpeg|jpg|webp);base64,[A-Za-z0-9+/=]+$/;

/* ---------- Entry points ---------- */
function doGet(e) {
  var p = (e && e.parameter) || {};
  var action = p.action || 'public';
  if (action !== 'public') return out_({ ok: false, error: 'unknown_action' });
  var lock = LockService.getScriptLock();
  try {
    lock.waitLock(10000);
    return out_(publicQuote_(p.id));
  } catch (err) {
    return out_({ ok: false, error: 'server_error', message: String((err && err.message) || err) });
  } finally {
    try { lock.releaseLock(); } catch (ignore) {}
  }
}

function doPost(e) {
  var body = {};
  try {
    body = JSON.parse((e && e.postData && e.postData.contents) || '{}');
  } catch (err) {
    return out_({ ok: false, error: 'bad_request' });
  }
  var lock = LockService.getScriptLock();
  var res;
  lastMailError_ = '';
  try {
    lock.waitLock(10000);
    switch (body.action) {
      case 'create': res = createQuote_(body); break;
      case 'confirm': res = confirmQuote_(body); break;
      case 'list': res = listQuotes_(body); break;
      case 'getSettings': res = getSettings_(body); break;
      case 'saveSettings': res = saveSettings_(body); break;
      case 'renew': res = renewLink_(body); break;
      case 'markPaid': res = markPaid_(body); break;
      case 'markComplete': res = markComplete_(body); break;
      default: res = { ok: false, error: 'unknown_action' };
    }
    if (lastMailError_ && res && res.ok) res.mailError = lastMailError_;
    return out_(res);
  } catch (err) {
    return out_({ ok: false, error: 'server_error', message: String((err && err.message) || err) });
  } finally {
    try { lock.releaseLock(); } catch (ignore) {}
  }
}

/* ---------- Output + sheet helpers ---------- */
function out_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}

// Sends an email and keeps the error text so the response can report it.
var lastMailError_ = '';
function sendMail_(opts) {
  try {
    MailApp.sendEmail(opts);
    return '';
  } catch (err) {
    lastMailError_ = String((err && err.message) || err);
    return lastMailError_;
  }
}

function ss_() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  if (!ss) throw new Error('Run this script from the Google Sheet: Extensions > Apps Script.');
  return ss;
}

function col_(name) { return QUOTE_HEADERS.indexOf(name) + 1; }

function writeQuoteHeader_(sh) {
  sh.getRange(1, 1, 1, QUOTE_HEADERS.length).setValues([QUOTE_HEADERS]).setFontWeight('bold');
  sh.setFrozenRows(1);
}

function getQuotesSheet_() {
  var ss = ss_();
  var sh = ss.getSheetByName(CONFIG.SHEET_QUOTES);
  if (!sh) {
    sh = ss.insertSheet(CONFIG.SHEET_QUOTES);
    writeQuoteHeader_(sh);
    return sh;
  }
  // Keep data, remap columns by header name when the columns changed.
  var last = sh.getLastRow();
  var lastCol = Math.max(sh.getLastColumn(), 1);
  var header = last >= 1 ? sh.getRange(1, 1, 1, lastCol).getValues()[0].map(function (h) { return String(h || '').trim(); }) : [];
  var same = header.length === QUOTE_HEADERS.length && QUOTE_HEADERS.every(function (h, i) { return header[i] === h; });
  if (!same) {
    var oldRows = last >= 2 ? sh.getRange(2, 1, last - 1, lastCol).getValues() : [];
    var map = QUOTE_HEADERS.map(function (h) { return header.indexOf(h); });
    var newRows = oldRows.map(function (r) {
      return map.map(function (i) { return i >= 0 ? r[i] : ''; });
    });
    sh.clear();
    writeQuoteHeader_(sh);
    if (newRows.length) sh.getRange(2, 1, newRows.length, QUOTE_HEADERS.length).setValues(newRows);
  }
  return sh;
}

function getSettingsSheet_() {
  var ss = ss_();
  var sh = ss.getSheetByName(CONFIG.SHEET_SETTINGS);
  if (!sh) {
    sh = ss.insertSheet(CONFIG.SHEET_SETTINGS);
    sh.getRange(1, 1, 1, 2).setValues([['key', 'value']]).setFontWeight('bold');
    sh.setFrozenRows(1);
    sh.setColumnWidth(1, 160);
    sh.setColumnWidth(2, 420);
    sh.getRange('B:B').setNumberFormat('@');
  }
  return sh;
}

function toIso_(v) {
  if (v instanceof Date) return v.toISOString();
  return v === null || v === undefined ? '' : String(v);
}
function toDateStr_(v) {
  if (v instanceof Date) return Utilities.formatDate(v, Session.getScriptTimeZone(), 'yyyy-MM-dd');
  return v === null || v === undefined ? '' : String(v);
}
function parseItems_(v) {
  try {
    var a = JSON.parse(String(v || '[]'));
    return Array.isArray(a) ? a : [];
  } catch (e) { return []; }
}

function isAdmin_(key) {
  return String(key || '') !== '' && String(key) === String(CONFIG.ADMIN_KEY);
}

function rowToQuote_(r) {
  return {
    id: String(r[0]),
    quoteNo: String(r[1] || ''),
    date: toDateStr_(r[2]),
    createdAt: toIso_(r[3]),
    client: String(r[4] || ''),
    currency: String(r[5] || ''),
    total: Number(r[6]) || 0,
    items: parseItems_(r[7]),
    openedAt: toIso_(r[8]),
    expiresAt: toIso_(r[9]),
    status: String(r[10] || ''),
    confirmName: String(r[11] || ''),
    confirmEmail: String(r[12] || ''),
    confirmedAt: toIso_(r[13]),
    paymentRef: String(r[14] || ''),
    receiptImage: String(r[15] || ''),
    paidAt: toIso_(r[16]),
    completedAt: toIso_(r[17])
  };
}

function findRow_(sh, id) {
  var last = sh.getLastRow();
  if (last < 2 || !id) return null;
  var ids = sh.getRange(2, 1, last - 1, 1).getValues();
  var row = -1;
  for (var i = 0; i < ids.length; i++) {
    if (String(ids[i][0]) === String(id)) { row = i + 2; break; }
  }
  if (row < 0) return null;
  var values = sh.getRange(row, 1, 1, QUOTE_HEADERS.length).getValues()[0];
  return { row: row, quote: rowToQuote_(values) };
}

function cleanItems_(items) {
  var out = [];
  if (!Array.isArray(items)) return out;
  items.forEach(function (cat) {
    var name = String((cat && cat.name) || '').trim().slice(0, 80);
    var rows = [];
    ((cat && cat.items) || []).forEach(function (it) {
      var n = String((it && it.name) || '').trim().slice(0, 200);
      var p = Math.round((Number(it && it.price) || 0) * 100) / 100;
      if (n && p > 0) rows.push({ name: n, price: p });
    });
    if (rows.length) out.push({ name: name, items: rows });
  });
  return out;
}

function clientQuote_(q) {
  var out = {
    id: q.id, quoteNo: q.quoteNo, date: q.date, createdAt: q.createdAt, client: q.client,
    currency: q.currency, items: q.items, total: q.total, expiresAt: q.expiresAt,
    confirmed: !!q.confirmedAt, confirmedAt: q.confirmedAt || '', paid: !!q.paidAt,
    completed: !!q.completedAt
  };
  if (q.confirmedAt) {
    out.confirmName = q.confirmName;
    out.paymentRef = q.paymentRef;
  }
  return out;
}

/* ---------- Company settings ---------- */
function readSettings_() {
  var sh = getSettingsSheet_();
  var last = sh.getLastRow();
  var o = {};
  if (last >= 2) {
    sh.getRange(2, 1, last - 1, 2).getValues().forEach(function (r) {
      if (r[0]) o[String(r[0])] = r[1] === null || r[1] === undefined ? '' : String(r[1]);
    });
  }
  return o;
}

function writeSettings_(patch) {
  var sh = getSettingsSheet_();
  var last = sh.getLastRow();
  var rows = last >= 2 ? sh.getRange(2, 1, last - 1, 2).getValues() : [];
  var rowOf = {};
  rows.forEach(function (r, i) { if (r[0]) rowOf[String(r[0])] = i + 2; });
  Object.keys(patch).forEach(function (k) {
    var val = String(patch[k] === null || patch[k] === undefined ? '' : patch[k]);
    if (rowOf[k]) {
      sh.getRange(rowOf[k], 2).setValue(val);
    } else {
      var nr = Math.max(sh.getLastRow(), 1) + 1;
      rowOf[k] = nr;
      sh.getRange(nr, 1, 1, 2).setValues([[k, val]]);
    }
  });
}

function publicCompany_() {
  var s = readSettings_();
  var out = {};
  Object.keys(SETTING_DEFAULTS).forEach(function (k) {
    out[k] = s[k] !== undefined && s[k] !== null ? String(s[k]) : SETTING_DEFAULTS[k];
  });
  if (!out.qrLabel) out.qrLabel = SETTING_DEFAULTS.qrLabel;
  if (!out.currency) out.currency = SETTING_DEFAULTS.currency;
  return out;
}

function getSettings_(body) {
  if (!isAdmin_(body.key)) return { ok: false, error: 'unauthorized' };
  return { ok: true, settings: publicCompany_() };
}

function saveSettings_(body) {
  if (!isAdmin_(body.key)) return { ok: false, error: 'unauthorized' };
  var s = body.settings || {};
  var patch = {};
  if ('companyName' in s) patch.companyName = String(s.companyName || '').trim().slice(0, 120);
  if ('mailSender' in s) patch.mailSender = String(s.mailSender || '').trim().slice(0, 60);
  if ('qrLabel' in s) patch.qrLabel = String(s.qrLabel || '').trim().slice(0, 40) || SETTING_DEFAULTS.qrLabel;
  if ('currency' in s) patch.currency = String(s.currency || '').trim().slice(0, 3) || SETTING_DEFAULTS.currency;
  if ('logo' in s) {
    var logo = String(s.logo || '');
    if (logo && (!IMAGE_RE.test(logo) || logo.length > CONFIG.MAX_IMAGE_CHARS)) return { ok: false, error: 'invalid_image' };
    patch.logo = logo;
  }
  if ('qrImage' in s) {
    var qr = String(s.qrImage || '');
    if (qr && (!IMAGE_RE.test(qr) || qr.length > CONFIG.MAX_IMAGE_CHARS)) return { ok: false, error: 'invalid_image' };
    patch.qrImage = qr;
  }
  patch.updatedAt = new Date().toISOString();
  writeSettings_(patch);
  return { ok: true, settings: publicCompany_() };
}

/* ---------- Quotations ---------- */
function publicQuote_(id) {
  var sh = getQuotesSheet_();
  var found = findRow_(sh, id);
  var company = publicCompany_();
  if (!found) return { ok: false, error: 'not_found', company: company };
  var q = found.quote;
  var now = new Date();

  if (q.confirmedAt) {
    return { ok: true, quote: clientQuote_(q), company: company };
  }

  // Start the 30-minute timer on the first open.
  if (!q.openedAt) {
    var expires = new Date(now.getTime() + CONFIG.LINK_TTL_MINUTES * 60000);
    sh.getRange(found.row, col_('openedAt'), 1, 3).setValues([[now, expires, 'Opened']]);
    q.openedAt = now.toISOString();
    q.expiresAt = expires.toISOString();
    q.status = 'Opened';
  }

  if (now.getTime() > new Date(q.expiresAt).getTime()) {
    if (q.status !== 'Expired') sh.getRange(found.row, col_('status')).setValue('Expired');
    return { ok: false, error: 'expired', company: company };
  }
  return { ok: true, quote: clientQuote_(q), company: company };
}

function createQuote_(body) {
  if (!isAdmin_(body.key)) return { ok: false, error: 'unauthorized' };
  var q = body.quote || {};
  var items = cleanItems_(q.items);
  if (!items.length) return { ok: false, error: 'empty_quote' };

  var total = 0;
  items.forEach(function (cat) {
    cat.items.forEach(function (it) { total += Number(it.price) || 0; });
  });
  total = Math.round(total * 100) / 100;

  var id = Utilities.getUuid().replace(/-/g, '');
  var now = new Date();
  var row = [
    id,
    String(q.quoteNo || '').slice(0, 40),
    String(q.date || '').slice(0, 20),
    now,
    String(q.client || '').slice(0, 200),
    String(q.currency || '₱').slice(0, 3),
    total,
    JSON.stringify(items),
    '', '', 'Not opened', '', '', '', '', '', ''
  ];
  var sh = getQuotesSheet_();
  sh.appendRow(row);
  var r = sh.getLastRow();
  sh.getRange(r, col_('total')).setNumberFormat('#,##0.00');
  sh.getRange(r, col_('createdAt')).setNumberFormat('yyyy-mm-dd hh:mm:ss');
  return { ok: true, id: id };
}

function confirmQuote_(body) {
  var name = String(body.name || '').trim();
  var email = String(body.email || '').trim();
  var ref = String(body.ref || '').trim().slice(0, 80);
  var receipt = String(body.receipt || '');
  if (!name || name.length > 120) return { ok: false, error: 'invalid_name' };
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email) || email.length > 160) return { ok: false, error: 'invalid_email' };
  if (!ref) return { ok: false, error: 'invalid_ref' };
  if (receipt && (!IMAGE_RE.test(receipt) || receipt.length > CONFIG.MAX_IMAGE_CHARS)) return { ok: false, error: 'invalid_image' };

  var sh = getQuotesSheet_();
  var found = findRow_(sh, body.id);
  if (!found) return { ok: false, error: 'not_found' };
  var q = found.quote;
  if (q.confirmedAt) return { ok: false, error: 'already_confirmed' };

  var now = new Date();
  if (!q.openedAt || now.getTime() > new Date(q.expiresAt).getTime()) {
    return { ok: false, error: 'expired' };
  }

  // confirmName, confirmEmail, confirmedAt, paymentRef, receiptImage, paidAt
  sh.getRange(found.row, col_('confirmName'), 1, 6).setValues([[name, email, now, ref, receipt, '']]);
  sh.getRange(found.row, col_('confirmedAt')).setNumberFormat('yyyy-mm-dd hh:mm:ss');
  sh.getRange(found.row, col_('status')).setValue('Awaiting check');
  try { notifyPayment_(q, name, email, ref, receipt, now); } catch (ignore) {}
  try { emailClientReceived_(q, name, email, ref, now); } catch (ignore) {}
  return { ok: true, confirmedAt: now.toISOString(), paid: false };
}

// Emails the admin that a client submitted a payment. This is a notice, not a payment check.
function notifyPayment_(q, name, email, ref, receipt, when) {
  var to = String(CONFIG.NOTIFY_EMAIL || '').trim() || Session.getEffectiveUser().getEmail();
  if (!to) return;
  var cur = q.currency || '₱';
  var amount = cur + (Number(q.total) || 0).toFixed(2);
  var tz = Session.getScriptTimeZone();
  var subject = 'Payment submitted - ' + (q.quoteNo || 'Quotation') + ' - ' + amount;
  var extra = {};
  var m = /^data:image\/(png|jpeg|jpg|webp);base64,([A-Za-z0-9+/=]+)$/.exec(receipt || '');
  if (m) {
    var ext = m[1] === 'jpeg' ? 'jpg' : m[1];
    try { extra.attachments = [Utilities.newBlob(Utilities.base64Decode(m[2]), 'image/' + m[1], 'receipt.' + ext)]; } catch (ignore) {}
  }
  if (email) extra.replyTo = email;
  return brandedMail_(to, subject, 'Payment Submitted', {
    tag: 'Payment Submitted',
    heading: 'New payment for checking',
    greeting: 'A client submitted a payment and receipt for checking.',
    intro: ['Open your banking app, match the reference number and amount, then click "Mark as paid" in the dashboard. This email does not confirm the payment.'],
    details: [
      ['Quotation', q.quoteNo || '—'],
      ['Client', q.client || '—'],
      ['Amount', amount],
      ['Confirmed by', name + ' <' + email + '>'],
      ['Reference no.', ref],
      ['Submitted', fmtDate_(when, 'MMM d, yyyy h:mm a')]
    ],
    footer: 'Quotation ' + (q.quoteNo || '—')
  }, extra);
}

/* ---------- Branded email template ---------- */
function mailBrand_() {
  var s = {};
  try { s = readSettings_(); } catch (e) {}
  var sender = String(s.mailSender || '').trim() || String(s.companyName || '').trim() || 'Quotation Maker';
  return {
    sender: sender,
    company: String(s.companyName || '').trim() || sender,
    logo: String(s.logo || '')
  };
}

function escHtml_(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function fmtDate_(d, pattern) {
  try { return Utilities.formatDate(d, Session.getScriptTimeZone(), pattern); } catch (e) { return String(d || ''); }
}

var MAIL_FONT = 'Arial,Helvetica,sans-serif';

// Minimal black and white email layout. m = { tag, heading, greeting, intro:[], details:[[label,value]], note, signoff, footer }
function mailHtml_(m, brand) {
  var logo = brand.logoCid
    ? '<img src="cid:' + brand.logoCid + '" alt="" height="36" style="display:block;height:36px;width:auto;border:0;outline:none;text-decoration:none;">'
    : '';
  var head = logo
    ? '<table role="presentation" cellpadding="0" cellspacing="0"><tr><td style="padding-right:12px;">' + logo + '</td><td style="font:bold 13px/1.2 ' + MAIL_FONT + ';color:#111111;letter-spacing:1.6px;text-transform:uppercase;vertical-align:middle;">' + escHtml_(brand.sender) + '</td></tr></table>'
    : '<div style="font:bold 13px/1.2 ' + MAIL_FONT + ';color:#111111;letter-spacing:1.6px;text-transform:uppercase;">' + escHtml_(brand.sender) + '</div>';
  var rows = (m.details || []).map(function (d) {
    return '<tr>'
      + '<td style="padding:10px 0;border-bottom:1px solid #ececec;font:13px/1.4 ' + MAIL_FONT + ';color:#6b6b6b;">' + escHtml_(d[0]) + '</td>'
      + '<td align="right" style="padding:10px 0;border-bottom:1px solid #ececec;font:bold 13px/1.4 ' + MAIL_FONT + ';color:#111111;">' + escHtml_(d[1]) + '</td>'
      + '</tr>';
  }).join('');
  var intro = (m.intro || []).map(function (p) {
    return '<p style="margin:0 0 14px;font:14px/1.65 ' + MAIL_FONT + ';color:#333333;">' + escHtml_(p) + '</p>';
  }).join('');
  var note = m.note
    ? '<p style="margin:18px 0 0;font:13px/1.6 ' + MAIL_FONT + ';color:#6b6b6b;">' + escHtml_(m.note) + '</p>'
    : '';
  var signoff = m.signoff
    ? '<p style="margin:22px 0 0;font:14px/1.65 ' + MAIL_FONT + ';color:#333333;">' + escHtml_(m.signoff) + '</p>'
    : '';
  return '<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>'
    + '<body style="margin:0;padding:0;background-color:#f4f4f4;">'
    + '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background-color:#f4f4f4;padding:28px 12px;"><tr><td align="center">'
    + '<table role="presentation" width="560" cellpadding="0" cellspacing="0" style="width:100%;max-width:560px;background-color:#ffffff;border:1px solid #e6e6e6;">'
    + '<tr><td style="padding:26px 32px 20px;border-bottom:1px solid #ececec;">' + head + '</td></tr>'
    + '<tr><td style="padding:28px 32px 30px;">'
    + '<div style="font:bold 11px/1.2 ' + MAIL_FONT + ';color:#6b6b6b;letter-spacing:1.5px;text-transform:uppercase;margin-bottom:10px;">' + escHtml_(m.tag) + '</div>'
    + '<h1 style="margin:0 0 18px;font:bold 21px/1.3 ' + MAIL_FONT + ';color:#111111;">' + escHtml_(m.heading) + '</h1>'
    + '<p style="margin:0 0 14px;font:14px/1.65 ' + MAIL_FONT + ';color:#333333;">' + escHtml_(m.greeting) + '</p>'
    + intro
    + (rows ? '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:22px 0 0;">' + rows + '</table>' : '')
    + note + signoff
    + '</td></tr>'
    + '<tr><td style="padding:18px 32px;border-top:1px solid #ececec;font:12px/1.6 ' + MAIL_FONT + ';color:#8a8a8a;">'
    + 'This message was sent by ' + escHtml_(brand.company) + '.' + (m.footer ? '<br>' + escHtml_(m.footer) : '')
    + '</td></tr>'
    + '</table></td></tr></table></body></html>';
}

function mailText_(m, brand) {
  var lines = [m.greeting, ''];
  (m.intro || []).forEach(function (p) { lines.push(p, ''); });
  (m.details || []).forEach(function (d) { lines.push(d[0] + ': ' + d[1]); });
  if (m.note) lines.push('', m.note);
  if (m.signoff) lines.push('', m.signoff);
  lines.push('', '—', 'This message was sent by ' + brand.company + '.');
  if (m.footer) lines.push(m.footer);
  return lines.join('\n');
}

// Sends an email with the branded HTML layout and the sender name "<sender> | <tag>".
function brandedMail_(to, subject, tag, m, extra) {
  var brand = mailBrand_();
  var opts = {
    to: to,
    subject: subject,
    body: mailText_(m, brand),
    name: brand.sender + ' | ' + tag
  };
  var lm = /^data:image\/(png|jpeg|jpg|webp);base64,([A-Za-z0-9+/=]+)$/.exec(brand.logo || '');
  if (lm) {
    try {
      opts.inlineImages = { brandlogo: Utilities.newBlob(Utilities.base64Decode(lm[2]), 'image/' + lm[1], 'logo') };
      brand.logoCid = 'brandlogo';
    } catch (ignore) { brand.logoCid = ''; }
  }
  opts.htmlBody = mailHtml_(m, brand);
  if (extra) Object.keys(extra).forEach(function (k) { opts[k] = extra[k]; });
  return sendMail_(opts);
}

/* ---------- Client emails ---------- */
function emailClient_(to, subject, tag, m) {
  to = String(to || '').trim();
  if (!to) return;
  var admin = String(CONFIG.NOTIFY_EMAIL || '').trim() || Session.getEffectiveUser().getEmail();
  return brandedMail_(to, subject, tag, m, admin ? { replyTo: admin } : null);
}

// Run this once from the Apps Script editor to approve Gmail permission.
function testMail() {
  var me = Session.getEffectiveUser().getEmail();
  var to = String(CONFIG.NOTIFY_EMAIL || '').trim() || me;
  var err = sendMail_({
    to: to,
    subject: 'Quotation Maker test email',
    body: 'Gmail sending works.\n\nScript owner: ' + (me || '(unknown)') + '\nTime: ' + new Date().toISOString()
  });
  if (err) throw new Error('Mail failed: ' + err);
  Logger.log('Test email sent to ' + to);
  return to;
}

function amountText_(q) {
  return (q.currency || '₱') + (Number(q.total) || 0).toFixed(2);
}

// Sent to the client when the receipt is submitted. It does not confirm the payment.
function emailClientReceived_(q, name, email, ref, when) {
  var qno = q.quoteNo || 'Quotation';
  emailClient_(email, 'Payment received - ' + qno + ' - ' + amountText_(q), 'Payment Receipt', {
    tag: 'Payment Receipt',
    heading: 'We received your payment',
    greeting: 'Hi ' + name + ',',
    intro: [
      'Thank you. We received your payment details and receipt for quotation ' + qno + '.',
      'Our team will check the payment and email you again once it is confirmed.'
    ],
    details: [
      ['Quotation', qno],
      ['Amount', amountText_(q)],
      ['Reference no.', ref],
      ['Submitted', fmtDate_(when, 'MMM d, yyyy h:mm a')]
    ],
    signoff: 'Thank you for your business.',
    footer: 'Quotation ' + qno
  });
}

// Follow-up sent to the client when the admin marks the payment as paid.
function emailClientPaid_(q) {
  var qno = q.quoteNo || 'Quotation';
  emailClient_(q.confirmEmail, 'Payment confirmed - ' + qno + ' - ' + amountText_(q), 'Payment Confirmation', {
    tag: 'Payment Confirmation',
    heading: 'Your payment is confirmed',
    greeting: 'Hi ' + (q.confirmName || 'there') + ',',
    intro: [
      'Your payment for quotation ' + qno + ' has been confirmed. Thank you for your payment.',
      'We will email you again once your order is complete.'
    ],
    details: [
      ['Quotation', qno],
      ['Amount', amountText_(q)],
      ['Reference no.', q.paymentRef || '—'],
      ['Date', fmtDate_(new Date(), 'MMM d, yyyy')]
    ],
    signoff: 'Thank you for your business.',
    footer: 'Quotation ' + qno
  });
}

// Follow-up sent to the client when the admin marks the order as complete.
function emailClientComplete_(q, when) {
  var qno = q.quoteNo || 'Quotation';
  emailClient_(q.confirmEmail, 'Order complete - ' + qno, 'Order Complete', {
    tag: 'Order Complete',
    heading: 'Your order is complete',
    greeting: 'Hi ' + (q.confirmName || 'there') + ',',
    intro: ['Your order for quotation ' + qno + ' is now complete. Thank you for your business.'],
    details: [
      ['Quotation', qno],
      ['Amount', amountText_(q)],
      ['Reference no.', q.paymentRef || '—'],
      ['Completed on', fmtDate_(when || new Date(), 'MMM d, yyyy')]
    ],
    signoff: 'We look forward to working with you again.',
    footer: 'Quotation ' + qno
  });
}

function markPaid_(body) {
  if (!isAdmin_(body.key)) return { ok: false, error: 'unauthorized' };
  var paid = !!body.paid;
  var sh = getQuotesSheet_();
  var found = findRow_(sh, body.id);
  if (!found) return { ok: false, error: 'not_found' };
  if (!found.quote.confirmedAt) return { ok: false, error: 'not_confirmed' };
  if (paid) {
    var now = new Date();
    sh.getRange(found.row, col_('paidAt')).setNumberFormat('yyyy-mm-dd hh:mm:ss');
    sh.getRange(found.row, col_('paidAt')).setValue(now);
    if (!found.quote.completedAt) sh.getRange(found.row, col_('status')).setValue('Paid');
    try { emailClientPaid_(found.quote); } catch (ignore) {}
    return { ok: true, paid: true, paidAt: now.toISOString() };
  }
  // Marking a payment unpaid also clears the completed mark.
  sh.getRange(found.row, col_('paidAt')).setValue('');
  sh.getRange(found.row, col_('completedAt')).setValue('');
  sh.getRange(found.row, col_('status')).setValue('Awaiting check');
  return { ok: true, paid: false, paidAt: '' };
}

function markComplete_(body) {
  if (!isAdmin_(body.key)) return { ok: false, error: 'unauthorized' };
  var complete = !!body.complete;
  var sh = getQuotesSheet_();
  var found = findRow_(sh, body.id);
  if (!found) return { ok: false, error: 'not_found' };
  if (complete && !found.quote.paidAt) return { ok: false, error: 'not_paid' };
  if (complete) {
    var now = new Date();
    sh.getRange(found.row, col_('completedAt')).setNumberFormat('yyyy-mm-dd hh:mm:ss');
    sh.getRange(found.row, col_('completedAt')).setValue(now);
    sh.getRange(found.row, col_('status')).setValue('Completed');
    try { emailClientComplete_(found.quote, now); } catch (ignore) {}
    return { ok: true, completed: true, completedAt: now.toISOString() };
  }
  sh.getRange(found.row, col_('completedAt')).setValue('');
  sh.getRange(found.row, col_('status')).setValue(found.quote.paidAt ? 'Paid' : 'Awaiting check');
  return { ok: true, completed: false, completedAt: '' };
}

function listQuotes_(body) {
  if (!isAdmin_(body.key)) return { ok: false, error: 'unauthorized' };
  var sh = getQuotesSheet_();
  var last = sh.getLastRow();
  if (last < 2) return { ok: true, quotes: [] };
  var rows = sh.getRange(2, 1, last - 1, QUOTE_HEADERS.length).getValues();
  var quotes = [];
  rows.forEach(function (r) { if (r[0]) quotes.push(rowToQuote_(r)); });
  quotes.sort(function (a, b) { return String(b.createdAt).localeCompare(String(a.createdAt)); });
  return { ok: true, quotes: quotes };
}

function renewLink_(body) {
  if (!isAdmin_(body.key)) return { ok: false, error: 'unauthorized' };
  var sh = getQuotesSheet_();
  var found = findRow_(sh, body.id);
  if (!found) return { ok: false, error: 'not_found' };
  if (found.quote.confirmedAt) return { ok: false, error: 'already_confirmed' };
  sh.getRange(found.row, col_('openedAt'), 1, 3).setValues([['', '', 'Not opened']]);
  return { ok: true };
}
