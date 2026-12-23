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
 *  - Admin checks the reference in the banking app, then marks the row "Paid"
 *    from the dashboard. paidAt and status "Paid" are written to the sheet.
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
  'paymentRef', 'receiptImage', 'paidAt'
];

var SETTING_DEFAULTS = { companyName: '', logo: '', qrImage: '', qrLabel: 'Scan to pay', currency: '₱' };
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
  try {
    lock.waitLock(10000);
    switch (body.action) {
      case 'create': return out_(createQuote_(body));
      case 'confirm': return out_(confirmQuote_(body));
      case 'list': return out_(listQuotes_(body));
      case 'getSettings': return out_(getSettings_(body));
      case 'saveSettings': return out_(saveSettings_(body));
      case 'renew': return out_(renewLink_(body));
      case 'markPaid': return out_(markPaid_(body));
      default: return out_({ ok: false, error: 'unknown_action' });
    }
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
    paidAt: toIso_(r[16])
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
    confirmed: !!q.confirmedAt, confirmedAt: q.confirmedAt || '', paid: !!q.paidAt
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
  var body = [
    'A client submitted a payment for checking.',
    '',
    'Quotation: ' + (q.quoteNo || '—'),
    'Client: ' + (q.client || '—'),
    'Amount: ' + amount,
    'Confirmed by: ' + name + ' <' + email + '>',
    'Payment reference: ' + ref,
    'Submitted: ' + Utilities.formatDate(when, tz, 'yyyy-MM-dd HH:mm:ss'),
    '',
    'This email does not confirm the payment. Open your banking app, match the reference number and amount, then click "Mark as paid" in the dashboard.'
  ].join('\n');
  var opts = { to: to, subject: subject, body: body };
  var m = /^data:image\/(png|jpeg|jpg|webp);base64,([A-Za-z0-9+/=]+)$/.exec(receipt || '');
  if (m) {
    var ext = m[1] === 'jpeg' ? 'jpg' : m[1];
    try { opts.attachments = [Utilities.newBlob(Utilities.base64Decode(m[2]), 'image/' + m[1], 'receipt.' + ext)]; } catch (ignore) {}
  }
  MailApp.sendEmail(opts);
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
    sh.getRange(found.row, col_('status')).setValue('Paid');
    return { ok: true, paid: true, paidAt: now.toISOString() };
  }
  sh.getRange(found.row, col_('paidAt')).setValue('');
  sh.getRange(found.row, col_('status')).setValue('Awaiting check');
  return { ok: true, paid: false, paidAt: '' };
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
