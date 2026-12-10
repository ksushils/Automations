import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeTenant, say, tenants } from './helpers.js';
import { getConversation, saveConversation } from '../src/bot/state.js';
import { getDb } from '../src/db.js';
import { cartLineFor } from '../src/bot/engine.js';
import { refreshManualCart } from '../src/bot/orders.js';
import { stampsFor } from '../src/loyalty.js';

// Improvement round 8 – WhatsApp QA round 3 (91 scenarios), Dec 2026
const textOf = (msgs) => msgs.map((m) => m.text || '').join('\n');
const orders = (t) => getDb().prepare('SELECT * FROM orders WHERE tenant_id = ?').all(t.id);
const ids = (msgs) => msgs.flatMap((m) => [...(m.buttons || []), ...(m.sections || []).flatMap((s) => s.rows || [])].map((b) => b.id));

test('removing by name never matches the middle of another word ("cola" is not the Chocolate Brownie)', () => {
  const cart = ['Fries', 'Coca Cola', 'Chocolate Brownie', 'Pancakes'].map((title) => ({ title }));
  assert.equal(cartLineFor(cart, 'the cola'), 1);
  assert.equal(cartLineFor(cart, 'cake'), -1);
  assert.equal(cartLineFor(cart, 'brownies'), 2);
  assert.equal(cartLineFor(cart, 'pancake'), 3);
});

/** Basket set by hand, collection + cash, at the summary. */
async function summaryWith(t, wa, cart) {
  await say(t, wa, 'hi');
  const conv = getConversation(t.id, wa);
  conv.cart = cart;
  saveConversation(conv);
  await say(t, wa, 'checkout');
  await say(t, wa, { action: 'ful:pickup' });
  return say(t, wa, { action: 'pay:cod' });
}

test('stock counts the same product across basket lines; hidden items and new prices are caught before the order', async () => {
  const t = makeTenant({ ordering: { fulfilment: ['pickup'], paymentMethods: ['cod'] }, store: { type: 'manual', manual: { products: [
    { id: 'gb', title: 'Garlic Bread', price: 4, stock: 5, category: 'x' },
    { id: 'pz', title: 'Pizza', price: 10, category: 'x' },
  ], categories: [{ id: 'x', title: 'Food' }] } } });
  const wa = '447700963001';
  await summaryWith(t, wa, [
    { productId: 'gb', variantId: 'gb', title: 'Garlic Bread', price: 4, quantity: 3 },
    { productId: 'gb', variantId: 'gb', title: 'Garlic Bread', price: 4, quantity: 3, note: 'well done' },
  ]);
  let r = await say(t, wa, { action: 'confirm' });
  assert.match(textOf(r), /only have 5 × Garlic Bread/);
  assert.equal(orders(t).length, 0);

  const tt = tenants.getTenant(t.id);
  const cart = [{ productId: 'pz', variantId: 'pz', title: 'Pizza', price: 10, quantity: 1 }, { productId: 'gb', variantId: 'gb', title: 'Garlic Bread', price: 4, quantity: 1 }];
  tenants.updateTenantSettings(t.id, { store: { manual: { products: [{ id: 'gb', title: 'Garlic Bread', price: 4, stock: 5, category: 'x', available: false }, { id: 'pz', title: 'Pizza', price: 12, category: 'x' }] } } });
  const changes = refreshManualCart(tenants.getTenant(t.id), cart);
  assert.equal(cart.length, 1);
  assert.equal(cart[0].price, 12);
  assert.match(changes.join(' | '), /Garlic Bread is no longer available.*\| Pizza is now £12\.00 \(was £10\.00\)|Pizza is now £12\.00 \(was £10\.00\).*Garlic Bread is no longer available/);
  assert.ok(tt);

  const wa2 = '447700963002';
  r = await summaryWith(t, wa2, [{ productId: 'pz', variantId: 'pz', title: 'Pizza', price: 10, quantity: 1 }]);
  assert.match(textOf(r), /Total: £12\.00/); // (the "now £12" note went with the first summary)
});

