/*
 * Two "is it worth it?" figures for owners:
 *  1. Commission kept: verified order money this month (paid orders + cash orders marked completed – the same rules
 *     as results.js) × the marketplace rate the owner compares against (settings.results.marketplaceRate, default
 *     14% = Just Eat's UK rate when the shop delivers itself). Always shown as "about … at 14%", never as profit.
 *  2. Ad results: customers who first wrote from a Click-to-WhatsApp ad (Meta's referral, saved on the customer),
 *     grouped by ad: chats → customers who ordered → orders → verified money. With the owner's spend per ad
 *     (settings.ads.spend { adId: £ }) it shows cost per order and money back per £1.
 */
import { getDb, json } from './db.js';
import { monthRange } from './results.js';

const r2 = (n) => Math.round(Number(n || 0) * 100) / 100;
export const DEFAULT_MARKETPLACE_RATE = 14;

// verified money: paid (not cancelled), or cash on delivery/collection marked completed/delivered
const VERIFIED = "status != 'cancelled' AND (payment_status = 'paid' OR (payment_method = 'cod' AND status IN ('completed', 'delivered')))";

export function commissionKept(tenant, month) {
  const { month: m, start, end } = monthRange(month);
  const rate = Math.min(Math.max(Number(tenant.settings?.results?.marketplaceRate ?? DEFAULT_MARKETPLACE_RATE) || 0, 0), 50);
  const row = getDb().prepare(`SELECT COUNT(*) AS n, COALESCE(SUM(subtotal), 0) AS v FROM orders WHERE tenant_id = ? AND ${VERIFIED} AND COALESCE(paid_at, updated_at, created_at) >= ? AND COALESCE(paid_at, updated_at, created_at) < ?`).get(tenant.id, start, end);
  return { month: m, orders: row.n, sales: r2(row.v), rate, kept: r2((row.v * rate) / 100), how: `Paid orders and completed cash orders this month × ${rate}% (the commission a delivery app would take). An estimate, not profit.` };
}

/** One line for the WhatsApp briefing / weekly email ('' when there's nothing to say). */
export function keptLine(tenant, sym = '£') {
  const k = commissionKept(tenant);
  if (!k.orders || !k.rate) return '';
  return `💷 This month: ${k.orders} order${k.orders === 1 ? '' : 's'}, ${sym}${k.sales.toFixed(2)} – about *${sym}${k.kept.toFixed(2)} commission kept* vs a ${k.rate}% delivery app`;
}

/** The monthly owner report: one page with the month's numbers, money, sources and what customers asked. */
export async function monthlyReport(tenant, month) {
  const { month: m, start, end } = monthRange(month);
  const d = getDb();
  const one = (sql, ...a) => d.prepare(sql).get(tenant.id, ...a).n;
  const { resultsBreakdown } = await import('./results.js');
  const { topQuestions } = await import('./learn.js').catch(() => ({}));
  const chats = one("SELECT COUNT(DISTINCT wa_id) AS n FROM messages WHERE tenant_id = ? AND direction = 'in' AND created_at >= ? AND created_at < ? AND wa_id NOT LIKE 'qa:%'", start, end);
  const messages = one("SELECT COUNT(*) AS n FROM messages WHERE tenant_id = ? AND direction = 'in' AND created_at >= ? AND created_at < ?", start, end);
  const orders = d.prepare("SELECT COUNT(*) AS n, COALESCE(SUM(subtotal), 0) AS v FROM orders WHERE tenant_id = ? AND status != 'cancelled' AND created_at >= ? AND created_at < ?").get(tenant.id, start, end);
  const leads = one('SELECT COUNT(*) AS n FROM chat_leads WHERE tenant_id = ? AND created_at >= ? AND created_at < ?', start, end);
  const bookings = one("SELECT COUNT(*) AS n FROM bookings WHERE tenant_id = ? AND status != 'cancelled' AND created_at >= ? AND created_at < ?", start, end);
  const unanswered = one('SELECT COUNT(*) AS n FROM unanswered WHERE tenant_id = ? AND created_at >= ? AND created_at < ?', start, end);
  const newCustomers = one('SELECT COUNT(*) AS n FROM customers WHERE tenant_id = ? AND created_at >= ? AND created_at < ?', start, end);
  let questions = [];
  try { questions = (topQuestions?.(tenant.id, { days: 31, n: 5 }) || []).map((q) => q.example || q.q || q.text || String(q)).slice(0, 5); } catch {}
  return {
    month: m, business: tenant.settings.business?.name || tenant.name, sym: tenant.settings.business?.currencySymbol || '£',
    chats, messages, newCustomers, orders: orders.n, orderValue: r2(orders.v), leads, bookings, unanswered,
    results: resultsBreakdown(tenant, m), kept: commissionKept(tenant, m), qr: qrResults(tenant, { days: 31 }), ads: adResults(tenant, { days: 31 }).ads.slice(0, 5), questions,
  };
}

