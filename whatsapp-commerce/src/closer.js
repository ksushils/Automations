/*
 * The closer: three moments where a keen customer was slipping away (found by the round-5 site tests, 24 sites).
 *  1. They type their details ("Sam, 07700 900123") → saved as a lead and the team told at once (was: ignored).
 *  2. They say "OK, I want to go ahead" → the real ways to go ahead as buttons: checkout, book, order, quote,
 *     call me back (was: "what would you like?" again).
 *  3. They say "I'll think about it" → keep the door open: send the details / a call back, no pressure.
 * Fixed rules, no AI: these must work every time.
 */

const UK_PHONE = /(?:\+44\s?\(?0?\)?\s?|0)(?:7\d{3}|\d{2,4})[\s.-]?\d{3,4}[\s.-]?\d{3,4}\b/;
const INTL_PHONE = /\+\d[\d\s().-]{7,16}\d/;
const EMAIL = /[^\s@,;<>()]+@[^\s@,;<>()]+\.[a-z]{2,}/i;

/** Name, phone and email typed in one message. Null unless there's a phone number or an email. */
export function contactIn(text) {
  const t = String(text || '').trim();
  if (t.length > 300 || /\?\s*$/.test(t)) return null;
  const phone = (t.match(UK_PHONE) || t.match(INTL_PHONE) || [])[0] || '';
  const email = (t.match(EMAIL) || [])[0] || '';
  if (!phone && !email) return null;
  // a phone number inside a question or a sentence about something else isn't someone leaving their details
  const rest = t.replace(phone, ' ').replace(email, ' ').replace(/[,;:.\-–]+/g, ' ').replace(/\s+/g, ' ').trim();
  let name = (rest.match(/\b(?:my name is|name is|name's|i am|i'm|im|this is|it's|its)\s+([\p{L}'-]{2,20}(?:\s[\p{L}'-]{2,20})?)/iu) || [])[1] || '';
  if (!name && /^[\p{Lu}][\p{L}'-]{1,19}(?:\s[\p{Lu}][\p{L}'-]{1,19})?$/u.test(rest)) name = rest; // just "Sam Test"
  name = name.replace(/\b(and|my|number|phone|mobile|email|call|me|on|is|please)\b.*$/i, '').trim();
  if (rest.split(/\s+/).length > 14) return null;
  return { name: name.split(/\s+/).filter(Boolean).map((w) => w[0].toUpperCase() + w.slice(1)).join(' '), phone, email };
}

export const WANTS_TO_PROCEED = /\b(go ahead|proceed|i'?ll take (it|them|one)|i want (it|them|one|to (book|order|buy|go ahead|sign up|start|get started))|sign me up|let'?s do (it|this)|book (it|me in)|count me in|how do i (pay|book|order|buy|sign up|get started|go ahead)|ready to (book|order|buy|go)|what do i do (now|next)|what('?s| is| are) the next steps?|how do we start|i'?m in\b)/i;
export const THINKING = /\b(think about it|think it over|have a think|maybe later|not (sure|ready) yet|i'?ll (come back|let you know|get back( to you)?|be in touch)|need to (check|ask|talk to|speak to)|let me (think|check|ask))\b/i;

/**
 * The real ways this business can go ahead, best first (max 3, always ending with a call back).
 * has = { cart, bookings, shop, quotes }
 */
export function proceedButtons({ cart = false, bookings = false, shop = false, quotes = false } = {}, topic = 'general') {
  const b = [];
  if (cart) b.push({ id: 'checkout', title: '✅ Checkout' });
  if (bookings) b.push({ id: 'book', title: '📅 Book now' });
  if (shop && !cart) b.push({ id: 'browse', title: '🛍️ Order now' });
  if (quotes) b.push({ id: 'quote', title: '📝 Get a quote' });
  return [...b.slice(0, 2), { id: `lead:call:${String(topic).slice(0, 40)}`, title: '📞 Call me back' }];
}

/**
 * "Customers who bought X also bought Y": the product most often ordered together with what's in the basket, from
 * this shop's own last 500 orders (needs at least 2 such orders – never a guess). → productId or null.
 */
export function boughtTogether(db, tenantId, cartIds = [], { min = 2 } = {}) {
  const inCart = new Set(cartIds.map(String));
  if (!inCart.size) return null;
  const counts = new Map();
  for (const r of db.prepare("SELECT items FROM orders WHERE tenant_id = ? AND status != 'cancelled' ORDER BY id DESC LIMIT 500").all(tenantId)) {
    let items = [];
    try { items = JSON.parse(r.items || '[]'); } catch {}
    const ids = [...new Set(items.map((i) => String(i.productId)))];
    if (!ids.some((id) => inCart.has(id))) continue;
    for (const id of ids) if (!inCart.has(id)) counts.set(id, (counts.get(id) || 0) + 1);
  }
  const best = [...counts.entries()].sort((a, b) => b[1] - a[1])[0];
  return best && best[1] >= min ? best[0] : null;
}

export function thinkingButtons(topic = 'general', { web = false } = {}) {
  return [
    { id: `lead:email:${String(topic).slice(0, 40)}`, title: '📩 Email me details' },
    { id: `lead:call:${String(topic).slice(0, 40)}`, title: '📞 Call me back' },
    { id: web ? 'menu' : 'menu', title: '👍 Just browsing' },
  ];
}
