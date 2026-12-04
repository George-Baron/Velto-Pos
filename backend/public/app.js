/* Velto-POS web app. No build step. Strict CSP: no inline scripts or styles.
 * All server text is inserted with textContent (via h()), never innerHTML, so stored text cannot run as code.
 * Money shown here is DISPLAY ONLY: every amount is calculated and validated on the server. */

const state = { token: sessionStorage.getItem('velto.token'), me: null, warehouseId: sessionStorage.getItem('velto.wh'), timers: [] };

// ---------- helpers ----------
const $ = (s, r = document) => r.querySelector(s);
function h(tag, attrs, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === null || v === undefined || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (['value', 'checked', 'disabled', 'selected', 'hidden'].includes(k)) el[k] = v;
    else el.setAttribute(k, v === true ? '' : String(v));
  }
  for (const kid of kids.flat(Infinity)) {
    if (kid === null || kid === undefined || kid === false) continue;
    el.append(kid instanceof Node ? kid : document.createTextNode(String(kid)));
  }
  return el;
}
function uuid() {
  if (globalThis.crypto && crypto.randomUUID) return crypto.randomUUID();
  const b = crypto.getRandomValues(new Uint8Array(16)); b[6] = (b[6] & 0x0f) | 0x40; b[8] = (b[8] & 0x3f) | 0x80;
  const x = [...b].map(v => v.toString(16).padStart(2, '0')).join('');
  return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20)}`;
}
const money = v => (v === null || v === undefined || v === '' ? '' : new Intl.NumberFormat('en-NG', { style: 'currency', currency: state.me?.currency || 'NGN' }).format(Number(v)));
const num = v => (v === null || v === undefined || v === '' ? '' : Number(v).toLocaleString('en-NG', { maximumFractionDigits: 3 }));
const qs = o => { const p = Object.entries(o).filter(([, v]) => v !== '' && v !== null && v !== undefined).map(([k, v]) => `${k}=${encodeURIComponent(v)}`); return p.length ? '?' + p.join('&') : ''; };
function toast(msg, kind = 'info') {
  const t = h('div', { class: `toast ${kind}` }, msg); $('#toasts').append(t); setTimeout(() => t.remove(), kind === 'error' ? 7000 : 3500);
}
function can(perm) {
  const p = state.me?.perms || [];
  return p.includes('*') || p.includes(perm) || p.includes(perm.split('.')[0] + '.*');
}
const canAny = list => list.some(can);
function stopTimers() { state.timers.forEach(clearInterval); state.timers = []; }

async function api(method, path, body) {
  const res = await fetch(path, { method, headers: { 'Content-Type': 'application/json', ...(state.token ? { Authorization: 'Bearer ' + state.token } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text(); let data = null;
  if (text) { try { data = JSON.parse(text); } catch { data = text; } }
  if (res.status === 401 && state.token) { logout(); throw new Error('Your session has ended. Please sign in again.'); }
  if (!res.ok) { const m = data && data.message; throw new Error(Array.isArray(m) ? m.join(', ') : (m || res.statusText || 'Request failed')); }
  return data;
}
function logout() {
  stopTimers(); sessionStorage.removeItem('velto.token'); state.token = null; state.me = null; authScreen();
}
function table(cols, rows, foot) {
  return h('div', { class: 'tablewrap' }, h('table', null,
    h('thead', null, h('tr', null, cols.map(c => h('th', { class: c.num ? 'num' : '' }, c.label)))),
    h('tbody', null, rows.length
      ? rows.map(r => h('tr', null, cols.map(c => h('td', { class: c.num ? 'num' : '' }, c.fmt ? c.fmt(r[c.key], r) : (r[c.key] ?? '')))))
      : h('tr', null, h('td', { colspan: cols.length, class: 'muted' }, 'Nothing to show.'))),
    foot ? h('tfoot', null, foot) : null));
}
function toCsv(cols, rows) {
  const cell = v => { let s = v === null || v === undefined ? '' : String(v); if (/^[=+\-@]/.test(s) && Number.isNaN(Number(s))) s = "'" + s; return '"' + s.replace(/"/g, '""') + '"'; };
  return [cols.map(c => cell(c.label)).join(','), ...rows.map(r => cols.map(c => cell(r[c.key])).join(','))].join('\r\n');
}
function download(name, text) {
  const a = h('a', { href: URL.createObjectURL(new Blob([text], { type: 'text/csv' })), download: name }); document.body.append(a); a.click(); a.remove();
}

// ---------- sign in / register ----------
function authScreen() {
  const root = $('#app'); root.replaceChildren(); let mode = 'login', needCode = false, saved = null;
  const card = h('form', { class: 'card auth' });
  const field = (label, name, type = 'text', extra = {}) => { const { ac, ...rest } = extra; return h('div', null, h('label', { for: name }, label), h('input', { id: name, name, type, required: true, autocomplete: ac || 'off', ...rest })); };
  async function submit(e) {
    e.preventDefault(); const f = Object.fromEntries(new FormData(card).entries()); const btn = $('button[type=submit]', card); btn.disabled = true;
    try {
      if (mode === 'register') await api('POST', '/auth/register-company', { slug: f.slug.trim().toLowerCase(), name: f.name, industry: f.industry, email: f.email, fullName: f.fullName, password: f.password });
      const creds = needCode && saved ? saved : { company: (mode === 'register' ? f.slug.trim().toLowerCase() : f.company.trim().toLowerCase()), email: f.email, password: f.password };
      const r = await api('POST', '/auth/login', { ...creds, ...(needCode ? { code: String(f.code || '').replace(/\s/g, '') } : {}) });
      if (r.mfaRequired) { saved = creds; needCode = true; draw(); toast('Enter the 6-digit code from your authenticator app'); return; }
      state.token = r.token; sessionStorage.setItem('velto.token', r.token); await boot();
    } catch (err) { toast(err.message, 'error'); btn.disabled = false; }
  }
  function draw() {
    card.replaceChildren(h('h1', null, 'Velto-POS'), h('p', { class: 'muted' }, needCode ? 'Two-factor sign-in' : mode === 'login' ? 'Sign in to your business' : 'Create your company'));
    if (needCode) card.append(field('Authenticator code', 'code', 'text', { ac: 'one-time-code', inputmode: 'numeric', pattern: '[0-9 ]{6,7}', autofocus: true }));
    else if (mode === 'login') card.append(field('Company code', 'company', 'text', { ac: 'organization' }), field('Email', 'email', 'email', { ac: 'username' }), field('Password', 'password', 'password', { ac: 'current-password' }));
    else card.append(field('Company code (letters, numbers, dashes)', 'slug', 'text', { pattern: '[A-Za-z0-9-]{3,40}' }), field('Company name', 'name'),
      h('div', null, h('label', { for: 'industry' }, 'Business type'), h('select', { id: 'industry', name: 'industry' },
        [['restaurant', 'Restaurant'], ['bakery', 'Bakery'], ['supermarket', 'Supermarket / retail'], ['wholesale', 'Wholesale'], ['food_manufacturing', 'Food manufacturing'], ['manufacturing', 'Manufacturing'], ['other', 'Other']].map(([v, l]) => h('option', { value: v }, l)))),
      field('Your name', 'fullName', 'text', { ac: 'name' }), field('Email', 'email', 'email', { ac: 'username' }), field('Password (10+ characters)', 'password', 'password', { ac: 'new-password', minlength: 10 }));
    card.append(h('div', { class: 'row' }, h('button', { class: 'btn primary', type: 'submit' }, needCode ? 'Verify' : mode === 'login' ? 'Sign in' : 'Create company')),
      h('p', null, h('a', { href: '#', onclick: ev => { ev.preventDefault(); if (needCode) { needCode = false; saved = null; } else mode = mode === 'login' ? 'register' : 'login'; draw(); } },
        needCode ? 'Back' : mode === 'login' ? 'New here? Create a company' : 'Already have a company? Sign in')));
  }
  card.addEventListener('submit', submit); draw(); root.append(card);
}

// ---------- shell and routing ----------
const NAV = [
  { id: 'dashboard', label: 'Dashboard', icon: '▦', show: () => true, screen: dashboard },
  { id: 'pos', label: 'Point of sale', icon: '🧾', show: () => can('sales.pos.create'), screen: pos },
  { id: 'restaurant', label: 'Restaurant', icon: '🍽', show: () => can('restaurant.order.view'), screen: restaurant },
  { id: 'products', label: 'Products & stock', icon: '📦', show: () => can('catalog.products.view'), screen: products },
  { id: 'kitchen', label: 'Kitchen', icon: '🍳', show: () => can('restaurant.kitchen.view'), screen: kitchen },
  { id: 'reports', label: 'Reports', icon: '📊', show: () => canAny(['reports.finance.view', 'sales.report.view', 'procurement.report.view', 'restaurant.report.view', 'inventory.valuation.view']), screen: reports },
  { id: 'users', label: 'Users', icon: '👥', show: () => can('users.manage'), screen: usersScreen },
  { id: 'account', label: 'My account', icon: '🔐', show: () => true, screen: account },
];
async function boot() {
  if (!state.token) return authScreen();
  try { state.me = await api('GET', '/me'); } catch { return authScreen(); }
  if (state.me.mustChangePassword) return forcePasswordChange();
  const root = $('#app'); root.replaceChildren();
  const nav = h('nav', { 'aria-label': 'Main' }, NAV.filter(n => n.show()).map(n => h('a', { class: 'nav', href: '#/' + n.id, 'data-id': n.id }, h('span', { 'aria-hidden': 'true' }, n.icon), n.label)));
  root.append(h('div', { class: 'shell' },
    h('aside', { class: 'side' }, h('div', { class: 'brand' }, 'Velto-POS'), h('div', { class: 'company' }, state.me.company), nav,
      h('div', { class: 'userbox' }, h('div', null, state.me.name), h('div', { class: 'muted' }, state.me.email), h('button', { class: 'btn small', onclick: logout }, 'Sign out'))),
    h('main', { id: 'main', tabindex: '-1' })));
  window.onhashchange = route; route();
}
async function route() {
  stopTimers();
  const id = location.hash.replace(/^#\//, '') || 'dashboard'; const item = NAV.find(n => n.id === id && n.show()) || NAV[0];
  document.querySelectorAll('a.nav').forEach(a => a.getAttribute('data-id') === item.id ? a.setAttribute('aria-current', 'page') : a.removeAttribute('aria-current'));
  const main = $('#main'); main.replaceChildren(h('p', { class: 'muted' }, 'Loading…'));
  try { await item.screen(main); main.focus(); }
  catch (e) { main.replaceChildren(h('div', { class: 'card' }, h('h2', null, 'Something went wrong'), h('p', { class: 'err' }, e.message), h('button', { class: 'btn', onclick: route }, 'Try again'))); }
}

// ---------- dashboard ----------
function setupCard() {
  const vat = h('input', { id: 'vat', type: 'number', step: '0.01', min: '0', max: '100', value: '7.5' }), solo = h('input', { id: 'solo', type: 'checkbox', checked: true });
  const btn = h('button', { class: 'btn primary', onclick: async () => {
    btn.disabled = true;
    try {
      await api('POST', '/admin/seed-default-chart');
      await api('POST', '/admin/settings', { sales_tax_pct: vat.value || '0', allow_self_approval: solo.checked });
      await api('POST', '/core/units', { code: 'pc', name: 'Piece' });
      const br = await api('POST', '/core/branches', { code: 'HQ', name: 'Head office' });
      await api('POST', '/core/warehouses', { branch_id: br.id, code: 'W1', name: 'Main store' });
      toast('Your business is ready. Add products next.', 'ok'); route();
    } catch (e) { toast(e.message, 'error'); btn.disabled = false; }
  } }, 'Set up my business');
  return h('section', { class: 'card' }, h('h2', null, 'Welcome — let’s set up your business'),
    h('p', { class: 'muted' }, 'This creates your chart of accounts, a main store and your tax rate. You can change these later.'),
    h('label', { for: 'vat' }, 'Sales tax / VAT %'), vat,
    h('label', { class: 'check' }, solo, 'I am the only user (lets me approve my own purchases)'), h('p'), btn);
}
async function dashboard(main) {
  main.replaceChildren(h('h1', null, 'Dashboard'));
  if (can('org.warehouses.view')) { const w = await api('GET', '/core/warehouses?limit=1').catch(() => null); if (w && w.total === 0) main.append(setupCard()); }
  const d = new Date(), from = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-01`;
  const tiles = [
    ['Revenue this month', 'reports.finance.view', () => api('GET', '/reports/profit-loss' + qs({ from })).then(r => money(r.revenue))],
    ['Gross profit this month', 'reports.finance.view', () => api('GET', '/reports/profit-loss' + qs({ from })).then(r => money(r.grossProfit))],
    ['Stock value (at cost)', 'inventory.valuation.view', () => api('GET', '/inventory/valuation').then(r => money(r.total))],
    ['Owed to suppliers', 'procurement.report.view', () => api('GET', '/procurement/reports/ap').then(r => money(r.total))],
  ].filter(t => can(t[1]));
  const grid = h('div', { class: 'cards' }); main.append(grid);
  for (const [label, , load] of tiles) { const v = h('div', { class: 'value' }, '…'); grid.append(h('div', { class: 'card stat' }, h('div', { class: 'label' }, label), v)); load().then(x => { v.textContent = x; }, () => { v.textContent = '—'; }); }
  if (can('inventory.stock.view')) {
    const low = await api('GET', '/inventory/low-stock').catch(() => []);
    main.append(h('section', { class: 'card' }, h('h2', null, `Running low (${low.length})`),
      table([{ key: 'code', label: 'Code' }, { key: 'name', label: 'Product' }, { key: 'on_hand', label: 'On hand', num: true, fmt: num }, { key: 'reorder_level', label: 'Reorder at', num: true, fmt: num }], low)));
  }
  if (!tiles.length) main.append(h('p', { class: 'muted' }, 'Use the menu to get started.'));
}

