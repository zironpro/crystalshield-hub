// WhatsApp conversations with customers: the thread on a lead / customer, and the inbox of every chat.
import { useState, useEffect, useRef, useMemo } from 'preact/hooks';
import { html, api, upload, shrinkImage, useLoad, can, go, errToast, fmtDate, fmtTime, timeAgo, LEAD_STATUS } from '../lib.js';
import { Icon, WaIcon, Spinner, Empty, PageHead, SearchBox, Chips } from '../ui.js';

const TICK = { sent: '✓', delivered: '✓✓', read: '✓✓', failed: '⚠' };
const dayOf = (s) => fmtDate(s, { weekday: true });

function Bubble({ m }) {
  const src = `/api/whatsapp/media/${m.id}`;
  if (m.type === 'reaction') return html`<div class="wa-note">${m.direction === 'in' ? 'Customer' : 'You'} reacted ${m.body}</div>`;
  let media = null;
  if (m.has_media) {
    if (m.type === 'image' || m.type === 'sticker') media = html`<a href=${src} target="_blank" rel="noopener"><img class=${m.type} src=${src} alt="" loading="lazy" /></a>`;
    else if (m.type === 'audio') media = html`<audio controls preload="none" src=${src} />`;
    else if (m.type === 'video') media = html`<video controls preload="metadata" src=${src} />`;
    else media = html`<a class="fchip" href=${`${src}?download=1`}><${Icon} name="file" size=${15} /> ${m.media_name || 'Document'}</a>`;
  }
  const who = m.direction === 'in' ? '' : m.via === 'phone' ? 'Phone' : m.user_name || 'Hub';
  return html`<div class="wa-msg ${m.direction}">
    <div class="wa-bubble">
      ${media}
      ${m.body ? html`<p>${m.body}</p>` : !media && html`<p class="faint"><i>[${m.type === 'audio' ? 'voice note' : m.type}]</i></p>`}
      <span class="wa-meta">${who && html`<span>${who} · </span>`}${fmtTime(m.created_at)}${m.direction === 'out' && m.status && html` <b class="tick ${m.status}" title=${m.status}>${TICK[m.status] || ''}</b>`}</span>
      ${m.status === 'failed' && m.error && html`<span class="wa-error">${m.error}</span>`}
    </div>
  </div>`;
}

function Composer({ phone, disabled, reason, onSent }) {
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const fileRef = useRef();
  async function sendText() {
    const t = text.trim();
    if (!t || busy) return;
    setBusy(true);
    try { await api('/whatsapp/send', { method: 'POST', body: { phone, text: t } }); setText(''); onSent?.(); } catch (e) { errToast(e); }
    setBusy(false);
  }
  async function sendFile(file) {
    if (!file) return;
    setBusy(true);
    try {
      const f = /^image\//.test(file.type) ? await shrinkImage(file) : file;
      await upload(`/whatsapp/send-file?phone=${encodeURIComponent(phone)}&caption=${encodeURIComponent(text.trim())}`, f, { name: f.name });
      setText(''); onSent?.();
    } catch (e) { errToast(e); }
    setBusy(false);
    if (fileRef.current) fileRef.current.value = '';
  }
  if (disabled) return html`<div class="wa-closed">${reason}</div>`;
  return html`<div class="wa-composer">
    <button class="btn ghost icon" title="Send a photo or file" disabled=${busy} onClick=${() => fileRef.current?.click()}><${Icon} name="paperclip" size=${18} /></button>
    <input ref=${fileRef} type="file" hidden accept="image/*,video/*,audio/*,application/pdf,.doc,.docx,.xls,.xlsx" onChange=${(e) => sendFile(e.target.files[0])} />
    <textarea rows="1" value=${text} placeholder="Type a reply…" disabled=${busy}
      onInput=${(e) => { setText(e.target.value); e.target.style.height = 'auto'; e.target.style.height = `${Math.min(e.target.scrollHeight, 160)}px`; }}
      onKeyDown=${(e) => { if (e.key === 'Enter' && !e.shiftKey && !matchMedia('(pointer: coarse)').matches) { e.preventDefault(); sendText(); } }} />
    <button class="btn primary icon" title="Send" disabled=${busy || !text.trim()} onClick=${sendText}><${Icon} name="send" size=${18} /></button>
  </div>`;
}