/** Print-kit results: customers by the code they scanned (poster, window, table-5, website…) and what they ordered. */
export function qrResults(tenant, { days = 90 } = {}) {
  const d = getDb();
  const rows = d.prepare("SELECT wa_id, source FROM customers WHERE tenant_id = ? AND source LIKE '%\"qr\"%' AND created_at > datetime('now', ?)").all(tenant.id, `-${Math.min(Number(days) || 90, 365)} days`);
  const by = new Map();
  for (const r of rows) {
    const s = json(r.source, {});
    if (s.source_type !== 'qr' || !s.source_id) continue;
    const k = /^table-\d+$/.test(s.source_id) ? 'tables' : s.source_id;
    by.set(k, [...(by.get(k) || []), r.wa_id]);
  }
  return [...by.entries()].map(([source, waIds]) => {
    const o = d.prepare(`SELECT COUNT(*) AS n, COALESCE(SUM(subtotal), 0) AS v FROM orders WHERE tenant_id = ? AND wa_id IN (${waIds.map(() => '?').join(',')}) AND ${VERIFIED}`).get(tenant.id, ...waIds);
    return { source, chats: waIds.length, orders: o.n, sales: r2(o.v) };
  }).sort((a, b) => b.chats - a.chats);
}

export function adResults(tenant, { days = 90 } = {}) {
  const d = getDb();
  const rows = d.prepare("SELECT wa_id, source, created_at FROM customers WHERE tenant_id = ? AND source IS NOT NULL AND created_at > datetime('now', ?)").all(tenant.id, `-${Math.min(Number(days) || 90, 365)} days`);
  const spend = tenant.settings?.ads?.spend || {};
  const by = new Map();
  for (const r of rows) {
    const s = json(r.source, {});
    if (String(s.source_type || '').toLowerCase() !== 'ad' || !s.source_id) continue;
    const k = String(s.source_id);
    const g = by.get(k) || { adId: k, headline: String(s.headline || s.body || '').slice(0, 80), url: s.source_url || null, chats: 0, waIds: [] };
    g.chats++;
    g.waIds.push(r.wa_id);
    by.set(k, g);
  }
  const ads = [...by.values()].map((g) => {
    const ph = g.waIds.map(() => '?').join(',');
    const o = d.prepare(`SELECT COUNT(*) AS n, COUNT(DISTINCT wa_id) AS buyers, COALESCE(SUM(subtotal), 0) AS v FROM orders WHERE tenant_id = ? AND wa_id IN (${ph}) AND ${VERIFIED}`).get(tenant.id, ...g.waIds);
    const cost = Number(spend[g.adId]) || 0;
    return {
      adId: g.adId, headline: g.headline, url: g.url, chats: g.chats, buyers: o.buyers, orders: o.n, sales: r2(o.v),
      spend: cost || null,
      costPerOrder: cost && o.n ? r2(cost / o.n) : null,
      returnPerPound: cost ? r2(o.v / cost) : null,
    };
  }).sort((a, b) => b.sales - a.sales || b.chats - a.chats);
  return { days, ads, how: 'Customers whose first message came from a Click-to-WhatsApp ad, and the paid or completed orders they placed since. Spend is what you entered for each ad.' };
}