// ---------- point of sale ----------
async function pos(main) {
  const whs = await api('GET', '/core/warehouses?limit=50');
  if (!whs.rows.length) { main.replaceChildren(h('div', { class: 'card' }, h('h2', null, 'No store yet'), h('p', null, 'Open the Dashboard and run the quick setup first.'))); return; }
  if (!whs.rows.some(w => w.id === state.warehouseId)) { state.warehouseId = whs.rows[0].id; sessionStorage.setItem('velto.wh', state.warehouseId); }
  let channel = 'retail', method = 'cash', quote = null, idem = uuid(), busy = false, seq = 0, timer = null; const cart = new Map();

  const search = h('input', { type: 'search', id: 'q', placeholder: 'Scan a barcode or search products…', autocomplete: 'off', 'aria-label': 'Search products' });
  const results = h('div', { class: 'products' }), cartEl = h('div'), totalsEl = h('div', { class: 'totals' }), tendered = h('input', { type: 'number', min: '0', step: '0.01', id: 'tendered', placeholder: 'Cash received' });
  const changeEl = h('div', { class: 'muted' }), chargeBtn = h('button', { class: 'btn primary big', disabled: true }, 'Charge');
  const methodBtns = ['cash', 'card', 'transfer'].map(m => h('button', { class: 'btn', type: 'button', onclick: () => { method = m; draw(); } }, m[0].toUpperCase() + m.slice(1)));
  const chanSel = h('select', { id: 'chan', 'aria-label': 'Price list', onchange: e => { channel = e.target.value; requote(); } }, h('option', { value: 'retail' }, 'Retail prices'), h('option', { value: 'wholesale' }, 'Wholesale prices'));
  const whSel = h('select', { id: 'wh', 'aria-label': 'Store', onchange: e => { state.warehouseId = e.target.value; sessionStorage.setItem('velto.wh', state.warehouseId); cart.clear(); requote(); drawCart(); } },
    whs.rows.map(w => h('option', { value: w.id, selected: w.id === state.warehouseId }, w.name)));
  let shown = [];

  async function loadProducts() {
    try { shown = (await api('GET', '/core/products' + qs({ q: search.value.trim(), limit: 24 }))).rows.filter(p => p.is_active); } catch (e) { toast(e.message, 'error'); return; }
    results.replaceChildren(...(shown.length ? shown.map(p => h('button', { class: 'product', type: 'button', onclick: () => add(p) }, h('span', { class: 'p-name' }, p.name), h('span', { class: 'muted' }, p.code), h('span', { class: 'p-price' }, money(channel === 'wholesale' && Number(p.wholesale_price) > 0 ? p.wholesale_price : p.retail_price)))) : [h('p', { class: 'muted' }, 'No products found.')]));
  }
  function add(p) { const e = cart.get(p.id); cart.set(p.id, { p, qty: (e ? e.qty : 0) + 1 }); drawCart(); requote(); }
  function setQty(id, q) { if (q <= 0) cart.delete(id); else cart.get(id).qty = q; drawCart(); requote(); }
  function drawCart() {
    cartEl.replaceChildren(...(cart.size ? [...cart.values()].map((e, i) => {
      const ql = quote && quote.lines[i];
      return h('div', { class: 'cart-line' }, h('div', null, h('div', null, e.p.name), h('div', { class: 'muted' }, ql ? `${money(ql.unitPrice)} each` : '')),
        h('div', { class: 'qty' }, h('button', { class: 'btn small', type: 'button', 'aria-label': 'Less', onclick: () => setQty(e.p.id, e.qty - 1) }, '−'), h('span', null, e.qty), h('button', { class: 'btn small', type: 'button', 'aria-label': 'More', onclick: () => setQty(e.p.id, e.qty + 1) }, '+')),
        h('div', { class: 'num' }, ql ? money(ql.gross) : ''));
    }) : [h('p', { class: 'muted' }, 'The cart is empty. Tap a product or scan a barcode.')]));
  }
  function draw() {
    methodBtns.forEach((b, i) => b.classList.toggle('on', ['cash', 'card', 'transfer'][i] === method));
    totalsEl.replaceChildren(...(quote ? [h('div', null, h('span', null, 'Subtotal'), h('span', null, money(quote.net))), h('div', null, h('span', null, `Tax${quote.pricesIncludeTax ? ' (included)' : ''} ${num(quote.taxRate)}%`), h('span', null, money(quote.tax))), h('div', { class: 'grand' }, h('span', null, 'Total'), h('span', null, money(quote.total)))] : [h('div', { class: 'grand' }, h('span', null, 'Total'), h('span', null, money(0)))]));
    tendered.classList.toggle('hidden', method !== 'cash');
    const paid = Number(tendered.value);
    const short = method === 'cash' && quote && tendered.value !== '' && paid < Number(quote.total);
    changeEl.textContent = method === 'cash' && quote && tendered.value !== '' ? (short ? 'Cash received is less than the total' : `Change: ${money(paid - Number(quote.total))}`) : '';
    chargeBtn.disabled = !quote || busy || short; chargeBtn.textContent = busy ? 'Processing…' : (quote ? `Charge ${money(quote.total)}` : 'Charge');
  }
  function requote() {
    clearTimeout(timer); const my = ++seq;
    quote = null; draw();                                   // never charge against a stale price: Charge stays off until the fresh quote arrives
    if (!cart.size) return;
    timer = setTimeout(async () => {
      try { const q = await api('POST', '/sales/quote', { warehouseId: state.warehouseId, channel, lines: [...cart.values()].map(e => ({ productId: e.p.id, quantity: String(e.qty) })) }); if (my === seq) { quote = q; drawCart(); draw(); } }
      catch (e) { if (my === seq) { quote = null; draw(); toast(e.message, 'error'); } }
    }, 200);
  }
  async function charge() {
    if (!quote || busy) return; busy = true; draw();
    const snap = { lines: [...cart.values()].map((e, i) => ({ name: e.p.name, qty: e.qty, gross: quote.lines[i]?.gross })), quote, method, paid: tendered.value };
    try {
      const sale = await api('POST', '/sales', { warehouseId: state.warehouseId, channel, idempotencyKey: idem, lines: [...cart.values()].map(e => ({ productId: e.p.id, quantity: String(e.qty) })), payments: [{ method, amount: quote.total }] });
      cart.clear(); quote = null; idem = uuid(); tendered.value = ''; busy = false; drawCart(); draw(); receipt(sale, snap);
    } catch (e) { busy = false; draw(); toast(e.message, 'error'); }          // idem is kept: retrying the same cart can never charge twice
  }
  function receipt(sale, snap) {
    const close = () => { ov.remove(); search.focus(); };
    const paid = snap.method === 'cash' && snap.paid !== '' ? Number(snap.paid) : null;
    const ov = h('div', { class: 'overlay' }, h('div', { class: 'card receipt', role: 'dialog', 'aria-label': 'Receipt' },
      h('h2', null, 'Sale complete'), h('p', { class: 'muted' }, `Receipt ${sale.saleNo} · ${new Date().toLocaleString()}`),
      snap.lines.map(l => h('div', { class: 'line' }, h('span', null, `${l.qty} × ${l.name}`), h('span', null, money(l.gross)))),
      h('div', { class: 'totals' }, h('div', null, h('span', null, 'Subtotal'), h('span', null, money(sale.net))), h('div', null, h('span', null, 'Tax'), h('span', null, money(sale.tax))), h('div', { class: 'grand' }, h('span', null, 'Total'), h('span', null, money(sale.total))),
        h('div', null, h('span', null, `Paid by ${snap.method}`), h('span', null, money(paid ?? sale.total))), paid !== null && paid > Number(sale.total) ? h('div', null, h('span', null, 'Change'), h('span', null, money(paid - Number(sale.total)))) : null),
      h('div', { class: 'row no-print' }, h('button', { class: 'btn', onclick: () => window.print() }, 'Print'), h('button', { class: 'btn primary', onclick: close }, 'New sale'))));
    document.body.append(ov); $('.btn.primary', ov).focus();
  }

  let st = null; search.addEventListener('input', () => { clearTimeout(st); st = setTimeout(loadProducts, 250); });
  search.addEventListener('keydown', async e => {
    if (e.key !== 'Enter') return; e.preventDefault(); clearTimeout(st); await loadProducts(); const t = search.value.trim().toLowerCase();
    const hit = shown.find(p => (p.barcode || '').toLowerCase() === t || p.code.toLowerCase() === t) || (shown.length === 1 ? shown[0] : null);
    if (hit) { add(hit); search.value = ''; loadProducts(); }
  });
  tendered.addEventListener('input', draw); chargeBtn.addEventListener('click', charge);
  main.replaceChildren(h('h1', null, 'Point of sale'), h('div', { class: 'pos' },
    h('section', { class: 'card' }, h('div', { class: 'row' }, search, chanSel, whSel), h('p'), results),
    h('section', { class: 'card' }, h('h2', null, 'Current sale'), cartEl, totalsEl, h('div', { class: 'paybtns' }, methodBtns), tendered, changeEl, h('p'), chargeBtn)));
  drawCart(); draw(); await loadProducts(); search.focus();
}

