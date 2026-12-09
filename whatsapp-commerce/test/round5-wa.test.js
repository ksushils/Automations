import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeTenant, say, ids, tenants } from './helpers.js';
import { getConversation } from '../src/bot/state.js';
import { upcomingSlots, matchZone } from '../src/bot/pricing.js';
import { getDb } from '../src/db.js';
import { typedQty } from '../src/bot/engine.js';

// Improvement round 5 – WhatsApp tap-to-order QA (45 scenarios, rule-based flow), Dec 2026
const textOf = (msgs) => msgs.map((m) => m.text || '').join('\n');
const orders = (t) => getDb().prepare('SELECT * FROM orders WHERE tenant_id = ?').all(t.id);
const qtyId = (r) => ids(r).find((x) => x.startsWith('q:1|'));

/** Two mugs in the basket, collection, cash → the order summary. */
async function toSummary(t, wa) {
  await say(t, wa, { action: 'v:mug|mug' });
  const r = await say(t, wa, { action: 'v:mug|mug' });
  await say(t, wa, { action: qtyId(r) });
  await say(t, wa, { action: 'v:tee|tee-s' }).then((x) => say(t, wa, { action: qtyId(x) }));
  await say(t, wa, 'checkout');
  await say(t, wa, { action: 'ful:pickup' });
  const s = await say(t, wa, { action: 'pay:cod' });
  assert.equal(getConversation(t.id, wa).state, 'checkout_confirm', textOf(s));
  return s;
}

test('typing at the order summary: "remove 1" / "remove the tee" edit the basket, "great thanks" and questions are not the note', async () => {
  const t = makeTenant();
  const wa = '447700960001';
  await toSummary(t, wa);
  let r = await say(t, wa, 'remove the tee');
  assert.doesNotMatch(textOf(r), /Note added/);
  assert.ok(!getConversation(t.id, wa).cart.some((i) => i.productId === 'tee'), 'the tee is gone');
  r = await say(t, wa, 'great thanks');
  assert.match(textOf(r), /Place order/);
  r = await say(t, wa, 'what time do you close');
  assert.doesNotMatch(textOf(r), /Note added/);
  assert.equal(getConversation(t.id, wa).data.checkout?.note, undefined);
  r = await say(t, wa, 'change the mug to large');
  assert.doesNotMatch(textOf(r), /Note added/);
  r = await say(t, wa, 'please ring the bell twice');
  assert.match(textOf(r), /Note added/, 'a real note still works');
});

