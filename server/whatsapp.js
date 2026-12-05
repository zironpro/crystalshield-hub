// WhatsApp conversations with customers, on the business number connected through the WhatsApp Cloud API
// (directly, or with a coexistence provider such as Dualhook so the number keeps working in the phone app).
// Incoming messages, replies typed on the phone ("echoes") and delivery receipts arrive on the public webhook
// in crm.js, which hands each change to record(). Replies from the hub go out through the provider's
// Cloud-API-compatible endpoint (https://api.dualhook.com/v25.0/<phone number id>/messages).
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { all, get, run, tx } = require('./db');
const U = require('./util');
const { scope } = require('./perms');

const crm = () => require('./crm'); // crm.js also requires this file
const DEFAULT_BASE = 'https://api.dualhook.com/v25.0';
const MAX_MEDIA = 50 * 1024 * 1024;
const WINDOW_MS = 24 * 3600e3; // WhatsApp's customer service window

const config = () => ({
  base: (U.setting('wa_api_base') || DEFAULT_BASE).replace(/\/$/, ''),
  key: U.setting('wa_api_key') || '',
  phoneId: U.setting('wa_phone_number_id') || '',
});
const ready = () => { const c = config(); return !!(c.key && c.phoneId); };

const digits = (p) => crm().normPhone(p);
const keyOf = (p) => crm().phoneKey(p);
const when = (ts) => (Number(ts) > 0 ? new Date(Number(ts) * 1000).toISOString().replace('T', ' ').slice(0, 19) : null);

// Short text for a message of any type (also used for the lead's history and alerts)
function describe(m) {
  const media = m[m.type] || {};
  switch (m.type) {
    case 'text': return m.text?.body || '';
    case 'image': case 'video': case 'document': return media.caption || (m.type === 'document' && media.filename) || '';
    case 'location': return [m.location?.name, m.location?.address].filter(Boolean).join(', ') || `${m.location?.latitude},${m.location?.longitude}`;
    case 'reaction': return m.reaction?.emoji || '';
    case 'button': return m.button?.text || '';
    case 'interactive': return m.interactive?.button_reply?.title || m.interactive?.list_reply?.title || '';
    case 'contacts': return (m.contacts || []).map((c) => [c.name?.formatted_name, c.phones?.[0]?.phone].filter(Boolean).join(' ')).join(', ');
    case 'media_placeholder': return '[photo or file — open it on the phone]';
    default: return '';
  }
}
const label = (m) => describe(m) || `[${m.type === 'audio' ? 'voice note' : m.type || 'message'}]`;

