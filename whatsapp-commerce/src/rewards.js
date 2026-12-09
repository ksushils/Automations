/*
 * Gift vouchers and "give £5, get £5" referrals – both cost us nothing to run.
 *
 * Gift vouchers (settings.vouchers = { enabled, amounts: [10, 25, 50] }, needs the shop's Stripe key):
 *  "gift voucher" in the chat → pick an amount → Stripe payment → the buyer gets a GIFT-XXXXXX code to forward.
 *  Anyone can use it once, for up to its value on one order (pricing.validatePromo).
 * Referrals (settings.referral = { enabled, value: 5 }):
 *  "refer" → the customer's own REF-XXXXXX code and a message to forward. A new customer (no orders yet) gets the
 *  value off their first order; when that order is paid or collected, the friend who referred them gets a one-off
 *  THANKS- code worth the same (loyalty_rewards), on WhatsApp.
 */
import crypto from 'node:crypto';
import { getDb } from './db.js';
import { getTenant } from './tenants.js';
import { config as appConfig } from './config.js';
import { createSender, notify } from './whatsapp/cloudApi.js';
import { sendingTenant } from './sharedNumber.js';

const code = (prefix) => `${prefix}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
const kvGet = (k) => getDb().prepare('SELECT value FROM kv WHERE key = ?').get(k)?.value ?? null;
const kvSet = (k, v) => getDb().prepare('INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(k, String(v));
const usedOnOrder = (tenantId, c) => !!getDb().prepare("SELECT 1 FROM orders WHERE tenant_id = ? AND UPPER(promo_code) = UPPER(?) AND status != 'cancelled' LIMIT 1").get(tenantId, c);
/** What's left on an amount voucher: its value less what orders (not cancelled) took off – a £100 voucher on a £31 order
 * keeps £69 for next time (WhatsApp QA round 2: the rest was lost). Experience vouchers are used once, as before. */
const voucherLeft = (tenantId, v) => {
  if (v.kind === 'experience') return usedOnOrder(tenantId, v.code) ? 0 : Number(v.value) || 0;
  const spent = Number(getDb().prepare("SELECT COALESCE(SUM(discount), 0) s FROM orders WHERE tenant_id = ? AND UPPER(promo_code) = UPPER(?) AND status != 'cancelled'").get(tenantId, v.code).s) || 0;
  return Math.max(0, Math.round(((Number(v.value) || 0) - spent) * 100) / 100);
};

// ---------- gift vouchers ----------
// settings.vouchers = { enabled, amounts: [25, 50, 100], ownAmount: true, min: 10, max: 500,
//   experiences: [{ name, price, description }], validityMonths: 12, terms: '' }
// Sold in the chat (src/bot/giftVoucher.js). Paid by the shop's Stripe when it has a key; otherwise by its payment
// link or bank transfer, or the team sends a payment link – then the owner taps "Mark paid" and the code goes out.
const VOUCHER_COLS = { kind: "TEXT DEFAULT 'amount'", title: 'TEXT', recipient: 'TEXT', sender: 'TEXT', message: 'TEXT', email: 'TEXT', expires_at: 'TEXT', pay_method: 'TEXT', view_key: 'TEXT' };
const readyDbs = new WeakSet();
export function voucherTable(db = getDb()) {
  if (readyDbs.has(db)) return db;
  const have = new Set(db.prepare('PRAGMA table_info(gift_vouchers)').all().map((c) => c.name));
  for (const [col, def] of Object.entries(VOUCHER_COLS)) if (!have.has(col)) db.exec(`ALTER TABLE gift_vouchers ADD COLUMN ${col} ${def}`);
  readyDbs.add(db);
  return db;
}

/** £1,000 / £549 / £12.50 – thousands separated, pence only when there are some (or always, with pence: true). */
export const voucherMoney = (sym, n, { pence = false } = {}) => `${sym}${Number(n || 0).toLocaleString('en-GB', { minimumFractionDigits: pence || Number(n) % 1 ? 2 : 0, maximumFractionDigits: 2 })}`;
/** Can the code be typed at an online checkout here, or only quoted when booking? */
export const onlineCheckout = (S) => !!S.store?.type && S.store.type !== 'none';
const nums = (v) => (Array.isArray(v) ? v : String(v || '').split(',')).map(Number).filter((n) => Number.isFinite(n) && n > 0);
/** The shop's voucher options, cleaned. null when vouchers are off. */
export function voucherSettings(S) {
  const V = S?.vouchers;
  if (!V?.enabled) return null;
  const min = Math.max(1, Number(V.min) || 10);
  const max = Math.max(min, Math.min(Number(V.max) || 500, 5000));
  const amounts = nums(V.amounts).filter((n) => n >= min && n <= max).slice(0, 3);
  const experiences = (Array.isArray(V.experiences) ? V.experiences : []).filter((e) => e && String(e.name || '').trim() && Number(e.price) > 0)
    .slice(0, 9).map((e) => ({ name: String(e.name).trim().slice(0, 80), price: Math.round(Number(e.price) * 100) / 100, description: String(e.description || '').trim().slice(0, 200) }));
  return { amounts: amounts.length || V.ownAmount === false ? amounts : [25, 50, 100].filter((n) => n >= min && n <= max), own: V.ownAmount !== false, min, max, experiences,
    months: Math.max(1, Math.min(Number(V.validityMonths) || 12, 60)), terms: String(V.terms || '').trim().slice(0, 400) };
}
/** Kept for older callers: the preset amounts when vouchers are on. */
export function voucherAmounts(S) { return voucherSettings(S)?.amounts || []; }

/** How a voucher is paid for at this shop: stripe | link | bank | team. */
export function voucherPayWay(S) {
  if (S.payments?.stripe?.secretKey) return 'stripe';
  if ((S.ordering?.paymentMethods || []).includes('payment_link') && /^https:\/\//.test(S.ordering?.paymentLinkUrl || '')) return 'link';
  if (String(S.ordering?.bankDetails || '').trim()) return 'bank';
  return 'team';
}
export const voucherPayLink = (S, v) => String(S.ordering.paymentLinkUrl).replace(/\{total\}/g, Number(v.value).toFixed(2)).replace(/\{order\}/g, encodeURIComponent(v.code));

/** A voucher waiting for payment. → { id, code, value, ... } */
export function createVoucher(tenantId, buyerWaId, value, d = {}) {
  voucherTable();
  const c = code('GIFT');
  const months = Number(d.months) || 12;
  const expires = new Date(); expires.setMonth(expires.getMonth() + months);
  const key = crypto.randomBytes(9).toString('base64url');
  const id = Number(getDb().prepare("INSERT INTO gift_vouchers (tenant_id, code, value, buyer_wa_id, status, kind, title, recipient, sender, message, email, expires_at, pay_method, view_key) VALUES (?, ?, ?, ?, 'unpaid', ?, ?, ?, ?, ?, ?, ?, ?, ?)")
    .run(tenantId, c, value, buyerWaId, d.kind || 'amount', d.title || null, d.recipient || null, d.sender || null, d.message || null, d.email || null, expires.toISOString().slice(0, 10), d.payMethod || null, key).lastInsertRowid);
  return { id, code: c, value, view_key: key, expires_at: expires.toISOString().slice(0, 10) };
}

export const getVoucher = (tenantId, id) => voucherTable().prepare('SELECT * FROM gift_vouchers WHERE id = ? AND tenant_id = ?').get(id, tenantId) || null;
export const voucherUrl = (tenantId, v) => `${appConfig.publicUrl}/v/${encodeURIComponent(tenantId)}/${v.code}?k=${v.view_key}`;
export function voucherLabel(S, v) {
  const sym = S.business?.currencySymbol || '£';
  return v.kind === 'experience' && v.title ? `${v.title} (${voucherMoney(sym, v.value)})` : `${voucherMoney(sym, v.value)} gift voucher`;
}

/** Paid (Stripe, or the owner's "Mark paid"): send the code and the voucher page to the buyer, once, and tell the team. */
export async function deliverVoucher(tenant, id, send = createSender(tenant)) {
  const v = getVoucher(tenant.id, id);
  if (!v) return false;
  if (v.status === 'paid') return true;
  getDb().prepare("UPDATE gift_vouchers SET status = 'paid', paid_at = datetime('now') WHERE id = ?").run(id);
  const S = tenant.settings;
  const sym = S.business?.currencySymbol || '£';
  const shop = S.business?.name || 'us';
  const url = v.view_key ? voucherUrl(tenant.id, v) : '';
  const until = v.expires_at ? ` Valid until ${new Date(v.expires_at + 'T12:00:00Z').toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' })}.` : '';
  const use = v.kind === 'experience' || !onlineCheckout(S) ? 'Quote this code when booking.' : `Use the code at checkout or quote it when booking (up to ${voucherMoney(sym, v.value)}).`;
  const text = `🎁 Thank you! Here's your ${voucherLabel(S, v)} for ${shop}${v.recipient ? `, for ${v.recipient}` : ''}:\n\n*${v.code}*\n\n${use}${until}${url ? `\n\nPrint or forward the voucher: ${url}` : '\n\nForward this message to the lucky person.'}`;
  await notify(tenant, v.buyer_wa_id, { type: 'text', text }, null, send).catch((e) => console.warn('[voucher]', e.message));
  if (v.email) {
    const { sendEmail, emailConfigured } = await import('./email.js');
    if (emailConfigured()) await sendEmail({ to: v.email, subject: `Your gift voucher for ${shop} – ${v.code}`, text, tenantId: tenant.id, topic: 'gift-voucher' }).catch((e) => console.warn('[voucher email]', e.message));
  }
  const { tellTeam } = await import('./extras.js');
  tellTeam(tenant, `🎁 Gift voucher paid – ${v.code}`, `${voucherLabel(S, v)}${v.recipient ? ` for ${v.recipient}` : ''}${v.sender ? ` from ${v.sender}` : ''}${v.message ? `\n"${String(v.message).slice(0, 200)}"` : ''}\nPaid by ${v.pay_method === 'stripe' || !v.pay_method ? 'card (Stripe)' : 'you marked it paid'}.`, send);
  return true;
}

