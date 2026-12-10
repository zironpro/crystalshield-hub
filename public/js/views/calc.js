// Calculator team: measurements go out as the calculator sheet, the team uploads it back with wastage & rolls.
import { useState, useRef } from 'preact/hooks';
import { html, api, upload, useLoad, store, can, scope, go, toast, errToast, timeAgo, qty, aed } from '../lib.js';
import { Icon, Spinner, Empty, PageHead, Badge, Chips, Modal } from '../ui.js';

export const inCalcTeam = () => can('calc', 'edit');
export const seesCalculations = () => can('calc') || scope('crm') === 'all';

function UploadButton({ dealId, label = 'Upload calculated file', onDone, kind = 'primary' }) {
  const ref = useRef();
  const [busy, setBusy] = useState(false);
  async function pick(file) {
    if (!file) return;
    setBusy(true);
    try { await upload(`/deals/${dealId}/calc/return`, file, { name: file.name }); toast('✅ Calculation saved'); onDone?.(); } catch (e) { errToast(e); }
    setBusy(false);
    if (ref.current) ref.current.value = '';
  }
  return html`<button class="btn ${kind} small" disabled=${busy} onClick=${() => ref.current?.click()}><${Icon} name="upload" size=${14} /> ${busy ? 'Uploading…' : label}</button>
    <input ref=${ref} type="file" hidden accept=".xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" onChange=${(e) => pick(e.target.files[0])} />`;
}

export function Totals({ r }) {
  if (!r) return null;
  const pct = r.actual && r.wastage !== null ? ` (${qty((r.wastage / r.actual) * 100)}%)` : '';
  return html`<div class="calc-totals">
    <div><span>Actual</span><b>${r.actual !== null ? `${qty(r.actual)} SQM` : '—'}</b></div>
    <div><span>With wastage</span><b>${r.with_wastage !== null ? `${qty(r.with_wastage)} SQM` : '—'}</b></div>
    <div><span>Wastage</span><b>${r.wastage !== null ? `${qty(r.wastage)} SQM${pct}` : '—'}</b></div>
    ${r.rolls?.map((x) => html`<div><span>${x.roll} rolls</span><b>${x.rolls !== null ? qty(x.rolls) : '—'}</b>${x.sqm !== null && html`<small>${qty(x.sqm)} SQM</small>`}</div>`)}
  </div>`;
}

// The client (with TRN) and the products & prices offered, for the team
function Brief({ b }) {
  if (!b) return null;
  const c = b.client;
  const tel = (n) => n && html`<a class="link" href=${`tel:${n}`}>${n}</a>`;
  const rows = [['Client', c.name], ['Company', c.company], ['Contact person', c.contact_person], ['Phone', tel(c.phone)], ['WhatsApp', c.whatsapp && c.whatsapp !== c.phone ? tel(c.whatsapp) : ''],
    ['Email', c.email], ['TRN', c.trn || html`<span class="faint">Not given</span>`], ['Address', [c.address, c.area, c.city].filter(Boolean).join(', ')],
    ['Map', c.location_url && html`<a class="link" href=${c.location_url} target="_blank" rel="noopener">Open location</a>`], ['Property', c.property_type], ['Service', b.service]].filter(([, v]) => v);
  return html`<div class="calc-brief">
    <dl>${rows.map(([k, v]) => html`<dt>${k}</dt><dd>${v}</dd>`)}</dl>
    <div><b class="small">Products & price offered</b>${b.price_source && html` <span class="muted small">· ${b.price_source}</span>`}
      ${b.products.length ? html`<table class="calc-products"><tbody>${b.products.map((p) => html`<tr><td>${p.name}${p.description && html`<br /><small class="muted">${p.description}</small>`}</td>
        <td class="num">${p.qty ? `${qty(p.qty)} ${p.unit || ''}` : ''}</td><td class="num"><b>${p.price ? `${aed(p.price)}/${p.unit || 'SQM'}` : '—'}</b></td></tr>`)}</tbody></table>`
        : html`<p class="muted small" style=${{ margin: '4px 0 0' }}>No product or price on this deal yet.</p>`}
      ${b.quote_total !== null ? html`<p class="small" style=${{ margin: '4px 0 0' }}>Quotation total: <b>${aed(b.quote_total)}</b> incl. VAT</p>` : b.value ? html`<p class="small" style=${{ margin: '4px 0 0' }}>Deal value: <b>${aed(b.value)}</b></p>` : ''}</div>
  </div>`;
}

