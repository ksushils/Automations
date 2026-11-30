/*
 * "Try it on your own WhatsApp": an instant demo answered on the owner's own phone, with no Meta set-up for them.
 *  - One platform WhatsApp number (the business whose id is DEMO_HOST_TENANT_ID, with its WhatsApp connected and
 *    business.whatsappNumber set) hosts every demo.
 *  - Each ready demo gets a short code. The demo page shows a QR / link: wa.me/<platform number>?text=DEMO ABC123.
 *  - When that message arrives, this phone number is linked to that demo until the demo expires: its messages are
 *    answered by the demo's assistant, sent from the platform number. "exit demo" unlinks.
 */
import { getDb } from './db.js';
import { getTenant } from './tenants.js';
import { config } from './config.js';

const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const kvGet = (k) => getDb().prepare('SELECT value FROM kv WHERE key = ?').get(k)?.value ?? null;
const kvSet = (k, v) => getDb().prepare('INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(k, String(v));
const kvDel = (k) => getDb().prepare('DELETE FROM kv WHERE key = ?').run(k);
const hostId = () => process.env.DEMO_HOST_TENANT_ID || config.demoHostTenantId || '';

/** The platform business that hosts demos, if it is set up and can send (else null). */
export function demoHost() {
  const id = hostId();
  const t = id && getTenant(id);
  const W = t?.settings?.whatsapp || {};
  const number = String(t?.settings?.business?.whatsappNumber || '').replace(/\D/g, '');
  return t?.active && W.phoneNumberId && W.accessToken && number.length > 6 ? { tenant: t, number } : null;
}

/** The short code for a demo (made once). */
export function demoCode(demoTenantId) {
  const existing = kvGet(`idemo_codeof:${demoTenantId}`);
  if (existing) return existing;
  let code;
  for (let i = 0; i < 20; i++) {
    code = Array.from({ length: 6 }, () => ALPHABET[Math.floor(Math.random() * ALPHABET.length)]).join('');
    if (!kvGet(`idemo_code:${code}`)) break;
  }
  kvSet(`idemo_code:${code}`, demoTenantId);
  kvSet(`idemo_codeof:${demoTenantId}`, code);
  return code;
}

/** wa.me link that starts the demo on the owner's phone (null when no host is set up). */
export function demoPhoneLink(demoTenantId) {
  const h = demoHost();
  return h ? `https://wa.me/${h.number}?text=${encodeURIComponent(`DEMO ${demoCode(demoTenantId)}`)}` : null;
}

const liveDemo = (id) => {
  const t = id && getTenant(id);
  return t?.active && t.settings?.demo && Date.parse(t.settings.demo.expiresAt) > Date.now() ? t : null;
};

/**
 * For a message to the host number: which demo should answer it?
 * → { tenant, event } (answer as that demo), { exit: text } (reply from the host), or null (normal host message).
 */
export function routeDemo(host, ev) {
  if (!host || host.id !== hostId() || !ev?.waId) return null;
  const text = String(ev.text || '').trim();
  const start = text.match(/^demo\s*[:#-]?\s*([A-Z2-9]{6})\b/i);
  if (start) {
    const demo = liveDemo(kvGet(`idemo_code:${start[1].toUpperCase()}`));
    if (!demo) return { exit: "That demo code has expired. Make a new one at our website – it takes a minute." };
    kvSet(`demobind:${ev.waId}`, demo.id);
    return { tenant: demo, event: { ...ev, text: 'hi' }, started: true };
  }
  const bound = kvGet(`demobind:${ev.waId}`);
  if (!bound) return null;
  if (/^(exit|stop|end|leave)( the)? demo$/i.test(text)) { kvDel(`demobind:${ev.waId}`); return { exit: '👋 You have left the demo. Thanks for trying it!' }; }
  const demo = liveDemo(bound);
  if (!demo) { kvDel(`demobind:${ev.waId}`); return null; }
  return { tenant: demo, event: ev };
}

/** When a demo is kept or deleted: its code and phone links stop working. */
export function forgetDemo(demoTenantId) {
  const code = kvGet(`idemo_codeof:${demoTenantId}`);
  if (code) kvDel(`idemo_code:${code}`);
  kvDel(`idemo_codeof:${demoTenantId}`);
  getDb().prepare("DELETE FROM kv WHERE key LIKE 'demobind:%' AND value = ?").run(demoTenantId);
}
