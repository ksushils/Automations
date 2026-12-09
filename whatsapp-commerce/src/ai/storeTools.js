import fs from 'node:fs';
import { getStore } from '../stores/index.js';
import { getConversation, saveConversation, upsertCustomer, updateCustomer } from '../bot/state.js';
import { addToCart, removeFromCart, subtotal, money, formatCart } from '../bot/cart.js';
import { placeOrder, listOrders, paymentLabel } from '../bot/orders.js';
import { quote, matchZone } from '../bot/pricing.js';
import { closedNowNote } from '../bot/ordering.js';
import { checkServiceArea, findPostcode } from '../serviceArea.js';
import { bookingsEnabled, freeTimes, soonestSlots, parseWhen, whenText, getBooking } from '../bookings.js';
import { getDb } from '../db.js';
import { setPending, handoverAsked } from './actions.js';
import { pairedAddOn } from '../closer.js';
import { addStockAlert, isEmail } from '../extras.js';
import { groupsFor, extrasLabel, extrasTotal } from '../bot/addons.js';

/*
 * The store tools an AI agent can use – shared by the Dify agent (HTTP /tools) and the direct AI agent
 * (in-process function calling). Every call is bound to ONE customer (tenant + waId) chosen by the server,
 * never by the model, so a prompt injection can't touch another customer's cart or orders.
 */

const spec = JSON.parse(fs.readFileSync(new URL('../../dify/store-tools.openapi.json', import.meta.url), 'utf8'));

/** OpenAI-style function definitions generated from the same OpenAPI spec Dify uses (minus session_token). */
export const TOOL_DEFS = Object.values(spec.paths).map(({ post }) => {
  const schema = structuredClone(post.requestBody.content['application/json'].schema);
  delete schema.properties.session_token;
  schema.required = (schema.required || []).filter((r) => r !== 'session_token');
  return { type: 'function', function: { name: post.operationId, description: post.description, parameters: schema } };
});

// Phase 1 action tools (not in the Dify spec): they check details and wait for the customer's yes (src/ai/actions.js)
const fn = (name, description, properties = {}, required = []) => ({ type: 'function', function: { name, description, parameters: { type: 'object', properties, required } } });
const str = (description) => ({ type: 'string', description });
export const ACTION_TOOL_DEFS = [
  fn('set_quantity', 'Change how many of a basket item they want ("make it 2", "take one off"). line: the item\'s line number from view_cart (1 = first); quantity 0 removes it.', { line: { type: 'integer', description: 'Line number, 1 = first item' }, quantity: { type: 'integer', description: 'New quantity (0 removes the item)' } }, ['line', 'quantity']),
  fn('notify_when_back', 'The customer asked to be told when an out-of-stock product is back. Website chat: needs their email (ask for it first).', { product_id: str('Product id'), variant_id: str('Option id, if they want one option'), email: str('Their email (website chat only)') }, ['product_id']),
  fn('check_delivery', 'Check whether the shop delivers to a postcode, and the delivery fee and minimum order there.', { postcode: str('UK postcode or the address, e.g. "SW19 2AB"') }, ['postcode']),
  fn('find_slots', 'Free booking times. when: what the customer said, e.g. "Friday afternoon", "tomorrow", "12 Dec", or empty for the soonest.', { when: str('Day / time words or YYYY-MM-DD'), service: str('Service name, if the shop lists services') }),
  fn('my_bookings', "The customer's upcoming bookings (with booking_id)."),
  fn('book', 'Prepare a booking for a free time from find_slots. The customer then sees a summary and taps to confirm – it is NOT booked until then.', { day: str('YYYY-MM-DD'), time: str('HH:MM, as given by find_slots'), service: str('Service name, if any'), name: str('Name for the booking'), phone: str('Phone number (needed on the website chat)') }, ['day', 'time']),
  fn('move_booking', 'Prepare moving an upcoming booking to another free time. The customer confirms the summary first.', { booking_id: str('From my_bookings (optional if they have only one)'), day: str('YYYY-MM-DD'), time: str('HH:MM') }, ['day', 'time']),
  fn('cancel_booking', 'Prepare cancelling an upcoming booking. The customer confirms the summary first.', { booking_id: str('From my_bookings (optional if they have only one)') }),
  fn('create_enquiry', 'Send a quote request, call-back request or question to the team, once you have the details (ask one question at a time). The customer confirms the summary first.', { kind: { type: 'string', enum: ['quote', 'callback', 'question'] }, topic: str('Short topic, e.g. "Boiler repair"'), details: str('What they need, in their words: sizes, dates, quantities, budget…'), name: str('Their name'), phone: str('Phone number'), email: str('Email address') }, ['kind', 'details']),
  fn('send_payment_link', "Prepare a secure payment link for one of the customer's unpaid orders. The customer confirms first.", { order_number: str('Order number, e.g. WA-12 (optional: their latest unpaid order)') }),
  // Phase 2 product finder: compare two to four products side by side
  fn('compare_products', 'Side-by-side facts for 2–4 products (from search_products) when the customer asks which is better or the difference. Compare only on what the details say – never invent specs.', { product_ids: { type: 'array', items: { type: 'string' }, description: '2–4 product_id values' } }, ['product_ids']),
];
TOOL_DEFS.push(...ACTION_TOOL_DEFS);