/** Stripe says it's paid. Returns true when it was a voucher. */
export async function voucherPaid(tenant, session, send = createSender(tenant)) {
  const id = Number(session?.metadata?.voucher_id);
  if (!id) return false;
  await deliverVoucher(tenant, id, send);
  return true;
}

export function listVouchers(tenantId, { limit = 100 } = {}) {
  return voucherTable().prepare('SELECT id, code, value, status, kind, title, recipient, sender, message, email, expires_at, pay_method, buyer_wa_id, paid_at, created_at FROM gift_vouchers WHERE tenant_id = ? ORDER BY id DESC LIMIT ?').all(tenantId, limit)
    .map((v) => { const left = v.status === 'paid' ? voucherLeft(tenantId, v) : Number(v.value) || 0; return { ...v, left, used: v.status === 'paid' && left < 0.01 }; });
}

/** The owner cancels an unpaid voucher. */
export function cancelVoucher(tenantId, id) {
  return getDb().prepare("UPDATE gift_vouchers SET status = 'cancelled' WHERE id = ? AND tenant_id = ? AND status = 'unpaid'").run(id, tenantId).changes > 0;
}

export function findVoucher(tenantId, c) {
  if (!/^GIFT-[0-9A-F]{6}$/i.test(String(c || '').trim())) return null;
  const v = voucherTable().prepare("SELECT * FROM gift_vouchers WHERE tenant_id = ? AND UPPER(code) = UPPER(?) AND status = 'paid'").get(tenantId, String(c).trim());
  if (!v) return null;
  const expired = !!v.expires_at && v.expires_at < new Date().toISOString().slice(0, 10);
  const left = voucherLeft(tenantId, v);
  return { code: v.code, value: v.value, left, used: left < 0.01, expired, expires_at: v.expires_at, kind: v.kind, title: v.title };
}

