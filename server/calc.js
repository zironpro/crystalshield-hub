// Calculator team: the salesperson's glass measurements go to the team as Crystal Shield's own calculator
// sheet (server/templates/calculator.xlsx, sizes in inches), the team adds the sizes with wastage and the
// roll widths, and uploads the file back. The hub keeps the file and shows its totals on the deal.
const fs = require('node:fs');
const path = require('node:path');
const ExcelJS = require('exceljs');
const { all, get, run } = require('./db');
const U = require('./util');
const S = require('./settings');
const { scope } = require('./perms');

const TEMPLATE = path.join(__dirname, 'templates', 'calculator.xlsx');
const FIRST_ROW = 5;
const LAST_ROW = 86; // the template's rows with SQM formulas

// the team = everyone whose role may upload calculations (the "Calculation Team" role); admins only if nobody has it
const { can, isAdmin } = require('./perms');
function teamIds() {
  const users = all('SELECT * FROM users WHERE active = 1').filter((u) => can(u, 'calc', 'edit'));
  const team = users.filter((u) => !isAdmin(u));
  return (team.length ? team : users).map((u) => u.id);
}
const inTeam = (u) => can(u, 'calc');
// 48" → 1.22m, 60" → 1.52m, 72" → 1.8m (as written on the quotations)
const ROLL_M = { 36: '0.91m', 40: '1.02m', 48: '1.22m', 60: '1.52m', 72: '1.8m' };
function rollMetres(s) {
  const n = Number(String(s).replace(/[^\d.]/g, ''));
  if (!n) return String(s);
  if (/m$/i.test(String(s).trim()) && !/mm$/i.test(String(s).trim())) return String(s).trim();
  return ROLL_M[n] || (n > 10 ? `${U.r2(n * 0.0254)}m` : `${n}m`);
}
const toInches = (v, unit) => U.r2((Number(v) || 0) * (U.UNIT_TO_M[unit] || 0.01) / 0.0254);

// what the team needs to know besides the sizes: the client (TRN included) and the products & prices offered
function brief(deal) {
  const c = deal.contact_id ? get('SELECT * FROM contacts WHERE id = ?', deal.contact_id) : null;
  const l = deal.lead_id ? get('SELECT * FROM leads WHERE id = ?', deal.lead_id) : null;
  const client = {
    name: c?.name || l?.name || '', company: c?.type === 'business' ? c.name : l?.company || '',
    contact_person: c?.contact_person || '', phone: c?.phone || l?.phone || '', whatsapp: c?.whatsapp || '', email: c?.email || l?.email || '',
    trn: c?.trn || '', address: deal.address || c?.address || '', area: deal.area || c?.area || l?.area || '', city: deal.city || c?.city || l?.city || '',
    location_url: deal.location_url || c?.location_url || '', property_type: deal.property_type || l?.property_type || '',
  };
  if (client.company === client.name) client.company = '';
  // prices: the latest live quotation, else the deal's pricing sheet, else just the products picked on the measurements
  const q = get("SELECT * FROM quotes WHERE deal_id = ? AND status NOT IN ('rejected', 'expired') ORDER BY status = 'accepted' DESC, id DESC LIMIT 1", deal.id);
  let products = []; let source = '';
  if (q) {
    products = all("SELECT name, description, qty, unit, price FROM quote_items WHERE quote_id = ? AND kind = 'item' ORDER BY position, id", q.id);
    source = `Quotation ${q.number}${q.status === 'accepted' ? ' (accepted)' : ` (${q.status})`}`;
  }
  if (!products.length) {
    products = all("SELECT name, description, qty, unit, price FROM deal_items WHERE deal_id = ? AND kind = 'item' ORDER BY position, id", deal.id);
    source = products.length ? 'Deal pricing' : '';
  }
  if (!products.length) {
    // the film and price typed on the measurements, one line per film & price
    products = all(`SELECT COALESCE(NULLIF(m.film, ''), p.name) name, '' description, ROUND(SUM(m.sqm), 2) qty, 'SQM' unit, m.price price
      FROM measurements m LEFT JOIN products p ON p.id = m.product_id WHERE m.deal_id = ? AND (m.film != '' OR m.product_id IS NOT NULL OR m.price IS NOT NULL)
      GROUP BY lower(COALESCE(NULLIF(m.film, ''), p.name, '')), m.price ORDER BY MIN(m.position)`, deal.id).map((x) => ({ ...x, name: x.name || 'Film not named' }));
    source = products.length ? 'Measurements' : '';
  }
  return {
    client, products: products.map((x) => ({ name: x.name, description: x.description || '', qty: x.qty, unit: x.unit, price: x.price })),
    price_source: source, value: deal.value || 0, quote_total: q && products.length && source.startsWith('Quotation') ? q.total : null,
    service: deal.service || l?.service || '', notes: deal.notes || '',
  };
}