// Quotation from the measurements + calculation: charge on the measured SQM or the SQM with wastage
function MakeQuote({ deal, calc, onClose }) {
  const r = calc?.status === 'returned' ? calc.result : null;
  const [basis, setBasis] = useState('actual');
  const [busy, setBusy] = useState(false);
  async function make() {
    setBusy(true);
    try { const x = await api(`/deals/${deal.id}/calc/quote`, { method: 'POST', body: { basis } }); toast(`📄 Quotation ${x.quote.number} created`); go(`quotes/${x.quote.id}`); } catch (e) { errToast(e); setBusy(false); }
  }
  return html`<${Modal} title="Make the quotation" onClose=${onClose}>
    <div class="form">
      <p class="muted" style=${{ margin: 0 }}>One line per film, with the price per SQM from the measurements${r?.rows?.some((x) => x.roll) ? ' and the roll size from the calculation' : ''}. You can change anything before sending.</p>
      <label class="check"><input type="radio" name="b" checked=${basis === 'actual'} onChange=${() => setBasis('actual')} /><span><b>Charge the measured SQM</b>${r?.actual != null ? ` — ${qty(r.actual)} SQM` : ''}</span></label>
      <label class="check"><input type="radio" name="b" checked=${basis === 'wastage'} disabled=${!r} onChange=${() => setBasis('wastage')} /><span><b>Charge the SQM with wastage</b>${r?.with_wastage != null ? ` — ${qty(r.with_wastage)} SQM` : r ? '' : ' (after the calculation comes back)'}</span></label>
      <div class="form-actions"><button class="btn ghost" onClick=${onClose}>Cancel</button><button class="btn primary" disabled=${busy} onClick=${make}>${busy ? 'Creating…' : 'Create quotation'}</button></div>
    </div>
  <//>`;
}

// On the deal's Measurements tab
export function CalcPanel({ deal, hasRows, editable }) {
  const [data, reload] = useLoad(`/deals/${deal.id}/calc`, ['calc', 'deals']);
  const [busy, setBusy] = useState(false);
  const [quoting, setQuoting] = useState(false);
  if (!data) return html`<div class="card"><${Spinner} /></div>`;
  const c = data.calc;
  const sheet = html`<a class="btn ghost small" href=${`/api/deals/${deal.id}/calc/sheet`}><${Icon} name="download" size=${14} /> Calculator sheet</a>`;
  async function send() {
    const note = c?.status === 'pending' ? '' : prompt('Anything the calculator team should know? (optional)', '') ?? null;
    if (note === null) return;
    setBusy(true);
    try { await api(`/deals/${deal.id}/calc/send`, { method: 'POST', body: { note } }); toast('📐 Sent to the calculator team'); reload(); } catch (e) { errToast(e); }
    setBusy(false);
  }
  const sendBtn = (label, kind = 'primary') => editable && hasRows && html`<button class="btn ${kind} small" disabled=${busy} onClick=${send}><${Icon} name="send" size=${14} /> ${label}</button>`;
  const canReturn = inCalcTeam() || can('crm', 'edit');
  return html`<div class="card calc-panel">
    <div class="card-head"><div><h2>Calculation</h2>
      <p class="muted small" style=${{ margin: '2px 0 0' }}>${!c ? 'Send the measurements to the calculator team — they add wastage and roll sizes and send the sheet back.'
        : c.status === 'pending' ? `With the calculator team · sent ${timeAgo(c.sent_at)} by ${c.sent_by_name || '—'}${c.note ? ` · “${c.note}”` : ''}`
          : `Calculated by ${c.returned_by_name || '—'} · ${timeAgo(c.returned_at)}`}</p></div>
      <div class="btn-row">${hasRows && sheet}
        ${!c && sendBtn('Send to calculator team')}
        ${c?.status === 'pending' && sendBtn('Send again (after changes)', 'ghost')}
        ${c?.status === 'pending' && canReturn && html`<${UploadButton} dealId=${deal.id} onDone=${reload} />`}
        ${c?.status === 'returned' && c.file_id && html`<a class="btn ghost small" href=${`/api/files/${c.file_id}?download=1`}><${Icon} name="file" size=${14} /> Calculated file</a>`}
        ${c?.status === 'returned' && sendBtn('Send again', 'ghost')}
        ${c?.status === 'returned' && can('quotes', 'create') && html`<button class="btn primary small" onClick=${() => setQuoting(true)}><${Icon} name="file" size=${14} /> Make quotation</button>`}</div></div>
    ${quoting && html`<${MakeQuote} deal=${deal} calc=${c} onClose=${() => setQuoting(false)} />`}
    ${!data.team && editable && !c && html`<p class="small orange" style=${{ margin: '4px 0 0' }}>Nobody has the Calculation Team role yet — ${can('team') ? html`<a class="link" href="#/team">give it to them in Team & roles</a>` : 'ask an admin to set it up in Team & roles'}.</p>`}
    ${c?.status === 'returned' && (c.result ? html`<${Totals} r=${c.result} />` : html`<p class="muted small">The totals could not be read from the file — open it to see them.</p>`)}
  </div>`;
}