// ---------- incoming webhook (one "change" value from Meta) ----------
const MEDIA_TYPES = ['image', 'video', 'audio', 'document', 'sticker'];
const HISTORY_STATUS = { SENT: 'sent', DELIVERED: 'delivered', READ: 'read', PLAYED: 'read', ERROR: 'failed' };
function record(ctx, v) {
  if (v.metadata?.phone_number_id && v.metadata.phone_number_id !== U.setting('wa_phone_number_id')) U.setSetting('wa_phone_number_id', String(v.metadata.phone_number_id));
  const touched = new Set();
  const save = (m, direction, via, customer, status = '') => {
    const phone = digits(customer);
    if (!m.id || keyOf(phone).length < 8) return;
    const media = MEDIA_TYPES.includes(m.type) ? m[m.type] || {} : null;
    const r = run(`INSERT OR IGNORE INTO wa_messages (wamid, phone, phone_key, direction, via, type, body, media_id, media_mime, media_name, status, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, COALESCE(?, datetime('now')))`,
    m.id, phone, keyOf(phone), direction, via, String(m.type || 'text').slice(0, 30), describe(m).slice(0, 4000),
    media?.id || null, media?.mime_type || null, media?.filename || null, status, when(m.timestamp));
    let rowId = r.changes ? r.lastInsertRowid : null;
    // history first sends photos as placeholders, then (for recent ones) the real media with the same id
    if (!rowId && media?.id) {
      const old = get("SELECT id FROM wa_messages WHERE wamid = ? AND type = 'media_placeholder'", m.id);
      if (old) {
        run('UPDATE wa_messages SET type = ?, body = ?, media_id = ?, media_mime = ?, media_name = ? WHERE id = ?', m.type, describe(m).slice(0, 4000), media.id, media.mime_type || null, media.filename || null, old.id);
        rowId = old.id;
      }
    }
    if (!rowId) return;
    touched.add(keyOf(phone));
    if (media?.id) fetchMedia(ctx, rowId).catch((e) => console.error('[whatsapp media]', e.message));
  };
  for (const m of v.messages || []) save(m, 'in', 'customer', m.from);
  for (const m of v.message_echoes || []) save(m, 'out', 'phone', m.to);

  // chat history from the WhatsApp Business app (sent once, in chunks, right after the number is connected)
  if (Array.isArray(v.history)) {
    const business = digits(v.metadata?.display_phone_number);
    const prog = U.settingJSON('wa_history', {});
    tx(() => {
      for (const chunk of v.history) {
        if (chunk.errors?.length) { U.setSetting('wa_history', JSON.stringify({ ...prog, declined: true, at: new Date().toISOString() })); continue; }
        for (const t of chunk.threads || []) {
          const customer = t.context?.wa_id || t.id;
          for (const m of t.messages || []) {
            const out = !!m.to || (business && digits(m.from) === business);
            save(m, out ? 'out' : 'in', out ? 'phone' : 'customer', customer, out ? HISTORY_STATUS[m.history_context?.status] || '' : '');
          }
        }
        const md = chunk.metadata || {};
        U.setSetting('wa_history', JSON.stringify({ phase: md.phase, progress: md.progress, at: new Date().toISOString(), declined: false,
          messages: get('SELECT COUNT(*) n FROM wa_messages').n }));
      }
    });
    console.log(`[whatsapp] history chunk saved (${touched.size} chats)`);
  }

  // names from the phone's WhatsApp contacts
  for (const c of v.state_sync || []) {
    if (c.type !== 'contact') continue;
    const phone = digits(c.contact?.phone_number);
    if (keyOf(phone).length < 8) continue;
    if (c.action === 'remove') run('DELETE FROM wa_contacts WHERE phone_key = ?', keyOf(phone));
    else if (c.contact?.full_name || c.contact?.first_name) {
      run(`INSERT INTO wa_contacts (phone_key, phone, name) VALUES (?, ?, ?) ON CONFLICT(phone_key) DO UPDATE SET phone = excluded.phone, name = excluded.name, updated_at = datetime('now')`,
        keyOf(phone), phone, String(c.contact.full_name || c.contact.first_name).slice(0, 120));
    }
  }

  const RANK = { sent: 1, delivered: 2, read: 3 };
  for (const s of v.statuses || []) {
    const row = s.id && get('SELECT id, status, phone_key FROM wa_messages WHERE wamid = ?', s.id);
    if (!row) continue;
    if (s.status === 'failed') {
      const e = s.errors?.[0];
      run('UPDATE wa_messages SET status = ?, error = ? WHERE id = ?', 'failed', friendlyError(e?.code, e?.error_data?.details || e?.message || e?.title).slice(0, 300), row.id);
    } else if ((RANK[s.status] || 0) > (RANK[row.status] || 0)) run('UPDATE wa_messages SET status = ? WHERE id = ?', s.status, row.id);
    else continue;
    touched.add(row.phone_key);
  }
  for (const k of touched) ctx.broadcast('crm', 'whatsapp', { phone_key: k });
}

