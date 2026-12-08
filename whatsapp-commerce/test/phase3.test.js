import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeTenant, say, ids, tenants } from './helpers.js';
import { getDb } from '../src/db.js';
import { getStore } from '../src/stores/index.js';
import { parsePairings, pairedAddOn } from '../src/closer.js';
import { runTool } from '../src/ai/storeTools.js';
import { logAction } from '../src/ai/actions.js';
import { valueReport, reportText } from '../src/insights.js';

// Phase 3 – learns and follows up: the owner's own pairings, "tell me when it's back" from the AI, the weekly report

const withCap = (extra = {}) => makeTenant({
  store: { type: 'manual', manual: { categories: [{ id: 'tees', title: 'T-shirts' }, { id: 'mugs', title: 'Mugs' }], products: [
    { id: 'tee', title: 'Classic Tee', price: 15, category: 'tees', variants: [{ id: 'tee-s', title: 'Small', price: 15 }, { id: 'tee-l', title: 'Large', price: 16 }] },
    { id: 'mug', title: 'White Mug', price: 8.5, category: 'mugs' },
    { id: 'cap', title: 'Baseball Cap', price: 10, category: 'tees' },
    { id: 'hoodie', title: 'Zip Hoodie', price: 30, category: 'tees', stock: 0 },
  ] } },
  ...extra,
});

test('pairings are written in plain words, one per line', () => {
  assert.deepEqual(parsePairings('Margherita pizza → Garlic bread, Coke\nClassic Tee -> Baseball Cap and White Mug\n\nnonsense line\nLatte: Croissant'), [
    { when: 'margherita pizza', add: ['garlic bread', 'coke'] },
    { when: 'classic tee', add: ['baseball cap', 'white mug'] },
    { when: 'latte', add: ['croissant'] },
  ]);
  assert.deepEqual(parsePairings(''), []);
});

test("the owner's pairing is offered before what past orders suggest, and never something already in the basket", async () => {
  const t = withCap({ ordering: { pairings: 'Classic Tee → Baseball Cap' } });
  const add = (items) => getDb().prepare("INSERT INTO orders (tenant_id, wa_id, status, payment_status, payment_method, fulfilment, items, subtotal, currency) VALUES (?, 'x', 'completed', 'paid', 'cod', 'pickup', ?, 10, 'GBP')").run(t.id, JSON.stringify(items.map((productId) => ({ productId, quantity: 1 }))));
  add(['tee', 'mug']); add(['tee', 'mug']); // history alone would suggest the mug
  const r = await say(t, '447700904001', { action: 'v:tee|tee-l' }).then(() => say(t, '447700904001', { action: 'q:1' }));
  assert.match(r[0].text, /Customers often add \*Baseball Cap\* \(£10\.00\)/);
  assert.deepEqual(ids(r), ['checkout', 'p:cap', 'cart']);
  const store = getStore(tenants.getTenant(t.id));
  assert.equal(await pairedAddOn(tenants.getTenant(t.id).settings, store, [{ productId: 'tee', title: 'Classic Tee (Large)' }, { productId: 'cap', title: 'Baseball Cap' }]), null, 'already in the basket');
  // switched off: no add-on at all
  tenants.updateTenantSettings(t.id, { ordering: { addOns: false } });
  const r2 = await say(t, '447700904002', { action: 'v:tee|tee-s' }).then(() => say(t, '447700904002', { action: 'q:1' }));
  assert.doesNotMatch(r2[0].text, /Customers often add/);
});

