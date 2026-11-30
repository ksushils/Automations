/*
 * Paid extras on a product, the way a website does them: "Extra cheese +£1", "Choose 2 sides", "Gift box +£3".
 * Groups come from two places (both optional):
 *   - a built-in catalogue product: store.manual.products[].extras = [group]
 *   - any store (Shopify / WooCommerce too): ordering.extras = [{ ...group, products: ["id"], categories: ["id"] }]
 *     (no products and no categories = every product)
 * group = { name: "Toppings", min: 0, max: 3, options: [{ name: "Extra cheese", price: 1 }] }
 * Not offered when the customer's basket is the shop's own website basket (a Shopify cart link can't carry paid
 * extras), so a price shown in the chat is always the price charged.
 */

const num = (v, d = 0) => (Number.isFinite(Number(v)) ? Number(v) : d);

export function cleanGroup(g) {
  if (!g || typeof g !== 'object') return null;
  const options = (Array.isArray(g.options) ? g.options : []).map((o) => (typeof o === 'string' ? { name: o, price: 0 } : o))
    .filter((o) => o && String(o.name || '').trim()).slice(0, 9)
    .map((o) => ({ name: String(o.name).trim().slice(0, 40), price: Math.max(0, Math.round(num(o.price) * 100) / 100) }));
  if (!options.length) return null;
  const max = Math.max(1, Math.min(options.length, Math.floor(num(g.max, options.length)) || options.length));
  const min = Math.max(0, Math.min(max, Math.floor(num(g.min, 0))));
  return { name: String(g.name || 'Extras').trim().slice(0, 40), min, max, options };
}

/** The extras groups for a product (built-in catalogue first, then the shop-wide ones that match it). */
export function groupsFor(S, product) {
  if (!product) return [];
  const type = S.store?.type;
  if (!['manual', 'shopify', 'woocommerce', 'custom'].includes(type)) return []; // shopify_public = website checkout
  const raw = type === 'manual' ? (S.store.manual?.products || []).find((p) => String(p.id) === String(product.id)) : null;
  const own = raw?.extras || [];
  const category = product.category ?? raw?.category;
  const shared = (Array.isArray(S.ordering?.extras) ? S.ordering.extras : []).filter((g) => {
    const ps = (g?.products || []).map(String), cs = (g?.categories || []).map(String);
    if (!ps.length && !cs.length) return true;
    return ps.includes(String(product.id)) || (category != null && cs.includes(String(category)));
  });
  return [...own, ...shared].map(cleanGroup).filter(Boolean).slice(0, 5);
}

export const extrasTotal = (extras = []) => Math.round(extras.reduce((s, e) => s + num(e.price), 0) * 100) / 100;
export const extrasLabel = (extras = []) => extras.map((e) => e.name).join(', ');
/** Same product, same variant, different extras = a different basket line. */
export const extrasKey = (extras = []) => extras.map((e) => `${e.group}:${e.name}`).sort().join('|');

/** The WhatsApp list for one group (max 10 rows: up to 9 options + Done). */
export function groupMessage(group, gi, picked, { sym = '£', title = '' } = {}) {
  const chosen = picked.filter((e) => e.group === group.name);
  const left = group.max - chosen.length;
  const rows = group.options.filter((o) => !chosen.some((c) => c.name === o.name)).map((o) => ({
    id: `x:${gi}:${group.options.indexOf(o)}`, title: o.name.slice(0, 24), ...(o.price ? { description: `+${sym}${o.price.toFixed(2)}` } : {}),
  }));
  const canFinish = chosen.length >= group.min;
  if (canFinish) rows.push({ id: 'x:done', title: chosen.length ? '✅ Done' : '➡️ No thanks', description: chosen.length ? `Keep ${extrasLabel(chosen)}` : 'Carry on without' });
  const need = group.min > chosen.length ? `Please choose ${group.min - chosen.length === 1 && group.max === 1 ? 'one' : `at least ${group.min - chosen.length}`}.` : left > 1 ? `Choose up to ${left}.` : '';
  const sofar = chosen.length ? `Added: ${extrasLabel(chosen)} ✓\n` : '';
  return { type: 'list', text: `${sofar}*${group.name}*${title ? ` for ${title}` : ''}${need ? `\n${need}` : ''}`, button: 'Choose', sections: [{ title: group.name.slice(0, 24), rows: rows.slice(0, 10) }] };
}

/** Pick option oi of group gi → { done: bool } (done = this group is full). */
export function pickExtra(groups, picked, gi, oi) {
  const g = groups[gi];
  const o = g?.options[oi];
  if (!o) return { ok: false };
  const chosen = picked.filter((e) => e.group === g.name);
  if (chosen.some((c) => c.name === o.name) || chosen.length >= g.max) return { ok: true, done: chosen.length >= g.max };
  picked.push({ group: g.name, name: o.name, price: o.price });
  return { ok: true, done: chosen.length + 1 >= g.max };
}

/** A typed answer while choosing ("cheese and jalapenos", "no thanks") → option indexes, or 'done'. */
export function typedExtras(group, text) {
  const plain = (s) => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().trim(); // "jalapenos" = "Jalapeños"
  const t = plain(text);
  if (/^(no|none|no thanks|nothing|skip|done|that'?s it|that'?s all|finished)\b/.test(t)) return 'done';
  const hits = group.options.map((o, i) => (t.includes(plain(o.name)) || plain(o.name).split(/\s+/).filter((w) => w.length > 3 && !/^(extra|with|side|large|small)$/.test(w)).some((w) => t.includes(w)) ? i : -1)).filter((i) => i >= 0);
  return hits.length ? hits : null;
}
