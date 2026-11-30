/*
 * Missed call → WhatsApp (or a call-back task).
 * The shop's phone provider (Twilio, a VoIP system, a call-forwarding app, Zapier…) POSTs to
 *   /hooks/missed-call/<businessId>?key=<settings.missedCall.key>   with  from=<caller number>  (Twilio's From works too)
 * Then, at most once per number per 30 minutes:
 *  - the caller is in WhatsApp's 24-hour window → a WhatsApp message straight away ("Sorry we missed your call…");
 *  - the caller has opted in to WhatsApp messages and the owner set an approved template → that template;
 *  - otherwise NO WhatsApp message (Meta's rules: a phone call is not permission to message someone): the staff get
 *    a "call back" alert and a lead is added, so the call is never lost.
 */
import crypto from 'node:crypto';
import { getDb } from './db.js';
import { getTenant, updateTenantSettings } from './tenants.js';
import { createSender, notify, inServiceWindow } from './whatsapp/cloudApi.js';
import { latestConsent } from './consent.js';
import { emailShop } from './email.js';
import { toWaId } from './routes/storeWebhooks.js';
import { safeEqual } from './crypto.js';

export const missedCallKey = () => crypto.randomBytes(18).toString('base64url');

/** Make (or return) the secret key for this business's missed-call link. */
export function ensureMissedCallKey(tenant) {
  const k = tenant.settings.missedCall?.key;
  if (k) return k;
  const key = missedCallKey();
  updateTenantSettings(tenant.id, { missedCall: { key } });
  return key;
}

const recent = (tenantId, waId) => {
  const key = `missedcall:${tenantId}:${waId}`;
  const last = Date.parse(getDb().prepare('SELECT value FROM kv WHERE key = ?').get(key)?.value || '') || 0;
  if (Date.now() - last < 30 * 60000) return true;
  getDb().prepare('INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, new Date().toISOString());
  return false;
};

/** → { status: 401|404|400|200, outcome: 'whatsapp'|'template'|'callback'|'duplicate' } */
export async function handleMissedCall(tenantId, key, from, { send } = {}) {
  const t = getTenant(tenantId);
  if (!t?.active) return { status: 404 };
  const M = t.settings.missedCall || {};
  if (!M.enabled || !M.key || !key || !safeEqual(String(key), String(M.key))) return { status: 401 };
  const waId = toWaId(from, t.settings.notifications?.defaultCountryCode || '44');
  if (!waId) return { status: 400, error: 'no caller number' };
  if (recent(t.id, waId)) return { status: 200, outcome: 'duplicate' };
  const name = t.settings.business?.name || 'us';
  const text = String(M.message || '').trim() || `👋 Sorry we missed your call to ${name}! You can order or ask anything right here on WhatsApp – we'll reply straight away.`;
  const sender = send || (t.settings.whatsapp?.phoneNumberId ? createSender(t) : null);
  let outcome = 'callback';
  try {
    if (sender && inServiceWindow(t.id, waId)) { await sender(waId, { type: 'text', text }); outcome = 'whatsapp'; }
    else if (sender && M.template && latestConsent(t.id, waId)?.status === 'granted') {
      await sender(waId, { type: 'template', name: M.template, language: M.language || 'en_GB' });
      outcome = 'template';
    }
  } catch (e) { console.warn(`[missed call] tenant=${t.id}`, e.message); outcome = 'callback'; }
  // always tell the team; a lead only when we couldn't message them
  const known = getDb().prepare('SELECT name FROM customers WHERE tenant_id = ? AND wa_id = ?').get(t.id, waId);
  const who = `${known?.name ? `${known.name} ` : ''}(+${waId})`;
  if (outcome === 'callback') {
    getDb().prepare("INSERT INTO chat_leads (tenant_id, wa_id, channel, kind, topic, name, phone, message) VALUES (?, ?, 'phone', 'call', 'Missed call', ?, ?, ?)").run(t.id, waId, known?.name || null, `+${waId}`, `Missed call at ${new Date().toISOString().slice(11, 16)} UTC – please call back.`);
  }
  const note = outcome === 'callback' ? `📞 Missed call from ${who}. They haven't messaged you on WhatsApp, so please call them back (it's on your Leads list).` : `📞 Missed call from ${who} – I've sent them a WhatsApp so they can order or ask there.`;
  const tpl = t.settings.notifications?.templates?.staffAlert;
  for (const s of (t.settings.notifications?.staffWaIds || []).map((x) => String(x).replace(/\D/g, '')).filter((x) => x.length > 6 && x !== waId)) {
    if (sender) notify(t, s, { type: 'text', text: note }, tpl ? { name: tpl, params: [note] } : null, sender).catch(() => {});
  }
  emailShop(t, `Missed call from ${who}`, note, { button: 'Open Leads' }).catch(() => {});
  return { status: 200, outcome };
}