// ---------- referrals ----------
export const referralValue = (S) => (S?.referral?.enabled ? Math.max(1, Math.min(Number(S.referral.value) || 5, 100)) : 0);

/** This customer's own referral code (made once). */
export function referralCode(tenantId, waId) {
  const have = kvGet(`refof:${tenantId}:${waId}`);
  if (have) return have;
  const c = code('REF');
  kvSet(`ref:${tenantId}:${c}`, waId);
  kvSet(`refof:${tenantId}:${waId}`, c);
  return c;
}

/** A friend's code at checkout: valid only on a new customer's first order, and not their own. */
export function checkReferral(tenant, c, waId) {
  if (!/^REF-[0-9A-F]{6}$/i.test(String(c || '').trim())) return null;
  const value = referralValue(tenant.settings);
  const referrer = kvGet(`ref:${tenant.id}:${String(c).trim().toUpperCase()}`);
  if (!value || !referrer) return { ok: false, reason: `Sorry, "${c}" isn't a valid code.` };
  if (waId && referrer === waId) return { ok: false, reason: 'That\'s your own code – share it with a friend instead! 🙂' };
  if (waId && getDb().prepare("SELECT 1 FROM orders WHERE tenant_id = ? AND wa_id = ? AND status != 'cancelled' LIMIT 1").get(tenant.id, waId)) return { ok: false, reason: 'Friend codes are for a first order – but thanks for coming back! 🙂' };
  return { ok: true, code: String(c).trim().toUpperCase(), value, referrer };
}

/** A friend's first order is paid/collected: thank the referrer with a one-off code (once per order). */
export async function rewardReferrer(tenantId, orderId, send) {
  const t = getTenant(tenantId);
  const o = getDb().prepare('SELECT id, promo_code, wa_id FROM orders WHERE tenant_id = ? AND id = ?').get(tenantId, orderId);
  if (!t || !o?.promo_code || !/^REF-/i.test(o.promo_code)) return null;
  if (kvGet(`refpaid:${tenantId}:${o.id}`)) return null;
  const referrer = kvGet(`ref:${tenantId}:${o.promo_code.toUpperCase()}`);
  const value = referralValue(t.settings);
  if (!referrer || !value || referrer === o.wa_id) return null;
  kvSet(`refpaid:${tenantId}:${o.id}`, new Date().toISOString());
  const c = code('THANKS');
  getDb().prepare('INSERT INTO loyalty_rewards (tenant_id, wa_id, code, value) VALUES (?, ?, ?, ?)').run(tenantId, referrer, c, value);
  kvSet(`refreward:${tenantId}:${referrer}:${c}`, '1'); // a thank-you, not a stamp-card reward: it never empties their card (QA round 3)
  const sym = t.settings.business?.currencySymbol || '£';
  await notify(t, referrer, { type: 'text', text: `🎉 A friend you invited just ordered from ${t.settings.business?.name || 'us'}! Here's ${sym}${value.toFixed(2)} off your next order: code *${c}* 🙏` }, null, send || (sendingTenant(t).settings.whatsapp?.phoneNumberId ? createSender(t) : async () => {})).catch(() => {});
  return c;
}