/** Can this shop send a pay link (Stripe, or orders paid on Shopify / WooCommerce's own checkout)? */
export function canPayOnline(S) {
  return !!(S?.payments?.stripe?.secretKey || ['shopify', 'shopify_public', 'woocommerce'].includes(S?.store?.type));
}
/**
 * The tools this shop's AI gets: no send_payment_link where no link can be made, so it never offers one and then says
 * "this shop doesn't take card payments online" (Grok QA, Dec 2026).
 */
export function toolsFor(S) {
  return canPayOnline(S) ? TOOL_DEFS : TOOL_DEFS.filter((d) => d.function.name !== 'send_payment_link');
}
// search_products gets budget and stock filters ("something under £50")
{
  const sp = TOOL_DEFS.find((d) => d.function.name === 'search_products')?.function.parameters;
  if (sp) Object.assign(sp.properties, { min_price: { type: 'number', description: 'Lowest price, if the customer gave one' }, max_price: { type: 'number', description: 'Highest price / budget, e.g. 50 for "under £50"' }, in_stock_only: { type: 'boolean' }, sort: { type: 'string', enum: ['relevance', 'price_low', 'price_high'] } });
}

/** A budget in what the customer wrote: "under £50", "£20-£40", "budget of 30 pounds" → { min, max } or null. */
export function budgetOf(text) {
  const t = String(text || '').toLowerCase().replace(/,/g, '');
  const num = '(\\d+(?:\\.\\d{1,2})?)';
  const range = t.match(new RegExp(`(?:between\\s*)?£\\s?${num}\\s*(?:-|–|to|and)\\s*£?\\s?${num}`));
  if (range) { const [a, b] = [Number(range[1]), Number(range[2])].sort((x, y) => x - y); return { min: a, max: b }; }
  const max = t.match(new RegExp(`\\b(?:under|below|less than|up to|max(?:imum)?|no more than|cheaper than|within|budget(?: is| of)?)\\s*(?:about\\s*|around\\s*)?(?:£\\s?${num}|${num}\\s*(?:pounds|quid|gbp))`));
  if (max) return { min: 0, max: Number(max[1] || max[2]) };
  const min = t.match(new RegExp(`\\b(?:over|above|more than|at least)\\s*£\\s?${num}`));
  if (min) return { min: Number(min[1]), max: Infinity };
  return null;
}

