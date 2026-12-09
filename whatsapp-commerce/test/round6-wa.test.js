import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeTenant, say, ids } from './helpers.js';
import { getConversation, saveConversation } from '../src/bot/state.js';
import { getDb } from '../src/db.js';
import { OPT_OUT } from '../src/bot/engine.js';
import { bookableTimes } from '../src/bookings.js';
import { looksLikeOrder, parseOrderText } from '../src/bot/quickOrder.js';

// Improvement round 6 – WhatsApp QA round 2 (72 scenarios: codes, bookings, opt-outs, robustness), Dec 2026
const textOf = (msgs) => msgs.map((m) => m.text || '').join('\n');
const orders = (t) => getDb().prepare('SELECT * FROM orders WHERE tenant_id = ?').all(t.id);
const qtyId = (r) => ids(r).find((x) => x.startsWith('q:1|'));

async function toSummary(t, wa) {
  await say(t, wa, { action: 'v:mug|mug' });
  const r = await say(t, wa, { action: 'v:mug|mug' });
  await say(t, wa, { action: qtyId(r) });
  await say(t, wa, 'checkout');
  await say(t, wa, { action: 'ful:pickup' });
  const s = await say(t, wa, { action: 'pay:cod' });
  assert.equal(getConversation(t.id, wa).state, 'checkout_confirm', textOf(s));
  return s;
}

