/*
 * Turning questions into sales: after the assistant answers a question that showed no products ("do you deliver to
 * Leeds?", "are you open Sunday?"), it suggests ONE thing to buy or book, the way a good shop assistant would:
 *   1. what they're looking at on the website right now ("Still thinking about the Oak Table?")
 *   2. the owner's own picks (settings.promote.featured: product IDs)
 *   3. this shop's best sellers (its own orders, last 90 days; never a guess)
 *   4. for bookings businesses: a bookable service with its price
 *   5. the owner's own offer text (settings.promote.offer), word for word
 * Never pushy: not on the first answer, at most twice a chat, at least 3 answers apart, never after a complaint,
 * a "not sure" answer, a person taking over, or when the basket already has something in it.
 * settings.promote = { enabled (default true), featured: [productId], offer: "", gap: 3, max: 2 }
 */
import { getDb } from './db.js';
import { emergencyNotice } from './safety.js';

const NO_PROMO = /\b(complain|complaint|refund|wrong|broken|damaged|late|missing|never arrived|not arrived|unhappy|angry|terrible|awful|cancel|allerg|emergency|urgent|leak|injur|bereave|funeral|sorry)\b/i;
const money = (n, sym) => `${sym}${Number(n).toFixed(2).replace(/\.00$/, '')}`;