const lowest = (p) => Math.min(...[p.price, ...(p.variants || []).filter((v) => v.available !== false).map((v) => v.price)].map(Number).filter((n) => Number.isFinite(n) && n > 0));
const FILLER = /\b(something|anything|any|some|under|below|less|than|up|to|over|above|more|at|least|between|and|budget|is|of|about|around|max(imum)?|no|cheaper|within|pounds|quid|gbp|for|a|an|the|i|i'm|im|want|need|looking|please|have|you|got|do|can|me|my|show|what|which|is|there|good|nice|best)\b|£\s?\d+(\.\d+)?|\d+(\.\d+)?\s*(pounds|quid)/gi;

/** Search with a price filter: a wider search, keep what fits, cheapest-fitting option counted. */
export async function budgetSearch(store, text, { min = 0, max = Infinity } = {}, { limit = 5, inStock = false, sort = 'relevance' } = {}) {
  const q = String(text || '').replace(FILLER, ' ').replace(/\s+/g, ' ').trim();
  let all = await store.searchProducts(q, { limit: 40 }).catch(() => []);
  if (!all.length && q) all = await store.searchProducts('', { limit: 40 }).catch(() => []);
  let fit = all.filter((p) => { const lo = lowest(p); return Number.isFinite(lo) && lo >= min && lo <= max && (!inStock || p.available); });
  if (sort === 'price_low') fit = fit.sort((a, b) => lowest(a) - lowest(b));
  if (sort === 'price_high') fit = fit.sort((a, b) => lowest(b) - lowest(a));
  return fit.slice(0, limit);
}

const web = (waId) => String(waId).startsWith('web:');
const tzOf = (S) => S.business?.timezone || 'Europe/London';
const needsYes = (summary) => ({ needs_confirmation: true, summary, note: 'Not done yet. The customer is now shown this summary with a confirm button. Do NOT say it is done, booked, placed or sent – the system shows the summary for you.' });
const upcoming = (tenant, waId) => getDb().prepare("SELECT * FROM bookings WHERE tenant_id = ? AND wa_id = ? AND starts_at >= datetime('now') AND status NOT IN ('cancelled', 'no_show', 'completed') ORDER BY starts_at LIMIT 5").all(tenant.id, waId);
function pickBooking(tenant, waId, id) {
  const rows = upcoming(tenant, waId);
  if (id) return rows.find((b) => String(b.id) === String(id).replace(/\D/g, '')) || { error: 'booking not found – call my_bookings' };
  if (rows.length === 1) return rows[0];
  return { error: rows.length ? 'more than one booking – ask which one (call my_bookings)' : 'no upcoming booking for this customer' };
}
/** The agent is in the middle of something (src/bot/engine.js lets it finish instead of the fixed lead rule). */
function markTask(tenant, waId, tool) {
  const conv = getConversation(tenant.id, waId);
  conv.data.agentTask = { tool, at: Date.now() };
  saveConversation(conv);
}
/** Keep what a look-up found for this chat (the next turn's AI and claim checker only see the chat text, not tool results). */
const FACT_MS = 24 * 3600 * 1000;
function rememberFact(tenant, waId, key, fact) {
  const conv = getConversation(tenant.id, waId);
  const kept = Object.entries(conv.data.facts || {}).filter(([k, f]) => k !== key && Date.now() - f.at < FACT_MS).sort((a, b) => b[1].at - a[1].at).slice(0, 4);
  conv.data.facts = Object.fromEntries([...kept, [key, { fact, at: Date.now() }]]);
  saveConversation(conv);
}
/** Facts looked up earlier in this chat, one per line ('' when none). */
export const checkedFacts = (conv) => Object.values(conv?.data?.facts || {}).filter((f) => Date.now() - f.at < FACT_MS).map((f) => f.fact).join('\n');
const deliveryFact = (r) => (r.delivers === true
  ? `We deliver to ${r.postcode}${r.zone ? ` (${r.zone})` : ''}: delivery fee ${r.delivery_fee}${r.minimum_order ? `, minimum order ${r.minimum_order}` : ''}${r.free_delivery_over ? `, free delivery over ${r.free_delivery_over}` : ''}.`
  : r.delivers === false ? `${r.postcode}: no delivery there. ${r.note || ''}`.trim() : `${r.postcode}: delivery not confirmed – the team will confirm.`);
/** check_delivery: does the shop deliver to this postcode, and at what fee / minimum (zones first, then service areas). */
function deliveryCheck(tenant, args, sym) {
  const S = tenant.settings;
  const O = S.ordering || {};
  const text = String(args.postcode || args.address || '').slice(0, 300);
  const pc = findPostcode(text);
  if (!pc) return { error: 'no postcode found – ask for the postcode' };
  if (!(O.fulfilment || ['delivery']).includes('delivery')) return { postcode: pc.postcode, delivers: false, note: 'This shop does not deliver – collection only.' };
  const zones = (O.deliveryZones || []).filter((z) => z && (z.postcodes?.length || z.areas?.length));
  const minOf = (n) => (Number(n) ? money(Number(n), sym) : null);
  if (zones.length) {
    const z = matchZone(zones, pc.postcode);
    if (!z) return { postcode: pc.postcode, delivers: false, note: 'Outside the delivery zones. Offer collection, or say the team can confirm.' };
    return { postcode: pc.postcode, delivers: true, zone: z.name || null, delivery_fee: money(Number(z.fee) || 0, sym), minimum_order: minOf(Math.max(Number(z.minOrder) || 0, Number(O.minOrder) || 0)), free_delivery_over: minOf(z.freeOver ?? O.freeDeliveryOver) };
  }
  const area = checkServiceArea(S, pc.postcode);
  const base = { postcode: pc.postcode, delivery_fee: money(Number(O.deliveryFee) || 0, sym), minimum_order: minOf(O.minOrder ?? O.minimumOrder), free_delivery_over: minOf(O.freeDeliveryOver) };
  if (area.covered === false) return { ...base, delivers: false, note: 'Outside the areas covered. Say the team will confirm whether they can help.' };
  return { ...base, delivers: area.covered === true ? true : 'unknown', note: area.covered === true ? undefined : 'The shop has not listed its delivery areas – say the team will confirm.' };
}
const cleanPhone = (p) => { const d = String(p || '').replace(/[^\d+]/g, ''); return d.replace(/\D/g, '').length >= 10 ? d : ''; };

/** Check the basket order details and work out the summary (nothing is placed). */
function prepareCheckout(tenant, store, conv, customer, args) {
  const O = tenant.settings.ordering || {};
  const sym = tenant.settings.business.currencySymbol || '£';
  if (!conv.cart.length) return { error: 'cart is empty' };
  const online = store.type === 'shopify_public';
  const fulfilment = online ? 'online_checkout' : (O.fulfilment || ['delivery']).includes(args.fulfilment) ? args.fulfilment : (O.fulfilment || ['delivery'])[0];
  const methods = online ? ['payment_link'] : O.paymentMethods || ['payment_link'];
  const paymentMethod = methods.includes(args.payment_method) ? args.payment_method : methods[0];
  const name = args.customer_name ? String(args.customer_name).slice(0, 120) : customer.name || '';
  const address = args.address ? String(args.address).slice(0, 500) : customer.address || '';
  if (fulfilment === 'delivery' && !address) return { error: 'delivery address required – ask the customer for name and full address' };
  const q = online ? null : quote(tenant, conv.cart, { fulfilment, address }, { waId: conv.waId });
  if (q?.error === 'no_zone') return { error: 'that address is outside the delivery area – offer collection, or say the team can confirm' };
  if (q && q.minOrder && q.subtotal < q.minOrder) return { error: `minimum order is ${money(q.minOrder, sym)} – the basket is ${money(q.subtotal, sym)}` };
  const lines = ['🧾 *Your order*', formatCart(conv.cart, sym)];
  if (q?.discount) lines.push(`Discount: −${money(q.discount, sym)}`);
  if (q?.deliveryFee) lines.push(`Delivery: ${money(q.deliveryFee, sym)}`);
  if (q?.serviceFee) lines.push(`${q.serviceLabel || 'Service fee'}: ${money(q.serviceFee, sym)}`);
  if (q && q.total !== q.subtotal) lines.push(`*Total: ${money(q.total, sym)}*`);
  if (online) lines.push('_Shipping, if any, is added at checkout._');
  if (fulfilment === 'delivery') lines.push(`🚚 Delivery to: ${address}`);
  else if (fulfilment === 'pickup') lines.push('🏪 Collection');
  if (name) lines.push(`👤 ${name}`);
  lines.push(`💳 ${online ? 'Secure checkout link' : paymentLabel(paymentMethod)}`);
  const closed = online ? '' : closedNowNote(tenant.settings); // closed by the hours in their About/FAQ: say so before the yes
  if (closed) lines.push(closed);
  return { args: { fulfilment: args.fulfilment, payment_method: paymentMethod, customer_name: name, address }, summary: lines.join('\n') };
}

/** Place the basket order – only ever called after the customer's yes (src/ai/actions.js). */
export async function placeCartOrder({ tenant, waId, deliver }, args = {}) {
  const store = getStore(tenant);
  const O = tenant.settings.ordering || {};
  const conv = getConversation(tenant.id, waId);
  if (!conv.cart.length) return { error: 'cart is empty' };
  const online = store.type === 'shopify_public';
  const fulfilment = online ? 'online_checkout' : (O.fulfilment || ['delivery']).includes(args.fulfilment) ? args.fulfilment : (O.fulfilment || ['delivery'])[0];
  const methods = online ? ['payment_link'] : O.paymentMethods || ['payment_link'];
  const paymentMethod = methods.includes(args.payment_method) ? args.payment_method : methods[0];
  const customer = upsertCustomer(tenant.id, waId);
  if (args.customer_name) { customer.name = String(args.customer_name).slice(0, 120); updateCustomer(tenant.id, waId, { name: customer.name }); }
  const address = args.address ? String(args.address).slice(0, 500) : customer.address;
  if (fulfilment === 'delivery' && !address) return { error: 'delivery address required' };
  if (address && fulfilment === 'delivery') updateCustomer(tenant.id, waId, { address });
  try {
    const { order, messages } = await placeOrder({ tenant, store, conv, customer, fulfilment, paymentMethod, address: fulfilment === 'delivery' ? address : '', send: deliver ? (to, m) => (to === waId ? deliver(m) : undefined) : undefined });
    saveConversation(conv);
    let sent = false;
    if (deliver) for (const m of messages.slice(0, 1)) { await Promise.resolve(deliver(m)).catch(() => {}); sent = true; }
    return { ok: true, sent, order: order.store_order_name, total: order.subtotal, payment_method: paymentMethod, checkout_url: order.checkout_url };
  } catch (e) {
    return { error: 'could not create order: ' + (e.userMessage || e.message) };
  }
}

const brief = (p, sym) => ({ product_id: p.id, title: p.title, price: money(p.price, sym), in_stock: p.available, description: p.description?.slice(0, 200), url: p.url, options: p.variants.map((v) => ({ variant_id: v.id, title: v.title, price: money(v.price, sym), in_stock: v.available })) });

/**
 * Run one tool for one customer. deliver(msg) sends a WhatsApp message to that customer (used by checkout to
 * send the tappable pay/confirmation button).
 */
export async function runTool({ tenant, waId, deliver }, name, args = {}) {
  const store = getStore(tenant);
  const sym = tenant.settings.business.currencySymbol || '£';
  switch (name) {
    case 'search_products': {
      const lim = Math.min(Number(args.limit) || 5, 10);
      const filtered = Number(args.max_price) > 0 || Number(args.min_price) > 0 || args.in_stock_only || (args.sort && args.sort !== 'relevance');
      let products = filtered
        ? await budgetSearch(store, String(args.query || ''), { min: Number(args.min_price) || 0, max: Number(args.max_price) > 0 ? Number(args.max_price) : Infinity }, { limit: lim, inStock: !!args.in_stock_only, sort: args.sort })
        : await store.searchProducts(String(args.query || ''), { limit: lim });
      // nothing for "£119 desk drifter bundle"? try again without prices and filler words, then word by word – the
      // shop's own search wants the product's name (live test, Dec 2026: the AI couldn't find what it had just suggested)
      if (!products.length && !filtered && String(args.query || '').trim().split(/\s+/).length > 1) {
        const words = String(args.query).toLowerCase().replace(/[£$€]\s?\d+(?:\.\d+)?|\b\d+(?:\.\d+)?\s?(?:pounds?|quid|aed)\b/g, ' ')
          .split(/[^\p{L}\p{N}/'-]+/u).filter((w) => w && !/^(the|a|an|and|or|for|with|of|to|in|on|my|your|that|this|one|bundle|kit|set|pack|package|deal|offer|item|product|thing|it)$/.test(w));
        if (words.length) products = await store.searchProducts(words.join(' '), { limit: lim }).catch(() => []);
        for (const w of words.filter((x) => x.length >= 4).sort((a, b) => b.length - a.length)) {
          if (products.length) break;
          products = await store.searchProducts(w, { limit: lim }).catch(() => []);
        }
      }
      // remember results so the WhatsApp reply can include a tappable product list
      const conv = getConversation(tenant.id, waId);
      conv.data.lastSearch = { at: Date.now(), products: products.slice(0, 10).map((p) => ({ id: p.id, title: p.title, price: p.price, available: p.available, description: (p.description || '').slice(0, 60), compareAtPrice: p.compareAtPrice || null })) };
      saveConversation(conv);
      return { products: products.map((p) => brief(p, sym)) };
    }
    case 'compare_products': {
      const ids = (Array.isArray(args.product_ids) ? args.product_ids : String(args.product_ids || '').split(',')).map((x) => String(x).trim()).filter(Boolean).slice(0, 4);
      if (ids.length < 2) return { error: 'give 2 to 4 product_id values from search_products' };
      // the model sometimes passes a name or SKU instead of the id: fall back to the best search match
      const byIdOrName = async (id) => (await store.getProduct(id).catch(() => null)) || (await store.searchProducts(id, { limit: 1 }).catch(() => []))?.[0] || null;
      const found = [...new Map((await Promise.all(ids.map(byIdOrName))).filter(Boolean).map((p) => [String(p.id), p])).values()];
      if (found.length < 2) return { error: 'products not found – search first' };
      return { compare: found.map((p) => ({ ...brief(p, sym), description: String(p.description || '').slice(0, 500), lowest_price: money(lowest(p), sym) })), note: 'Compare only on price, stock, options and what the descriptions say. If they don\'t cover what the customer asked, say so and offer the team.' };
    }
    case 'list_categories':
      return { categories: await store.listCategories() };
    case 'get_product': {
      const p = await store.getProduct(String(args.product_id));
      return p ? brief(p, sym) : { error: 'not found' };
    }
    case 'add_to_cart': {
      const p = await store.getProduct(String(args.product_id));
      if (!p) return { error: 'product not found' };
      const v = p.variants.find((x) => String(x.id) === String(args.variant_id || '')) || (p.variants.length === 1 ? p.variants[0] : null);
      if (!v) return { error: 'variant_id required', options: p.variants.map((x) => ({ variant_id: x.id, title: x.title })) };
      if (!v.available) return { error: 'out of stock' };
      // the extras they chose go in with the item, at the menu price, within each group's limit (Grok round 10: the AI
      // said "with extra cheese, olives and mushrooms, £11.75" and the basket got a plain £9 pizza; a 4th topping
      // past the max of 3 was accepted in words)
      const groups = groupsFor(tenant.settings, p);
      const wanted = (Array.isArray(args.extras) ? args.extras : args.extras ? [args.extras] : []).map((x) => String(x).trim()).filter(Boolean).slice(0, 12);
      const plain = (s) => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim();
      const chosen = [];
      for (const w of wanted) {
        let hit = null;
        for (const g of groups) for (const o of g.options) if (!hit && (plain(o.name) === plain(w) || plain(o.name).includes(plain(w)) || plain(w).includes(plain(o.name)))) hit = { group: g.name, name: o.name, price: Number(o.price) || 0 };
        if (!hit) return { error: `"${w}" isn't an option for ${p.title}`, options: groups.map((g) => ({ group: g.name, max: g.max, choose: g.options.map((o) => o.name) })) };
        if (!chosen.some((c) => c.name === hit.name)) chosen.push(hit);
      }
      for (const g of groups) {
        const n = chosen.filter((c) => c.group === g.name).length;
        if (n > g.max) return { error: `${g.name}: at most ${g.max} for ${p.title} – ask the customer which ${g.max} to keep`, chosen: chosen.filter((c) => c.group === g.name).map((c) => c.name) };
        if (n < (g.min || 0)) return { error: `${g.name}: choose ${g.min} for ${p.title}`, options: g.options.map((o) => o.name) };
      }
      const conv = getConversation(tenant.id, waId);
      const base = v.title === p.title ? p.title : `${p.title} (${v.title})`;
      addToCart(conv.cart, { productId: p.id, variantId: v.id, baseTitle: base, title: chosen.length ? `${base} + ${extrasLabel(chosen)}`.slice(0, 200) : base, price: Math.round((Number(v.price) + extrasTotal(chosen)) * 100) / 100, quantity: args.quantity || 1, ...(chosen.length ? { extras: chosen } : {}) });
      conv.data.reminded = false;
      conv.data.agentTask = { tool: 'add_to_cart', at: Date.now() };
      saveConversation(conv);
      // the owner's own "goes well with" pick: the AI may mention it once
      const pair = tenant.settings.ordering?.addOns === false ? null : await pairedAddOn(tenant.settings, store, conv.cart).catch(() => null);
      return { ok: true, cart: formatCart(conv.cart, sym), subtotal: money(subtotal(conv.cart), sym), ...(pair ? { goes_well_with: { product_id: pair.id, title: pair.title, price: money(pair.price, sym), note: 'The shop suggests this with it – mention it once, briefly; never add it unless they say yes.' } } : {}) };
    }
    case 'set_quantity': {
      const conv = getConversation(tenant.id, waId);
      const i = Number(args.line) - 1;
      const q = Math.max(0, Math.min(99, Math.floor(Number(args.quantity))));
      if (!conv.cart[i]) return { error: `no line ${args.line} – the basket has ${conv.cart.length} item(s)`, items: conv.cart.map((x, n) => ({ line: n + 1, title: x.title, quantity: x.quantity })) };
      if (!Number.isFinite(q)) return { error: 'quantity must be a number' };
      if (q === 0) removeFromCart(conv.cart, i); else conv.cart[i].quantity = q;
      conv.data.agentTask = { tool: 'set_quantity', at: Date.now() };
      saveConversation(conv);
      return { ok: true, cart: formatCart(conv.cart, sym) || 'empty', subtotal: money(subtotal(conv.cart), sym) };
    }
    case 'notify_when_back': {
      const p = await store.getProduct(String(args.product_id || '')).catch(() => null);
      if (!p) return { error: 'product not found' };
      const v = args.variant_id ? (p.variants || []).find((x) => String(x.id) === String(args.variant_id)) : null;
      if (v ? v.available : p.available) return { in_stock: true, note: 'It is in stock now – offer to add it.' };
      const web = String(waId).startsWith('web:');
      const saved = web ? getDb().prepare('SELECT email FROM customers WHERE tenant_id = ? AND wa_id = ?').get(tenant.id, waId)?.email : null;
      const email = web ? String(args.email || saved || '').trim().toLowerCase() : null;
      if (web && !isEmail(email)) return { error: 'website chat: ask for their email address first (only used for this alert), then call again with email' };
      addStockAlert(tenant.id, waId, { productId: p.id, variantId: v?.id, title: v && v.title !== p.title ? `${p.title} (${v.title})` : p.title, email });
      return { ok: true, will_tell_by: web ? `email to ${email}` : 'WhatsApp message in this chat', note: 'One message when it is back, then the request ends.' };
    }
    case 'view_cart': {
      const conv = getConversation(tenant.id, waId);
      return { items: conv.cart.map((i, n) => ({ line: n + 1, ...i })), subtotal: money(subtotal(conv.cart), sym) };
    }
    case 'remove_from_cart': {
      const conv = getConversation(tenant.id, waId);
      removeFromCart(conv.cart, Number(args.line) - 1);
      saveConversation(conv);
      return { ok: true, cart: formatCart(conv.cart, sym) };
    }
    case 'checkout': {
      // never places the order: the customer confirms the summary first (src/ai/actions.js)
      const conv = getConversation(tenant.id, waId);
      const r = prepareCheckout(tenant, store, conv, upsertCustomer(tenant.id, waId), args);
      if (r.error) return { error: r.error };
      setPending(conv, 'checkout', r.args, r.summary);
      saveConversation(conv);
      return needsYes(r.summary);
    }
    case 'check_delivery': {
      const r = deliveryCheck(tenant, args, sym);
      if (r.postcode && waId) rememberFact(tenant, waId, `delivery:${r.postcode}`, deliveryFact(r));
      return r;
    }
    case 'find_slots': {
      const S = tenant.settings;
      if (!bookingsEnabled(S)) return { error: 'online booking is not set up for this business – offer create_enquiry (call-back) instead' };
      const services = (S.bookings?.services || []).filter((x) => x?.name);
      const service = services.find((x) => x.name.toLowerCase() === String(args.service || '').toLowerCase())?.name || (services.length === 1 ? services[0].name : null);
      if (services.length > 1 && !service) return { error: 'ask which service first', services: services.map((x) => ({ name: x.name, minutes: x.minutes || null, price: x.price ? money(x.price, sym) : null, deposit: x.deposit ? money(x.deposit, sym) : null })) };
      const iso = /^\d{4}-\d{2}-\d{2}$/.test(String(args.when || '').trim()) ? String(args.when).trim() : null;
      const when = iso ? { day: iso, part: null, time: null } : parseWhen(args.when || '', { timeZone: tzOf(S) }) || {};
      let slots = soonestSlots(tenant, { day: when.day || null, part: when.part || null, limit: 6, service });
      let note;
      if (when.time && when.day) note = freeTimes(tenant, when.day, undefined, { service }).includes(when.time) ? `${when.time} is free` : `${when.time} is not free`;
      if (!slots.length && when.day) { slots = soonestSlots(tenant, { limit: 6, service }); note = 'Nothing free then – these are the nearest free times.'; }
      markTask(tenant, waId, 'find_slots');
      return { service, slots: slots.map((x) => ({ day: x.day, time: x.time, label: whenText(x) })), note };
    }
    case 'my_bookings':
      return { bookings: upcoming(tenant, waId).map((b) => ({ booking_id: b.id, when: whenText(b), service: b.service || null, status: b.status })) };
    case 'book':
    case 'move_booking': {
      const S = tenant.settings;
      if (!bookingsEnabled(S)) return { error: 'online booking is not set up – offer create_enquiry instead' };
      const day = String(args.day || '').trim();
      const time = String(args.time || '').trim();
      if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !/^\d{2}:\d{2}$/.test(time)) return { error: 'day must be YYYY-MM-DD and time HH:MM from find_slots' };
      const conv = getConversation(tenant.id, waId);
      const customer = upsertCustomer(tenant.id, waId);
      let draft;
      if (name === 'move_booking') {
        const old = pickBooking(tenant, waId, args.booking_id);
        if (old.error) return old;
        draft = { service: old.service || null, deposit: 0, day, time, name: old.name || customer.name || 'Customer', rescheduleOf: old.id };
        const ph = String(old.notes || '').match(/Phone: (\S+)/)?.[1];
        if (ph) draft.phone = ph;
      } else {
        const services = (S.bookings?.services || []).filter((x) => x?.name);
        const svc = services.find((x) => x.name.toLowerCase() === String(args.service || '').toLowerCase()) || (services.length === 1 ? services[0] : null);
        if (services.length > 1 && !svc) return { error: 'ask which service first', services: services.map((x) => x.name) };
        const nm = String(args.name || customer.name || '').trim().slice(0, 100);
        const phone = cleanPhone(args.phone);
        if (!nm) return { error: 'ask for the name for the booking' };
        if (web(waId) && !phone) return { error: 'ask for a phone number for the booking' };
        draft = { service: svc?.name || null, deposit: Number(svc?.deposit) || 0, day, time, name: nm };
        if (phone) draft.phone = phone;
      }
      if (!freeTimes(tenant, day, undefined, { service: draft.service }).includes(time)) return { error: 'that time is not free – call find_slots and offer free times' };
      const old = draft.rescheduleOf ? getBooking(tenant.id, draft.rescheduleOf) : null;
      const lines = [name === 'move_booking' ? '📋 *Move your booking*' : '📋 *Your booking*', draft.service ? `• ${draft.service}` : '', old ? `• From: ${whenText(old)}` : '', `• ${old ? 'To: ' : ''}${whenText(draft)}`, `• Name: ${draft.name}`, draft.phone ? `• Phone: ${draft.phone}` : '', draft.deposit && S.payments?.stripe?.secretKey ? `• Deposit: ${money(draft.deposit, sym)} (paid by card to confirm, taken off the price)` : ''].filter(Boolean);
      setPending(conv, name, { draft }, lines.join('\n'));
      saveConversation(conv);
      return needsYes(lines.join('\n'));
    }
    case 'cancel_booking': {
      const b = pickBooking(tenant, waId, args.booking_id);
      if (b.error) return b;
      const conv = getConversation(tenant.id, waId);
      const summary = `📋 *Cancel booking*\n• ${whenText(b)}${b.service ? `\n• ${b.service}` : ''}${b.deposit_paid ? '\n• The team will be in touch about your deposit.' : ''}`;
      setPending(conv, 'cancel_booking', { id: b.id }, summary);
      saveConversation(conv);
      return needsYes(summary);
    }
    case 'create_enquiry': {
      const details = String(args.details || '').trim().slice(0, 1000);
      if (details.length < 3) return { error: 'ask what they need first' };
      // their details were already passed to the team a moment ago (typed-in details become a lead): don't send it twice
      const prevLead = getConversation(tenant.id, waId).data.lastLeadId;
      if (prevLead && getDb().prepare("SELECT 1 FROM chat_leads WHERE id = ? AND tenant_id = ? AND created_at >= datetime('now', '-30 minutes')").get(prevLead, tenant.id)) return { error: 'already sent to the team a moment ago – tell the customer it has been passed on and the team will be in touch' };
      const phone = cleanPhone(args.phone);
      const email = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(args.email || '').trim()) ? String(args.email).trim().toLowerCase() : '';
      if (web(waId) && !phone && !email) return { error: 'ask for a phone number or email so the team can reply' };
      const kind = ['quote', 'callback', 'question'].includes(args.kind) ? args.kind : 'question';
      const label = { quote: 'Quote request', callback: 'Call-back request', question: 'Question for the team' }[kind];
      const nm = String(args.name || '').trim().slice(0, 60);
      const topic = String(args.topic || label).trim().slice(0, 80);
      const summary = [`📝 *${label}*`, `• ${topic}`, `• ${details}`, nm ? `• Name: ${nm}` : '', phone ? `• Phone: ${phone}` : !web(waId) && kind === 'callback' ? '• Phone: this WhatsApp number' : '', email ? `• Email: ${email}` : ''].filter(Boolean).join('\n');
      const conv = getConversation(tenant.id, waId);
      setPending(conv, 'enquiry', { kind: email && !phone && web(waId) ? 'email' : 'call', topic, name: nm, phone, email, message: `${label}: ${details}` }, summary);
      saveConversation(conv);
      return needsYes(summary);
    }
    case 'send_payment_link': {
      const S = tenant.settings;
      const rows = getDb().prepare("SELECT * FROM orders WHERE tenant_id = ? AND wa_id = ? AND status != 'cancelled' AND payment_status != 'paid' ORDER BY id DESC LIMIT 10").all(tenant.id, waId);
      const ref = String(args.order_number || '').trim().toUpperCase().replace(/^#/, '');
      const o = ref ? rows.find((r) => String(r.store_order_name || '').toUpperCase().replace(/^#/, '') === ref) : rows[0];
      if (!o) return { error: ref ? 'no unpaid order with that number for this customer' : 'this customer has no unpaid order' };
      if (!o.checkout_url && !S.payments?.stripe?.secretKey) return { error: 'this shop takes payment another way (e.g. on delivery or collection) – no online link' };
      const conv = getConversation(tenant.id, waId);
      const summary = `💳 *Payment link*\n• Order ${o.store_order_name}\n• Amount: ${money(o.subtotal, sym)}`;
      setPending(conv, 'payment_link', { orderId: o.id }, summary);
      saveConversation(conv);
      return needsYes(summary);
    }
    case 'order_status': {
      if (args.order_number) {
        const live = await store.getOrderStatus(String(args.order_number), waId).catch(() => null);
        if (live) return live;
      }
      return { orders: listOrders(tenant.id, { waId, limit: 5 }).map((o) => ({ order: o.store_order_name, status: o.status, payment: o.payment_status, total: o.subtotal, created: o.created_at })) };
    }
    case 'handover': {
      // only when they asked for a person, or said yes to our offer of one (Grok QA, Dec 2026: spam, a review threat and
      // an allergy question were handed over unasked, with "the team will reply soon")
      const lastIn = getDb().prepare("SELECT body FROM messages WHERE tenant_id = ? AND wa_id = ? AND direction = 'in' ORDER BY id DESC LIMIT 1").get(tenant.id, waId);
      let asked = '';
      try { asked = JSON.parse(lastIn?.body || '{}').text || ''; } catch { /* not JSON */ }
      if (!handoverAsked(tenant.id, waId, asked)) return { ok: false, note: 'Not handed over: the customer has not asked for a person. Do not say the team will reply or that you have passed anything on. Help with what you can, then ask "Would you like me to pass this to a member of the team?"' };
      const conv = getConversation(tenant.id, waId);
      conv.humanHandover = true;
      saveConversation(conv);
      return { ok: true, note: 'A human agent will take over. Tell the customer someone will reply soon.' };
    }
    default:
      return { error: `unknown tool ${name}` };
  }
}