// ---------- products and stock ----------
async function products(main) {
  const [unitsRes, whs] = await Promise.all([api('GET', '/core/units?limit=50').catch(() => ({ rows: [] })), api('GET', '/core/warehouses?limit=50').catch(() => ({ rows: [] }))]);
  const body = h('div'); const search = h('input', { type: 'search', placeholder: 'Search by name, code or barcode…', 'aria-label': 'Search' });
  main.replaceChildren(h('h1', null, 'Products & stock'));
  const listCard = h('section', { class: 'card' }, h('div', { class: 'row' }, search), h('p'), body); main.append(listCard);
  let rows = [];
  async function load() {
    rows = (await api('GET', '/core/products' + qs({ q: search.value.trim(), limit: 200 }))).rows;
    body.replaceChildren(table([{ key: 'code', label: 'Code' }, { key: 'name', label: 'Name' }, { key: 'product_type', label: 'Type' }, { key: 'barcode', label: 'Barcode' },
      { key: 'retail_price', label: 'Retail', num: true, fmt: money }, { key: 'wholesale_price', label: 'Wholesale', num: true, fmt: money }, { key: 'is_active', label: 'Active', fmt: v => (v ? 'Yes' : 'No') }], rows));
    fillSelect();
  }
  let st = null; search.addEventListener('input', () => { clearTimeout(st); st = setTimeout(() => load().catch(e => toast(e.message, 'error')), 250); });

  const prodSel = h('select', { id: 'rp', 'aria-label': 'Product' }); const fillSelect = () => prodSel.replaceChildren(...rows.map(p => h('option', { value: p.id }, `${p.name} (${p.code})`)));
  if (can('catalog.products.create')) {
    const f = h('form', { class: 'card' }, h('h2', null, 'Add a product'));
    const inp = (l, n, t = 'text', x = {}) => h('div', null, h('label', { for: 'np_' + n }, l), h('input', { id: 'np_' + n, name: n, type: t, ...x }));
    f.append(h('div', { class: 'row' }, inp('Code (SKU)', 'code', 'text', { required: true }), inp('Name', 'name', 'text', { required: true }),
      h('div', null, h('label', { for: 'np_type' }, 'Type'), h('select', { id: 'np_type', name: 'type' }, [['retail', 'Retail item'], ['finished_good', 'Made in-house'], ['ingredient', 'Ingredient'], ['raw_material', 'Raw material'], ['consumable', 'Consumable']].map(([v, l]) => h('option', { value: v }, l))))),
      h('div', { class: 'row' }, inp('Retail price', 'retail', 'number', { step: '0.01', min: '0', value: '0' }), inp('Wholesale price', 'wholesale', 'number', { step: '0.01', min: '0', value: '0' }), inp('Barcode (optional)', 'barcode')),
      h('p'), h('button', { class: 'btn primary', type: 'submit' }, 'Save product'));
    f.addEventListener('submit', async e => {
      e.preventDefault(); const v = Object.fromEntries(new FormData(f).entries()); const btn = $('button', f); btn.disabled = true;
      try {
        let unit = unitsRes.rows[0]; if (!unit) { unit = await api('POST', '/core/units', { code: 'pc', name: 'Piece' }); unitsRes.rows.push(unit); }
        await api('POST', '/core/products', { code: v.code.trim(), name: v.name.trim(), product_type: v.type, base_unit_id: unit.id, retail_price: v.retail || '0', wholesale_price: v.wholesale || '0', ...(v.barcode.trim() ? { barcode: v.barcode.trim() } : {}) });
        f.reset(); toast('Product saved', 'ok'); await load();
      } catch (err) { toast(err.message, 'error'); } finally { btn.disabled = false; }
    });
    main.append(f);
  }
  if (can('inventory.stock.adjust') && whs.rows.length) {
    const f = h('form', { class: 'card' }, h('h2', null, 'Receive stock'), h('div', { class: 'row' }, h('div', null, h('label', { for: 'rp' }, 'Product'), prodSel),
      h('div', null, h('label', { for: 'rq' }, 'Quantity'), h('input', { id: 'rq', name: 'qty', type: 'number', min: '0.001', step: '0.001', required: true })),
      h('div', null, h('label', { for: 'rc' }, 'Cost per unit'), h('input', { id: 'rc', name: 'cost', type: 'number', min: '0', step: '0.01', required: true }))), h('p'), h('button', { class: 'btn primary', type: 'submit' }, 'Add to stock'),
      h('p', { class: 'muted' }, 'Stock is received into your selected store. Use purchase orders for supplier purchases.'));
    f.addEventListener('submit', async e => {
      e.preventDefault(); const v = Object.fromEntries(new FormData(f).entries()); const p = rows.find(x => x.id === prodSel.value); if (!p) return toast('Pick a product first', 'error');
      const wh = whs.rows.find(w => w.id === state.warehouseId) || whs.rows[0]; const btn = $('button', f); btn.disabled = true;
      try {
        await api('POST', '/inventory/movements', { productId: p.id, warehouseId: wh.id, unitId: p.base_unit_id, quantity: String(v.qty), unitCost: String(v.cost), type: 'receipt', refType: 'manual', refId: 'ui', idempotencyKey: uuid() });
        f.reset(); toast(`Stock added to ${wh.name}`, 'ok'); await loadVal();
      } catch (err) { toast(err.message, 'error'); } finally { btn.disabled = false; }
    });
    main.append(f);
  }
  const valBody = h('div'); const loadVal = async () => {
    if (!can('inventory.valuation.view')) return;
    const v = await api('GET', '/inventory/valuation');
    valBody.replaceChildren(table([{ key: 'code', label: 'Code' }, { key: 'name', label: 'Product' }, { key: 'warehouse', label: 'Store' }, { key: 'quantity', label: 'On hand', num: true, fmt: num },
      { key: 'avg_cost', label: 'Avg cost', num: true, fmt: money }, { key: 'value', label: 'Value', num: true, fmt: money }], v.rows, h('tr', null, h('td', { colspan: 5 }, 'Total stock value'), h('td', { class: 'num' }, money(v.total)))));
  };
  if (can('inventory.valuation.view')) main.append(h('section', { class: 'card' }, h('h2', null, 'Stock on hand'), valBody));
  await load(); await loadVal();
}

