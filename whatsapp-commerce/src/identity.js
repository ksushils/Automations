/*
 * Logged-in customers on the shop's own website: "Hi Priya 👋" instead of "Hi".
 *
 * The page tells the chat who is logged in, one of three ways:
 *   1. window.KaratIT = { customer: { name, email, id, sig } } before the chat script (Shopify snippet / WordPress plugin)
 *   2. data-name / data-email / data-id / data-sig on the chat <script> tag
 *   3. KaratIT.identify({ name, email, id, sig }) after a login without a page load
 *
 * Anyone can type a name into a page, so a name alone is only used to say hello. Order details need proof:
 * sig = HMAC-SHA256(identity key, lower-case email or customer id), made by the shop's own server (Shopify Liquid's
 * hmac_sha256 filter, PHP's hash_hmac). A signed email counts as "the email on the order" for order look-ups.
 */
import crypto from 'node:crypto';
import { config } from './config.js';
import { getDb } from './db.js';

/** The shop's identity key: derived from the server's encryption key, so nothing extra to store or leak. */
export function identityKey(tenantId) {
  return crypto.createHmac('sha256', config.encryptionKey || 'dev-only-key').update(`identity:${tenantId}`).digest('hex').slice(0, 40);
}

export const signFor = (tenantId, value) => crypto.createHmac('sha256', identityKey(tenantId)).update(String(value).trim().toLowerCase()).digest('hex');