test('a one-use code taken by someone else after the summary: no order at the higher price without a word', async () => {
  const t = makeTenant({ ordering: { fulfilment: ['pickup'], paymentMethods: ['cod'], promoCodes: [{ code: 'ONCE', type: 'fixed', value: 1, maxUses: 1 }] } });
  const wa = '447700961001';
  await toSummary(t, wa);
  let r = await say(t, wa, 'ONCE');
  assert.match(textOf(r), /ONCE\* applied/);
  getDb().prepare("INSERT INTO orders (tenant_id, wa_id, items, promo_code) VALUES (?, 'other', '[]', 'ONCE')").run(t.id);
  r = await say(t, wa, { action: 'confirm' });
  assert.match(textOf(r), /ONCE\* can't be used any more/);
  assert.equal(orders(t).filter((o) => o.wa_id === wa).length, 0, 'nothing placed');
});

test('codes at the summary: an unknown bare code says "not valid"; dropping under a minimum spend says why', async () => {
  const t = makeTenant({ ordering: { fulfilment: ['pickup'], paymentMethods: ['cod'], promoCodes: [{ code: 'BIG5', type: 'fixed', value: 5, minSpend: 15 }] } });
  const wa = '447700961002';
  await toSummary(t, wa);
  const conv = getConversation(t.id, wa);
  conv.cart = [{ productId: 'mug', variantId: 'mug', title: 'White Mug', price: 8.5, quantity: 1 }, { productId: 'tee', variantId: 'tee-s', title: 'Tee', price: 10, quantity: 1 }];
  saveConversation(conv);
  let r = await say(t, wa, 'XMAS25');
  assert.match(textOf(r), /XMAS25” isn't a valid code/);
  r = await say(t, wa, 'BIG5');
  assert.match(textOf(r), /BIG5\* applied/);
  r = await say(t, wa, 'remove 2'); // £8.50 left: under the £15 minimum
  assert.match(textOf(r), /BIG5\* has been removed – .*minimum spend/);
});

test('notes at the summary: "no onions…" and "make sure…" are notes', async () => {
  const t = makeTenant({ ordering: { fulfilment: ['pickup'], paymentMethods: ['cod'] } });
  const wa = '447700961003';
  await toSummary(t, wa);
  let r = await say(t, wa, 'no sugar in the mug please');
  assert.match(textOf(r), /Note added/);
  r = await say(t, wa, 'make sure it is gift wrapped');
  assert.match(textOf(r), /Note added/);
});

test('bookings: no times on a closed weekday or past the booking window', () => {
  const t = makeTenant({ store: { type: 'none' }, bookings: { enabled: true, services: [{ name: 'Haircut', minutes: 30, price: 20 }], times: ['10:00', '14:00'], days: 7, leadHours: 0, perSlot: 1, closedDays: [0] } });
  const now = new Date('2026-12-09T08:00:00Z'); // Wednesday
  assert.deepEqual(bookableTimes(t, '2026-12-13', {}, now), [], 'Sunday is closed');
  assert.deepEqual(bookableTimes(t, '2026-12-01', {}, now), [], 'in the past');
  assert.deepEqual(bookableTimes(t, '2026-12-17', {}, now), [], 'past the 7-day window');
  assert.deepEqual(bookableTimes(t, '2026-12-10', {}, now), ['10:00', '14:00']);
});

test('a bookings-only business: price questions get the services, "my appointment" shows the booking', async () => {
  const t = makeTenant({ store: { type: 'none' }, bookings: { enabled: true, services: [{ name: 'Haircut', minutes: 30, price: 20 }], times: ['10:00', '14:00'], days: 7, leadHours: 0, perSlot: 1 } });
  const wa = '447700961004';
  let r = await say(t, wa, 'price list');
  assert.doesNotMatch(textOf(r), /couldn't find anything/);
  assert.match(textOf(r), /Haircut – £20\.00/);
  r = await say(t, wa, 'when is my appointment');
  assert.doesNotMatch(textOf(r), /couldn't find anything/);
});

test('opt-outs: everyday wordings are recognised, and STOP during a hand-over is still recorded', async () => {
  for (const s of ['stop', 'unsubscribe me', 'stop sending me messages', 'please stop', 'opt out', 'stop messaging me']) assert.ok(OPT_OUT.test(s), s);
  for (const s of ['stop by later', 'unsubscribed from what?', 'stopwatch']) assert.ok(!OPT_OUT.test(s), s);
  const t = makeTenant();
  const wa = '447700961005';
  await say(t, wa, 'hi');
  const conv = getConversation(t.id, wa);
  conv.humanHandover = true;
  conv.data.handoverAt = new Date().toISOString();
  conv.data.staffActiveAt = new Date().toISOString();
  saveConversation(conv);
  await say(t, wa, 'STOP');
  const row = getDb().prepare('SELECT status FROM consents WHERE tenant_id = ? AND wa_id = ? ORDER BY id DESC LIMIT 1').get(t.id, wa);
  assert.equal(row?.status, 'withdrawn');
});

test('quick orders: "2 fries", "fries x2, coke x1", "1 fries 1 coke 2 wings", "a coke and fries"', () => {
  assert.deepEqual(parseOrderText('1 fries 1 coke 2 wings').items.map((i) => [i.name, i.quantity]), [['fries', 1], ['coke', 1], ['wings', 2]]);
  assert.deepEqual(parseOrderText('fries x2, coke x1').items.map((i) => [i.name, i.quantity]), [['fries', 2], ['coke', 1]]);
  for (const s of ['2 fries', '2x garlic bread', 'a coke and fries', '2 large pepperoni 14 inch for collection at 7pm']) assert.ok(looksLikeOrder(s), s);
  for (const s of ['two please, collection, I am Ola', 'do you have 2 for 1 deals?', 'my order is late']) assert.ok(!looksLikeOrder(s), s);
});

test('emoji only and huge messages: no whole catalogue, no 4000-character quote', async () => {
  const t = makeTenant();
  const wa = '447700961006';
  await say(t, wa, 'hi');
  let r = await say(t, wa, '👍');
  assert.ok(!r.some((m) => m.type === 'list' && /found for/.test(m.text || '')), textOf(r));
  r = await say(t, wa, 'zzqx '.repeat(800));
  assert.ok(r.every((m) => String(m.text || '').length <= 1024), 'every reply fits');
});

test('order again keeps paid toppings and their price; a takeaway with no bookings says so to "book a table"', async () => {
  const t = makeTenant();
  const wa = '447700961007';
  await say(t, wa, 'hi');
  const items = [{ productId: 'mug', variantId: 'mug', title: 'White Mug + Gift box', price: 10.5, quantity: 1, extras: [{ group: 'Wrap', name: 'Gift box', price: 2 }] }];
  const id = Number(getDb().prepare("INSERT INTO orders (tenant_id, wa_id, items, status) VALUES (?, ?, ?, 'completed')").run(t.id, wa, JSON.stringify(items)).lastInsertRowid);
  await say(t, wa, { action: `reorder:${id}` });
  const line = getConversation(t.id, wa).cart[0];
  assert.equal(line.price, 10.5);
  assert.equal(line.extras?.[0]?.name, 'Gift box');
  const r = await say(t, '447700961008', 'can I book a table for 4 at 7pm tonight?');
  assert.match(textOf(r), /can't take bookings in this chat|can't make bookings/);
});