// ---------- kitchen display ----------
async function kitchen(main) {
  const stations = ['all', 'grill', 'hot', 'cold', 'bakery', 'drinks', 'dessert']; let station = 'all';
  const NEXT = { new: ['accepted', 'Accept'], accepted: ['preparing', 'Start cooking'], preparing: ['ready', 'Mark ready'], ready: ['served', 'Served'] };
  const tabs = h('div', { class: 'tabs' }), board = h('div', { class: 'board', 'aria-live': 'polite' });
  main.replaceChildren(h('h1', null, 'Kitchen'), tabs, board);
  const drawTabs = () => tabs.replaceChildren(...stations.map(s => h('button', { class: 'btn' + (s === station ? ' on' : ''), onclick: () => { station = s; drawTabs(); load(); } }, s === 'all' ? 'All stations' : s[0].toUpperCase() + s.slice(1))));
  async function load() {
    let rows; try { rows = await api('GET', '/restaurant/kitchen' + qs({ station: station === 'all' ? '' : station })); } catch (e) { board.replaceChildren(h('p', { class: 'err' }, e.message)); return; }
    board.replaceChildren(...(rows.length ? rows.map(l => {
      const mins = Math.max(0, Math.round((Date.now() - Date.parse(l.created_at)) / 60000)), nx = NEXT[l.status];
      return h('article', { class: `card ticket ${l.status}` },
        h('div', { class: 'row' }, h('strong', null, l.table_code ? `Table ${l.table_code}` : l.order_type.replace('_', ' ')), h('span', { class: 'muted' }, l.order_no)),
        h('div', { class: 't-item' }, `${num(l.quantity)} × ${l.item_name}`), (l.modifiers || []).map(m => h('div', { class: 'muted' }, '+ ' + m.name)), l.notes ? h('div', null, '📝 ' + l.notes) : null,
        h('div', { class: 'row' }, h('span', { class: 'badge' }, l.status), h('span', { class: mins > 15 ? 'late' : 'muted' }, `${mins} min`), h('span', { class: 'muted' }, l.station)),
        nx ? h('button', { class: 'btn primary big', onclick: async ev => { ev.target.disabled = true; try { await api('POST', `/restaurant/lines/${l.line_id}/status`, { status: nx[0] }); } catch (e) { toast(e.message, 'error'); } load(); } }, nx[1]) : null);
    }) : [h('p', { class: 'muted' }, 'No tickets waiting. New orders appear here automatically.')]));
  }
  drawTabs(); await load(); state.timers.push(setInterval(load, 5000));
}