// The team's queue (Calculations in the menu)
export function Calculations() {
  const [data, reload, error] = useLoad('/calculations', ['calc', 'deals']);
  const [filter, setFilter] = useState('pending');
  if (error) return html`<div class="page"><h1>Calculations</h1><p class="muted">${error.message}</p></div>`;
  const items = data?.items || [];
  const shown = items.filter((c) => filter === 'all' || c.status === filter);
  return html`<div class="page">
    <${PageHead} eyebrow="Sales" title="Calculations" sub="Download the calculator sheet, add the sizes with wastage and the roll widths, then upload it back." />
    <div class="toolbar"><${Chips} value=${filter} onChange=${setFilter} options=${[['pending', 'To do', items.filter((c) => c.status === 'pending').length], ['returned', 'Done (30 days)', items.filter((c) => c.status === 'returned').length], ['all', 'All']]} /></div>
    ${!data ? html`<${Spinner} />` : shown.length === 0 ? html`<div class="card"><${Empty} icon="ruler" title=${filter === 'pending' ? 'Nothing to calculate' : 'Nothing here'}>New measurements appear here when a salesperson sends them.<//></div>`
      : html`<div class="stack">${shown.map((c) => html`<div class="card calc-panel">
        <div class="card-head"><div>
          <h2>${can('crm') ? html`<a class="link" href=${`#/deals/${c.deal_id}`}>${c.deal_code}</a>` : c.deal_code} · ${c.deal_title}</h2>
          <p class="muted small" style=${{ margin: '2px 0 0' }}>${[c.customer, [c.area, c.city].filter(Boolean).join(', ')].filter(Boolean).join(' · ')}</p>
          <p class="small" style=${{ margin: '4px 0 0' }}>${c.pieces} sizes · ${qty(c.measured_sqm)} SQM measured · from ${c.sent_by_name || '—'} ${timeAgo(c.sent_at)}${c.note ? html` · <i>“${c.note}”</i>` : ''}</p></div>
          <div class="btn-row">${c.status === 'pending' ? html`<${Badge} tone="orange">To do<//>` : html`<${Badge} tone="green">Done<//>`}</div></div>
        <${Brief} b=${c.brief} />
        <div class="btn-row" style=${{ marginTop: '6px' }}>
          <a class="btn ghost small" href=${`/api/deals/${c.deal_id}/calc/sheet`}><${Icon} name="download" size=${14} /> Download calculator sheet</a>
          <${UploadButton} dealId=${c.deal_id} onDone=${reload} label=${c.status === 'pending' ? 'Upload calculated file' : 'Upload a corrected file'} kind=${c.status === 'pending' ? 'primary' : 'ghost'} />
          ${c.file_id && html`<a class="btn ghost small" href=${`/api/files/${c.file_id}?download=1`}><${Icon} name="file" size=${14} /> Returned file</a>`}</div>
        ${c.status === 'returned' && c.result && html`<${Totals} r=${c.result} />`}
      </div>`)}</div>`}
  </div>`;
}
