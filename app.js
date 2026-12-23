/* Quotation Maker — admin dashboard + client quotation page. */
(function () {
  'use strict';

  const $ = (sel, root) => (root || document).querySelector(sel);
  const $$ = (sel, root) => Array.prototype.slice.call((root || document).querySelectorAll(sel));
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  const DEFAULT_SETTINGS = { companyName: '', mailSender: '', logo: '', qrImage: '', qrLabel: 'Scan to pay', currency: '₱' };

  const state = {
    tab: 'new',
    settings: Object.assign({}, DEFAULT_SETTINGS),
    connected: true,
    connError: '',
    client: '',
    quoteNo: '',
    date: '',
    categories: [],
    quotes: [],
    expanded: null,
    renewedId: '',
    renewedLink: '',
    lastLink: '',
    lastLinkNote: ''
  };
  let timerId = null;

  /* ---------- Small helpers ---------- */
  function todayISO() {
    const d = new Date();
    return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
  }
  function blankCategory() { return { name: '', items: [{ name: '', price: '' }] }; }
  function money(n, cur) {
    const num = Number(n) || 0;
    return (cur || '₱') + num.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  }
  function parsePrice(v) {
    const n = parseFloat(String(v == null ? '' : v).replace(/[^0-9.]/g, ''));
    return isFinite(n) ? n : 0;
  }
  function sanitizePriceInput(v) {
    return String(v || '').replace(/[^0-9.]/g, '').replace(/(\..*)\./g, '$1');
  }
  function fmtDate(dateStr) {
    if (!dateStr) return '—';
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(dateStr));
    const d = m ? new Date(+m[1], +m[2] - 1, +m[3]) : new Date(dateStr);
    if (isNaN(d)) return String(dateStr);
    return d.toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric' });
  }
  function fmtDateTime(iso) {
    if (!iso) return '—';
    const d = new Date(iso);
    if (isNaN(d)) return String(iso);
    return d.toLocaleString('en-US', { month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' });
  }
  function sumBy(list, key) { return list.reduce((s, q) => s + (Number(q[key]) || 0), 0); }

  let toastTimer = null;
  function toast(msg) {
    const el = $('#toast');
    el.textContent = msg;
    el.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { el.hidden = true; }, 2800);
  }
  async function copyText(text) {
    try {
      if (navigator.clipboard && window.isSecureContext) { await navigator.clipboard.writeText(text); return true; }
    } catch (e) { /* fall through */ }
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.setAttribute('readonly', '');
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand('copy');
      document.body.removeChild(ta);
      return ok;
    } catch (e) { return false; }
  }
  function copyLinkToClipboard(link) {
    return copyText(link).then((ok) => { toast(ok ? 'Link copied' : 'Could not copy. Select the link and copy it.'); });
  }

  function errorText(code) {
    switch (code) {
      case 'unauthorized': return 'Admin key is missing or wrong. Enter it in the Company tab.';
      case 'network': return 'Could not reach the Google Sheet. Check your connection and the endpoint in config.js.';
      case 'bad_endpoint': return 'The endpoint did not return data. Redeploy the Apps Script as a Web app with access set to Anyone.';
      case 'empty_quote': return 'Add at least one item or service.';
      case 'invalid_ref': return 'Enter the payment reference number from your receipt.';
      case 'invalid_image': return 'The image is too large. Use a smaller screenshot.';
      case 'not_confirmed': return 'Confirm the quotation first.';
      case 'not_paid': return 'Mark the payment as paid first.';
      default: return 'Something went wrong. Please try again.';
    }
  }

  /* ---------- Quotation document ---------- */
  function quoteDocHTML(q, company, opts) {
    opts = opts || {};
    const cur = q.currency || company.currency || '₱';
    const client = String(q.client || '').trim();
    const items = q.items || [];
    let rows = '';
    items.forEach((cat) => {
      if (cat.name) rows += `<tr class="cat"><td colspan="2">${esc(cat.name)}</td></tr>`;
      (cat.items || []).forEach((it) => {
        rows += `<tr><td>${esc(it.name)}</td><td class="num">${esc(money(it.price, cur))}</td></tr>`;
      });
    });
    if (!rows) rows = `<tr><td class="doc-empty">Item or service</td><td class="num doc-empty">${esc(money(0, cur))}</td></tr>`;
    const total = items.reduce((s, c) => s + (c.items || []).reduce((a, it) => a + (Number(it.price) || 0), 0), 0);

    let forHTML = '';
    if (client) forHTML = `<div class="doc-for"><span class="label">Prepared for</span><div class="doc-client">${esc(client)}</div></div>`;
    else if (opts.preview) forHTML = `<div class="doc-for"><span class="label">Prepared for</span><div class="doc-client ph">Client name</div></div>`;

    const companyName = company.companyName || (opts.preview ? 'Company name' : '');
    const logo = company.logo ? `<img class="doc-logo" src="${esc(company.logo)}" alt="">` : '';

    return `<article class="doc">
      <header class="doc-head">
        <div class="doc-brand">${logo}<div class="doc-company${company.companyName ? '' : ' ph'}">${esc(companyName || 'Company name')}</div></div>
        <div class="doc-meta">
          <h2 class="doc-title">Quotation</h2>
          <dl>
            <div><dt>No.</dt><dd>${esc(q.quoteNo || '—')}</dd></div>
            <div><dt>Date</dt><dd>${esc(fmtDate(q.date))}</dd></div>
          </dl>
        </div>
      </header>
      ${forHTML}
      <table class="doc-table">
        <thead><tr><th>Item / Service</th><th class="num">Price</th></tr></thead>
        <tbody>${rows}</tbody>
      </table>
      <div class="doc-total"><span class="label">Total</span><span class="amount">${esc(money(total, cur))}</span></div>
      <footer class="doc-foot"><div class="doc-thanks">Thank you.</div></footer>
    </article>`;
  }

  /* ---------- Admin: builder ---------- */
  function builderTotal() {
    let t = 0;
    state.categories.forEach((c) => c.items.forEach((it) => { t += parsePrice(it.price); }));
    return t;
  }
  function collectItems() {
    const out = [];
    for (const c of state.categories) {
      const items = [];
      for (const it of c.items) {
        const name = String(it.name || '').trim();
        const priceStr = String(it.price || '').trim();
        if (!name && !priceStr) continue;
        if (!name) throw new Error('Every item with a price needs a name.');
        const price = parsePrice(it.price);
        if (!(price > 0)) throw new Error('"' + name + '" needs a price greater than 0.');
        items.push({ name, price: Math.round(price * 100) / 100 });
      }
      if (items.length) out.push({ name: String(c.name || '').trim(), items });
    }
    if (!out.length) throw new Error('Add at least one item or service.');
    return out;
  }
  function currentQuote() {
    const items = state.categories.map((c) => ({
      name: String(c.name || '').trim(),
      items: c.items
        .filter((it) => String(it.name || '').trim() || String(it.price || '').trim())
        .map((it) => ({ name: it.name, price: parsePrice(it.price) }))
    })).filter((c) => c.items.length);
    return {
      quoteNo: state.quoteNo,
      date: state.date,
      client: state.client,
      currency: state.settings.currency,
      items
    };
  }
  // Random but systematic: Q-<year>-<6 random letters/digits> (no 0/O/1/I/L).
  const QN_CHARS = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';
  function randQuoteNo() {
    const buf = new Uint32Array(6);
    (window.crypto || window.msCrypto).getRandomValues(buf);
    let code = '';
    for (let i = 0; i < buf.length; i++) code += QN_CHARS[buf[i] % QN_CHARS.length];
    return 'Q-' + new Date().getFullYear() + '-' + code;
  }
  function nextQuoteNo(quotes) {
    const taken = {};
    (quotes || []).forEach((q) => { if (q && q.quoteNo) taken[q.quoteNo] = true; });
    let qn = randQuoteNo();
    for (let i = 0; taken[qn] && i < 20; i++) qn = randQuoteNo();
    return qn;
  }
  function buildLink(id) {
    return location.href.split(/[?#]/)[0] + '?q=' + encodeURIComponent(id);
  }

  // Company profile for display: the default QR from config.js is used when no custom QR is uploaded.
  function docCompany() {
    const s = Object.assign({}, state.settings);
    if (!s.qrImage) s.qrImage = QM.defaultQr();
    return s;
  }

  function updatePreview() {
    $('#preview').innerHTML = quoteDocHTML(currentQuote(), docCompany(), { preview: true });
    $('#builderTotal').textContent = money(builderTotal(), state.settings.currency);
  }

  function renderCats() {
    const cur = state.settings.currency || '₱';
    $('#cats').innerHTML = state.categories.map((cat, ci) => `
      <div class="cat-block">
        <div class="cat-head">
          <input type="text" data-c="${ci}" data-field="name" placeholder="Category name (e.g. Services)" value="${esc(cat.name)}" autocomplete="off" maxlength="60">
          <button type="button" class="icon-btn" data-act="del-cat" data-c="${ci}" title="Remove category" aria-label="Remove category">×</button>
        </div>
        ${cat.items.map((it, ii) => `
          <div class="item-row">
            <input type="text" data-c="${ci}" data-i="${ii}" data-field="name" placeholder="Item or service" value="${esc(it.name)}" autocomplete="off" maxlength="160">
            <div class="price-wrap">
              <span class="cur">${esc(cur)}</span>
              <input type="text" inputmode="decimal" data-c="${ci}" data-i="${ii}" data-field="price" placeholder="0.00" value="${esc(it.price)}" autocomplete="off">
            </div>
            <button type="button" class="icon-btn" data-act="del-item" data-c="${ci}" data-i="${ii}" title="Remove item" aria-label="Remove item">×</button>
          </div>`).join('')}
        <button type="button" class="link-btn" data-act="add-item" data-c="${ci}">+ Add item or service</button>
      </div>`).join('');
    updatePreview();
  }
  function focusLastItem(ci) {
    const blocks = $$('#cats .cat-block');
    const block = blocks[ci];
    if (!block) return;
    const rows = $$('.item-row input[data-field="name"]', block);
    if (rows.length) rows[rows.length - 1].focus();
  }

  function renderLinkBox() {
    const box = $('#linkBox');
    if (!state.lastLink) { box.innerHTML = ''; return; }
    box.innerHTML = `<div class="link-box">
      <div class="eyebrow">Client link ready</div>
      <div class="link-row">
        <input id="linkInput" type="text" readonly value="${esc(state.lastLink)}" aria-label="Client link">
        <button type="button" class="btn small" data-act="copy-link">Copy link</button>
        <a class="btn small ghost" href="${esc(state.lastLink)}" target="_blank" rel="noopener">Open</a>
      </div>
      <p class="hint">${state.lastLinkNote ? esc(state.lastLinkNote) : 'Send this link to your client. The 30-minute timer starts when the client first opens it.'}</p>
    </div>`;
  }

  async function handleGenerate() {
    const errEl = $('#builderError');
    errEl.hidden = true;
    let items;
    try { items = collectItems(); } catch (e) { errEl.textContent = e.message; errEl.hidden = false; return; }

    const quoteNo = state.quoteNo || nextQuoteNo(state.quotes);
    const date = $('#dateInput').value || todayISO();
    const client = $('#clientInput').value.trim();
    const btn = $('#generateBtn');
    btn.disabled = true;
    btn.textContent = 'Generating…';

    const total = Math.round(items.reduce((s, c) => s + c.items.reduce((a, it) => a + (Number(it.price) || 0), 0), 0) * 100) / 100;
    let res;
    try {
      res = await QM.createQuote({ quoteNo, date, client, currency: state.settings.currency, items, total });
    } catch (e) { res = { ok: false, error: 'network' }; }

    btn.disabled = false;
    btn.textContent = 'Generate client link';

    if (!res || !res.ok) {
      errEl.textContent = errorText(res && res.error);
      errEl.hidden = false;
      if (res && res.error === 'unauthorized') { state.connected = false; state.connError = 'unauthorized'; updateConnUI(); }
      return;
    }

    state.client = client;
    state.date = date;
    state.lastLink = buildLink(res.id);
    state.lastLinkNote = QM.isRemote() ? '' : 'Demo mode: this link only works in this browser. Add your Apps Script URL to config.js to share links with clients.';
    state.quotes = state.quotes.concat([{ quoteNo, createdAt: new Date().toISOString() }]);
    state.quoteNo = nextQuoteNo(state.quotes);
    $('#quoteNoInput').value = state.quoteNo;
    renderLinkBox();
    updatePreview();
    loadQuotes(true);
  }

  function startNew() {
    state.categories = [blankCategory()];
    state.client = '';
    state.quoteNo = nextQuoteNo(state.quotes);
    state.date = todayISO();
    state.lastLink = '';
    state.lastLinkNote = '';
    $('#clientInput').value = '';
    $('#quoteNoInput').value = state.quoteNo;
    $('#dateInput').value = state.date;
    $('#builderError').hidden = true;
    renderLinkBox();
    renderCats();
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  /* ---------- Admin: connection + company ---------- */
  function connInfo() {
    if (!QM.isRemote()) return { label: 'Local demo', detail: 'local', ok: true };
    if (state.connected) return { label: 'Google Sheet · Connected', detail: 'connected', ok: true };
    if (state.connError === 'unauthorized') return { label: 'Google Sheet · Key needed', detail: 'unauthorized', ok: false };
    return { label: 'Google Sheet · Not connected', detail: 'error', ok: false };
  }
  function updateConnUI() {
    const info = connInfo();
    $('#connBtn').textContent = info.label;
    const badge = $('#connBadge');
    badge.textContent = info.detail === 'connected' ? 'Connected' : info.detail === 'local' ? 'Local demo' : 'Not connected';
    badge.className = 'conn-badge' + (info.ok && info.detail === 'connected' ? ' ok' : '');

    const st = $('#connStatus');
    if (info.detail === 'local') {
      st.innerHTML = 'Local demo mode is active because <code>config.js</code> has no <code>endpoint</code>. Quotations and confirmations are saved only in this browser. To send links to clients and save confirmations in Google Sheets, connect your Apps Script using the steps below.';
    } else if (info.detail === 'connected') {
      st.innerHTML = 'Connected to Google Sheets. Quotations, links, settings and client confirmations are saved in your spreadsheet.';
    } else if (info.detail === 'unauthorized') {
      st.innerHTML = 'The endpoint is set in <code>config.js</code>. Enter the correct admin key to connect. It must match <code>ADMIN_KEY</code> in the Apps Script.';
    } else {
      st.innerHTML = 'The endpoint is set in <code>config.js</code>, but the connection failed. Check the URL, the internet connection, and that the Web app is deployed with access set to <b>Anyone</b>.';
    }

    const notice = $('#adminNotice');
    if (info.detail === 'unauthorized' || info.detail === 'error') {
      notice.hidden = false;
      notice.innerHTML = `<span>${info.detail === 'unauthorized' ? 'Your admin key is needed to connect to the Google Sheet.' : 'The Google Sheet connection failed.'}</span><button type="button" class="btn ghost small" data-act="tab" data-tab="company">Open Company</button>`;
    } else {
      notice.hidden = true;
    }
  }

  function renderCompanyForm() {
    const s = state.settings;
    $('#coName').value = s.companyName || '';
    $('#mailSender').value = s.mailSender || '';
    $('#qrLabel').value = s.qrLabel || '';
    $('#currency').value = s.currency || '₱';
    $('#adminKey').value = QM.adminKey();
    $('#logoThumb').innerHTML = s.logo ? `<img src="${esc(s.logo)}" alt="Logo">` : '<span class="thumb-empty">No logo</span>';
    const defQr = QM.defaultQr();
    const qrSrc = s.qrImage || defQr;
    $('#qrThumb').innerHTML = qrSrc ? `<img src="${esc(qrSrc)}" alt="QR code">` : '<span class="thumb-empty">No QR code</span>';
    $('#qrRemove').hidden = !s.qrImage;
    const note = $('#qrDefaultNote');
    note.hidden = !(!s.qrImage && defQr);
    if (!s.qrImage && defQr) note.textContent = 'Using the default QR from config.js. Upload an image to replace it.';
  }

  function applySettings(res) {
    state.settings = Object.assign({}, DEFAULT_SETTINGS, (res && res.settings) || {});
    state.connected = true;
    state.connError = '';
    renderCompanyForm();
    renderCats();
    updateConnUI();
  }

  async function handleSaveProfile() {
    const payload = {
      companyName: $('#coName').value.trim(),
      mailSender: $('#mailSender').value.trim(),
      qrLabel: $('#qrLabel').value.trim() || 'Scan to pay',
      currency: ($('#currency').value.trim() || '₱').slice(0, 3),
      logo: state.settings.logo || '',
      qrImage: state.settings.qrImage || ''
    };
    let res;
    try { res = await QM.saveSettings(payload); } catch (e) { res = { ok: false, error: 'network' }; }
    if (res && res.ok) {
      applySettings(res);
      toast('Company profile saved');
    } else {
      const code = res && res.error;
      if (code === 'unauthorized') { state.connected = false; state.connError = 'unauthorized'; updateConnUI(); toast('Enter the correct admin key first.'); }
      else toast(errorText(code));
    }
  }

  async function handleSaveKey() {
    QM.setAdminKey($('#adminKey').value.trim());
    if (!QM.isRemote()) { toast('Saved. Local demo mode is active because config.js has no endpoint.'); return; }
    let res;
    try { res = await QM.getSettings(); } catch (e) { res = { ok: false, error: 'network' }; }
    if (res && res.ok) {
      state.settings = Object.assign({}, DEFAULT_SETTINGS, res.settings || {});
      state.connected = true;
      state.connError = '';
      renderCompanyForm();
      renderCats();
      updateConnUI();
      toast('Connected to Google Sheets');
      await loadQuotes();
    } else {
      state.connected = false;
      state.connError = (res && res.error) || 'network';
      updateConnUI();
      toast(state.connError === 'unauthorized' ? 'That key does not match the Apps Script.' : errorText(state.connError));
    }
  }

  async function handleCopyScript() {
    let code = '';
    try {
      const r = await fetch('apps-script/Code.gs', { cache: 'no-store' });
      if (r.ok) code = await r.text();
    } catch (e) { /* ignore */ }
    if (!code) { toast('Open apps-script/Code.gs in the project folder and copy its contents.'); return; }
    const ok = await copyText(code);
    toast(ok ? 'Apps Script code copied' : 'Copy failed. Open apps-script/Code.gs instead.');
  }

  async function onLogoFile(ev) {
    const file = ev.target.files && ev.target.files[0];
    ev.target.value = '';
    if (!file) return;
    if (!/^image\//.test(file.type)) { toast('Choose an image file.'); return; }
    try {
      state.settings.logo = await QM.compressFile(file, { maxDim: 420, quality: 0.85 });
      renderCompanyForm();
      toast('Logo ready. Click "Save profile" to keep it.');
    } catch (e) { toast('Could not read that image.'); }
  }
  async function onQrFile(ev) {
    const file = ev.target.files && ev.target.files[0];
    ev.target.value = '';
    if (!file) return;
    if (!/^image\//.test(file.type)) { toast('Choose an image file.'); return; }
    try {
      state.settings.qrImage = await QM.compressFile(file, { maxDim: 720, png: true, quality: 0.9 });
      renderCompanyForm();
      toast('QR code ready. Click "Save profile" to keep it.');
    } catch (e) { toast('Could not read that image.'); }
  }

  /* ---------- Admin: tabs + quotes ---------- */
  function setTab(tab) {
    state.tab = tab;
    $$('.tab-btn').forEach((b) => b.classList.toggle('is-active', b.dataset.tab === tab));
    ['new', 'quotes', 'company'].forEach((t) => { $('#tab-' + t).hidden = t !== tab; });
    if (tab === 'quotes') { renderDashboard(); loadQuotes(); }
    if (tab === 'new') updatePreview();
  }

  async function loadQuotes(silent) {
    let res;
    try { res = await QM.listQuotes(); } catch (e) { res = { ok: false, error: 'network' }; }
    if (res && res.ok) {
      state.quotes = res.quotes || [];
      if (!state.connected) { state.connected = true; state.connError = ''; }
    } else {
      state.connected = false;
      state.connError = (res && res.error) || 'network';
      if (!silent && state.connError !== 'unauthorized') toast(errorText(state.connError));
    }
    updateConnUI();
    if (state.tab === 'quotes') renderDashboard();
    if (state.tab === 'new' && !state.quoteNo) {
      state.quoteNo = nextQuoteNo(state.quotes);
      $('#quoteNoInput').value = state.quoteNo;
      updatePreview();
    }
  }

  function quoteStatus(q) {
    if (q.completedAt) return 'Completed';
    if (q.paidAt) return 'Paid';
    if (q.confirmedAt) return 'Awaiting check';
    if (!q.openedAt) return 'Not opened';
    return Date.now() < Date.parse(q.expiresAt) ? 'Open' : 'Expired';
  }

  function statCard(label, amount, cur, sub) {
    return `<div class="stat"><div class="eyebrow">${esc(label)}</div><div class="big">${esc(money(amount, cur))}</div><div class="sub">${esc(sub)}</div></div>`;
  }

  function quoteDetailsHTML(q) {
    const cur = q.currency || state.settings.currency || '₱';
    const st = quoteStatus(q);
    const itemsHTML = (q.items || []).map((cat) => (
      (cat.name ? `<div class="d-cat">${esc(cat.name)}</div>` : '') +
      (cat.items || []).map((it) => `<div class="d-item"><span>${esc(it.name)}</span><span>${esc(money(it.price, cur))}</span></div>`).join('')
    )).join('');
    const timeline = `
      <div class="d-line"><span>Created</span><b>${esc(fmtDateTime(q.createdAt))}</b></div>
      <div class="d-line"><span>Link first opened</span><b>${esc(q.openedAt ? fmtDateTime(q.openedAt) : 'Not yet')}</b></div>
      <div class="d-line"><span>Link expires</span><b>${esc(q.expiresAt ? fmtDateTime(q.expiresAt) : 'Starts on first open')}</b></div>
      <div class="d-line"><span>Confirmed</span><b>${esc(q.confirmedAt ? fmtDateTime(q.confirmedAt) : 'Not yet')}</b></div>
      <div class="d-line"><span>Payment checked</span><b>${esc(q.paidAt ? fmtDateTime(q.paidAt) : 'Not yet')}</b></div>
      <div class="d-line"><span>Order completed</span><b>${esc(q.completedAt ? fmtDateTime(q.completedAt) : 'Not yet')}</b></div>`;
    const person = q.confirmedAt ? `
      <div class="d-line"><span>Name</span><b>${esc(q.confirmName || '—')}</b></div>
      <div class="d-line"><span>Email</span><b>${esc(q.confirmEmail || '—')}</b></div>
      <div class="d-line"><span>Reference no.</span><b>${esc(q.paymentRef || '—')}</b></div>` : '';
    const receipt = q.receiptImage ? `<div class="d-receipt">
        <div class="eyebrow">Payment receipt</div>
        <a href="${esc(q.receiptImage)}" target="_blank" rel="noopener" title="Open full size"><img src="${esc(q.receiptImage)}" alt="Payment receipt"></a>
        <span class="hint">Click the image to view full size</span>
      </div>` : '';
    const renewed = state.renewedId === q.id && state.renewedLink ? `<div class="renewed-link">
        <div class="eyebrow">Renewed link</div>
        <div class="link-row">
          <input type="text" readonly value="${esc(state.renewedLink)}" aria-label="Renewed client link">
          <button type="button" class="btn small" data-act="copy-link" data-link="${esc(state.renewedLink)}">Copy link</button>
        </div>
        <p class="hint">The 30-minute timer starts when the client opens it.</p>
      </div>` : '';
    let renew = '';
    if (q.confirmedAt) {
      const paid = !!q.paidAt;
      const done = !!q.completedAt;
      const paidBtn = `<button type="button" class="btn${paid ? ' ghost' : ''} small" data-act="toggle-paid" data-id="${esc(q.id)}" data-paid="${paid ? '0' : '1'}">${paid ? 'Mark as unpaid' : 'Mark as paid'}</button>`;
      const doneBtn = paid ? `<button type="button" class="btn${done ? ' ghost' : ''} small" data-act="toggle-complete" data-id="${esc(q.id)}" data-complete="${done ? '0' : '1'}">${done ? 'Mark as not complete' : 'Mark as complete'}</button>` : '';
      const hint = done ? 'Order completed.' : paid ? 'Payment checked. Mark it complete when the work is done.' : 'Check the reference number and receipt in your banking app, then mark it paid.';
      renew = `<div class="d-actions">
        <div class="d-btn-row">${paidBtn}${doneBtn}</div>
        <span class="hint">${hint}</span>
      </div>`;
    } else {
      renew = `<div class="d-actions">
        <button type="button" class="btn ghost small" data-act="renew-quote" data-id="${esc(q.id)}">${st === 'Expired' ? 'Renew link (new 30 minutes)' : 'Reset link timer'}</button>
        <span class="hint">Resets the 30-minute timer and copies the link again.</span>
      </div>`;
    }
    return `<div class="detail-grid">
        <div>
          <div class="eyebrow">Items</div>
          <div class="d-items">${itemsHTML || '<div class="hint">No items.</div>'}</div>
        </div>
        <div>
          <div class="eyebrow">Timeline &amp; confirmation</div>
          ${timeline}${person}
          ${renewed}
        </div>
      </div>
      ${(renew || receipt) ? `<div class="d-foot">${renew}${receipt}</div>` : ''}`;
  }

  function renderDashboard() {
    if (!$('#dashStats')) return;
    const cur = state.settings.currency || '₱';
    const now = new Date();
    const monthKey = (d) => d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0');
    const thisKey = monthKey(now);
    const quotes = state.quotes || [];
    const paid = quotes.filter((q) => q.paidAt);
    const awaiting = quotes.filter((q) => q.confirmedAt && !q.paidAt);
    const pending = quotes.filter((q) => !q.confirmedAt && quoteStatus(q) !== 'Expired');
    const paidMonth = paid.filter((q) => monthKey(new Date(q.paidAt)) === thisKey);
    const pl = (n) => n + (n === 1 ? ' quotation' : ' quotations');

    $('#dashStats').innerHTML =
      statCard('Paid this month', sumBy(paidMonth, 'total'), cur, pl(paidMonth.length)) +
      statCard('Awaiting verification', sumBy(awaiting, 'total'), cur, awaiting.length ? pl(awaiting.length) + ' to check' : 'No payments to check') +
      statCard('Open links', sumBy(pending, 'total'), cur, pending.length ? pl(pending.length) + ' waiting for confirmation' : 'No open links') +
      statCard('All-time paid', sumBy(paid, 'total'), cur, pl(paid.length));

    // Monthly totals: paid quotations, grouped by the month the payment was checked
    const months = {};
    paid.forEach((q) => {
      const d = new Date(q.paidAt);
      const k = monthKey(d);
      if (!months[k]) months[k] = { key: k, label: d.toLocaleDateString('en-US', { month: 'long', year: 'numeric' }), count: 0, total: 0 };
      months[k].count += 1;
      months[k].total += Number(q.total) || 0;
    });
    const monthRows = Object.keys(months).sort().reverse();
    $('#dashMonthly').innerHTML = `<div class="panel-head"><div><div class="eyebrow">Totals</div><h2 class="panel-title">Monthly paid totals</h2></div><span class="hint">Paid and checked quotations, by month</span></div>` +
      (monthRows.length
        ? `<div class="tbl-wrap"><table class="tbl">
            <thead><tr><th>Month</th><th class="num">Paid</th><th class="num">Total</th></tr></thead>
            <tbody>
              ${monthRows.map((k) => `<tr><td class="strong">${esc(months[k].label)}</td><td class="num">${months[k].count}</td><td class="num">${esc(money(months[k].total, cur))}</td></tr>`).join('')}
              <tr class="total-row"><td>All time</td><td class="num">${paid.length}</td><td class="num">${esc(money(sumBy(paid, 'total'), cur))}</td></tr>
            </tbody>
          </table></div>`
        : '<div class="empty">No paid quotations yet. Mark a confirmed quotation as paid to count it here.</div>');

    // Transactions
    const listRows = quotes.map((q) => {
      const st = quoteStatus(q);
      const count = (q.items || []).reduce((n, c) => n + ((c.items || []).length), 0);
      const open = state.expanded === q.id;
      return `<tr class="q-row${open ? ' is-open' : ''}" data-act="toggle-quote" data-id="${esc(q.id)}">
          <td class="strong">${esc(q.quoteNo || '—')}</td>
          <td>${esc(q.client || '—')}</td>
          <td>${esc(fmtDate(q.date))}</td>
          <td class="num">${count}</td>
          <td class="num">${esc(money(q.total, q.currency || cur))}</td>
          <td class="st${(st === 'Paid' || st === 'Completed' || st === 'Awaiting check') ? ' st-confirmed' : ''}">${st}</td>
        </tr>` + (open ? `<tr class="detail-row"><td colspan="6">${quoteDetailsHTML(q)}</td></tr>` : '');
    }).join('');

    $('#dashList').innerHTML = `<div class="panel-head"><div><div class="eyebrow">Records</div><h2 class="panel-title">All quotations</h2></div><span class="hint">${quotes.length} total · click a row for details</span></div>` +
      (quotes.length
        ? `<div class="tbl-wrap"><table class="tbl">
            <thead><tr><th>Quote no.</th><th>Prepared for</th><th>Date</th><th class="num">Items</th><th class="num">Total</th><th>Status</th></tr></thead>
            <tbody>${listRows}</tbody>
          </table></div>`
        : '<div class="empty">No quotations yet. Create one in New quotation.</div>');
  }

  async function handleRenew(id) {
    let res;
    try { res = await QM.renewLink(id); } catch (e) { res = { ok: false, error: 'network' }; }
    if (res && res.ok) {
      const link = buildLink(id);
      state.renewedId = id;
      state.renewedLink = link;
      const ok = await copyText(link);
      toast(ok ? 'Timer reset. Link copied.' : 'Timer reset. The link is shown below.');
      await loadQuotes(true);
      if (state.tab === 'quotes') renderDashboard();
    } else {
      toast(errorText(res && res.error));
    }
  }

  async function handleTogglePaid(id, paid) {
    let res;
    try { res = await QM.markPaid(id, paid); } catch (e) { res = { ok: false, error: 'network' }; }
    if (res && res.ok) {
      toast(paid ? 'Marked as paid' : 'Marked as awaiting check');
      await loadQuotes(true);
      if (state.tab === 'quotes') renderDashboard();
    } else {
      if (res && res.error === 'unauthorized') { state.connected = false; state.connError = 'unauthorized'; updateConnUI(); }
      toast(errorText(res && res.error));
    }
  }

  async function handleToggleComplete(id, complete) {
    let res;
    try { res = await QM.markComplete(id, complete); } catch (e) { res = { ok: false, error: 'network' }; }
    if (res && res.ok) {
      toast(complete ? 'Marked as complete' : 'Marked as not complete');
      await loadQuotes(true);
      if (state.tab === 'quotes') renderDashboard();
    } else {
      if (res && res.error === 'unauthorized') { state.connected = false; state.connError = 'unauthorized'; updateConnUI(); }
      toast(errorText(res && res.error));
    }
  }

  function focusNewestItem() {
    const blocks = $$('#cats .cat-block');
    const block = blocks[blocks.length - 1];
    if (!block) return;
    const rows = $$('.item-row input[data-field="name"]', block);
    if (rows.length) rows[rows.length - 1].focus();
  }

  async function onAdminClick(ev) {
    const el = ev.target.closest('[data-act]');
    if (!el) return;
    const act = el.dataset.act;
    switch (act) {
      case 'tab': setTab(el.dataset.tab); break;
      case 'add-cat': state.categories.push(blankCategory()); renderCats(); focusNewestItem(); break;
      case 'del-cat':
        state.categories.splice(Number(el.dataset.c), 1);
        if (!state.categories.length) state.categories.push(blankCategory());
        renderCats();
        break;
      case 'add-item': {
        const cat = state.categories[Number(el.dataset.c)];
        if (!cat) return;
        cat.items.push({ name: '', price: '' });
        renderCats();
        focusLastItem(Number(el.dataset.c));
        break;
      }
      case 'del-item': {
        const cat = state.categories[Number(el.dataset.c)];
        if (!cat) return;
        cat.items.splice(Number(el.dataset.i), 1);
        if (!cat.items.length) cat.items.push({ name: '', price: '' });
        renderCats();
        break;
      }
      case 'generate': await handleGenerate(); break;
      case 'clear': startNew(); break;
      case 'copy-link': copyLinkToClipboard(el.dataset.link || state.lastLink); break;
      case 'refresh': await loadQuotes(); break;
      case 'toggle-quote':
        state.expanded = state.expanded === el.dataset.id ? null : el.dataset.id;
        renderDashboard();
        break;
      case 'renew-quote': await handleRenew(el.dataset.id); break;
      case 'toggle-paid': await handleTogglePaid(el.dataset.id, el.dataset.paid === '1'); break;
      case 'toggle-complete': await handleToggleComplete(el.dataset.id, el.dataset.complete === '1'); break;
      case 'remove-logo': state.settings.logo = ''; renderCompanyForm(); break;
      case 'remove-qr': state.settings.qrImage = ''; renderCompanyForm(); break;
      case 'save-profile': await handleSaveProfile(); break;
      case 'save-key': await handleSaveKey(); break;
      case 'copy-script': await handleCopyScript(); break;
      default: break;
    }
  }

  function bindAdminEvents() {
    $('#admin').addEventListener('click', onAdminClick);

    $('#cats').addEventListener('input', (ev) => {
      const t = ev.target;
      if (!t.dataset || !t.dataset.field) return;
      const cat = state.categories[Number(t.dataset.c)];
      if (!cat) return;
      if (t.dataset.i === undefined) {
        cat.name = t.value;
      } else {
        const it = cat.items[Number(t.dataset.i)];
        if (!it) return;
        if (t.dataset.field === 'price') {
          const clean = sanitizePriceInput(t.value);
          if (clean !== t.value) t.value = clean;
          it.price = clean;
        } else {
          it.name = t.value;
        }
      }
      updatePreview();
    });
    $('#clientInput').addEventListener('input', (ev) => { state.client = ev.target.value; updatePreview(); });
    $('#dateInput').addEventListener('input', (ev) => { state.date = ev.target.value; updatePreview(); });
    $('#coName').addEventListener('input', (ev) => { state.settings.companyName = ev.target.value; });
    $('#mailSender').addEventListener('input', (ev) => { state.settings.mailSender = ev.target.value; });
    $('#qrLabel').addEventListener('input', (ev) => { state.settings.qrLabel = ev.target.value; });
    $('#currency').addEventListener('input', (ev) => { state.settings.currency = ev.target.value; });
    $('#logoFile').addEventListener('change', onLogoFile);
    $('#qrFile').addEventListener('change', onQrFile);
  }

  async function initAdmin() {
    document.title = 'Quotation Maker';
    $('#admin').hidden = false;
    state.date = todayISO();
    state.quoteNo = nextQuoteNo([]);
    state.categories = [blankCategory()];
    $('#dateInput').value = state.date;
    $('#quoteNoInput').value = state.quoteNo;
    bindAdminEvents();
    renderCats();
    renderCompanyForm();
    updateConnUI();

    let res;
    try { res = await QM.getSettings(); } catch (e) { res = { ok: false, error: 'network' }; }
    if (res && res.ok) {
      state.settings = Object.assign({}, DEFAULT_SETTINGS, res.settings || {});
      state.connected = true;
      state.connError = '';
    } else {
      state.connected = false;
      state.connError = (res && res.error) || 'network';
    }
    renderCompanyForm();
    renderCats();
    updateConnUI();
    if (state.connected) loadQuotes(true);
  }

  /* ---------- Client page ---------- */
  function stopTimer() {
    if (timerId) { clearInterval(timerId); timerId = null; }
  }

  function renderClientMessage(shell, title, text) {
    stopTimer();
    shell.innerHTML = `<div class="client-shell"><div class="client-state">
      <div class="eyebrow">Quotation</div>
      <h2>${esc(title)}</h2>
      <p>${esc(text)}</p>
    </div></div>`;
  }

  function renderClientExpired(shell, company) {
    stopTimer();
    const c = company && company.companyName ? `<b>${esc(company.companyName)}</b>` : 'the sender';
    shell.innerHTML = `<div class="client-shell"><div class="client-state">
      <div class="eyebrow">Link expired</div>
      <h2>This quotation link has expired.</h2>
      <p>Quotation links are valid for 30 minutes after they are first opened. Contact ${c} to request a new link.</p>
    </div></div>`;
  }

  function startTimer(q, company) {
    stopTimer();
    const el = $('#expiryTimer');
    if (!el) return;
    const end = Date.parse(q.expiresAt);
    const tick = () => {
      const left = end - Date.now();
      if (left <= 0) {
        renderClientExpired($('#client'), company);
        return;
      }
      const total = Math.ceil(left / 1000);
      const mm = String(Math.floor(total / 60)).padStart(2, '0');
      const ss = String(total % 60).padStart(2, '0');
      el.textContent = mm + ':' + ss;
    };
    tick();
    timerId = setInterval(tick, 1000);
  }

  function renderClientConfirmed(q, label) {
    let line;
    if (q.completed) {
      line = `Order complete. Thank you${q.confirmName ? ', ' + esc(q.confirmName) : ''}. Your order is done.`;
    } else if (q.paid) {
      line = `Payment received. Thank you${q.confirmName ? ', ' + esc(q.confirmName) : ''}. Your quotation is paid.`;
    } else {
      const who = q.confirmName ? `Confirmed by <b>${esc(q.confirmName)}</b> on ${esc(fmtDateTime(q.confirmedAt))}.` : `This quotation was confirmed on ${esc(fmtDateTime(q.confirmedAt))}.`;
      line = who + ' Your payment is now waiting for verification.';
    }
    $('#confirmSlot').innerHTML = `<section class="confirm-card">
      <div class="eyebrow">${esc(label || (q.completed ? 'Order complete' : q.paid ? 'Payment received' : 'Quotation confirmed'))}</div>
      <p class="confirm-lead">${line}</p>
      ${q.paymentRef ? `<p class="confirm-sub">Payment reference: ${esc(q.paymentRef)}</p>` : ''}
      <p class="confirm-sub">Quotation reference: ${esc(q.quoteNo)}</p>
    </section>`;
  }

  function clientTotal(q) {
    return (q.items || []).reduce((s, c) => s + (c.items || []).reduce((a, it) => a + (Number(it.price) || 0), 0), 0);
  }

  function closePayModal() {
    const m = $('#payModal');
    if (m) m.remove();
    document.body.classList.remove('pay-open');
  }

  // Step 1: quotation page with the "Pay via QR" button.
  function renderConfirm(q, company) {
    if (q.confirmed) { renderClientConfirmed(q); return; }
    closePayModal();
    const hasQR = !!company.qrImage;
    const cur = q.currency || company.currency || '₱';
    const total = clientTotal(q);
    stopTimer();
    const slot = $('#confirmSlot');
    slot.innerHTML = `<section class="confirm-card">
      <div class="eyebrow">Next step</div>
      <p class="confirm-lead">${hasQR
        ? `Review the quotation above. Pay <b>${esc(money(total, cur))}</b> with the QR code, then upload your payment receipt.`
        : 'Enter your details below to confirm this quotation.'}</p>
      <div class="confirm-actions">
        <button type="button" class="btn" id="payBtn">${hasQR ? 'Pay via QR' : 'Confirm quotation'}</button>
        <span class="expiry">Link expires in <b id="expiryTimer">30:00</b></span>
      </div>
    </section>`;
    $('#payBtn').addEventListener('click', () => {
      if (hasQR) renderClientPay(q, company); else renderClientForm(q, company);
    });
    startTimer(q, company);
  }

  // Step 2: payment popup focused on the QR code.
  function renderClientPay(q, company) {
    const cur = q.currency || company.currency || '₱';
    const total = clientTotal(q);
    closePayModal();
    const modal = document.createElement('div');
    modal.className = 'pay-modal';
    modal.id = 'payModal';
    modal.innerHTML = `<div class="pay-dialog" role="dialog" aria-modal="true" aria-labelledby="payTitle" tabindex="-1">
      <div class="pay-dialog-head">
        <span class="eyebrow" id="payTitle">Pay via QR</span>
        <button type="button" class="pay-close" id="payCloseBtn" aria-label="Close payment popup">&times;</button>
      </div>
      <p class="pay-amount">${esc(money(total, cur))}</p>
      <div class="pay-qr">
        <img src="${esc(company.qrImage)}" alt="Payment QR code">
      </div>
      <span class="pay-caption">${esc(company.qrLabel || 'Scan to pay')}</span>
      <a class="qr-save" href="${esc(company.qrImage)}" download="payment-qr">Save QR image</a>
      <p class="pay-note">Scan this QR code with your banking app and send the exact amount.</p>
      <p class="pay-note">On the same phone? Save the QR image, then upload it in your banking app.</p>
      <button type="button" class="btn pay-next" id="paidNextBtn">I have paid — upload receipt</button>
    </div>`;
    $('#client').appendChild(modal);
    document.body.classList.add('pay-open');
    modal.querySelector('.pay-dialog').focus();
    $('#payCloseBtn').addEventListener('click', closePayModal);
    modal.addEventListener('click', (ev) => { if (ev.target === modal) closePayModal(); });
    modal.addEventListener('keydown', (ev) => { if (ev.key === 'Escape') closePayModal(); });
    $('#paidNextBtn').addEventListener('click', () => {
      closePayModal();
      renderClientForm(q, company);
    });
  }

  // Step 3: receipt upload and confirmation form.
  function renderClientForm(q, company) {
    const hasQR = !!company.qrImage;
    closePayModal();
    stopTimer();
    const slot = $('#confirmSlot');
    slot.innerHTML = `<section class="confirm-card">
      <div class="eyebrow">Payment receipt</div>
      <p class="confirm-lead">Enter your details and the payment reference number from your receipt. Attach a screenshot of the receipt so we can check your payment.</p>
      <form id="confirmForm" novalidate>
        <div class="form-grid two">
          <div class="field">
            <label for="cName">Full name</label>
            <input id="cName" type="text" autocomplete="name" placeholder="Your name" maxlength="120" required>
          </div>
          <div class="field">
            <label for="cEmail">Email address</label>
            <input id="cEmail" type="email" autocomplete="email" placeholder="you@email.com" maxlength="160" required>
          </div>
        </div>
        <div class="form-grid two">
          <div class="field">
            <label for="cRef">Payment reference no.</label>
            <input id="cRef" type="text" autocomplete="off" placeholder="From your payment receipt" maxlength="60" required>
          </div>
          <div class="field">
            <span class="label">Payment receipt (screenshot)</span>
            <div class="receipt-row">
              <label class="btn ghost small file-btn">Attach screenshot<input type="file" id="cReceipt" accept="image/*" hidden></label>
              <span class="receipt-name" id="receiptName">No file attached</span>
            </div>
          </div>
        </div>
        <div id="confirmError" class="form-error" hidden></div>
        <div class="confirm-actions">
          <button type="submit" class="btn" id="confirmBtn">Confirm quotation</button>
          ${hasQR ? '<button type="button" class="link-btn" id="formBackBtn">Back to QR</button>' : ''}
          <span class="expiry">Link expires in <b id="expiryTimer">30:00</b></span>
        </div>
      </form>
    </section>`;

    let receiptData = '';
    $('#cReceipt').addEventListener('change', async (ev) => {
      const file = ev.target.files && ev.target.files[0];
      ev.target.value = '';
      const nameEl = $('#receiptName');
      if (!file) return;
      if (!/^image\//.test(file.type)) { nameEl.textContent = 'Choose an image file.'; return; }
      nameEl.textContent = 'Compressing…';
      try {
        receiptData = await QM.compressFile(file, { maxDim: 1100, quality: 0.62, maxChars: 47000 });
        nameEl.textContent = 'Receipt attached (' + Math.max(1, Math.round(receiptData.length / 1024)) + ' KB)';
      } catch (e) {
        receiptData = '';
        nameEl.textContent = 'Could not read that image.';
      }
    });

    $('#confirmForm').addEventListener('submit', async (ev) => {
      ev.preventDefault();
      const name = $('#cName').value.trim();
      const email = $('#cEmail').value.trim();
      const ref = $('#cRef').value.trim();
      const errEl = $('#confirmError');
      const showErr = (m) => { errEl.textContent = m; errEl.hidden = false; };
      errEl.hidden = true;
      if (!name) return showErr('Enter your full name.');
      if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return showErr('Enter a valid email address.');
      if (!ref) return showErr('Enter the payment reference number from your receipt.');

      const btn = $('#confirmBtn');
      btn.disabled = true;
      btn.textContent = 'Sending…';

      let res;
      try { res = await QM.confirm(q.id, { name, email, ref, receipt: receiptData }); } catch (e) { res = { ok: false, error: 'network' }; }

      if (res && res.ok) {
        stopTimer();
        q.confirmed = true;
        q.confirmName = name;
        q.confirmedAt = res.confirmedAt || new Date().toISOString();
        q.paymentRef = ref;
        q.paid = false;
        renderClientConfirmed(q);
        return;
      }
      btn.disabled = false;
      btn.textContent = 'Confirm quotation';
      const code = res && res.error;
      if (code === 'expired') { renderClientExpired($('#client'), company); return; }
      if (code === 'already_confirmed') {
        stopTimer();
        q.confirmed = true;
        q.confirmName = q.confirmName || name;
        renderClientConfirmed(q);
        return;
      }
      if (code === 'network' || code === 'bad_endpoint' || code === 'invalid_ref' || code === 'invalid_image') showErr(errorText(code));
      else showErr('Could not send your confirmation. Please try again.');
    });
    if (hasQR) $('#formBackBtn').addEventListener('click', () => renderClientPay(q, company));
    startTimer(q, company);
  }

  async function initClient(id) {
    document.title = 'Quotation';
    const shell = $('#client');
    shell.hidden = false;
    $('#admin').hidden = true;
    shell.innerHTML = '<div class="client-shell"><div class="client-loading">Loading quotation…</div></div>';

        let res;
    try { res = await QM.getPublic(id); } catch (e) { res = { ok: false, error: 'network' }; }
    const company = Object.assign({}, (res && res.company) || {});
    if (!company.qrImage && QM.defaultQr()) company.qrImage = QM.defaultQr();
;

    if (!res || !res.ok) {
      const code = res && res.error;
      if (code === 'expired') return renderClientExpired(shell, company);
      if (code === 'not_found') return renderClientMessage(shell, 'Quotation not found', 'This quotation link is not valid. Check the link and try again.');
      return renderClientMessage(shell, 'Unable to load', code === 'bad_endpoint' ? errorText('bad_endpoint') : 'Could not load this quotation. Check your connection and refresh the page.');
    }

    const q = res.quote;
    document.title = ('Quotation ' + (q.quoteNo || '') + ' — ' + (company.companyName || '')).replace(/\s+—\s*$/, '');
    if (!q.confirmed && q.expiresAt && Date.now() >= Date.parse(q.expiresAt)) return renderClientExpired(shell, company);

    shell.innerHTML = `<div class="client-shell">
      <div class="client-doc">${quoteDocHTML(q, company, { preview: false })}</div>
      <div id="confirmSlot"></div>
    </div>`;
    renderConfirm(q, company);
  }

  /* ---------- Boot ---------- */
  document.addEventListener('DOMContentLoaded', () => {
    const id = new URLSearchParams(location.search).get('q');
    if (id) initClient(id);
    else initAdmin();
  });
})();