// ---------- reports ----------
async function reports(main) {
  const R = [
    { id: 'tb', label: 'Trial balance', perm: 'reports.finance.view', dates: 'asOf', run: p => api('GET', '/reports/trial-balance' + qs(p)),
      view: r => ({ cols: [{ key: 'code', label: 'Code' }, { key: 'name', label: 'Account' }, { key: 'account_type', label: 'Type' }, { key: 'debit', label: 'Debit', num: true, fmt: money }, { key: 'credit', label: 'Credit', num: true, fmt: money }, { key: 'balance', label: 'Balance', num: true, fmt: money }],
        rows: r.rows.filter(x => Number(x.debit) || Number(x.credit)), note: r.balanced ? `Balanced: debits ${money(r.totalDebit)} = credits ${money(r.totalCredit)}` : '⚠ The ledger does not balance. Contact support.' }) },
    { id: 'pl', label: 'Profit & loss', perm: 'reports.finance.view', dates: 'range', run: p => api('GET', '/reports/profit-loss' + qs(p)),
      view: r => ({ cols: [{ key: 'code', label: 'Code' }, { key: 'name', label: 'Account' }, { key: 'account_type', label: 'Type' }, { key: 'net_credit', label: 'Amount (credit +)', num: true, fmt: money }], rows: r.lines,
        summary: [['Revenue', r.revenue], ['Cost of goods sold', r.cogs], ['Gross profit', r.grossProfit], ['Expenses', r.expenses], ['Other income', r.otherIncome], ['Net profit', r.netProfit]] }) },
    { id: 'bs', label: 'Balance sheet', perm: 'reports.finance.view', dates: 'asOf', run: p => api('GET', '/reports/balance-sheet' + qs(p)),
      view: r => ({ cols: [{ key: 'code', label: 'Code' }, { key: 'name', label: 'Account' }, { key: 'account_type', label: 'Type' }, { key: 'amount', label: 'Amount', num: true, fmt: money }], rows: r.rows,
        summary: [['Assets', r.assets], ['Liabilities', r.liabilities], ['Equity', r.equity], ['Earnings to date', r.currentEarnings]], note: r.balanced ? 'Balanced: assets = liabilities + equity + earnings' : '⚠ The balance sheet does not balance.' }) },
    { id: 'sales', label: 'Sales by product', perm: 'sales.report.view', dates: 'range', run: p => api('GET', '/sales/reports/by-product' + qs(p)),
      view: rows => ({ cols: [{ key: 'code', label: 'Code' }, { key: 'name', label: 'Product' }, { key: 'qty_sold', label: 'Qty sold', num: true, fmt: num }, { key: 'revenue', label: 'Revenue', num: true, fmt: money }, { key: 'cogs', label: 'Cost', num: true, fmt: money }, { key: 'gross_profit', label: 'Profit', num: true, fmt: money }, { key: 'margin_pct', label: 'Margin %', num: true, fmt: v => (v ? v + '%' : '') }], rows }) },
    { id: 'stock', label: 'Stock value', perm: 'inventory.valuation.view', dates: null, run: () => api('GET', '/inventory/valuation'),
      view: r => ({ cols: [{ key: 'code', label: 'Code' }, { key: 'name', label: 'Product' }, { key: 'warehouse', label: 'Store' }, { key: 'quantity', label: 'On hand', num: true, fmt: num }, { key: 'avg_cost', label: 'Avg cost', num: true, fmt: money }, { key: 'value', label: 'Value', num: true, fmt: money }], rows: r.rows, summary: [['Total stock value', r.total]] }) },
    { id: 'ap', label: 'Supplier balances', perm: 'procurement.report.view', dates: null, run: () => api('GET', '/procurement/reports/ap'),
      view: r => ({ cols: [{ key: 'code', label: 'Code' }, { key: 'name', label: 'Supplier' }, { key: 'balance', label: 'Owed', num: true, fmt: money }, { key: 'not_due', label: 'Not due', num: true, fmt: money }, { key: 'd1_30', label: '1-30 days', num: true, fmt: money }, { key: 'd31_60', label: '31-60', num: true, fmt: money }, { key: 'd61_90', label: '61-90', num: true, fmt: money }, { key: 'd90_plus', label: '90+', num: true, fmt: money }], rows: r.rows, summary: [['Total owed', r.total]] }) },
    { id: 'food', label: 'Food cost', perm: 'restaurant.report.view', dates: 'range', run: p => api('GET', '/restaurant/reports/food-cost' + qs(p)),
      view: r => ({ cols: [{ key: 'name', label: 'Dish' }, { key: 'qty', label: 'Sold', num: true, fmt: num }, { key: 'revenue', label: 'Revenue', num: true, fmt: money }, { key: 'cogs', label: 'Food cost', num: true, fmt: money }, { key: 'gross_profit', label: 'Profit', num: true, fmt: money }, { key: 'food_cost_pct', label: 'Food cost %', num: true, fmt: v => (v ? v + '%' : '') }], rows: r.rows, summary: [['Wasted food cost', r.wasteCost]] }) },
  ].filter(r => can(r.perm));
  if (!R.length) { main.replaceChildren(h('p', { class: 'muted' }, 'No reports are available for your role.')); return; }
  let cur = R[0], last = null; const tabs = h('div', { class: 'tabs' }), out = h('div'), from = h('input', { type: 'date', id: 'df' }), to = h('input', { type: 'date', id: 'dt' });
  const controls = h('div', { class: 'row no-print' });
  const drawTabs = () => tabs.replaceChildren(...R.map(r => h('button', { class: 'btn' + (r === cur ? ' on' : ''), onclick: () => { cur = r; drawTabs(); drawControls(); run(); } }, r.label)));
  const drawControls = () => controls.replaceChildren(...(cur.dates === 'range' ? [h('div', null, h('label', { for: 'df' }, 'From'), from), h('div', null, h('label', { for: 'dt' }, 'To'), to)] : cur.dates === 'asOf' ? [h('div', null, h('label', { for: 'dt' }, 'As of'), to)] : []),
    h('button', { class: 'btn primary', onclick: run }, 'Show'), h('button', { class: 'btn', onclick: () => last && download(`${cur.id}-${new Date().toISOString().slice(0, 10)}.csv`, toCsv(last.cols, last.rows)) }, 'Export CSV'));
  async function run() {
    out.replaceChildren(h('p', { class: 'muted' }, 'Loading…'));
    try {
      const p = cur.dates === 'range' ? { from: from.value, to: to.value } : cur.dates === 'asOf' ? { asOf: to.value } : {}; const v = cur.view(await cur.run(p)); last = v;
      out.replaceChildren(...(v.summary ? [h('div', { class: 'cards' }, v.summary.map(([l, x]) => h('div', { class: 'card stat' }, h('div', { class: 'label' }, l), h('div', { class: 'value' }, money(x)))))] : []), v.note ? h('p', { class: 'muted' }, v.note) : null, table(v.cols, v.rows));
    } catch (e) { out.replaceChildren(h('p', { class: 'err' }, e.message)); }
  }
  main.replaceChildren(h('h1', null, 'Reports'), tabs, h('section', { class: 'card' }, controls, h('p'), out)); drawTabs(); drawControls(); await run();
}

