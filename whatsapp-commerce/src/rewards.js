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
import { createSender, notify } from './whatsapp/cloudApi.js';

const code = (prefix) => `${prefix}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
const kvGet = (k) => getDb().prepare('SELECT value FROM kv WHERE key = ?').get(k)?.value ?? null;
const kvSet = (k, v) => getDb().prepare('INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(k, String(v));
const usedOnOrder = (tenantId, c) => !!getDb().prepare("SELECT 1 FROM orders WHERE tenant_id = ? AND UPPER(promo_code) = UPPER(?) AND status != 'cancelled' LIMIT 1").get(tenantId, c);

// ---------- gift vouchers ----------
export function voucherAmounts(S) {
  if (!S?.vouchers?.enabled || !S.payments?.stripe?.secretKey) return [];
  const a = (Array.isArray(S.vouchers.amounts) ? S.vouchers.amounts : String(S.vouchers.amounts || '').split(',')).map(Number).filter((n) => n >= 5 && n <= 500);
  return (a.length ? a : [10, 25, 50]).slice(0, 3);
}

/** A voucher waiting for payment. → { id, code, value } */
export function createVoucher(tenantId, buyerWaId, value) {
  const c = code('GIFT');
  const id = Number(getDb().prepare("INSERT INTO gift_vouchers (tenant_id, code, value, buyer_wa_id, status) VALUES (?, ?, ?, ?, 'unpaid')").run(tenantId, c, value, buyerWaId).lastInsertRowid);
  return { id, code: c, value };
}

/** Stripe says it's paid: mark it and send the code to the buyer (once). Returns true when it was a voucher. */
export async function voucherPaid(tenant, session, send = createSender(tenant)) {
  const id = Number(session?.metadata?.voucher_id);
  if (!id) return false;
  const v = getDb().prepare('SELECT * FROM gift_vouchers WHERE id = ? AND tenant_id = ?').get(id, tenant.id);
  if (!v || v.status === 'paid') return true;
  getDb().prepare("UPDATE gift_vouchers SET status = 'paid', paid_at = datetime('now') WHERE id = ?").run(id);
  const sym = tenant.settings.business?.currencySymbol || '£';
  const shop = tenant.settings.business?.name || 'us';
  await notify(tenant, v.buyer_wa_id, { type: 'text', text: `🎁 Thank you! Here's your ${sym}${Number(v.value).toFixed(2)} gift voucher for ${shop}:\n\n*${v.code}*\n\nForward this message to the lucky person. They type the code at checkout (one order, up to ${sym}${Number(v.value).toFixed(2)}).` }, null, send).catch((e) => console.warn('[voucher]', e.message));
  return true;
}

export function findVoucher(tenantId, c) {
  if (!/^GIFT-[0-9A-F]{6}$/i.test(String(c || '').trim())) return null;
  const v = getDb().prepare("SELECT * FROM gift_vouchers WHERE tenant_id = ? AND UPPER(code) = UPPER(?) AND status = 'paid'").get(tenantId, String(c).trim());
  return v ? { code: v.code, value: v.value, used: usedOnOrder(tenantId, v.code) } : null;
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
  const sym = t.settings.business?.currencySymbol || '£';
  await notify(t, referrer, { type: 'text', text: `🎉 A friend you invited just ordered from ${t.settings.business?.name || 'us'}! Here's ${sym}${value.toFixed(2)} off your next order: code *${c}* 🙏` }, null, send || (t.settings.whatsapp?.phoneNumberId ? createSender(t) : async () => {})).catch(() => {});
  return c;
}
