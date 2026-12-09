/*
 * Stamp card in the chat: "☕ 7/10 – 3 more for £5 off".
 * settings.loyalty = { enabled, stamps: 10, rewardValue: 5, minSpend: 0, label: '' }
 *  - A stamp = an order that is paid, or a cash order marked completed/delivered (not cancelled), worth at least
 *    minSpend. Counted from the orders themselves, so there is nothing to fake or lose.
 *  - Each full card gives the customer a one-off code (THANKS-XXXX) worth rewardValue off their next order, sent on
 *    WhatsApp. It only works for that customer, once (validated in pricing.validatePromo).
 */
import crypto from 'node:crypto';
import { getDb } from './db.js';
import { getTenant } from './tenants.js';
import { createSender, notify } from './whatsapp/cloudApi.js';

const VERIFIED = "status != 'cancelled' AND (payment_status = 'paid' OR (payment_method = 'cod' AND status IN ('completed', 'delivered')))";
const cfg = (tenant) => {
  const L = tenant?.settings?.loyalty || {};
  return { enabled: !!L.enabled, stamps: Math.max(2, Math.min(Number(L.stamps) || 10, 50)), value: Math.max(0, Number(L.rewardValue) || 0), minSpend: Math.max(0, Number(L.minSpend) || 0), label: String(L.label || '').trim() };
};

export function stampsFor(tenant, waId) {
  const c = cfg(tenant);
  if (!c.enabled || !c.value || !waId || String(waId).startsWith('web:')) return null;
  const d = getDb();
  const orders = d.prepare(`SELECT COUNT(*) AS n FROM orders WHERE tenant_id = ? AND wa_id = ? AND subtotal >= ? AND ${VERIFIED}`).get(tenant.id, waId, c.minSpend).n;
  // referral thank-you codes share the table but aren't stamp-card rewards (QA round 3: a friend's order emptied Ann's card)
  const referral = d.prepare("SELECT COUNT(*) AS n FROM kv WHERE key LIKE ? ESCAPE '!'").get(`refreward:${tenant.id}:${String(waId).replace(/[!%_]/g, '!$&')}:%`).n;
  const rewards = d.prepare('SELECT COUNT(*) AS n FROM loyalty_rewards WHERE tenant_id = ? AND wa_id = ?').get(tenant.id, waId).n - referral;
  return { have: Math.max(0, orders - rewards * c.stamps), needed: c.stamps, value: c.value, due: Math.max(0, Math.floor(orders / c.stamps) - rewards), label: c.label };
}

/** "☕ Stamp card: 7/10 – 3 more for £5 off your order" ('' when loyalty is off). */
export function loyaltyCard(tenant, waId) {
  const s = stampsFor(tenant, waId);
  if (!s) return '';
  const sym = tenant.settings.business?.currencySymbol || '£';
  const left = Math.max(0, s.needed - Math.min(s.have, s.needed));
  const dots = '●'.repeat(Math.min(s.have, s.needed)) + '○'.repeat(left);
  return `☕ Stamp card: ${dots} ${Math.min(s.have, s.needed)}/${s.needed} – ${left ? `${left} more for ${s.label || `${sym}${s.value.toFixed(2)} off`}` : 'full!'}`;
}

/** Give any rewards now due (full cards) and message the customer. Returns the new codes. */
export async function awardDue(tenant, waId, send = createSender(tenant)) {
  const s = stampsFor(tenant, waId);
  if (!s?.due) return [];
  const sym = tenant.settings.business?.currencySymbol || '£';
  const codes = [];
  for (let i = 0; i < s.due; i++) {
    const code = `THANKS-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
    getDb().prepare('INSERT INTO loyalty_rewards (tenant_id, wa_id, code, value) VALUES (?, ?, ?, ?)').run(tenant.id, waId, code, s.value);
    codes.push(code);
  }
  const text = `🎉 Your stamp card is full – thank you for coming back!\nHere's ${s.label || `${sym}${s.value.toFixed(2)} off`} your next order: code *${codes[0]}*\nJust type it at checkout. 🙏`;
  await notify(tenant, waId, { type: 'text', text }, null, send).catch((e) => console.warn('[loyalty]', e.message));
  return codes;
}

/** Called after an order's status / payment changes: award when the card just filled. Never throws. */
export function afterOrderChange(tenantId, waId) {
  try {
    const t = getTenant(tenantId);
    if (!t || !cfg(t).enabled) return;
    awardDue(t, waId).catch((e) => console.warn('[loyalty]', e.message));
  } catch (e) { console.warn('[loyalty]', e.message); }
}

/** A loyalty code for this customer that hasn't been used on a live order: { code, value } or null. */
export function findReward(tenantId, code, waId) {
  if (!/^THANKS-[0-9A-F]{6}$/i.test(String(code || '').trim())) return null;
  const r = getDb().prepare('SELECT code, value, wa_id FROM loyalty_rewards WHERE tenant_id = ? AND UPPER(code) = UPPER(?)').get(tenantId, String(code).trim());
  if (!r || (waId && r.wa_id !== waId)) return null;
  const used = getDb().prepare("SELECT 1 FROM orders WHERE tenant_id = ? AND UPPER(promo_code) = UPPER(?) AND status != 'cancelled' LIMIT 1").get(tenantId, r.code);
  return used ? { ...r, used: true } : r;
}