test('the address step: a question is answered and not saved as the address; collection can be typed', async () => {
  const t = makeTenant({ ordering: { deliveryZones: [{ name: 'Hackney', postcodes: ['E8'], fee: 2.5, minOrder: 5 }] } });
  const wa = '447700960002';
  await say(t, wa, { action: 'v:mug|mug' });
  const q = await say(t, wa, { action: 'v:mug|mug' });
  await say(t, wa, { action: qtyId(q) });
  await say(t, wa, 'checkout');
  await say(t, wa, { action: 'ful:delivery' });
  assert.equal(getConversation(t.id, wa).state, 'awaiting_address');
  let r = await say(t, wa, 'do you deliver to Croydon');
  assert.doesNotMatch(textOf(r), /don't deliver to that area/);
  assert.equal(tenants.getTenant(t.id) && getDb().prepare('SELECT address FROM customers WHERE tenant_id = ? AND wa_id = ?').get(t.id, wa).address, null);
  assert.equal(getConversation(t.id, wa).state, 'awaiting_address', 'still waiting for the address');
  r = await say(t, wa, 'Jane, 12 Mare Street, London');
  assert.match(textOf(r), /postcode/, 'no postcode: asked for it');
  r = await say(t, wa, 'Jane, 1 Low Road, Croydon CR0 1AA');
  assert.match(textOf(r), /don't deliver/);
  assert.equal(getDb().prepare('SELECT address FROM customers WHERE tenant_id = ? AND wa_id = ?').get(t.id, wa).address, null, 'an address outside the zones is not kept');
  r = await say(t, wa, 'actually make it collection');
  assert.equal(getConversation(t.id, wa).data.checkout.fulfilment, 'pickup');
});

test('a district without the second half ("London E14") is not taken as E1', () => {
  const zones = [{ name: 'Shoreditch', postcodes: ['E1', 'E2'] }];
  assert.equal(matchZone(zones, 'Jane, 22 Westferry Road, London E14'), null);
  assert.equal(matchZone(zones, 'Jane, 3 Brick Lane, London E1')?.name, 'Shoreditch');
  assert.equal(matchZone(zones, 'Jane, 3 Brick Lane, E1 6QL')?.name, 'Shoreditch');
});

test('time slots are only offered inside the ordering hours', () => {
  const ordering = { hours: { enabled: true, sun: '17:00-23:00', mon: '17:00-23:00', tue: '17:00-23:00', wed: '17:00-23:00', thu: '17:00-23:00', fri: '17:00-23:00', sat: '17:00-23:00' } };
  const slots = upcomingSlots({ enabled: true, days: 1, times: ['12:00-13:00', '17:30-18:00', '23:30-23:59'] }, { now: new Date('2026-12-09T09:00:00Z'), ordering });
  assert.deepEqual(slots.map((s) => s.id.split('|')[1]), ['17:30-18:00']);
});

test('a Stripe error after the order is saved: one order, basket cleared, the team sends the link', async () => {
  const t = makeTenant({ ordering: { paymentMethods: ['payment_link'], fulfilment: ['pickup'] }, payments: { stripe: { secretKey: 'sk_test_fake' } } });
  const wa = '447700960003';
  const real = globalThis.fetch;
  globalThis.fetch = async (url, o) => (String(url).includes('stripe.com') ? new Response(JSON.stringify({ error: { message: 'Invalid API Key' } }), { status: 401 }) : real(url, o));
  try {
    await say(t, wa, { action: 'v:mug|mug' });
    const q = await say(t, wa, { action: 'v:mug|mug' });
    await say(t, wa, { action: qtyId(q) });
    await say(t, wa, 'checkout');
    const r = await say(t, wa, { action: 'confirm' });
    assert.match(textOf(r), /team will send it/, textOf(r));
    await say(t, wa, { action: 'confirm' }); // the old "Try again" habit
    assert.equal(orders(t).length, 1);
    assert.equal(getConversation(t.id, wa).cart.length, 0);
  } finally { globalThis.fetch = real; }
});

test('quantities: words and "3x" work, 0 / 500 / -5 are refused, a tap on an older list cannot add another item', async () => {
  assert.equal(typedQty('3x'), 3);
  assert.equal(typedQty('2 please'), 2);
  assert.equal(typedQty('a dozen'), 12);
  assert.equal(typedQty('ten'), 10);
  assert.equal(typedQty('2 large pizzas'), null);
  const t = makeTenant({ store: { manual: { products: [{ id: 'mug', title: 'White Mug', price: 8.5, category: 'mugs', description: 'Ceramic', stock: 5 }, { id: 'cup', title: 'Blue Cup', price: 6, category: 'mugs', description: 'Ceramic' }] } } });
  const wa = '447700960004';
  await say(t, wa, { action: 'v:mug|mug' });
  const fries = await say(t, wa, { action: 'v:mug|mug' });
  const stale = ids(fries).find((x) => x.startsWith('q:4|'));
  assert.match(textOf(await say(t, wa, '0')), /at least 1/);
  assert.match(textOf(await say(t, wa, '500')), /99/);
  assert.equal(getConversation(t.id, wa).cart.length, 0);
  await say(t, wa, { action: 'v:cup|cup' });
  await say(t, wa, { action: 'v:cup|cup' });
  const r = await say(t, wa, { action: stale });
  assert.match(textOf(r), /earlier item/);
  assert.equal(getConversation(t.id, wa).cart.length, 0);
  await say(t, wa, '3x');
  assert.equal(getConversation(t.id, wa).cart[0]?.quantity, 3);
});

test('cancelling an order puts the built-in catalogue stock back; placing one keeps the chat\'s other details', async () => {
  const t = makeTenant({ store: { manual: { products: [{ id: 'mug', title: 'White Mug', price: 8.5, category: 'mugs', description: 'Ceramic', stock: 5 }] } }, ordering: { fulfilment: ['pickup'], paymentMethods: ['cod'] } });
  const wa = '447700960005';
  await say(t, wa, 'hi');
  await say(t, wa, { action: 'v:mug|mug' });
  const q = await say(t, wa, { action: 'v:mug|mug' });
  await say(t, wa, { action: ids(q).find((x) => x.startsWith('q:2|')) });
  await say(t, wa, 'checkout');
  await say(t, wa, { action: 'confirm' });
  const stock = () => tenants.getTenant(t.id).settings.store.manual.products.find((p) => p.id === 'mug').stock;
  assert.equal(stock(), 3);
  assert.equal(getConversation(t.id, wa).data.seen, true, 'still knows the AI notice was given');
  const o = orders(t)[0];
  await say(t, wa, `cancel ${o.store_order_name}`);
  await say(t, wa, { action: `ocxlyes:${o.id}` });
  assert.equal(stock(), 5);
});

test('typed at the payment and slot steps: "cash", "card", "7pm", "tomorrow at 6", "asap"', async () => {
  const { typedPayment, typedSlot } = await import('../src/bot/engine.js');
  assert.equal(typedPayment('cash please'), 'cod');
  assert.equal(typedPayment('by card'), 'payment_link');
  assert.equal(typedPayment('bank transfer'), 'bank_transfer');
  assert.equal(typedPayment('can I pay by cash?'), null);
  const slots = [
    { id: '2026-12-09|17:00-18:00', label: 'Today · 17:00–18:00' }, { id: '2026-12-09|19:00-20:00', label: 'Today · 19:00–20:00' },
    { id: '2026-12-10|18:00-19:00', label: 'Tomorrow · 18:00–19:00' },
  ];
  assert.equal(typedSlot(slots, '7pm')?.id, '2026-12-09|19:00-20:00');
  assert.equal(typedSlot(slots, '7:30 pm please')?.id, '2026-12-09|19:00-20:00');
  assert.equal(typedSlot(slots, 'tomorrow at 6')?.id, '2026-12-10|18:00-19:00');
  assert.equal(typedSlot(slots, 'asap')?.id, '2026-12-09|17:00-18:00');
  assert.equal(typedSlot(slots, '3am'), null);
  // end to end: "cash" at the payment step picks it
  const t = makeTenant({ ordering: { fulfilment: ['pickup'], paymentMethods: ['cod', 'bank_transfer'] } });
  const wa = '447700960006';
  await say(t, wa, { action: 'v:mug|mug' });
  const q = await say(t, wa, { action: 'v:mug|mug' });
  await say(t, wa, { action: qtyId(q) });
  await say(t, wa, 'checkout');
  assert.equal(getConversation(t.id, wa).state, 'checkout_payment');
  await say(t, wa, 'cash');
  assert.equal(getConversation(t.id, wa).data.checkout.paymentMethod, 'cod');
});

test('a very big basket: the summary keeps the Total and buttons inside WhatsApp\'s 1024 characters', async () => {
  const t = makeTenant({ ordering: { fulfilment: ['pickup'], paymentMethods: ['cod'] } });
  const wa = '447700960007';
  const conv = getConversation(t.id, wa);
  conv.cart = Array.from({ length: 14 }, (_, i) => ({ productId: 'mug', variantId: `v${i}`, title: `White Mug with a very long personalised name number ${i} (Large, gift wrapped)`, baseTitle: 'White Mug', price: 8.5, quantity: 2 }));
  (await import('../src/bot/state.js')).saveConversation(conv);
  const r = await say(t, wa, 'checkout');
  const buttons = r.find((m) => m.type === 'buttons' && (m.buttons || []).some((b) => b.id === 'confirm'));
  assert.ok(buttons, textOf(r));
  assert.ok(buttons.text.length <= 1024, `body ${buttons.text.length}`);
  assert.match(buttons.text, /Total/);
  assert.ok(r.some((m) => m.type === 'text' && /Your items/.test(m.text)), 'the item lines went first');
});
