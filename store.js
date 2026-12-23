/*
 * Quotation Maker — data store.
 * Uses the Google Apps Script endpoint in config.js when it is set.
 * Otherwise it uses local demo mode (localStorage, this browser only).
 */
window.QM = (function () {
  'use strict';

  const LS_QUOTES = 'qm_quotes_v1';
  const LS_SETTINGS = 'qm_settings_v1';
  const LS_KEY = 'qm_admin_key';
  const TTL_MS = 30 * 60 * 1000;
  const DEFAULT_SETTINGS = { companyName: '', mailSender: '', logo: '', qrImage: '', qrLabel: 'Scan to pay', currency: '₱' };

  function endpoint() {
    return ((window.QM_CONFIG && window.QM_CONFIG.endpoint) || '').trim();
  }
  function isRemote() { return !!endpoint(); }
  function defaultQr() { return ((window.QM_CONFIG && window.QM_CONFIG.qrImage) || '').trim(); }
  function adminKey() { try { return localStorage.getItem(LS_KEY) || ''; } catch (e) { return ''; } }
  function setAdminKey(k) { try { localStorage.setItem(LS_KEY, k || ''); } catch (e) {} }

  function loadJSON(key, fallback) {
    try { const v = JSON.parse(localStorage.getItem(key)); return v == null ? fallback : v; } catch (e) { return fallback; }
  }
  function saveJSON(key, value) { try { localStorage.setItem(key, JSON.stringify(value)); } catch (e) {} }
  function localSettings() { return Object.assign({}, DEFAULT_SETTINGS, loadJSON(LS_SETTINGS, {})); }
  function localQuotes() { return loadJSON(LS_QUOTES, []); }
  function saveLocalQuotes(list) { saveJSON(LS_QUOTES, list); }

  function uid() {
    const chars = 'abcdefghijkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    const buf = new Uint8Array(20);
    (window.crypto || window.msCrypto).getRandomValues(buf);
    let s = '';
    for (let i = 0; i < buf.length; i++) s += chars[buf[i] % chars.length];
    return s;
  }

  function localPublicQuote(q) {
    return {
      id: q.id, quoteNo: q.quoteNo, date: q.date, createdAt: q.createdAt, client: q.client,
      currency: q.currency, items: q.items, total: q.total, expiresAt: q.expiresAt,
      confirmed: !!q.confirmedAt, confirmedAt: q.confirmedAt || '', paid: !!q.paidAt, completed: !!q.completedAt,
      confirmName: q.confirmedAt ? q.confirmName : '', paymentRef: q.confirmedAt ? q.paymentRef : ''
    };
  }

  async function remote(payload) {
    let res;
    try {
      res = await fetch(endpoint(), {
        method: 'POST',
        redirect: 'follow',
        headers: { 'Content-Type': 'text/plain;charset=utf-8' },
        body: JSON.stringify(payload)
      });
    } catch (e) { return { ok: false, error: 'network' }; }
    let text = '';
    try { text = await res.text(); } catch (e) { return { ok: false, error: 'network' }; }
    try { return JSON.parse(text); } catch (e) { return { ok: false, error: 'bad_endpoint' }; }
  }

  async function getPublic(id) {
    if (isRemote()) {
      let text;
      try {
        const r = await fetch(endpoint() + '?action=public&id=' + encodeURIComponent(id) + '&t=' + Date.now(), { method: 'GET', redirect: 'follow' });
        text = await r.text();
      } catch (e) { return { ok: false, error: 'network' }; }
      try { return JSON.parse(text); } catch (e) { return { ok: false, error: 'bad_endpoint' }; }
    }
    const list = localQuotes();
    const q = list.find((x) => x.id === id);
    const company = localSettings();
    if (!q) return { ok: false, error: 'not_found', company };
    if (q.confirmedAt) return { ok: true, quote: localPublicQuote(q), company };
    const now = Date.now();
    if (!q.openedAt) {
      q.openedAt = new Date(now).toISOString();
      q.expiresAt = new Date(now + TTL_MS).toISOString();
      q.status = 'Opened';
      saveLocalQuotes(list);
    }
    if (now > Date.parse(q.expiresAt)) {
      if (q.status !== 'Expired') { q.status = 'Expired'; saveLocalQuotes(list); }
      return { ok: false, error: 'expired', company };
    }
    return { ok: true, quote: localPublicQuote(q), company };
  }

  async function createQuote(quote) {
    if (isRemote()) return remote({ action: 'create', key: adminKey(), quote });
    const list = localQuotes();
    const id = uid();
    const total = (quote.items || []).reduce((s, c) => s + (c.items || []).reduce((a, it) => a + (Number(it.price) || 0), 0), 0);
    list.push(Object.assign({
      id, createdAt: new Date().toISOString(), total: Math.round(total * 100) / 100, openedAt: '', expiresAt: '', status: 'Not opened',
      confirmName: '', confirmEmail: '', confirmedAt: '', paymentRef: '', receiptImage: '', paidAt: '', completedAt: ''
    }, quote));
    saveLocalQuotes(list);
    return { ok: true, id };
  }

  async function confirm(id, info) {
    if (isRemote()) return remote({ action: 'confirm', id, name: info.name, email: info.email, ref: info.ref || '', receipt: info.receipt || '' });
    const list = localQuotes();
    const q = list.find((x) => x.id === id);
    if (!q) return { ok: false, error: 'not_found' };
    if (q.confirmedAt) return { ok: false, error: 'already_confirmed' };
    const ref = String(info.ref || '').trim().slice(0, 80);
    if (!ref) return { ok: false, error: 'invalid_ref' };
    const now = Date.now();
    if (!q.openedAt || now > Date.parse(q.expiresAt)) return { ok: false, error: 'expired' };
    q.confirmName = String(info.name || '').trim();
    q.confirmEmail = String(info.email || '').trim();
    q.confirmedAt = new Date(now).toISOString();
    q.paymentRef = ref;
    q.receiptImage = String(info.receipt || '').slice(0, 49000);
    q.paidAt = '';
    q.completedAt = '';
    q.status = 'Awaiting check';
    saveLocalQuotes(list);
    return { ok: true, confirmedAt: q.confirmedAt, paid: false };
  }

  async function markPaid(id, paid) {
    if (isRemote()) return remote({ action: 'markPaid', key: adminKey(), id, paid: !!paid });
    const list = localQuotes();
    const q = list.find((x) => x.id === id);
    if (!q) return { ok: false, error: 'not_found' };
    if (!q.confirmedAt) return { ok: false, error: 'not_confirmed' };
    if (paid) {
      q.paidAt = new Date().toISOString();
      if (!q.completedAt) q.status = 'Paid';
    } else {
      q.paidAt = '';
      q.completedAt = '';
      q.status = 'Awaiting check';
    }
    saveLocalQuotes(list);
    return { ok: true, paid: !!paid, paidAt: q.paidAt };
  }

  async function markComplete(id, complete) {
    if (isRemote()) return remote({ action: 'markComplete', key: adminKey(), id, complete: !!complete });
    const list = localQuotes();
    const q = list.find((x) => x.id === id);
    if (!q) return { ok: false, error: 'not_found' };
    if (complete && !q.paidAt) return { ok: false, error: 'not_paid' };
    if (complete) {
      q.completedAt = new Date().toISOString();
      q.status = 'Completed';
    } else {
      q.completedAt = '';
      q.status = q.paidAt ? 'Paid' : 'Awaiting check';
    }
    saveLocalQuotes(list);
    return { ok: true, completed: !!complete, completedAt: q.completedAt };
  }

  async function listQuotes() {
    if (isRemote()) return remote({ action: 'list', key: adminKey() });
    const list = localQuotes().slice().sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
    return { ok: true, quotes: list };
  }

  async function saveSettings(settings) {
    if (isRemote()) return remote({ action: 'saveSettings', key: adminKey(), settings });
    const next = Object.assign({}, localSettings(), settings, { updatedAt: new Date().toISOString() });
    saveJSON(LS_SETTINGS, next);
    return { ok: true, settings: next };
  }

  async function getSettings() {
    if (isRemote()) return remote({ action: 'getSettings', key: adminKey() });
    return { ok: true, settings: localSettings() };
  }

  async function renewLink(id) {
    if (isRemote()) return remote({ action: 'renew', key: adminKey(), id });
    const list = localQuotes();
    const q = list.find((x) => x.id === id);
    if (!q) return { ok: false, error: 'not_found' };
    if (q.confirmedAt) return { ok: false, error: 'already_confirmed' };
    q.openedAt = '';
    q.expiresAt = '';
    q.status = 'Not opened';
    saveLocalQuotes(list);
    return { ok: true };
  }

  /* ---------- Image helpers ---------- */
  function loadImage(src) {
    return new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = () => reject(new Error('image'));
      img.src = src;
    });
  }
  function drawImage(img, maxDim, quality, png) {
    const w0 = img.naturalWidth || img.width;
    const h0 = img.naturalHeight || img.height;
    const scale = Math.min(1, maxDim / Math.max(w0, h0));
    const w = Math.max(1, Math.round(w0 * scale));
    const h = Math.max(1, Math.round(h0 * scale));
    const c = document.createElement('canvas');
    c.width = w; c.height = h;
    const ctx = c.getContext('2d');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, w, h);
    ctx.drawImage(img, 0, 0, w, h);
    return png ? c.toDataURL('image/png') : c.toDataURL('image/jpeg', quality);
  }
  function fitImage(img, opts) {
    opts = opts || {};
    const maxChars = opts.maxChars || 46000;
    let dim = opts.maxDim || 420;
    let out = opts.png ? drawImage(img, dim, 1, true) : drawImage(img, dim, opts.quality || 0.85, false);
    if (out.length <= maxChars) return out;
    let q = opts.png ? 0.86 : (opts.quality || 0.85);
    out = drawImage(img, dim, q, false);
    for (let i = 0; i < 7 && out.length > maxChars; i++) {
      q = Math.max(0.45, q - 0.08);
      dim = Math.round(dim * 0.85);
      out = drawImage(img, dim, q, false);
    }
    return out;
  }
  async function compressFile(file, opts) {
    const url = URL.createObjectURL(file);
    try {
      const img = await loadImage(url);
      return fitImage(img, opts);
    } finally {
      URL.revokeObjectURL(url);
    }
  }
  async function shrinkDataUrl(dataUrl, maxDim, quality, maxChars) {
    const img = await loadImage(dataUrl);
    return fitImage(img, { maxDim, quality, maxChars });
  }

  return {
    isRemote, defaultQr, setAdminKey, adminKey,
    getPublic, createQuote, confirm, markPaid, markComplete, listQuotes, saveSettings, getSettings, renewLink,
    compressFile, shrinkDataUrl
  };
})();