const clean = (v, n) => String(v ?? '').replace(/[\r\n<>{}"`\\]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, n);

/** What the page sent, tidied. Null when there's nothing usable. */
export function cleanWho(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const rawName = String(raw.name ?? raw.first_name ?? raw.firstName ?? '');
  let name = clean(rawName, 60);
  // "Guest", "{{ customer.first_name }}" left unrendered, an email as a name: not a name
  if (/^(guest|customer|user|null|undefined|anonymous|visitor)$/i.test(name) || /[@{}%$]/.test(rawName) || /^\W*$/.test(name)) name = '';
  const email = clean(raw.email, 200).toLowerCase();
  const id = clean(raw.id ?? raw.customerId, 64);
  const sig = /^[a-f0-9]{64}$/i.test(String(raw.sig || '')) ? String(raw.sig).toLowerCase() : '';
  const out = { name, email: /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email) ? email : '', id: /^[\w.:-]+$/.test(id) ? id : '', sig };
  return out.name || out.email || out.id ? out : null;
}

/** Signed by the shop's server? (constant-time compare) */
export function isVerified(tenantId, who) {
  if (!who?.sig) return false;
  const value = who.email || who.id;
  if (!value) return false;
  const want = Buffer.from(signFor(tenantId, value), 'hex');
  const got = Buffer.from(who.sig, 'hex');
  return want.length === got.length && crypto.timingSafeEqual(want, got);
}

export const firstName = (name) => {
  const f = String(name || '').trim().split(/\s+/)[0] || '';
  return f ? f[0].toUpperCase() + f.slice(1) : '';
};

/**
 * Remember who is logged in for this chat. A name from the page is saved when the customer has none yet (or the
 * page is signed); a verified email is saved on the customer and kept on the chat for order look-ups.
 * Returns { name, verified, email } or null.
 */
export function applyWho(tenantId, waId, conv, raw) {
  const who = cleanWho(raw);
  if (!who) return null;
  const verified = isVerified(tenantId, who);
  const d = getDb();
  const row = d.prepare('SELECT name, email FROM customers WHERE tenant_id = ? AND wa_id = ?').get(tenantId, waId);
  if (!row) d.prepare("INSERT OR IGNORE INTO customers (tenant_id, wa_id, last_seen_at) VALUES (?, ?, datetime('now'))").run(tenantId, waId);
  if (who.name && (verified || !row?.name)) d.prepare('UPDATE customers SET name = ? WHERE tenant_id = ? AND wa_id = ?').run(who.name, tenantId, waId);
  if (verified && who.email && row?.email !== who.email) d.prepare('UPDATE customers SET email = ? WHERE tenant_id = ? AND wa_id = ?').run(who.email, tenantId, waId);
  const login = { name: who.name || row?.name || '', verified, ...(verified && who.email ? { email: who.email } : {}), ...(verified && who.id ? { id: who.id } : {}) };
  if (conv) conv.data.login = { ...login, at: new Date().toISOString() };
  return login;
}

/** "Hi Priya 👋" – the hello for a logged-in customer (null when we don't know their name). */
export function loginHello(login, businessName) {
  const f = firstName(login?.name);
  if (!f) return null;
  return `👋 Hi ${f}, welcome back to ${businessName}! How can I help today?`;
}

/**
 * Using a name in every reply sounds like a script (the 20-sector test: "Hi Priya!" in nearly every answer).
 * The AI's reply keeps the name at most once every `every` replies, and never a second "Hi Priya!" in one chat.
 * st = conv.data.nameUse (updated in place).
 */
export function tameName(text, name, st, { every = 3 } = {}) {
  const f = firstName(name);
  st.replies = (st.replies || 0) + 1;
  if (!f || !text) return text;
  const esc = f.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  let out = String(text);
  // a "Hi Priya!" after the first reply: drop the hello
  if (st.replies > 1) out = out.replace(new RegExp(`^\\s*(hi|hey|hello)( there)?,?\\s+${esc}\\s*[!,.]?\\s*(?:[\\u{1F300}-\\u{1FAFF}\\u2600-\\u27BF]\\uFE0F?\\s*)*`, 'iu'), '');
  const uses = new RegExp(`(,\\s*)?\\b${esc}\\b(?=\\s*[!,.?]|\\s*$)`, 'gi');
  if (!new RegExp(`\\b${esc}\\b`, 'i').test(out)) return cap(out);
  if (st.last && st.replies - st.last < every) out = out.replace(uses, '').replace(/\s+([!,.?])/g, '$1');
  else { st.last = st.replies; let n = 0; out = out.replace(uses, (m) => (n++ ? '' : m)).replace(/\s+([!,.?])/g, '$1'); }
  return cap(out);
}
const cap = (s) => { const t = String(s).trimStart(); return t ? t[0].toUpperCase() + t.slice(1) : t; };

/**
 * The website chat hands its basket to the order page; this signed link token brings the order back to that chat
 * ("order status", "cancel my order", returns), since the order itself is saved under the phone number typed there.
 */
// A random code kept on the server (never the chat's session id in a URL that could be shared).
export function chatLinkToken(tenantId, waId) {
  const d = getDb();
  const k = `chatlinkof:${tenantId}:${waId}`;
  const have = d.prepare('SELECT value FROM kv WHERE key = ?').get(k)?.value;
  if (have) return have;
  const token = crypto.randomBytes(12).toString('base64url');
  d.prepare('INSERT OR REPLACE INTO kv (key, value) VALUES (?, ?)').run(`chatlink:${tenantId}:${token}`, String(waId));
  d.prepare('INSERT OR REPLACE INTO kv (key, value) VALUES (?, ?)').run(k, token);
  return token;
}
export function readChatLink(tenantId, token) {
  if (!/^[\w-]{16}$/.test(String(token || ''))) return null;
  const waId = getDb().prepare('SELECT value FROM kv WHERE key = ?').get(`chatlink:${tenantId}:${token}`)?.value;
  return waId && waId.startsWith('web:') ? waId : null;
}

/** Proof for an order look-up: the verified email of the logged-in customer (never an unsigned one). */
export const orderProof = (conv) => (conv?.data?.login?.verified && conv.data.login.email) || null;

/** Install snippets the owner pastes (Shopify theme.liquid) – the key is rendered server-side, never shown to visitors. */
export function shopifySnippet(tenantId) {
  const key = identityKey(tenantId);
  return `{% if customer %}<script>window.KaratIT={customer:{name:{{ customer.first_name | json }},email:{{ customer.email | downcase | json }},id:{{ customer.id | json }},sig:{{ customer.email | downcase | hmac_sha256: "${key}" | json }}}};</script>{% endif %}`;
}
