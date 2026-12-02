/*
 * One WhatsApp number for several of the owner's shops.
 *
 *  - The HOST is the shop whose WhatsApp number is connected. Its settings.shared = { enabled, shops: [ids], intro }.
 *  - Each MEMBER shop agrees from its own dashboard: settings.whatsapp.sharedVia = <host id>. Both sides must agree
 *    (the host can't pull in a shop it doesn't control, and a shop can't push itself onto someone's number).
 *    A member has no WhatsApp number of its own.
 *  - A customer messaging the number is linked to one shop per chat:
 *      "Hi RC Shopper!" (the pre-filled text on that shop's WhatsApp links) or "(ref ABC123)" from its website chat
 *      → that shop; a tap on the shop picker → that shop; otherwise the picker ("Which shop can I help with?").
 *    From then on everything is that shop's: its menu, orders, payments, AI knowledge, alerts and inbox.
 *    "switch shop" shows the picker again.
 *  - Replies (bot, dashboard inbox, order updates) to a member's customers go out from the host's number;
 *    they're stored under the member, so they appear in that shop's inbox.
 */
import { getDb } from './db.js';
import { getTenant } from './tenants.js';

const kvGet = (k) => getDb().prepare('SELECT value FROM kv WHERE key = ?').get(k)?.value ?? null;
const kvSet = (k, v) => getDb().prepare('INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(k, String(v));
const kvDel = (k) => getDb().prepare('DELETE FROM kv WHERE key = ?').run(k);
const canSend = (t) => !!(t?.active && t.settings?.whatsapp?.phoneNumberId && t.settings?.whatsapp?.accessToken);
const norm = (s) => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
export const SWITCH = /^(switch|change|other|another|different)( a| the)? (shop|store|business)s?$|^(shops|stores|all shops|which shops?)$/i;

/** The member shops that agreed to use this host's number (not the host itself). */
export function sharedMembers(host) {
  const S = host?.settings?.shared;
  if (!S?.enabled || !canSend(host)) return [];
  return [...new Set((S.shops || []).map(String))].filter((id) => id !== host.id).map((id) => getTenant(id))
    .filter((t) => t?.active && t.settings?.whatsapp?.sharedVia === host.id && !t.settings?.whatsapp?.phoneNumberId);
}
/** Every shop on the number, the host first (it answers too, unless the owner turned that off). */
export function sharedShops(host) {
  const members = sharedMembers(host);
  if (!members.length) return [];
  return [...(host.settings.shared.hostIsShop === false ? [] : [host]), ...members];
}
/** For a member shop: the host whose number it uses, or null. */
export function sharedHostFor(tenant) {
  const id = tenant?.settings?.whatsapp?.sharedVia;
  if (!id || id === tenant.id || tenant.settings?.whatsapp?.phoneNumberId) return null;
  const host = getTenant(id);
  return host && sharedMembers(host).some((m) => m.id === tenant.id) ? host : null;
}
/** The tenant whose WhatsApp credentials send this shop's messages (itself, or its shared host). */
export const sendingTenant = (tenant) => (tenant?.settings?.whatsapp?.phoneNumberId ? tenant : sharedHostFor(tenant) || tenant);

/** The first message a shop's WhatsApp links pre-fill: "Hi RC Shopper!" when it shares a number, so it's routed. */
export function helloText(tenant, text = 'Hi!') {
  const shared = sharedHostFor(tenant) || (sharedMembers(tenant).length ? tenant : null);
  if (!shared) return text;
  const name = String(tenant.settings.business?.name || '').trim();
  return /^hi!?$/i.test(String(text).trim()) && name ? `Hi ${name}!` : `${name ? `${name}: ` : ''}${text}`;
}

/** Which shop a message names: the shop whose name it contains (the longest match wins). */
function namedShop(shops, text, { anchored = false } = {}) {
  const t = ` ${norm(text)} `;
  let best = null;
  for (const s of shops) {
    const n = norm(s.settings.business?.name);
    if (n.length < 3) continue;
    const hit = anchored ? new RegExp(`^ (hi|hello|hey|hiya)? ?${n} `).test(t) : t.includes(` ${n} `);
    if (hit && (!best || n.length > best.n.length)) best = { shop: s, n };
  }
  return best?.shop || null;
}
/** "(ref ABC123)" from a shop's website chat: that shop. */
function handoffShop(shops, text) {
  const m = String(text || '').match(/\bref[:\s#]*([A-HJ-NP-Z2-9]{6})\b/i);
  if (!m) return null;
  return shops.find((s) => kvGet(`handoff:${s.id}:${m[1].toUpperCase()}`)) || null;
}

export function pickerMessage(host, shops, intro) {
  const text = intro || String(host.settings.shared?.intro || '').trim() || '👋 Hi! Which of our shops can I help you with?';
  if (shops.length <= 3) return { type: 'buttons', text, buttons: shops.map((s) => ({ id: `shop:${s.id}`, title: String(s.settings.business?.name || s.id).slice(0, 20) })) };
  return { type: 'list', text, button: 'Choose a shop', sections: [{ title: 'Our shops', rows: shops.slice(0, 10).map((s) => ({ id: `shop:${s.id}`, title: String(s.settings.business?.name || s.id).slice(0, 24), ...(s.settings.business?.tagline ? { description: String(s.settings.business.tagline).slice(0, 72) } : {}) })) }] };
}
const GREETING = /^(hi|hello|hey|hiya|yo|good (morning|afternoon|evening)|start|menu)[\s!.👋]*$/i;

/**
 * A message to a host number: which shop answers it?
 * → { tenant, event, notice? } (that shop answers; notice = "You're chatting with …"), { reply } (the host sends
 *   the picker), or null (sharing is off: the host answers as usual).
 */
export function routeShared(host, ev) {
  const shops = sharedShops(host);
  if (!shops.length || !ev?.waId) return null;
  const key = `sharedpick:${host.id}:${ev.waId}`;
  const pendKey = `sharedpend:${host.id}:${ev.waId}`;
  const text = String(ev.text || '').trim();
  const choose = (shop, event) => {
    const was = kvGet(key);
    kvSet(key, shop.id);
    const pending = kvGet(pendKey);
    kvDel(pendKey);
    const notice = was === shop.id ? null : `You're chatting with *${shop.settings.business?.name || shop.id}*. Type *switch shop* any time to talk to one of our other shops.`;
    return { tenant: shop, event: event || (pending ? { ...ev, kind: 'text', id: undefined, text: pending } : { ...ev, kind: 'text', id: undefined, text: 'hi' }), notice };
  };
  // a tap on the picker
  if (ev.kind === 'action' && String(ev.id || '').startsWith('shop:')) {
    const shop = shops.find((s) => s.id === String(ev.id).slice(5));
    return shop ? choose(shop) : { reply: pickerMessage(host, shops) };
  }
  if (SWITCH.test(text)) { kvDel(key); kvDel(pendKey); return { reply: pickerMessage(host, shops) }; }
  const current = shops.find((s) => s.id === kvGet(key));
  // the website chat's "continue on WhatsApp" link, or "Hi RC Shopper!" from a shop's link: that shop, keeping the message
  const named = handoffShop(shops, text) || (current ? namedShop(shops, text, { anchored: true }) : namedShop(shops, text));
  if (named) return choose(named, ev);
  if (current) return { tenant: current, event: ev };
  // nothing to go on yet: ask, and answer the question once they've chosen
  if (text && !GREETING.test(text) && ev.kind === 'text') kvSet(pendKey, text.slice(0, 1000));
  return { reply: pickerMessage(host, shops) };
}

/** For the dashboard: this shop's sharing status. */
export function sharedStatus(tenant) {
  const members = sharedMembers(tenant);
  const host = sharedHostFor(tenant);
  const asked = tenant.settings?.whatsapp?.sharedVia;
  return {
    hosting: members.length ? members.map((m) => ({ id: m.id, name: m.settings.business?.name || m.id })) : [],
    listed: (tenant.settings?.shared?.shops || []).filter((id) => id !== tenant.id),
    usesHost: host ? { id: host.id, name: host.settings.business?.name || host.id } : null,
    waitingFor: asked && !host ? asked : null, // this shop asked to join, but the host hasn't listed it (or has no number yet)
  };
}

/** The WhatsApp number customers message for this shop: its own, or (sharing) its host's. Digits only, or ''. */
export function publicNumber(tenant) {
  const own = String(tenant?.settings?.business?.whatsappNumber || '').replace(/[^0-9]/g, '');
  if (own.length > 6) return own;
  const host = sharedHostFor(tenant);
  return host ? String(host.settings.business?.whatsappNumber || '').replace(/[^0-9]/g, '') : '';
}
