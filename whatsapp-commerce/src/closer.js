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

// Words that are never someone's first name: "it's for 2 people" isn't Mr For, "this is about my car" isn't Mr About
const NOT_NAME = /^(for|about|a|an|the|just|only|not|here|there|booking|interested|looking|going|after|regarding|re|ok|okay|yes|yeah|no|sure|thanks|thank|cheers|great|cool|fine|good|hi|hello|hey|please|my|me|on|in|at|to|from|with|and|or|but|so|very|really|also|still|now|today|tomorrow|tonight|asking|calling|enquiring|wondering|trying|happy|available|free|busy|sorry|that|this|it|we|they|you|i|us)$/i;

/**
 * A name as the customer typed it, without the chat around it: "ok thanks. Grok Test 03" → "Grok Test 03",
 * "my name is sam" → "Sam", "it's for 2 people" → "" (not a name). → '' when there's no believable name.
 */
export function cleanName(text) {
  let s = String(text || '').replace(/\s+/g, ' ').trim();
  // pleasantries and lead-ins in front: "ok thanks.", "sure –", "yes please,", "my name is", "I'm", "it's"
  for (let i = 0; i < 4; i++) {
    const before = s;
    s = s.replace(/^(?:ok(?:ay)?|thanks?(?: you)?|thank you|cheers|sure|yes|yeah|yep|great|cool|fine|perfect|lovely|hi|hello|hey|please|no problem|sounds good)\b[\s,.!:;–-]*/i, '')
      .replace(/^(?:my name is|my name's|name is|name's|the name is|i am|i'm|im|it's|its|this is|call me)\s+/i, '');
    if (s === before) break;
  }
  s = s.replace(/^[\s,.!:;–-]+|[\s,.!:;–-]+$/g, '').slice(0, 60);
  if (!s || !/\p{L}/u.test(s) || s.split(/\s+/).length > 5 || NOT_NAME.test(s.split(/\s+/)[0])) return '';
  return s;
}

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
  if (!name && /^[\p{Lu}][\p{L}'-]{1,19}(?:\s[\p{Lu}][\p{L}'-]{1,19}){0,2}(?:\s\d{1,3})?$/u.test(rest)) name = rest; // just "Sam Test" (or "Grok Test 04")
  name = name.replace(/\b(and|my|number|phone|mobile|email|call|me|on|is|please)\b.*$/i, '').trim();
  if (NOT_NAME.test(name.split(/\s+/)[0] || '')) name = '';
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

/**
 * The owner's own "goes well with" pairs (settings.ordering.pairings), one per line in plain words:
 *   Margherita pizza → Garlic bread, Coke
 * ("->", "=>", "=", ":" work too). → [{ when, add: [..] }] in lower case.
 */
export function parsePairings(text) {
  return String(text || '').split(/\r?\n/).map((line) => {
    const m = line.match(/^\s*(.+?)\s*(?:→|->|=>|=|:)\s*(.+?)\s*$/);
    if (!m) return null;
    const add = m[2].split(/\s*[,;]\s*|\s+(?:and|or)\s+/i).map((s) => s.trim().toLowerCase()).filter(Boolean).slice(0, 5);
    return add.length ? { when: m[1].trim().toLowerCase(), add } : null;
  }).filter(Boolean).slice(0, 100);
}

const sameish = (a, b) => { a = String(a || '').toLowerCase(); b = String(b || '').toLowerCase(); return !!a && !!b && (a.includes(b) || b.includes(a)); };

/**
 * The add-on the owner chose for what's in the basket (the item added last counts first), as a product that is in
 * stock and not in the basket yet – or null. Owner pairs come before the order-history guess.
 */
export async function pairedAddOn(S, store, cart = []) {
  const rules = parsePairings(S?.ordering?.pairings);
  if (!rules.length || !cart.length || !store?.searchProducts) return null;
  const titles = cart.map((i) => String(i.title || '').replace(/\s*\([^)]*\)\s*$/, '')); // "Classic Tee (Large)" → "Classic Tee"
  for (const title of [...titles].reverse()) {
    for (const r of rules.filter((x) => sameish(title, x.when))) {
      for (const want of r.add) {
        if (titles.some((t) => sameish(t, want))) continue; // already in the basket
        const found = await store.searchProducts(want, { limit: 5 }).catch(() => []);
        const p = (found || []).find((x) => sameish(x.title, want) && x.available !== false && !cart.some((i) => String(i.productId) === String(x.id)));
        if (p) return p;
      }
    }
  }
  return null;
}

export function thinkingButtons(topic = 'general', { web = false } = {}) {
  return [
    { id: `lead:email:${String(topic).slice(0, 40)}`, title: '📩 Email me details' },
    { id: `lead:call:${String(topic).slice(0, 40)}`, title: '📞 Call me back' },
    { id: web ? 'menu' : 'menu', title: '👍 Just browsing' },
  ];
}