// ---------- my account: password and two-factor ----------
function passwordForm(onDone) {
  const f = h('form'); const fld = (l, n) => h('div', null, h('label', { for: 'pw_' + n }, l), h('input', { id: 'pw_' + n, name: n, type: 'password', required: true, minlength: n === 'current' ? 1 : 10, autocomplete: n === 'current' ? 'current-password' : 'new-password' }));
  f.append(fld('Current password', 'current'), fld('New password (10+ characters)', 'next'), fld('Repeat new password', 'again'), h('p'), h('button', { class: 'btn primary', type: 'submit' }, 'Change password'));
  f.addEventListener('submit', async e => {
    e.preventDefault(); const v = Object.fromEntries(new FormData(f).entries());
    if (v.next !== v.again) return toast('The new passwords do not match', 'error');
    const btn = $('button', f); btn.disabled = true;
    try { await api('POST', '/account/change-password', { currentPassword: v.current, newPassword: v.next }); onDone(); } catch (err) { toast(err.message, 'error'); btn.disabled = false; }
  });
  return f;
}
function forcePasswordChange() {
  const root = $('#app'); root.replaceChildren(h('div', { class: 'card auth' }, h('h1', null, 'Choose a new password'),
    h('p', { class: 'muted' }, 'Your administrator gave you a temporary password. Pick your own to continue.'), passwordForm(() => { toast('Password changed. Please sign in with the new one.', 'ok'); logout(); }),
    h('p', null, h('a', { href: '#', onclick: e => { e.preventDefault(); logout(); } }, 'Sign out'))));
}
function mfaCard() {
  const box = h('section', { class: 'card' });
  function draw(setup) {
    box.replaceChildren(h('h2', null, 'Two-factor sign-in'));
    if (state.me.mfaEnabled) { box.append(h('p', null, '✅ On. You will be asked for a code from your authenticator app each time you sign in.'), h('p', { class: 'muted' }, 'Lost your phone? An administrator can switch this off for you.')); return; }
    if (!setup) { box.append(h('p', { class: 'muted' }, 'Add a second step to signing in, using an authenticator app (Google Authenticator, Microsoft Authenticator, Authy…).'),
      h('button', { class: 'btn primary', onclick: async ev => { ev.target.disabled = true; try { draw(await api('POST', '/account/mfa/setup')); } catch (e) { toast(e.message, 'error'); ev.target.disabled = false; } } }, 'Turn on'));
      return; }
    const code = h('input', { id: 'mfa_code', inputmode: 'numeric', autocomplete: 'one-time-code', placeholder: '6-digit code', 'aria-label': 'Code from your app' });
    box.append(h('p', null, 'In your authenticator app choose “Enter a setup key” and type this key:'), h('p', null, h('code', { class: 'secret' }, setup.secret)),
      h('p', { class: 'muted' }, 'Account name: Velto-POS. Then enter the 6-digit code the app shows to finish.'), h('div', { class: 'row' }, code,
        h('button', { class: 'btn primary', onclick: async ev => { ev.target.disabled = true; try { await api('POST', '/account/mfa/confirm', { code: code.value }); state.me.mfaEnabled = true; toast('Two-factor sign-in is on', 'ok'); draw(); } catch (e) { toast(e.message, 'error'); ev.target.disabled = false; } } }, 'Confirm')));
  }
  draw(); return box;
}
async function account(main) {
  main.replaceChildren(h('h1', null, 'My account'), h('p', { class: 'muted' }, `${state.me.name} · ${state.me.email}`),
    h('section', { class: 'card' }, h('h2', null, 'Change password'), passwordForm(() => { toast('Password changed. Please sign in again.', 'ok'); logout(); })), mfaCard());
}