// the template with this deal's measurements in the "Actual" columns
async function buildSheet(deal) {
  const rows = all('SELECT * FROM measurements WHERE deal_id = ? ORDER BY position, id', deal.id);
  if (!rows.length) throw Object.assign(new Error('Add the measurements first'), { status: 400 });
  if (rows.length > LAST_ROW - FIRST_ROW + 1) throw Object.assign(new Error(`The calculator has room for ${LAST_ROW - FIRST_ROW + 1} rows — this deal has ${rows.length}`), { status: 400 });
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.readFile(TEMPLATE);
  const ws = wb.worksheets[0];
  const b = brief(deal);
  const cl = b.client;
  const customer = cl.name;
  const by = [...new Set(rows.map((r) => r.created_by).filter(Boolean))].map((id) => get('SELECT name FROM users WHERE id = ?', id)?.name).filter(Boolean);
  ws.getCell('A1').value = `Calculator — ${deal.code}${customer ? ` · ${customer}` : ''}${cl.trn ? ` · TRN ${cl.trn}` : ''}${cl.area || cl.city ? ` · ${[cl.area, cl.city].filter(Boolean).join(', ')}` : ''}`;
  const offer = b.products.filter((p) => p.name).map((p) => `${p.name}${p.price ? ` @ ${U.fmtAED(p.price)}/${p.unit || 'SQM'}` : ''}`).join(' · ');
  ws.getCell('A2').value = [offer && `Offered: ${offer}`, `Measured by ${by.join(', ') || '—'} · ${U.today()}`, 'Client details: see the "Client & products" tab'].filter(Boolean).join('   |   ');
  ws.getCell('A4').value = 'LOCATION';
  const filmOf = (m) => m.film || (m.product_id ? get('SELECT name FROM products WHERE id = ?', m.product_id)?.name : '') || '';
  const films = new Set(rows.map((m) => `${filmOf(m).toLowerCase()}|${m.price ?? ''}`));
  rows.forEach((m, i) => {
    const r = FIRST_ROW + i;
    // with more than one product on the job, say which film goes on each glass
    const f = films.size > 1 ? [filmOf(m), m.price != null ? `AED ${m.price}` : ''].filter(Boolean).join(' @ ') : '';
    ws.getCell(`A${r}`).value = [m.location, f && `(${f})`].filter(Boolean).join(' ') || null;
    ws.getCell(`B${r}`).value = toInches(m.length, m.unit);
    ws.getCell(`C${r}`).value = toInches(m.width, m.unit);
    ws.getCell(`D${r}`).value = m.qty;
  });
  addClientTab(wb, deal, b, by);
  wb.calcProperties = { ...(wb.calcProperties || {}), fullCalcOnLoad: true }; // Excel works out the SQM on opening
  return { buffer: Buffer.from(await wb.xlsx.writeBuffer()), name: `Calculator ${deal.code}${customer ? ` ${customer}` : ''}.xlsx`.replace(/[\\/:*?"<>|]/g, '-') };
}

function addClientTab(wb, deal, b, by) {
  const ws = wb.addWorksheet('Client & products');
  ws.columns = [{ width: 24 }, { width: 46 }, { width: 12 }, { width: 10 }, { width: 18 }];
  const cl = b.client;
  const head = (r, text) => { const c = ws.getCell(`A${r}`); c.value = text; c.font = { bold: true, size: 12 }; };
  head(1, `${deal.code} — ${deal.title}`);
  let r = 3;
  head(r++, 'CLIENT');
  const rows = [['Client', cl.name], ['Company', cl.company], ['Contact person', cl.contact_person], ['Phone', cl.phone], ['WhatsApp', cl.whatsapp !== cl.phone ? cl.whatsapp : ''],
    ['Email', cl.email], ['TRN', cl.trn || 'Not given'], ['Address', cl.address], ['Area / city', [cl.area, cl.city].filter(Boolean).join(', ')], ['Location (map)', cl.location_url],
    ['Property', cl.property_type], ['Service', b.service], ['Measured by', by.join(', ')], ['Deal notes', b.notes]];
  for (const [k, v] of rows) if (v) { ws.getCell(`A${r}`).value = k; ws.getCell(`A${r}`).font = { bold: true }; ws.getCell(`B${r}`).value = v; ws.getCell(`B${r}`).alignment = { wrapText: true, vertical: 'top' }; r++; }
  r++;
  head(r++, `PRODUCTS & PRICE OFFERED${b.price_source ? ` — ${b.price_source}` : ''}`);
  if (!b.products.length) ws.getCell(`A${r++}`).value = 'No product or price on this deal yet';
  else {
    ['Product', 'Description', 'Qty', 'Unit', 'Price / unit (AED)'].forEach((t, i) => { const c = ws.getRow(r).getCell(i + 1); c.value = t; c.font = { bold: true }; });
    r++;
    for (const p of b.products) {
      const row = ws.getRow(r++);
      row.values = [p.name, p.description, p.qty ?? null, p.unit || '', p.price ?? null];
      row.getCell(2).alignment = { wrapText: true, vertical: 'top' };
      row.getCell(5).numFmt = '#,##0.00';
    }
  }
  if (b.quote_total !== null) { r++; ws.getCell(`A${r}`).value = 'Quotation total (incl. VAT)'; ws.getCell(`A${r}`).font = { bold: true }; ws.getCell(`E${r}`).value = b.quote_total; ws.getCell(`E${r}`).numFmt = '#,##0.00'; r++; }
  else if (b.value) { r++; ws.getCell(`A${r}`).value = 'Deal value'; ws.getCell(`A${r}`).font = { bold: true }; ws.getCell(`E${r}`).value = b.value; ws.getCell(`E${r}`).numFmt = '#,##0.00'; r++; }
}

// read the totals the team worked out (labels ACTUAL / W/ WASTAGE and the 48" / 60" / 72" roll rows)
async function readTotals(file) {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.readFile(file);
  const ws = wb.worksheets.find((w) => w.name !== 'Client & products') || wb.worksheets[0];
  const num = (cell) => {
    const v = cell.value;
    const n = v && typeof v === 'object' ? (v.result ?? null) : v;
    return typeof n === 'number' && Number.isFinite(n) ? n : null;
  };
  const text = (cell) => String(cell.value && typeof cell.value === 'object' ? cell.value.result ?? cell.value.richText?.map((t) => t.text).join('') ?? '' : cell.value ?? '').trim();
  let actual = null; let withWastage = null; const rolls = [];
  let sumActual = 0; let sumWastage = 0; let pieces = 0;
  const perRow = []; // per glass row: its SQM with wastage and the roll it is cut from
  const rollOfRow = {};
  // the roll rows add up the glass rows cut from that roll: =SUM(J6:J7,J9:J12,…)
  const rowsIn = (formula) => {
    const out = [];
    for (const m of String(formula || '').matchAll(/\$?J\$?(\d+)(?::\$?J\$?(\d+))?/gi)) {
      const a = Number(m[1]); const b = Number(m[2] || m[1]);
      for (let r = Math.min(a, b); r <= Math.max(a, b) && out.length < 500; r++) out.push(r);
    }
    return out;
  };
  ws.eachRow((row, r) => {
    const label = text(row.getCell(4)).toUpperCase();
    if (label === 'ACTUAL') actual = num(row.getCell(5));
    if (/^W\/?\s*WASTAGE$/.test(label)) withWastage = num(row.getCell(5));
    const roll = text(row.getCell(6));
    if (/^\d+(\.\d+)?\s*("|”|in|inch)?$/i.test(roll) && r > LAST_ROW) {
      rolls.push({ roll: roll.replace(/\s/g, ''), rolls: num(row.getCell(4)), sqm: num(row.getCell(5)) });
      const f = row.getCell(5).value;
      for (const gr of rowsIn(f && typeof f === 'object' ? f.formula || f.sharedFormula : '')) rollOfRow[gr] ||= roll.replace(/\s/g, '');
    }
    if (r >= FIRST_ROW && r <= LAST_ROW) {
      const [b, c, d, g, h, i] = [2, 3, 4, 7, 8, 9].map((k) => num(row.getCell(k)) || 0);
      sumActual += (b * c * d) / 1532.16; sumWastage += (g * h * i) / 1532.16; pieces += d;
      const j = num(row.getCell(10));
      const k = text(row.getCell(11));
      perRow[r - FIRST_ROW] = { wastage_sqm: j ?? (g && h ? (g * h * (i || 1)) / 1532.16 : null), roll: k || null };
    }
  });
  // files saved without calculated values (not opened in Excel): work the SQM out from the sizes, as the sheet does
  if (actual === null && sumActual) actual = sumActual;
  if (withWastage === null && sumWastage) withWastage = sumWastage;
  const r2 = (n) => (n === null ? null : U.r2(n));
  // trailing empty rows are not glass
  while (perRow.length && !perRow[perRow.length - 1]?.wastage_sqm && !perRow[perRow.length - 1]?.roll) perRow.pop();
  return {
    rows: Array.from(perRow, (x, n) => ({ wastage_sqm: x?.wastage_sqm != null ? r2(x.wastage_sqm) : null, roll: x?.roll || rollOfRow[FIRST_ROW + n] || null })),
    actual: r2(actual), with_wastage: r2(withWastage), wastage: actual !== null && withWastage !== null ? r2(withWastage - actual) : null, pieces,
    rolls: rolls.filter((x) => x.rolls || x.sqm).map((x) => ({ roll: x.roll, rolls: r2(x.rolls), sqm: r2(x.sqm) })),
  };
}

function register(ctx) {
  const { app, h, ha, need, fail, clean, timeline, notify, receiveUpload, removeStored, sendStored } = ctx;
  const crm = () => require('./crm');
  const userName = (id) => (id ? get('SELECT name FROM users WHERE id = ?', id)?.name : null);
  const canCalc = (u, d) => !!d && (crm().canSeeDeal(u, d) || inTeam(u));
  function dealFor(u, id) {
    const d = get('SELECT * FROM deals WHERE id = ?', id);
    if (!canCalc(u, d)) fail(404, 'Deal not found');
    return d;
  }
  // the team may open the files of deals sent to them (the returned calculator)
  const dealFiles = ctx.fileAccess.deal;
  ctx.fileAccess.deal = (u, id, write) => !!dealFiles?.(u, id, write) || (!write && inTeam(u) && !!get('SELECT 1 FROM calc_requests WHERE deal_id = ?', id));
  const latest = (dealId) => get('SELECT * FROM calc_requests WHERE deal_id = ? ORDER BY id DESC LIMIT 1', dealId);
  const pub = (c) => c && ({ ...c, result: c.result ? JSON.parse(c.result) : null, sent_by_name: userName(c.sent_by), returned_by_name: userName(c.returned_by) });

  // status for the deal page
  app.get('/api/deals/:id/calc', need('crm'), h((req) => {
    const d = dealFor(req.user, req.params.id);
    return { calc: pub(latest(d.id)), history: all('SELECT * FROM calc_requests WHERE deal_id = ? ORDER BY id DESC LIMIT 10', d.id).map(pub), team: teamIds().length };
  }));

  // the calculator sheet with this deal's measurements (for the team, or to look at)
  app.get('/api/deals/:id/calc/sheet', ha(async (req, res) => {
    const d = dealFor(req.user, req.params.id);
    const { buffer, name } = await buildSheet(d);
    res.set({ 'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(name)}`, 'Cache-Control': 'no-store' });
    res.end(buffer);
  }));

  // salesperson: send the measurements to the calculator team
  app.post('/api/deals/:id/calc/send', need('crm', 'edit'), h((req) => {
    const d = dealFor(req.user, req.params.id);
    const m = get('SELECT COUNT(*) n, COALESCE(SUM(sqm), 0) sqm FROM measurements WHERE deal_id = ?', d.id);
    if (!m.n) fail(400, 'Add the measurements first');
    const team = teamIds();
    if (!team.length) fail(400, 'Nobody has the Calculation Team role yet — give it to the team in Team & roles');
    const note = clean(req.body.note, 500);
    const open = latest(d.id);
    if (open?.status === 'pending') run("UPDATE calc_requests SET sent_by = ?, sent_at = datetime('now'), note = ?, pieces = ?, measured_sqm = ? WHERE id = ?", req.user.id, note, m.n, U.r2(m.sqm), open.id);
    else run('INSERT INTO calc_requests (deal_id, sent_by, note, pieces, measured_sqm) VALUES (?, ?, ?, ?, ?)', d.id, req.user.id, note, m.n, U.r2(m.sqm));
    timeline('deal', d.id, req.user.id, 'system', `Measurements sent to the calculator team (${m.n} rows, ${U.r2(m.sqm)} SQM)${note ? `: ${note}` : ''}`);
    notify(team, { type: 'calc', title: `📐 New calculation: ${d.code} — ${d.title}`, body: `${m.n} glass sizes from ${req.user.name}${note ? ` · ${note}` : ''}`, link: 'calculations' }, { exclude: req.user.id });
    ctx.broadcast('crm', 'deals', { id: d.id });
    ctx.emitTo(team, 'calc');
    return { calc: pub(latest(d.id)) };
  }));

  // team: upload the calculated file
  app.post('/api/deals/:id/calc/return', ha(async (req) => {
    const d = dealFor(req.user, req.params.id);
    if (!can(req.user, 'calc', 'edit') && !can(req.user, 'crm', 'edit')) fail(403, "You don't have access to do that");
    const f = await receiveUpload(req, { max: 20 * 1048576 });
    if (!/\.xlsx$/i.test(f.name)) { removeStored(f.token); fail(400, 'Upload the calculator as an Excel file (.xlsx)'); }
    let result;
    try { result = await readTotals(path.join(ctx.UPLOAD_DIR, f.token)); } catch { removeStored(f.token); fail(400, 'Could not read this Excel file — save it as .xlsx and try again'); }
    const fileId = Number(run('INSERT INTO files (token, entity, entity_id, kind, name, mime, size, user_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      f.token, 'deal', d.id, 'calculation', f.name, 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', f.size, req.user.id).lastInsertRowid);
    const open = latest(d.id);
    if (open?.status === 'pending') run("UPDATE calc_requests SET status = 'returned', returned_by = ?, returned_at = datetime('now'), file_id = ?, result = ? WHERE id = ?", req.user.id, fileId, JSON.stringify(result), open.id);
    else run("INSERT INTO calc_requests (deal_id, status, sent_by, returned_by, returned_at, file_id, result) VALUES (?, 'returned', ?, ?, datetime('now'), ?, ?)", d.id, req.user.id, req.user.id, fileId, JSON.stringify(result));
    const summary = [result.actual !== null && `actual ${result.actual} SQM`, result.with_wastage !== null && `with wastage ${result.with_wastage} SQM`,
      ...result.rolls.filter((r) => r.rolls).map((r) => `${r.roll} roll × ${r.rolls}`)].filter(Boolean).join(' · ');
    timeline('deal', d.id, req.user.id, 'document', `Calculation returned${summary ? `: ${summary}` : ''}`, { file_id: fileId });
    const sender = open?.sent_by;
    notify([d.owner_id, sender].filter(Boolean), { type: 'calc', title: `✅ Calculation ready: ${d.code} — ${d.title}`, body: summary || f.name, link: `deals/${d.id}` }, { exclude: req.user.id });
    ctx.broadcast('crm', 'deals', { id: d.id });
    ctx.emitTo(teamIds(), 'calc');
    return { calc: pub(latest(d.id)) };
  }));

  // salesperson: a quotation from the measurements (film & price per room) and the calculation (wastage, roll sizes)
  app.post('/api/deals/:id/calc/quote', need('quotes', 'create'), h((req) => {
    const d = dealFor(req.user, req.params.id);
    if (!crm().canSeeDeal(req.user, d)) fail(404, 'Deal not found');
    const c = latest(d.id);
    const result = c?.status === 'returned' && c.result ? JSON.parse(c.result) : null;
    const basis = req.body.basis === 'wastage' ? 'wastage' : 'actual';
    const ms = all('SELECT * FROM measurements WHERE deal_id = ? ORDER BY position, id', d.id);
    if (!ms.length) fail(400, 'Add the measurements first');
    const ratio = result?.actual && result?.with_wastage ? result.with_wastage / result.actual : 1;
    const groups = new Map();
    ms.forEach((m, i) => {
      const p = m.product_id ? get('SELECT * FROM products WHERE id = ?', m.product_id) : null;
      const film = m.film || p?.name || 'Window film';
      const key = `${film.toLowerCase()}|${m.price ?? ''}`;
      if (!groups.has(key)) groups.set(key, { film, p, price: m.price ?? p?.sell_price ?? 0, actual: 0, wastage: 0, rolls: new Set() });
      const g = groups.get(key);
      const row = result?.rows?.[i];
      g.actual += m.sqm;
      g.wastage += row?.wastage_sqm != null ? row.wastage_sqm : m.sqm * ratio;
      if (row?.roll) g.rolls.add(rollMetres(row.roll));
    });
    const items = [...groups.values()].map((g) => ({
      kind: 'item', product_id: g.p?.id || null, name: g.film, unit: 'SQM', price: U.r2(g.price), cost: g.p?.cost_price || 0,
      qty: U.r2(basis === 'wastage' ? g.wastage : g.actual),
      description: [g.rolls.size && `Roll Size: ${[...g.rolls].join(' / ')}`, g.p?.warranty_years && `Warranty: ${g.p.warranty_years} year${g.p.warranty_years === 1 ? '' : 's'} warranty`].filter(Boolean).join('\n'),
    }));
    if (!ctx.createQuote) fail(500, 'Quotations are not available');
    const q = ctx.createQuote(req, { deal: d, contactId: d.contact_id, items, extra: {} });
    timeline('deal', d.id, req.user.id, 'document', `Quotation ${q.number} made from the ${result ? 'calculation' : 'measurements'} (${basis === 'wastage' ? 'SQM with wastage' : 'measured SQM'})`, { quote_id: q.id });
    return { quote: q };
  }));

  // team: the queue
  app.get('/api/calculations', h((req) => {
    if (!inTeam(req.user) && scope(req.user, 'crm') !== 'all') fail(403, 'Only the calculator team can see this page');
    const rows = all(`SELECT c.*, d.code deal_code, d.title deal_title, d.area, d.city, ct.name customer FROM calc_requests c JOIN deals d ON d.id = c.deal_id
      LEFT JOIN contacts ct ON ct.id = d.contact_id WHERE c.status = 'pending' OR c.returned_at > datetime('now', '-30 days') ORDER BY c.status = 'pending' DESC, c.id DESC LIMIT 300`);
    return { items: rows.map((c) => ({ ...pub(c), brief: brief(get('SELECT * FROM deals WHERE id = ?', c.deal_id)) })) };
  }));
}

module.exports = { register, buildSheet, readTotals, teamIds, brief };
