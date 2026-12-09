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