// ---------- users (administrators) ----------
function rolePicker(names, selected = []) {
  const boxes = names.map(n => h('label', { class: 'check' }, h('input', { type: 'checkbox', value: n, checked: selected.includes(n) }), n));
  return { el: h('div', null, boxes), get: () => boxes.map(b => b.firstChild).filter(i => i.checked).map(i => i.value) };
}
async function usersScreen(main, flash) {
  const [list, roles, logins] = await Promise.all([api('GET', '/users'), api('GET', '/users/roles'), api('GET', '/users/logins')]);
  const names = roles.map(r => r.name); const notice = h('div');
  const showTemp = (who, pw) => notice.replaceChildren(h('section', { class: 'card' }, h('h2', null, 'Temporary password for ' + who), h('p', null, 'Give it to them now: it is shown only once, and they must choose their own at first sign-in.'), h('p', null, h('code', { class: 'secret' }, pw))));
  const act = (fn, msg) => async ev => { ev.target.disabled = true; try { await fn(); if (msg) toast(msg, 'ok'); route(); } catch (e) { toast(e.message, 'error'); ev.target.disabled = false; } };
  function editRoles(u) {
    const pick = rolePicker(names, u.roles);
    const ov = h('div', { class: 'overlay' }, h('div', { class: 'card receipt', role: 'dialog', 'aria-label': 'Roles' }, h('h2', null, `Roles for ${u.full_name}`), pick.el, h('p'),
      h('div', { class: 'row' }, h('button', { class: 'btn', onclick: () => ov.remove() }, 'Cancel'), h('button', { class: 'btn primary', onclick: act(async () => { await api('POST', `/users/${u.id}/roles`, { roles: pick.get() }); ov.remove(); }, 'Roles updated') }, 'Save'))));
    document.body.append(ov);
  }
  const add = h('form', { class: 'card' }, h('h2', null, 'Add a user')); const pick = rolePicker(names, []);
  const inp = (l, n, t = 'text', x = {}) => h('div', null, h('label', { for: 'nu_' + n }, l), h('input', { id: 'nu_' + n, name: n, type: t, ...x }));
  add.append(h('div', { class: 'row' }, inp('Full name', 'fullName', 'text', { required: true }), inp('Email', 'email', 'email', { required: true }), inp('Password (leave blank to generate one)', 'password', 'password', { minlength: 10, autocomplete: 'new-password' })),
    h('label', null, 'Roles'), pick.el, h('p'), h('button', { class: 'btn primary', type: 'submit' }, 'Create user'));
  add.addEventListener('submit', async e => {
    e.preventDefault(); const v = Object.fromEntries(new FormData(add).entries()); const btn = $('button', add); btn.disabled = true;
    try { const r = await api('POST', '/users', { fullName: v.fullName, email: v.email, roles: pick.get(), ...(v.password ? { password: v.password } : {}) }); toast('User created', 'ok'); await usersScreen(main, r.temporaryPassword ? { who: v.email, pw: r.temporaryPassword } : undefined); }
    catch (err) { toast(err.message, 'error'); btn.disabled = false; }
  });
  const cols = [{ key: 'full_name', label: 'Name' }, { key: 'email', label: 'Email' }, { key: 'roles', label: 'Roles', fmt: v => (v || []).join(', ') },
    { key: 'status', label: 'Status', fmt: (v, r) => (r.locked ? 'locked' : v) }, { key: 'mfa_enabled', label: '2FA', fmt: v => (v ? 'On' : 'Off') },
    { key: 'last_login_at', label: 'Last sign-in', fmt: v => (v ? new Date(v).toLocaleString() : 'never') },
    { key: 'id', label: '', fmt: (id, u) => h('div', { class: 'row' },
      h('button', { class: 'btn small', onclick: () => editRoles(u) }, 'Roles'),
      u.email === state.me.email ? null : h('button', { class: 'btn small', onclick: act(() => api('POST', `/users/${id}/status`, { status: u.status === 'active' ? 'suspended' : 'active' }), u.status === 'active' ? 'User suspended' : 'User reactivated') }, u.status === 'active' ? 'Suspend' : 'Activate'),
      h('button', { class: 'btn small', onclick: async ev => { if (!confirm(`Reset the password for ${u.full_name}?`)) return; ev.target.disabled = true; try { const r = await api('POST', `/users/${id}/reset-password`, {}); await usersScreen(main, { who: u.email, pw: r.temporaryPassword }); } catch (e) { toast(e.message, 'error'); ev.target.disabled = false; } } }, 'Reset password'),
      u.mfa_enabled ? h('button', { class: 'btn small', onclick: act(() => api('POST', `/users/${id}/disable-mfa`, {}), 'Two-factor switched off') }, '2FA off') : null) }];
  main.replaceChildren(h('h1', null, 'Users'), notice, h('section', { class: 'card' }, table(cols, list)), add,
    h('section', { class: 'card' }, h('h2', null, 'Recent sign-in attempts'), table([{ key: 'created_at', label: 'When', fmt: v => new Date(v).toLocaleString() }, { key: 'email', label: 'Email' },
      { key: 'success', label: 'Result', fmt: v => (v ? 'Signed in' : 'Refused') }, { key: 'reason', label: 'Reason' }, { key: 'ip', label: 'From' }], logins)));
  if (flash) showTemp(flash.who, flash.pw);          // shown in the freshly drawn page, once
}