const DIET = /\b(gluten|coeliac|celiac|dairy|lactose|vegan|vegetarian|veggie|halal|kosher|intoleran\w*|allergi\w*|alergi\w*|sin gluten|sans gluten|glutenfrei|diabet\w*|pregnan\w*)/i;
/** Rough check that a customer message is in English (other languages and scripts → false). Short / empty → true. */
export function looksEnglish(text) {
  const t = String(text || '');
  if (/[¿¡]|[Ѐ-ӿ֐-ۿऀ-෿฀-๿぀-ヿ一-鿿가-힯]/.test(t)) return false;
  const words = t.toLowerCase().match(/[a-zà-ÿ']+/g) || [];
  if (words.length < 2) return true;
  if (words.filter((w) => /[à-ÿ]/.test(w)).length >= 1 && !words.some((w) => /^(caf[ée]|na[iï]ve|jalape[ñn]o|cr[èe]me|pur[ée]e|fianc[ée]e?)$/.test(w))) return false;
  const foreign = words.filter((w) => /^(que|qué|para|tienen|tenéis|tiene|hola|gracias|por|favor|una|unos|bonjour|merci|avez|vous|est|ce|pour|danke|haben|sie|ich|bitte|obrigado|voc[eê]|grazie|avete|ciao|wat|hebben|jullie)$/.test(w)).length;
  return foreign < 2;
}

export function promoteSettings(S) {
  const P = S.promote || {};
  return {
    enabled: P.enabled !== false,
    featured: (Array.isArray(P.featured) ? P.featured : String(P.featured || '').split(/[\s,]+/)).map(String).filter(Boolean).slice(0, 20),
    offer: String(P.offer || '').trim().slice(0, 200),
    gap: Math.max(1, Math.min(10, Number(P.gap) || 3)),
    max: Math.max(0, Math.min(5, Number(P.max ?? 2))),
  };
}

/** Best sellers from this shop's own orders (at least 2 orders each), most ordered first → product IDs. */
export function bestSellers(db, tenantId, { days = 90, limit = 5 } = {}) {
  const counts = new Map();
  for (const r of db.prepare(`SELECT items FROM orders WHERE tenant_id = ? AND status != 'cancelled' AND created_at >= datetime('now', ?) ORDER BY id DESC LIMIT 1000`).all(tenantId, `-${days} days`)) {
    let items = [];
    try { items = JSON.parse(r.items || '[]'); } catch {}
    for (const id of new Set(items.map((i) => String(i.productId)))) counts.set(id, (counts.get(id) || 0) + 1);
  }
  return [...counts.entries()].filter(([, n]) => n >= 2).sort((a, b) => b[1] - a[1]).slice(0, limit).map(([id]) => id);
}

/** Is it a good moment to suggest something? (fixed rules; bumps the answer counter) */
export function promoMoment(conv, S, { text = '', answer = '', unsure = false, shown = 0 } = {}) {
  const P = promoteSettings(S);
  const st = (conv.data.promo ||= { turns: 0, n: 0, at: -99, ids: [] });
  st.turns += 1;
  if (!P.enabled || P.max === 0 || st.n >= P.max) return false;
  if (st.turns < 2 || st.turns - st.at < P.gap) return false;
  if (shown || unsure || conv.humanHandover || (conv.cart || []).length) return false;
  if (NO_PROMO.test(text) || NO_PROMO.test(answer)) return false;
  // dietary / health questions: a random "our pick" may not suit them (a pepperoni pizza after "gluten free?")
  if (DIET.test(text) || DIET.test(answer) || emergencyNotice(text)) return false;
  // the suggestion is written in English: not in a chat in another language
  if (!looksEnglish(text) || !looksEnglish(answer)) return false; // "para recoger" alone looks English – the answer shows the chat's language
  return true;
}

/**
 * The suggestion itself (a buttons message) or null. ctx = the engine's ctx (store, S, conv, tenant).
 * Only real things: a product the store returns, a service the owner listed, or the owner's own offer text.
 */
export async function pickPromo(ctx) {
  const S = ctx.S;
  const P = promoteSettings(S);
  const sym = S.business.currencySymbol || '£';
  const st = ctx.conv.data.promo || { ids: [] };
  const seen = new Set(st.ids || []);
  const shop = S.store?.type && S.store.type !== 'none';
  const ok = (p) => p && !seen.has(String(p.id)) && p.available !== false && Number(p.price) > 0;
  const card = (p, lead) => ({ id: String(p.id), msg: { type: 'buttons', text: `${lead} *${p.title}* – ${money(p.price, sym)}`, buttons: [{ id: `p:${p.id}`, title: '👀 Take a look' }, { id: 'browse', title: '🛍️ See more' }] } });
  if (shop) {
    // 1. the product page they're on
    const onPage = ctx.conv.data.page?.product?.name;
    if (onPage) {
      const p = (await ctx.store.searchProducts(onPage, { limit: 1 }).catch(() => []))[0];
      if (ok(p) && p.title.toLowerCase().includes(onPage.toLowerCase().slice(0, 12))) return card(p, '👀 Still thinking about');
    }
    // 2. the owner's picks, 3. best sellers
    for (const [ids, lead] of [[P.featured, '⭐ Our pick for you:'], [bestSellers(getDb(), ctx.tenant.id), '🔥 Customers love']]) {
      for (const id of ids) {
        if (seen.has(String(id))) continue;
        const p = await ctx.store.getProduct(id).catch(() => null);
        if (ok(p)) return card(p, lead);
      }
    }
  }
  // 4. a bookable service with a price
  const B = S.bookings || {};
  if (B.enabled && (B.times || []).length) {
    const svc = (B.services || []).find((s) => s?.name && Number(s.price) > 0 && !seen.has(`svc:${s.name}`));
    if (svc) return { id: `svc:${svc.name}`, msg: { type: 'buttons', text: `📅 Fancy booking in? *${svc.name}* – ${money(svc.price, sym)}${svc.minutes ? ` (${svc.minutes} min)` : ''}. Pick a time in a couple of taps.`, buttons: [{ id: 'book', title: String(S.business.bookingButton || '📅 Book now').slice(0, 20) }, { id: 'menu', title: 'Not now' }] } };
  }
  // 5. the owner's offer, as written
  if (P.offer && !seen.has('offer')) {
    const buttons = shop ? [{ id: 'browse', title: '🛍️ Shop now' }] : B.enabled ? [{ id: 'book', title: '📅 Book now' }] : [{ id: 'lead:call:offer', title: '📞 Call me back' }];
    return { id: 'offer', msg: { type: 'buttons', text: `🎁 ${P.offer}`, buttons: [...buttons, { id: 'menu', title: 'Not now' }] } };
  }
  return null;
}

/** After an AI answer: decide, pick, remember. Returns the message to send or null (never throws). */
export async function promoteAfterAnswer(ctx, info) {
  try {
    if (!promoMoment(ctx.conv, ctx.S, info)) return null;
    const got = await pickPromo(ctx);
    if (!got) return null;
    const st = ctx.conv.data.promo;
    st.n += 1; st.at = st.turns; st.ids = [...(st.ids || []), got.id].slice(-10);
    return got.msg;
  } catch (e) { console.warn('[promote]', e.message); return null; }
}