// ---------- calls to the provider ----------
async function callApi(urlPath, { method = 'GET', body, form } = {}) {
  const c = config();
  if (!c.key) throw Object.assign(new Error('Add the Dualhook API key in Settings → Lead capture → WhatsApp first'), { status: 400 });
  const res = await fetch(`${c.base}${urlPath}`, {
    method,
    headers: { Authorization: `Bearer ${c.key}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: form || (body ? JSON.stringify(body) : undefined),
    signal: AbortSignal.timeout(30e3),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const e = data.error || {};
    throw Object.assign(new Error(friendlyError(e.code || res.status, e.error_data?.details || e.message)), { status: 400 });
  }
  return data;
}
function friendlyError(code, detail = '') {
  const c = Number(code);
  if (c === 131047 || c === 470) return 'More than 24 hours since the customer last wrote — WhatsApp only lets the hub send approved templates now. Reply from the WhatsApp Business app on the phone instead.';
  if (c === 131026) return 'This number is not on WhatsApp, or the customer needs to update WhatsApp.';
  if (c === 131056 || c === 429 || c === 130429) return 'Too many messages in a short time — wait a few seconds and try again.';
  if (c === 131053) return 'WhatsApp could not use this file. Try a JPG/PNG photo, an MP4 video or a PDF.';
  if (c === 401 || c === 190) return 'The Dualhook API key was refused — paste a fresh key in Settings → Lead capture → WhatsApp.';
  if (c === 403) return 'Dualhook refused the message — check the connection in your Dualhook account.';
  return detail ? `WhatsApp: ${String(detail).slice(0, 200)}` : `WhatsApp refused the message (code ${code || 'unknown'}).`;
}

// Download a customer's photo / voice note / file once, keep our own copy (WhatsApp's copy expires)
async function fetchMedia(ctx, rowId) {
  const row = get('SELECT * FROM wa_messages WHERE id = ?', rowId);
  if (!row || row.media_token || !row.media_id || !config().key) return row;
  const c = config();
  const meta = await callApi(`/${encodeURIComponent(row.media_id)}`);
  if (Number(meta.file_size) > MAX_MEDIA) return row;
  // only send our key back to the provider (or Meta's own media host when connected directly)
  const ok = (u) => { try { const o = new URL(u).origin; return o === new URL(c.base).origin || o === 'https://lookaside.fbsbx.com'; } catch { return false; } };
  const url = meta.url && ok(meta.url) ? meta.url : `${c.base}/${encodeURIComponent(row.media_id)}/content`;
  const res = await fetch(url, { headers: { Authorization: `Bearer ${c.key}` }, signal: AbortSignal.timeout(120e3) });
  if (!res.ok) throw new Error(`media download ${res.status}`);
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length > MAX_MEDIA) return row;
  const token = crypto.randomBytes(16).toString('hex');
  fs.writeFileSync(path.join(ctx.UPLOAD_DIR, token), buf);
  run('UPDATE wa_messages SET media_token = ?, media_size = ?, media_mime = COALESCE(?, media_mime) WHERE id = ?', token, buf.length, meta.mime_type || null, row.id);
  ctx.broadcast('crm', 'whatsapp', { phone_key: row.phone_key });
  return get('SELECT * FROM wa_messages WHERE id = ?', row.id);
}

// ---------- who may see a conversation ----------
function leadsByKey(key) { return all('SELECT * FROM leads ORDER BY id DESC LIMIT 3000').filter((l) => keyOf(l.phone) === key); }
function contactsByKey(key) { return all('SELECT * FROM contacts ORDER BY id DESC LIMIT 3000').filter((c) => keyOf(c.phone) === key || keyOf(c.whatsapp) === key); }
function canSeePhone(u, key) {
  const s = scope(u, 'crm');
  if (s === 'all') return true;
  if (s !== 'own' || key.length < 8) return false;
  return leadsByKey(key).some((l) => crm().canSeeLead(u, l)) || contactsByKey(key).some((c) => crm().canSeeContact(u, c));
}
const pub = (m) => ({ ...m, media_token: undefined, media_id: undefined, has_media: !!(m.media_token || m.media_id), user_name: m.user_id ? get('SELECT name FROM users WHERE id = ?', m.user_id)?.name : null });
function windowOf(key) {
  const last = get("SELECT created_at FROM wa_messages WHERE phone_key = ? AND direction = 'in' ORDER BY created_at DESC LIMIT 1", key)?.created_at;
  if (!last) return { open: null, closes_at: null };
  const closes = new Date(last.replace(' ', 'T') + 'Z').getTime() + WINDOW_MS;
  return { open: closes > Date.now(), closes_at: new Date(closes).toISOString() };
}

// ---------- sending ----------
function logOnLead(ctx, key, userId, text) {
  const lead = all(`SELECT * FROM leads WHERE status NOT IN ('converted','unqualified') ORDER BY id DESC LIMIT 400`).find((l) => keyOf(l.phone) === key);
  if (!lead) return;
  ctx.timeline('lead', lead.id, userId, 'whatsapp', text);
  run(`UPDATE leads SET ${lead.status === 'new' ? "status = 'contacted', status_changed_at = datetime('now'), " : ''}updated_at = datetime('now') WHERE id = ?`, lead.id);
  ctx.broadcast('crm', 'leads', { id: lead.id });
}
async function send(ctx, user, phone, msg, extra = {}) {
  const c = config();
  if (!c.phoneId) throw Object.assign(new Error('The phone number ID is not known yet — it fills in by itself when the first WhatsApp message arrives, or enter it in Settings.'), { status: 400 });
  const to = digits(phone);
  const out = await callApi(`/${encodeURIComponent(c.phoneId)}/messages`, { method: 'POST', body: { messaging_product: 'whatsapp', recipient_type: 'individual', to, ...msg } });
  const wamid = out.messages?.[0]?.id || null;
  const r = run(`INSERT OR IGNORE INTO wa_messages (wamid, phone, phone_key, direction, via, type, body, media_mime, media_name, media_token, media_size, status, user_id)
    VALUES (?, ?, ?, 'out', 'hub', ?, ?, ?, ?, ?, ?, 'sent', ?)`,
  wamid, to, keyOf(to), msg.type, extra.body || '', extra.mime || null, extra.name || null, extra.token || null, extra.size || null, user.id);
  logOnLead(ctx, keyOf(to), user.id, `WhatsApp sent from the hub: ${extra.body || `[${extra.name || msg.type}]`}`);
  ctx.broadcast('crm', 'whatsapp', { phone_key: keyOf(to) });
  return get('SELECT * FROM wa_messages WHERE id = ?', r.lastInsertRowid);
}
function mediaKind(mime, size) {
  if (/^image\/(jpeg|png)$/.test(mime) && size <= 5 * 1048576) return 'image';
  if (/^video\/(mp4|3gpp)$/.test(mime) && size <= 16 * 1048576) return 'video';
  if (/^audio\/(aac|mp4|mpeg|amr|ogg)/.test(mime) && size <= 16 * 1048576) return 'audio';
  return 'document';
}

function register(ctx) {
  const { app, h, ha, need, fail, clean, receiveUpload, removeStored, sendStored } = ctx;
  const phoneParam = (req) => {
    const phone = digits(req.query.phone || req.body?.phone);
    if (keyOf(phone).length < 8) fail(400, 'This record has no phone number');
    if (!canSeePhone(req.user, keyOf(phone))) fail(404, 'Not found');
    return phone;
  };

  // one conversation
  app.get('/api/whatsapp/thread', need('crm'), h((req) => {
    const phone = phoneParam(req);
    const key = keyOf(phone);
    const messages = all('SELECT * FROM (SELECT * FROM wa_messages WHERE phone_key = ? ORDER BY created_at DESC, id DESC LIMIT 400) ORDER BY created_at, id', key).map(pub);
    return { phone, messages, window: windowOf(key), ready: ready(), name: get('SELECT name FROM wa_contacts WHERE phone_key = ?', key)?.name || null };
  }));

  // every conversation, newest first
  app.get('/api/whatsapp/inbox', need('crm'), h((req) => {
    const rows = all(`SELECT w.* FROM wa_messages w WHERE w.id = (SELECT x.id FROM wa_messages x WHERE x.phone_key = w.phone_key ORDER BY x.created_at DESC, x.id DESC LIMIT 1)
      ORDER BY w.created_at DESC LIMIT 1000`);
    const names = Object.fromEntries(all('SELECT phone_key, name FROM wa_contacts').map((c) => [c.phone_key, c.name]));
    const recent = new Date(Date.now() - 7 * 864e5).toISOString().replace('T', ' ').slice(0, 19);
    const leads = all('SELECT id, name, phone, status, owner_id, created_by, contact_id FROM leads ORDER BY id DESC LIMIT 5000');
    const contacts = all('SELECT id, name, phone, whatsapp, owner_id, created_by FROM contacts ORDER BY id DESC LIMIT 5000');
    const s = scope(req.user, 'crm');
    const out = [];
    for (const m of rows) {
      const lead = leads.find((l) => keyOf(l.phone) === m.phone_key);
      const contact = contacts.find((c) => keyOf(c.phone) === m.phone_key || keyOf(c.whatsapp) === m.phone_key);
      if (s !== 'all' && !canSeePhone(req.user, m.phone_key)) continue;
      out.push({ phone: m.phone, phone_key: m.phone_key, name: contact?.name || lead?.name || names[m.phone_key] || `+${m.phone}`, lead_id: lead?.id || null, lead_status: lead?.status || null, contact_id: contact?.id || null,
        last: { body: m.body, type: m.type, direction: m.direction, via: m.via, status: m.status, created_at: m.created_at }, waiting: m.direction === 'in' && m.created_at >= recent });
    }
    return { conversations: out, ready: ready() };
  }));

  // a customer's photo / voice note / file, or one we sent
  app.get('/api/whatsapp/media/:id', need('crm'), ha(async (req, res) => {
    let m = get('SELECT * FROM wa_messages WHERE id = ?', req.params.id);
    if (!m || !canSeePhone(req.user, m.phone_key)) fail(404, 'Not found');
    if (!m.media_token && m.media_id) m = await fetchMedia(ctx, m.id).catch(() => m);
    if (!m.media_token) fail(404, 'This file is no longer available from WhatsApp');
    const ext = (m.media_mime || '').split('/')[1]?.split(';')[0] || 'bin';
    sendStored(res, m.media_token, m.media_mime || 'application/octet-stream', m.media_name || `whatsapp-${m.id}.${ext}`, { download: !!req.query.download });
  }));

  // reply with text
  app.post('/api/whatsapp/send', need('crm', 'edit'), ha(async (req) => {
    const phone = phoneParam(req);
    const text = clean(req.body.text, 4096);
    if (!text) fail(400, 'Write a message');
    const message = await send(ctx, req.user, phone, { type: 'text', text: { preview_url: true, body: text } }, { body: text });
    return { message: pub(message) };
  }));

  // reply with a photo / video / voice note / document (the body is the file; caption in the query)
  app.post('/api/whatsapp/send-file', need('crm', 'edit'), ha(async (req) => {
    const phone = phoneParam(req);
    if (!ready()) fail(400, 'Connect the Dualhook API key in Settings first');
    const f = await receiveUpload(req, { max: MAX_MEDIA });
    try {
      const caption = clean(String(req.query.caption || ''), 1024);
      const type = mediaKind(f.mime, f.size);
      const form = new FormData();
      form.append('messaging_product', 'whatsapp');
      form.append('type', f.mime);
      form.append('file', await fs.openAsBlob(path.join(ctx.UPLOAD_DIR, f.token), { type: f.mime }), f.name);
      const { id } = await callApi(`/${encodeURIComponent(config().phoneId)}/media`, { method: 'POST', form });
      const media = { id, ...(type !== 'audio' && caption ? { caption } : {}), ...(type === 'document' ? { filename: f.name } : {}) };
      const message = await send(ctx, req.user, phone, { type, [type]: media }, { body: type === 'audio' ? '' : caption, mime: f.mime, name: f.name, token: f.token, size: f.size });
      return { message: pub(message) };
    } catch (err) { removeStored(f.token); throw err; }
  }));
}

module.exports = { register, record, describe, label, ready, DEFAULT_BASE };