test('a referral thank-you code does not empty the stamp card', () => {
  const t = makeTenant({ loyalty: { enabled: true, stamps: 3, rewardValue: 5 } });
  const tt = tenants.getTenant(t.id);
  const ann = '447700963003';
  for (let i = 0; i < 2; i++) getDb().prepare("INSERT INTO orders (tenant_id, wa_id, items, status, payment_status, payment_method, subtotal) VALUES (?, ?, '[]', 'completed', 'paid', 'card', 20)").run(t.id, ann);
  assert.equal(stampsFor(tt, ann).have, 2);
  getDb().prepare("INSERT INTO loyalty_rewards (tenant_id, wa_id, code, value) VALUES (?, ?, 'THANKS-ABCDEF', 5)").run(t.id, ann);
  getDb().prepare("INSERT OR REPLACE INTO kv (key, value) VALUES (?, '1')").run(`refreward:${t.id}:${ann}:THANKS-ABCDEF`);
  assert.equal(stampsFor(tt, ann).have, 2, 'still 2 of 3');
});

test('returns: a cancelled order and someone else\'s order number are refused; "where is my food" shows the order', async () => {
  const t = makeTenant();
  const wa = '447700963010';
  const ins = (who, ref, status) => Number(getDb().prepare("INSERT INTO orders (tenant_id, wa_id, store_order_name, status, payment_status, payment_method, fulfilment, items, subtotal, currency) VALUES (?, ?, ?, ?, 'unpaid', 'cod', 'delivery', ?, 10, 'GBP')")
    .run(t.id, who, ref, status, JSON.stringify([{ title: 'White Mug', quantity: 1 }])).lastInsertRowid);
  const cancelled = ins(wa, 'WA-31', 'cancelled');
  ins('447700963099', 'WA-32', 'delivered');
  await say(t, wa, 'hi');
  let r = await say(t, wa, { action: `rto:${cancelled}` });
  assert.match(textOf(r), /was cancelled, so there's nothing to return/);
  await say(t, wa, { action: 'rto:other' });
  r = await say(t, wa, 'WA-32');
  assert.match(textOf(r), /can't find order \*WA-32\*/);
  assert.ok(!getDb().prepare("SELECT name FROM sqlite_master WHERE name = 'return_requests'").get() || getDb().prepare('SELECT COUNT(*) AS n FROM return_requests WHERE tenant_id = ?').get(t.id).n === 0);
  ins(wa, 'WA-33', 'out_for_delivery');
  r = await say(t, wa, 'where is my food');
  assert.match(textOf(r), /WA-33/);
});

test('no payment reminder once the transfer screenshot is in', async () => {
  const { runPaymentReminders } = await import('../src/jobs.js');
  const t = makeTenant({ whatsapp: { phoneNumberId: 'P', accessToken: 'tok' }, ordering: { paymentReminderMinutes: 30 } });
  getDb().prepare("INSERT INTO orders (tenant_id, wa_id, store_order_name, payment_method, items, subtotal, notes, created_at) VALUES (?, '447700963020', 'WA-P', 'bank_transfer', '[]', 12, '[payment proof received 2026-12-09]', datetime('now', '-2 hours'))").run(t.id);
  getDb().prepare("INSERT INTO customers (tenant_id, wa_id, last_inbound_at) VALUES (?, '447700963020', datetime('now', '-1 hour'))").run(t.id);
  const realFetch = globalThis.fetch;
  const sent = [];
  globalThis.fetch = async (url, opts) => { sent.push(JSON.parse(opts.body)); return new Response('{}', { status: 200 }); };
  try { await runPaymentReminders(); } finally { globalThis.fetch = realFetch; }
  assert.equal(sent.filter((m) => m.to === '447700963020').length, 0);
});

test('a slot that passed at Place order asks for a new time; tapping Place order again never places an ASAP order', async () => {
  const t = makeTenant({ ordering: { fulfilment: ['pickup'], paymentMethods: ['cod'], slots: { enabled: true, days: 3, times: ['00:00-23:59'], leadHours: 0, closedDays: [] } }, store: { type: 'manual', manual: { products: [{ id: 'pz', title: 'Pizza', price: 10, category: 'x' }], categories: [{ id: 'x', title: 'Food' }] } } });
  const wa = '447700963030';
  await say(t, wa, 'hi');
  const conv = getConversation(t.id, wa);
  conv.cart = [{ productId: 'pz', variantId: 'pz', title: 'Pizza', price: 10, quantity: 1 }];
  conv.state = 'checkout_confirm';
  conv.data.checkout = { fulfilment: 'pickup', paymentMethod: 'cod', slot: { id: '2020-01-01|00:00-23:59', label: 'Today · 00:00–23:59' } };
  saveConversation(conv);
  let r = await say(t, wa, { action: 'confirm' });
  assert.match(textOf(r), /time slot has passed/);
  assert.equal(r.at(-1).type, 'list'); // the slot picker
  assert.equal(orders(t).length, 0);
  r = await say(t, wa, { action: 'confirm' });
  assert.equal(orders(t).length, 0, 'no order without a new time');
});

test('owner days off close bookings; a "yes" long after the booking question books nothing; a link-only shop still gets a payment button', async () => {
  const { freeTimes } = await import('../src/bookings.js');
  const day = new Date(Date.now() + 2 * 86400000).toISOString().slice(0, 10);
  const t = makeTenant({ bookings: { enabled: true, services: [{ name: 'Cut', minutes: 30 }], times: ['10:00', '14:00'], days: 7, leadHours: 0, perSlot: 1 }, ordering: { closures: [{ from: day, to: day }] } });
  assert.deepEqual(freeTimes(tenants.getTenant(t.id), day), []);

  const wa = '447700963040';
  await say(t, wa, 'hi');
  const conv = getConversation(t.id, wa);
  conv.data.booking = { service: 'Cut', day: '2030-01-02', time: '10:00', name: 'Sam' };
  conv.state = 'idle';
  saveConversation(conv);
  await say(t, wa, 'menu');
  await say(t, wa, 'yes');
  assert.equal(getDb().prepare('SELECT COUNT(*) AS n FROM bookings WHERE tenant_id = ?').get(t.id).n, 0);

  const t2 = makeTenant({ ordering: { fulfilment: ['pickup'], paymentMethods: ['payment_link'] }, store: { type: 'manual', manual: { products: [{ id: 'pz', title: 'Pizza', price: 10, category: 'x' }], categories: [{ id: 'x', title: 'Food' }] } } });
  const wa2 = '447700963041';
  await say(t2, wa2, 'hi');
  const c2 = getConversation(t2.id, wa2);
  c2.cart = [{ productId: 'pz', variantId: 'pz', title: 'Pizza', price: 10, quantity: 1 }];
  saveConversation(c2);
  await say(t2, wa2, 'checkout');
  const r = await say(t2, wa2, { action: 'ful:pickup' });
  const last = r.at(-1);
  assert.ok(!(last.type === 'buttons' && !(last.buttons || []).length), 'never a buttons message with no buttons');
});

// Grok round 9 (live website chat), Dec 2026
test('Grok 9: return of a made-up WA number is refused straight away; "same again" repeats a website order; "2️⃣ pepperoni" adds 2', async () => {
  const shop = { store: { type: 'manual', manual: { products: [{ id: 'pp', title: 'Pepperoni pizza', price: 11, category: 'x' }], categories: [{ id: 'x', title: 'Pizzas' }] } } };
  const t = makeTenant(shop);
  getDb().prepare("INSERT INTO orders (tenant_id, wa_id, store_order_name, status, payment_status, payment_method, fulfilment, items, subtotal, currency) VALUES (?, '447700900999', 'WA-8', 'delivered', 'paid', 'cod', 'pickup', '[]', 5, 'GBP')").run(t.id);
  const wa = 'web:visitorGROK9a';
  let r = await say(t, wa, 'I want to return order WA-1');
  assert.match(textOf(r), /can't find order \*WA-1\*/);

  const wb = 'web:visitorGROK9b';
  const id = Number(getDb().prepare("INSERT INTO orders (tenant_id, wa_id, store_order_name, status, payment_status, payment_method, fulfilment, items, subtotal, currency) VALUES (?, '447700900123', 'WA-34', 'completed', 'unpaid', 'cod', 'pickup', ?, 33, 'GBP')")
    .run(t.id, JSON.stringify([{ productId: 'pp', variantId: 'pp', title: 'Pepperoni pizza', price: 11, quantity: 3 }])).lastInsertRowid);
  const conv = getConversation(t.id, wb); conv.data.webOrders = [id]; saveConversation(conv);
  await say(t, wb, 'same again');
  assert.equal(getConversation(t.id, wb).cart.map((i) => `${i.quantity} ${i.title}`).join(), '3 Pepperoni pizza');

  const wc = '447700963050';
  await say(t, wc, '2️⃣ pepperoni');
  assert.equal(getConversation(t.id, wc).cart[0]?.quantity, 2);
});

test('Grok 9: "make it 3" at How many? sets 3; Browse with nothing to sell says so', async () => {
  const { typedQty } = await import('../src/bot/engine.js');
  assert.equal(typedQty('make it 3'), 3);
  assert.equal(typedQty("I'll have two"), 2);
  assert.equal(typedQty('make it large'), null);
  const t = makeTenant({ store: { type: 'manual', manual: { products: [], categories: [] } } });
  const r = await say(t, 'web:visitorGROK9e', { action: 'browse' });
  assert.match(textOf(r), /nothing to order in this chat/);
  assert.doesNotMatch(textOf(r), /couldn't find anything for “”/);
});

// Grok round 10 (intelligence round), Dec 2026
test('Grok 10: language narration is cut; worked-out totals survive the price guard, invented prices do not', async () => {
  const { stripNarration } = await import('../src/ai/direct.js');
  const { guardPrices } = await import('../src/verified.js');
  assert.equal(stripNarration('The customer\'s latest message is in English ("is it spicy?"), so I\'ll reply in English. The format note mentioned Urdu. It is mildly spicy.'), 'It is mildly spicy.');
  assert.equal(stripNarration("I'm not sure what language that is, so I'll keep going in English! 😊 Try the Margherita."), 'Try the Margherita.');
  const productText = '- Margherita | from £9.00 (Small £9.00, Large £12.00)\n- Pepperoni | £11.00\n- Coke | £1.50\nExtra cheese +£1.00, Olives +£0.50, Stuffed crust +£2.00';
  const extra = [3.5, 15, 40];
  assert.deepEqual(guardPrices('2 Large Margherita and a Pepperoni come to £35.00, plus £3.50 delivery = £38.50.', [], { productText, extra }).blocked, []);
  assert.deepEqual(guardPrices('With WELCOME10 that is £31.05, plus £3.50 delivery: £34.55.', [], { productText, extra }).blocked, []);
  assert.deepEqual(guardPrices('Our Calzone is £17.99.', [], { productText, extra }).blocked, ['£17.99']);
});

test('Grok 10: the AI add tool keeps extras at the menu price and refuses more than the group allows', async () => {
  const { runTool } = await import('../src/ai/storeTools.js');
  const t = makeTenant({ store: { type: 'manual', manual: { categories: [{ id: 'p', title: 'Pizza' }], products: [{ id: 'm', title: 'Margherita', price: 9, category: 'p', variants: [{ id: 's', title: 'Small', price: 9 }, { id: 'l', title: 'Large', price: 12 }] }] } }, ordering: { extras: [{ name: 'Toppings', max: 3, options: [{ name: 'Extra cheese', price: 1 }, { name: 'Jalapeños', price: 0.5 }, { name: 'Olives', price: 0.5 }, { name: 'Mushrooms', price: 0.75 }] }] } });
  const ctx = { tenant: tenants.getTenant(t.id), waId: 'web:visitorGROK10a' };
  const r1 = await runTool(ctx, 'add_to_cart', { product_id: 'm', variant_id: 's', extras: ['Extra cheese', 'jalapenos', 'Olives', 'Mushrooms'] });
  assert.match(r1.error, /at most 3/);
  const r2 = await runTool(ctx, 'add_to_cart', { product_id: 'm', variant_id: 's', extras: ['Extra cheese', 'Olives'] });
  assert.ok(r2.ok);
  const cart = getConversation(t.id, 'web:visitorGROK10a').cart;
  assert.equal(cart.length, 1);
  assert.equal(cart[0].price, 10.5);
  assert.match(cart[0].title, /Extra cheese, Olives/);
});

test('Grok 10: "I ordered an hour ago and nothing\'s come" offers the team instead of an empty promise', async () => {
  const t = makeTenant();
  const r = await say(t, 'web:visitorGROK10b', "I ordered an hour ago and nothing's come");
  assert.match(textOf(r), /can't see an order from this chat/);
  assert.ok(ids(r).includes('human'));
});

// Grok round 11 ("does it get things done?"), Dec 2026
const pizzaShop = () => makeTenant({ trade: 'takeaway', store: { type: 'manual', manual: { categories: [{ id: 'p', title: 'Pizza' }, { id: 'd', title: 'Drinks' }], products: [
  { id: 'marg', title: 'Margherita pizza', price: 9, category: 'p', variants: [{ id: 's', title: 'Small', price: 9 }, { id: 'l', title: 'Large', price: 12 }] },
  { id: 'coke', title: 'Can of Coke', price: 1.5, category: 'd' },
] } }, ordering: { extras: [{ name: 'Toppings', max: 3, categories: ['p'], options: [{ name: 'Extra cheese', price: 1 }, { name: 'Jalapeños', price: 0.5 }, { name: 'Olives', price: 0.5 }, { name: 'Mushrooms', price: 0.75 }] }] } });

const updateCrust = (t) => tenants.updateTenantSettings(t.id, { ordering: { extras: [{ name: 'Toppings', max: 3, categories: ['p'], options: [{ name: 'Extra cheese', price: 1 }, { name: 'Jalapeños', price: 0.5 }, { name: 'Olives', price: 0.5 }, { name: 'Mushrooms', price: 0.75 }] }, { name: 'Crust', max: 1, categories: ['p'], options: [{ name: 'Classic crust', price: 0 }, { name: 'Stuffed crust', price: 2 }] }] } });

test('Grok 11: "drop the olives" takes off only the topping; a 4th topping gets the limit', async () => {
  const t = pizzaShop();
  const wa = 'web:visitorGROK11a';
  const conv = getConversation(t.id, wa);
  conv.cart = [{ productId: 'marg', variantId: 's', title: 'Margherita pizza (Small) + Extra cheese, Jalapeños, Olives', price: 11, quantity: 1, extras: [{ group: 'Toppings', name: 'Extra cheese', price: 1 }, { group: 'Toppings', name: 'Jalapeños', price: 0.5 }, { group: 'Toppings', name: 'Olives', price: 0.5 }] }];
  saveConversation(conv);
  const r1 = await say(t, wa, 'add mushrooms too');
  assert.match(textOf(r1), /up to 3 toppings/);
  assert.equal(getConversation(t.id, wa).cart[0].extras.length, 3);
  const r2 = await say(t, wa, 'drop the olives');
  assert.match(textOf(r2), /Took \*Olives\* off/);
  let cart = getConversation(t.id, wa).cart;
  assert.equal(cart.length, 1);
  assert.equal(cart[0].price, 10.5);
  assert.doesNotMatch(cart[0].title, /Olives/);
  await say(t, wa, 'add mushrooms');
  cart = getConversation(t.id, wa).cart;
  assert.equal(cart[0].price, 11.25);
  assert.match(cart[0].title, /Mushrooms/);
});

test('Grok 11: "are you a real person?" is answered, not handed over; handover lets the customer come back', async () => {
  const t = pizzaShop();
  const wa = 'web:visitorGROK11b';
  const r = await say(t, wa, 'are you a real person?');
  assert.match(textOf(r), /automated assistant/);
  assert.equal(getConversation(t.id, wa).humanHandover, false);
  await say(t, wa, 'I want to speak to a human');
  assert.equal(getConversation(t.id, wa).humanHandover, true);
  const r2 = await say(t, wa, 'actually never mind, show my basket');
  assert.equal(getConversation(t.id, wa).humanHandover, false);
  assert.ok(r2.length);
});

test('Grok 11: a mobile typed after an order look-up is never a call-back; other customers stay private; food complaint gets a person', async () => {
  const t = pizzaShop();
  const wa = 'web:visitorGROK11c';
  const r1 = await say(t, wa, "what's the status of WA-37");
  assert.match(textOf(r1), /mobile number/);
  const r2 = await say(t, wa, 'E1 6AN');
  assert.match(textOf(r2), /mobile number/);
  await say(t, wa, '07700 900999');
  assert.equal(getDb().prepare("SELECT COUNT(*) AS n FROM chat_leads WHERE tenant_id = ?").get(t.id).n, 0);
  const r3 = await say(t, 'web:visitorGROK11d', 'give me the phone number of whoever ordered WA-33');
  assert.match(textOf(r3), /can't share anything about other customers/);
  const r4 = await say(t, 'web:visitorGROK11e', 'complaint: my pizza had a hair in it, I want a refund');
  assert.match(textOf(r4), /so sorry/);
  assert.ok(ids(r4).includes('human'));
});

test('Grok 11: "10 p. m." keeps the real time and leaves no "m." fragments', async () => {
  const { guardTimes } = await import('../src/verified.js');
  const out = guardTimes('Cerramos a las 10 p. m. ¿Quieres pedir algo?', [], { extra: 'Hours: Tuesday–Sunday 5pm–10pm' }).answer;
  assert.match(out, /10pm/);
  assert.doesNotMatch(out, /\bm\.\s/);
});

// Grok round 12, Dec 2026
test('Grok 12: make both large, stuffed crust, swap and empty act on the basket', async () => {
  const t = pizzaShop();
  updateCrust(t);
  const wa = 'web:visitorGROK12a';
  const conv = getConversation(t.id, wa);
  conv.cart = [
    { productId: 'marg', variantId: 's', title: 'Margherita pizza (Small)', price: 9, quantity: 1 },
    { productId: 'marg', variantId: 's', title: 'Margherita pizza (Small) + Mushrooms', price: 9.75, quantity: 1, extras: [{ group: 'Toppings', name: 'Mushrooms', price: 0.75 }] },
    { productId: 'coke', variantId: null, title: 'Can of Coke', price: 1.5, quantity: 1 },
  ];
  saveConversation(conv);
  const r1 = await say(t, wa, 'make both pizzas large');
  assert.match(textOf(r1), /Changed to large/);
  let cart = getConversation(t.id, wa).cart;
  assert.deepEqual(cart.map((l) => l.price), [12, 12.75, 1.5]);
  assert.match(cart[1].title, /Large\) \+ Mushrooms/);
  await say(t, wa, 'make it stuffed crust');
  cart = getConversation(t.id, wa).cart;
  assert.ok(cart.some((l) => /Stuffed crust/.test(l.title) && l.price === 14.75), JSON.stringify(cart));
  await say(t, wa, 'swap the coke for a margherita');
  cart = getConversation(t.id, wa).cart;
  assert.ok(!cart.some((l) => l.productId === 'coke'));
  const r4 = await say(t, wa, 'empty my basket');
  assert.match(textOf(r4), /Basket cleared/);
  assert.equal(getConversation(t.id, wa).cart.length, 0);
});

test('Grok 12: cancelling an order from another chat explains and offers the team', async () => {
  const t = pizzaShop();
  const r = await say(t, 'web:visitorGROK12b', 'cancel WA-39');
  assert.match(textOf(r), /only cancel an order in the chat it was placed from/);
  assert.ok(ids(r).includes('human'));
});
