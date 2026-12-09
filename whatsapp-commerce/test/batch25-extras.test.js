// Batch 25: gift vouchers, friend referrals, dietary/allergen filters, seasonal pre-orders, monthly report,
// trade pages, and the answer guards trusting what the owner wrote in Settings.
import { test } from 'node:test';
import assert from 'node:assert/strict';
const { makeTenant, say, ids, tenants } = await import('./helpers.js');
const { getDb } = await import('../src/db.js');
const { createVoucher, voucherPaid, referralCode, checkReferral, rewardReferrer, voucherAmounts } = await import('../src/rewards.js');
const { validatePromo } = await import('../src/bot/pricing.js');
const { updateOrder } = await import('../src/bot/orders.js');
const { dietAsked, suitable, dietLine } = await import('../src/diet.js');
const { preorderActive, preorderSlots } = await import('../src/bot/ordering.js');
const { monthlyReport } = await import('../src/wins.js');
const { VERTICALS } = await import('../src/site.js');

test('gift vouchers: paid → code sent; used once, by anyone', async () => {
  const t = makeTenant({ vouchers: { enabled: true, amounts: [10, 25] }, payments: { stripe: { secretKey: 'sk_test_x' } } });
  const tt = tenants.getTenant(t.id);
  assert.deepEqual(voucherAmounts(tt.settings), [10, 25]);
  const v = createVoucher(t.id, '447700905001', 25);
  assert.equal(validatePromo(tt, v.code, { sub: 40, waId: 'x' }).ok, false, 'unpaid: not valid yet');
  const sent = [];
  assert.equal(await voucherPaid(tt, { metadata: { voucher_id: String(v.id) } }, async (to, m) => sent.push({ to, m })), true);
  const ok = validatePromo(tt, v.code, { sub: 40, waId: '447700905099' });
  assert.equal(ok.ok, true);
  assert.equal(ok.discount, 25);
  assert.equal(validatePromo(tt, v.code, { sub: 18, waId: '447700905099' }).discount, 18, 'up to the order value');
  // (an amount voucher is used up when orders have taken its whole value off – Dec 2026: the rest stays for next time)
  getDb().prepare("INSERT INTO orders (tenant_id, wa_id, status, payment_status, payment_method, fulfilment, items, subtotal, currency, promo_code, discount) VALUES (?, 'y', 'new', 'unpaid', 'cod', 'pickup', '[]', 0, 'GBP', ?, 25)").run(t.id, v.code);
  assert.match(validatePromo(tt, v.code, { sub: 40, waId: 'z' }).reason, /already been used/);
  const r = await say(t, '447700905002', 'gift voucher');
  assert.deepEqual(ids(r), ['gv:amt:10', 'gv:amt:25']);
});

test('friend codes: a new customer gets £5 off; the friend gets a thank-you code when the order is paid', async () => {
  const t = makeTenant({ referral: { enabled: true, value: 5 } });
  const tt = tenants.getTenant(t.id);
  const sam = '447700905010', ali = '447700905011';
  const c = referralCode(t.id, sam);
  assert.equal(referralCode(t.id, sam), c, 'the same code each time');
  assert.match(checkReferral(tt, c, sam).reason, /your own code/);
  assert.equal(checkReferral(tt, c, ali).ok, true);
  assert.equal(validatePromo(tt, c.toLowerCase(), { sub: 20, waId: ali }).discount, 5);
  const id = Number(getDb().prepare("INSERT INTO orders (tenant_id, wa_id, status, payment_status, payment_method, fulfilment, items, subtotal, currency, promo_code) VALUES (?, ?, 'new', 'unpaid', 'cod', 'pickup', '[]', 15, 'GBP', ?)").run(t.id, ali, c).lastInsertRowid);
  assert.match(checkReferral(tt, c, ali).reason, /first order/, 'only on a first order');
  updateOrder(t.id, id, { payment_status: 'paid' });
  await new Promise((r) => setTimeout(r, 30));
  const reward = getDb().prepare('SELECT * FROM loyalty_rewards WHERE tenant_id = ? AND wa_id = ?').get(t.id, sam);
  assert.equal(reward.value, 5);
  assert.equal(await rewardReferrer(t.id, id), null, 'only once per order');
  const r = await say(t, sam, 'refer');
  assert.match(r.map((m) => m.text).join(' '), new RegExp(`Give £5\\.00, get £5\\.00.*${c}`, 's'));
});

test('dietary and allergen filters: only what the owner marked', async () => {
  assert.equal(dietAsked('any vegan options?'), 'vegan');
  assert.equal(dietAsked('Do you have gluten free bread'), 'gluten-free');
  assert.equal(dietAsked('what time do you close'), null);
  const products = [{ id: 'a', title: 'Veg curry', dietary: ['vegan'], allergens: ['mustard'] }, { id: 'b', title: 'Korma', dietary: [], allergens: ['milk', 'nuts'] }, { id: 'c', title: 'Mystery pie', dietary: [], allergens: null }];
  assert.deepEqual(suitable(products, 'vegan').map((p) => p.id), ['a']);
  assert.deepEqual(suitable(products, 'dairy-free').map((p) => p.id), ['a'], 'no allergen list = never "free from"');
  assert.equal(dietLine(products[1]), '⚠️ Contains: milk, nuts');
  const t = makeTenant({ store: { manual: { products: [{ id: 'tee', title: 'Classic Tee', price: 15, category: 'tees' }, { id: 'mug', title: 'White Mug', price: 8.5, category: 'mugs', dietary: ['vegan'], allergens: [] }] } } });
  const r = await say(t, '447700905020', 'any vegan options?');
  assert.match(r[0].text || r[0].body || '', /Marked vegan by us/);
  assert.ok(ids(r).includes('p:mug'));
});

test('seasonal pre-orders: only their days, until each is full, closed after the last order day', () => {
  const O = { preorder: { enabled: true, name: 'Christmas', until: '2026-12-20', days: ['2026-12-23', '2026-12-24'], perDay: 2 } };
  const now = new Date('2026-12-01T12:00:00Z');
  assert.equal(preorderActive(O, { now }).name, 'Christmas');
  assert.equal(preorderActive(O, { now: new Date('2026-12-21T12:00:00Z') }), null, 'after the cut-off');
  const slots = preorderSlots(O, { now, countOn: (label) => (label.startsWith('Wed 23 Dec') ? 2 : 0) });
  assert.deepEqual(slots.map((s) => s.label), ['Thu 24 Dec · Christmas'], 'the 23rd is full');
});

test('monthly report and trade pages', async () => {
  const t = makeTenant();
  getDb().prepare("INSERT INTO orders (tenant_id, wa_id, status, payment_status, payment_method, fulfilment, items, subtotal, currency) VALUES (?, 'r1', 'completed', 'paid', 'cod', 'pickup', '[]', 30, 'GBP')").run(t.id);
  const r = await monthlyReport(tenants.getTenant(t.id));
  assert.equal(r.orders, 1);
  assert.equal(r.kept.sales, 30);
  assert.ok(Array.isArray(r.questions));
  assert.deepEqual(Object.keys(VERTICALS), ['cafes', 'florists', 'garages', 'cleaners', 'shops', 'clinics']);
});