test('out-of-stock pairings are skipped; the AI sees the pairing after add_to_cart', async () => {
  const t = withCap({ ordering: { pairings: 'White Mug → Zip Hoodie, Baseball Cap' } });
  const tenant = tenants.getTenant(t.id);
  assert.equal((await pairedAddOn(tenant.settings, getStore(tenant), [{ productId: 'mug', title: 'White Mug' }]))?.id, 'cap');
  const r = await runTool({ tenant, waId: '447700904010' }, 'add_to_cart', { product_id: 'mug', quantity: 1 });
  assert.equal(r.ok, true);
  assert.equal(r.goes_well_with.title, 'Baseball Cap');
  assert.match(r.goes_well_with.note, /never add it unless they say yes/);
  const plain = await runTool({ tenant: tenants.getTenant(makeTenant().id), waId: '447700904011' }, 'add_to_cart', { product_id: 'mug' });
  assert.equal(plain.goes_well_with, undefined, 'no pairings set: nothing suggested');
});

test('notify_when_back: WhatsApp needs nothing more, website chat needs an email, in-stock items are not saved', async () => {
  const t = withCap();
  const tenant = tenants.getTenant(t.id);
  const alerts = () => getDb().prepare('SELECT wa_id, product_id, email FROM stock_alerts WHERE tenant_id = ? ORDER BY id').all(t.id);
  assert.equal((await runTool({ tenant, waId: '447700904020' }, 'notify_when_back', { product_id: 'mug' })).in_stock, true);
  const wa = await runTool({ tenant, waId: '447700904020' }, 'notify_when_back', { product_id: 'hoodie' });
  assert.equal(wa.ok, true);
  assert.match(wa.will_tell_by, /WhatsApp/);
  await runTool({ tenant, waId: '447700904020' }, 'notify_when_back', { product_id: 'hoodie' }); // asked twice: one alert
  const web = await runTool({ tenant, waId: 'web:alertchat01' }, 'notify_when_back', { product_id: 'hoodie' });
  assert.match(web.error, /email/);
  const web2 = await runTool({ tenant, waId: 'web:alertchat01' }, 'notify_when_back', { product_id: 'hoodie', email: 'Sam@Example.com' });
  assert.match(web2.will_tell_by, /sam@example\.com/);
  assert.deepEqual(alerts().map((a) => [a.wa_id, a.product_id, a.email]), [['447700904020', 'hoodie', null], ['web:alertchat01', 'hoodie', 'sam@example.com']]);
});

test('the weekly report counts what the AI did, the top unanswered questions and who is waiting for restocks', async () => {
  const t = withCap();
  const ctx = (waId) => ({ tenant: tenants.getTenant(t.id), conv: { waId } });
  const d = getDb();
  d.prepare("INSERT INTO messages (tenant_id, wa_id, direction, type, body) VALUES (?, '447700904030', 'in', 'text', '{}')").run(t.id);
  logAction(ctx('447700904030'), 'checkout', 'done', 'Order WA-1');
  logAction(ctx('447700904030'), 'book', 'done');
  logAction(ctx('447700904031'), 'book', 'done');
  logAction(ctx('447700904031'), 'enquiry', 'declined');
  for (const q of ['Do you do gift wrap?', 'do you do gift wrap?', 'Are you open on Boxing Day?']) d.prepare('INSERT INTO unanswered (tenant_id, wa_id, question) VALUES (?, ?, ?)').run(t.id, 'x', q);
  d.prepare("INSERT INTO stock_alerts (tenant_id, wa_id, product_id, title) VALUES (?, 'a', 'hoodie', 'Zip Hoodie'), (?, 'b', 'hoodie', 'Zip Hoodie')").run(t.id, t.id);
  const r = valueReport(t.id, 'week');
  assert.deepEqual(r.aiActions, { done: 3, declined: 1, failed: 0, byKind: { checkout: 1, book: 2 } });
  assert.deepEqual(r.topUnanswered[0], { question: 'do you do gift wrap?', times: 2 });
  assert.deepEqual(r.restock, [{ title: 'Zip Hoodie', waiting: 2 }]);
  const text = reportText(r, 'Test Shop');
  assert.match(text, /3 things done for customers by the AI, each confirmed by the customer first \(2 bookings, 1 order\); once the customer changed their mind/);
  assert.match(text, /Customers waiting for restocks: Zip Hoodie \(2\)/);
  assert.match(text, /"do you do gift wrap\?" \(asked 2 times\)/);
});