// ---------- restaurant: take orders, bill, pay ----------
async function restaurant(main) {
  const [menu, tables, whs] = await Promise.all([api('GET', '/restaurant/menu'), api('GET', '/restaurant/tables').catch(() => []), api('GET', '/core/warehouses?limit=50').catch(() => ({ rows: [] }))]);
  if (!whs.rows.length) { main.replaceChildren(h('div', { class: 'card' }, h('h2', null, 'No kitchen store yet'), h('p', null, 'An administrator needs to run the quick setup on the Dashboard first.'))); return; }
  if (!whs.rows.some(w => w.id === state.warehouseId)) { state.warehouseId = whs.rows[0].id; sessionStorage.setItem('velto.wh', state.warehouseId); }
  let type = 'dine_in', tableId = tables[0]?.id ?? '', idem = uuid(), busy = false; const draft = [];
  const menuEl = h('div'), draftEl = h('div'), ordersEl = h('div');
  const typeSel = h('select', { id: 'otype', 'aria-label': 'Order type', onchange: e => { type = e.target.value; draw(); } }, [['dine_in', 'Dine in'], ['takeaway', 'Takeaway'], ['delivery', 'Delivery']].map(([v, l]) => h('option', { value: v }, l)));
  const tableSel = h('select', { id: 'otable', 'aria-label': 'Table', onchange: e => { tableId = e.target.value; } }, tables.map(t => h('option', { value: t.id }, `${t.code} (${t.seats} seats, ${t.status})`)));
  const sendBtn = h('button', { class: 'btn primary big', onclick: send }, 'Send to kitchen');

  const cats = [...new Set(menu.map(m => m.category || 'Menu'))];
  menuEl.replaceChildren(...cats.flatMap(cat => [h('h3', null, cat), h('div', { class: 'products' }, menu.filter(m => (m.category || 'Menu') === cat).map(m => h('button', { class: 'product', type: 'button', onclick: () => add(m) },
    h('span', { class: 'p-name' }, m.name), h('span', { class: 'muted' }, m.station), h('span', { class: 'p-price' }, money(m.price)))))]));
  if (!menu.length) menuEl.replaceChildren(h('p', { class: 'muted' }, 'The menu is empty. Add menu items through the API (restaurant menu screens are coming).'));

  function add(m) { const same = draft.find(l => l.item.id === m.id && !l.mods.length && !l.notes); if (same) same.qty++; else draft.push({ item: m, qty: 1, notes: '', mods: [] }); draw(); }
  function draw() {
    tableSel.classList.toggle('hidden', type !== 'dine_in');
    draftEl.replaceChildren(...(draft.length ? draft.map((l, i) => h('div', { class: 'cart-line' },
      h('div', null, h('div', null, l.item.name), ...(l.item.modifiers || []).map(m => h('label', { class: 'check' }, h('input', { type: 'checkbox', checked: l.mods.includes(m.id), onchange: e => { l.mods = e.target.checked ? [...l.mods, m.id] : l.mods.filter(x => x !== m.id); } }), `${m.name} (+${money(m.priceDelta)})`)),
        h('input', { type: 'text', placeholder: 'Note for the kitchen', value: l.notes, 'aria-label': 'Note', oninput: e => { l.notes = e.target.value; } })),
      h('div', { class: 'qty' }, h('button', { class: 'btn small', type: 'button', 'aria-label': 'Less', onclick: () => { l.qty--; if (l.qty <= 0) draft.splice(i, 1); draw(); } }, '−'), h('span', null, l.qty), h('button', { class: 'btn small', type: 'button', 'aria-label': 'More', onclick: () => { l.qty++; draw(); } }, '+')),
      h('div'))) : [h('p', { class: 'muted' }, 'Tap menu items to build the order.')]));
    sendBtn.disabled = !draft.length || busy || (type === 'dine_in' && !tableId);
  }
  async function send() {
    busy = true; draw();
    try {
      const r = await api('POST', '/restaurant/orders', { warehouseId: state.warehouseId, orderType: type, ...(type === 'dine_in' ? { tableId } : {}), idempotencyKey: idem,
        lines: draft.map(l => ({ menuItemId: l.item.id, quantity: String(l.qty), ...(l.notes ? { notes: l.notes } : {}), ...(l.mods.length ? { modifierIds: l.mods } : {}) })) });
      toast(`Order ${r.orderNo} sent to the kitchen`, 'ok'); draft.length = 0; idem = uuid(); busy = false; draw(); loadOrders();
    } catch (e) { busy = false; draw(); toast(e.message, 'error'); }          // idem kept: a retry cannot create a second order
  }
  async function loadOrders() {
    let rows; try { rows = await api('GET', '/restaurant/orders?status=open'); } catch (e) { ordersEl.replaceChildren(h('p', { class: 'err' }, e.message)); return; }
    ordersEl.replaceChildren(...(rows.length ? rows.map(o => h('div', { class: 'cart-line' }, h('div', null, h('strong', null, o.table_code ? `Table ${o.table_code}` : o.order_type.replace('_', ' ')), h('div', { class: 'muted' }, `${o.order_no} · ${o.lines} item${o.lines === 1 ? '' : 's'} · ${money(o.net)} before tax`)),
      can('restaurant.order.pay') ? h('button', { class: 'btn primary small', onclick: () => bill(o) }, 'Bill & pay') : h('span'),
      can('restaurant.order.cancel') ? h('button', { class: 'btn small', onclick: async ev => { const reason = prompt('Why is this order being voided?'); if (!reason) return; ev.target.disabled = true; try { await api('POST', `/restaurant/orders/${o.id}/void`, { reason }); toast('Order voided', 'ok'); } catch (e) { toast(e.message, 'error'); } loadOrders(); } }, 'Void') : h('span'))) : [h('p', { class: 'muted' }, 'No open orders.')]));
  }
  async function bill(o) {
    let method = 'cash', quote = null, payKey = uuid(), working = false;
    const disc = h('input', { type: 'number', min: '0', max: '100', step: '0.01', value: '0', id: 'disc', 'aria-label': 'Discount percent' }), totals = h('div', { class: 'totals' }), payBtn = h('button', { class: 'btn primary big' }, 'Pay');
    const mbtn = ['cash', 'card', 'transfer'].map(m => h('button', { class: 'btn', type: 'button', onclick: () => { method = m; paint(); } }, m[0].toUpperCase() + m.slice(1)));
    const ov = h('div', { class: 'overlay' }, h('div', { class: 'card receipt', role: 'dialog', 'aria-label': 'Bill' }, h('h2', null, `Bill · ${o.table_code ? 'Table ' + o.table_code : o.order_type.replace('_', ' ')}`), h('p', { class: 'muted' }, o.order_no), totals,
      can('restaurant.discount.apply') ? h('div', null, h('label', { for: 'disc' }, 'Discount %'), disc) : null, h('div', { class: 'paybtns' }, mbtn), payBtn, h('p'), h('button', { class: 'btn', onclick: () => ov.remove() }, 'Close')));
    function paint() {
      mbtn.forEach((b, i) => b.classList.toggle('on', ['cash', 'card', 'transfer'][i] === method));
      totals.replaceChildren(...(quote ? [h('div', null, h('span', null, 'Items'), h('span', null, money(quote.net))), Number(quote.discount) ? h('div', null, h('span', null, 'Discount'), h('span', null, '−' + money(quote.discount))) : null,
        Number(quote.serviceCharge) ? h('div', null, h('span', null, 'Service charge'), h('span', null, money(quote.serviceCharge))) : null, h('div', null, h('span', null, 'Tax'), h('span', null, money(quote.tax))), h('div', { class: 'grand' }, h('span', null, 'Total'), h('span', null, money(quote.total)))] : [h('p', { class: 'muted' }, 'Calculating…')]));
      payBtn.disabled = !quote || working; payBtn.textContent = quote ? `Take ${money(quote.total)}` : 'Pay';
    }
    async function requote() { quote = null; paint(); try { quote = await api('GET', `/restaurant/orders/${o.id}/quote${qs({ discountPct: disc.value })}`); } catch (e) { toast(e.message, 'error'); } paint(); }
    disc.addEventListener('change', requote);
    payBtn.addEventListener('click', async () => {
      working = true; paint();
      try { await api('POST', `/restaurant/orders/${o.id}/pay`, { idempotencyKey: payKey, discountPct: disc.value || '0', payments: [{ method, amount: quote.total }] }); toast(`Paid ${money(quote.total)}`, 'ok'); ov.remove(); loadOrders(); }
      catch (e) { working = false; paint(); toast(e.message, 'error'); }       // payKey kept: a retry cannot charge twice
    });
    document.body.append(ov); paint(); requote();
  }
  const canOrder = can('restaurant.order.create');
  main.replaceChildren(h('h1', null, 'Restaurant'), h('div', { class: 'pos' },
    h('section', { class: 'card' }, canOrder ? menuEl : h('p', { class: 'muted' }, 'You can view orders but not create them.')),
    h('div', null, canOrder ? h('section', { class: 'card' }, h('h2', null, 'New order'), h('div', { class: 'row' }, typeSel, tableSel), h('p'), draftEl, h('p'), sendBtn) : null,
      h('section', { class: 'card' }, h('h2', null, 'Open orders'), ordersEl))));
  draw(); await loadOrders(); state.timers.push(setInterval(loadOrders, 10000));
}

boot();