// The conversation with one phone number (on a lead, a customer, or in the inbox)
export function WhatsAppThread({ phone, head }) {
  const [data, reload, error] = useLoad(phone ? `/whatsapp/thread?phone=${encodeURIComponent(phone)}` : null, ['whatsapp']);
  const listRef = useRef();
  const count = data?.messages?.length || 0;
  useEffect(() => { const el = listRef.current; if (el) el.scrollTop = el.scrollHeight; }, [count, data?.phone]);
  if (!phone) return html`<div class="card"><p class="muted small">Add a phone number to see the WhatsApp chat.</p></div>`;
  if (error) return html`<div class="card"><p class="muted small">${error.message}</p></div>`;
  if (!data) return html`<div class="card"><${Spinner} /></div>`;
  const w = data.window;
  let reason = '';
  if (!can('crm', 'edit')) reason = 'You can read this chat. Replying needs edit access to leads.';
  else if (!data.ready) reason = html`To reply from here, add the Dualhook API key in ${can('settings') ? html`<a class="link" href="#/settings?tab=leads">Settings → Lead capture</a>` : 'Settings → Lead capture (ask an admin)'}.`;
  else if (w.open === false) reason = 'The customer last wrote more than 24 hours ago, so WhatsApp only allows replies from the WhatsApp Business app on the phone. As soon as they write again you can reply here.';
  const hoursLeft = w.open ? Math.max(0, Math.floor((new Date(w.closes_at) - Date.now()) / 36e5)) : null;
  let lastDay = '';
  return html`<div class="card flush wa-thread">
    <div class="wa-head">${head || html`<span class="row" style=${{ gap: '8px' }}><span class="wa-logo"><${WaIcon} size=${16} /></span><b>WhatsApp</b><span class="muted small">+${data.phone}</span></span>`}
      ${w.open && html`<span class="small muted" title="WhatsApp lets businesses reply freely for 24 hours after the customer's last message">Reply window: ${hoursLeft}h left</span>`}</div>
    <div class="wa-list" ref=${listRef}>
      ${count === 0 ? html`<p class="muted small" style=${{ textAlign: 'center', margin: '40px 12px' }}>No WhatsApp messages with this number yet. New messages appear here as they arrive.</p>`
        : data.messages.map((m) => {
          const d = dayOf(m.created_at);
          const sep = d !== lastDay; lastDay = d;
          return html`${sep && html`<div class="wa-day"><span>${d}</span></div>`}<${Bubble} m=${m} />`;
        })}
    </div>
    <${Composer} phone=${data.phone} disabled=${!!reason} reason=${reason} onSent=${reload} />
  </div>`;
}

async function makeLead(c) {
  try {
    const r = await api('/leads', { method: 'POST', body: { name: c.name.startsWith('+') ? `WhatsApp ${c.name}` : c.name, phone: `+${c.phone}`, source: 'WhatsApp' } });
    go(`leads/${r.lead.id}`);
  } catch (e) { errToast(e); }
}

// Every WhatsApp chat, newest first
export function WhatsAppInbox({ phone }) {
  const [data] = useLoad('/whatsapp/inbox', ['whatsapp', 'leads']);
  const [q, setQ] = useState('');
  const [filter, setFilter] = useState('all');
  const list = data?.conversations || [];
  const shown = useMemo(() => list.filter((c) => (filter === 'waiting' ? c.waiting : true)
    && (!q || [c.name, c.phone, c.last.body].some((x) => String(x || '').toLowerCase().includes(q.toLowerCase())))), [list, q, filter]);
  const current = list.find((c) => c.phone === phone);
  const head = current && html`<span class="row" style=${{ gap: '10px' }}>
    <button class="btn ghost icon wa-back" onClick=${() => go('whatsapp')}><${Icon} name="back" size=${16} /></button>
    <span><b>${current.name}</b><br /><span class="small muted">+${current.phone}</span></span>
    ${current.lead_id && html`<a class="btn ghost small" href=${`#/leads/${current.lead_id}`}>Lead${current.lead_status ? ` · ${LEAD_STATUS[current.lead_status]?.label || ''}` : ''}</a>`}
    ${current.contact_id && html`<a class="btn ghost small" href=${`#/contacts/${current.contact_id}`}>Customer</a>`}
    ${!current.lead_id && !current.contact_id && can('crm', 'create') && html`<button class="btn ghost small" onClick=${() => makeLead(current)}><${Icon} name="plus" size=${14} /> Make lead</button>`}
  </span>`;
  return html`<div class="page wide">
    <${PageHead} eyebrow="Sales" title="WhatsApp" sub="Chats on the business number. Replies from the phone and from the hub both show here." />
    ${!data ? html`<${Spinner} />` : html`<div class="wa-inbox ${phone ? 'has-thread' : ''}">
      <div class="card flush wa-convs">
        <div class="wa-convs-tools"><${SearchBox} value=${q} onInput=${setQ} placeholder="Search chats…" />
          <${Chips} value=${filter} onChange=${setFilter} options=${[['all', 'All', list.length], ['waiting', 'Awaiting reply', list.filter((c) => c.waiting).length]]} /></div>
        ${shown.length === 0 ? html`<${Empty} icon="chat" title="No chats here">WhatsApp messages to the business number appear here as they arrive.<//>`
          : shown.map((c) => html`<button class="wa-conv ${c.phone === phone ? 'on' : ''}" onClick=${() => go(`whatsapp/${c.phone}`)}>
            <span class="grow"><b>${c.name}</b><small>${c.last.direction === 'out' ? `${c.last.via === 'phone' ? 'Phone' : 'You'}: ` : ''}${c.last.body || `[${c.last.type === 'audio' ? 'voice note' : c.last.type}]`}</small></span>
            <span class="wa-conv-side"><small>${timeAgo(c.last.created_at)}</small>${c.waiting && html`<i class="wa-dot" title="Awaiting reply" />`}</span>
          </button>`)}
      </div>
      <div class="wa-pane">${phone ? html`<${WhatsAppThread} key=${phone} phone=${phone} head=${head} />` : html`<div class="card"><${Empty} icon="chat" title="Pick a chat">Choose a conversation on the left to read it and reply.<//></div>`}</div>
    </div>`}
  </div>`;
}