test('in actions mode "let me know when it is back + email" goes to the AI, not to a call-back lead', async () => {
  const { RESTOCK_ASK } = await import('../src/bot/engine.js');
  assert.ok(RESTOCK_ASK.test('can you let me know when it is back? my email is sam@example.com'));
  assert.ok(!RESTOCK_ASK.test('my email is sam@example.com, please send the quote'));
  assert.ok(!RESTOCK_ASK.test("I'll be back tomorrow"));
});

test("actions mode: the assistant-mode line \"you can't add items to the basket\" is gone (it made the agent refuse)", async () => {
  const { buildAgentPrompt, buildPrompt } = await import('../src/dify/provision.js');
  const t = tenants.getTenant(makeTenant().id);
  assert.match(buildPrompt(t), /can't add items to the basket yourself/);
  const agent = buildAgentPrompt(t);
  assert.doesNotMatch(agent, /can't add items to the basket|tap the product in the list below/);
  assert.match(agent, /add_to_cart: needs product_id/);
});

test('improvement round 1: set_quantity, compare by name, no English upsell in other languages or after diet questions', async () => {
  const t = withCap();
  const tenant = tenants.getTenant(t.id);
  const w = '447700904050';
  await runTool({ tenant, waId: w }, 'add_to_cart', { product_id: 'mug', quantity: 1 });
  let r = await runTool({ tenant, waId: w }, 'set_quantity', { line: 1, quantity: 2 });
  assert.match(r.cart, /White Mug.*2|2.*White Mug/);
  assert.match((await runTool({ tenant, waId: w }, 'set_quantity', { line: 3, quantity: 1 })).error, /no line 3/);
  r = await runTool({ tenant, waId: w }, 'set_quantity', { line: 1, quantity: 0 });
  assert.equal(r.subtotal, '£0.00');
  const cmp = await runTool({ tenant, waId: w }, 'compare_products', { product_ids: ['White Mug', 'Baseball Cap'] });
  assert.deepEqual(cmp.compare.map((p) => p.title), ['White Mug', 'Baseball Cap']);
  const { looksEnglish, promoMoment } = await import('../src/promote.js');
  assert.equal(looksEnglish('¿Y sin gluten?'), false);
  assert.equal(looksEnglish('do you have vegetarian pizzas?'), true);
  const S = { promote: { enabled: true } };
  const conv = { data: { promo: { turns: 5, n: 0, at: -99, ids: [] } }, cart: [] };
  assert.equal(promoMoment(structuredClone(conv), S, { text: 'what time do you close?' }), true);
  assert.equal(promoMoment(structuredClone(conv), S, { text: 'is it gluten free?' }), false);
  assert.equal(promoMoment(structuredClone(conv), S, { text: '¿A qué hora cerráis?' }), false);
});

test('the safe line goes before a closing question, not after it', async () => {
  const { checkClaims, SAFE_LINE } = await import('../src/ai/claims.js');
  const r = await checkClaims('We offer free returns.\n\nWould you like to order?', 'Returns accepted within 14 days if unused.', { ask: async () => '{"results":["contradicted"]}' });
  assert.equal(r.answer, `${SAFE_LINE}\n\nWould you like to order?`);
});

test('a claimed basket change that did not happen is replaced by the real basket (actions mode too)', async () => {
  const { FAKE_CART_CHANGE } = await import('../src/bot/engine.js');
  for (const s of ["I'll set the Margherita back to 1 small pizza, so your total is £9.00.", "I'll update that for you. Your cart will have 2 small Margherita pizzas", "I've removed the mug."]) assert.ok(FAKE_CART_CHANGE.test(s), s);
  for (const s of ['Would you like me to add a mug?', 'We have a White Mug for £8.50.']) assert.ok(!FAKE_CART_CHANGE.test(s), s);
});
