// Batch 22: smarter and "wow" – live ordering status for the AI, "your usual", one-message ordering, teaching the
// assistant from the owner's phone, commission kept, ad results, order tracker, stamp card.
import { test } from 'node:test';
import assert from 'node:assert/strict';
const { makeTenant, say, ids, tenants } = await import('./helpers.js');
const { getDb } = await import('../src/db.js');
const { liveOrderingNote } = await import('../src/ai/direct.js');
const { looksLikeOrder, parseOrderText } = await import('../src/bot/quickOrder.js');
const { parseTeach, alertUnanswered } = await import('../src/teachBack.js');
const { recordUnanswered, getUnanswered } = await import('../src/insights.js');
const { listDocs } = await import('../src/knowledge.js');
const { commissionKept, adResults, keptLine } = await import('../src/wins.js');
const { trackerSteps, renderReceipt } = await import('../src/routes/public.js');
const { listOrders, updateOrder, getOrder } = await import('../src/bot/orders.js');
const { stampsFor, loyaltyCard } = await import('../src/loyalty.js');
const { validatePromo } = await import('../src/bot/pricing.js');

const addOrder = (t, wa, { items = [{ productId: 'mug', variantId: 'mug', title: 'White Mug', price: 8.5, quantity: 1 }], subtotal = 8.5, status = 'new', pay = 'unpaid', method = 'cod', created = null, ful = 'pickup' } = {}) => {
  const r = getDb().prepare(`INSERT INTO orders (tenant_id, wa_id, store_order_name, status, payment_status, payment_method, fulfilment, items, subtotal, currency, receipt_token${created ? ', created_at' : ''}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'GBP', ?${created ? ', ?' : ''})`)
    .run(t.id, wa, `WA-${Math.random().toString(36).slice(2, 7)}`, status, pay, method, ful, JSON.stringify(items), subtotal, Math.random().toString(36).slice(2, 14), ...(created ? [created] : []));
  return Number(r.lastInsertRowid);
};

test('the AI is told when orders are paused, busy or closed', () => {
  const S = (o) => ({ business: { timezone: 'Europe/London' }, ordering: o });
  assert.match(liveOrderingNote(S({ status: 'paused' })), /NOT taking orders/);
  assert.match(liveOrderingNote(S({ status: 'busy', busyMinutes: 50 })), /about 50 minutes/);
  assert.match(liveOrderingNote(S({ prepMinutes: 20 })), /usually ready in about 20 minutes/);
  assert.match(liveOrderingNote(S({ hours: { enabled: true, mon: '17:00-22:00' } }), { now: new Date('2026-11-30T12:00:00Z') }), /closed for orders right now.*today at 17:00/s);
  assert.equal(liveOrderingNote(S({})), '');
});

test('"your usual": the same basket twice is offered by name', async () => {
  const t = makeTenant();
  const wa = '447700901001';
  await say(t, wa, 'hi'); // saves the customer (Jane Doe)
  addOrder(t, wa, { status: 'completed' });
  addOrder(t, wa, { status: 'completed' });
  const r = await say(t, wa, 'hello');
  const offer = r.find((m) => /usual/i.test(m.text || ''));
  assert.ok(offer, 'offers the usual');
  assert.match(offer.text, /Your usual, Jane\?|again, Jane\? Your usual\?/);
  assert.ok(ids([offer])[0].startsWith('reorder:'));
});

test('one-message order: splitting the message, and what is an order', () => {
  assert.deepEqual(parseOrderText('Can I get 2 large tees and a mug, collect at 7pm please'), { items: [{ name: 'large tees', quantity: 2 }, { name: 'mug', quantity: 1 }], fulfilment: 'pickup', time: '7pm' });
  assert.deepEqual(parseOrderText('3x latte\n1 croissant').items, [{ name: 'latte', quantity: 3 }, { name: 'croissant', quantity: 1 }]);
  assert.equal(looksLikeOrder('Can I get 2 large tees and a mug'), true);
  assert.equal(looksLikeOrder('2 lattes, 1 croissant'), true);
  assert.equal(looksLikeOrder('do you have mugs?'), false);
  assert.equal(looksLikeOrder('what time do you open and close'), false);
});

test('one-message order goes into the basket; a missing option is asked, with the quantity kept', async () => {
  const t = makeTenant();
  const wa = '447700901002';
  let r = await say(t, wa, 'Can I get 2 large tees and a white mug, collect at 7pm');
  assert.match(r[0].text, /I've added:\n• 2 × Classic Tee \(Large\) – £32\.00\n• 1 × White Mug – £8\.50/);
  assert.match(r[0].text, /Basket: \*£40\.50\*/);
  assert.match(r[0].text, /Noted: collection for 7pm/);
  assert.deepEqual(ids(r), ['checkout', 'cart', 'browse']);
  r = await say(t, wa, { action: 'checkout' });
  assert.deepEqual(ids(r), ['pay:cod', 'pay:bank_transfer'], 'collection already chosen – straight to payment');

  const wa2 = '447700901003';
  r = await say(t, wa2, '2 tees, 1 mug, 1 unicorn saddle');
  assert.match(r[0].text, /1 × White Mug/);
  assert.match(r[0].text, /couldn't find: unicorn saddle/);
  assert.match(r[0].text, /Which option for \*Classic Tee\*/);
  assert.deepEqual(ids(r.slice(1)).slice(0, 2), ['v:tee|tee-s', 'v:tee|tee-l']);
  r = await say(t, wa2, { action: 'v:tee|tee-s' });
  assert.match(r[0].text, /Added 2 × Classic Tee \(Small\)/);
});

test('answer once, it learns: staff get "Q12", reply "A12 …" from the phone', async () => {
  assert.deepEqual(parseTeach('A12 Yes, we have gluten-free bases'), { id: 12, answer: 'Yes, we have gluten-free bases' });
  assert.equal(parseTeach('hello'), null);
  const t = makeTenant({ notifications: { staffWaIds: ['447700909999'] } });
  const customer = '447700901004';
  await say(t, customer, 'hi'); // opens the 24h window for this customer
  assert.equal(recordUnanswered(t.id, customer, 'Do you have gluten free bases?', "I'm not sure"), true);
  const row = getDb().prepare('SELECT * FROM unanswered WHERE tenant_id = ? ORDER BY id DESC LIMIT 1').get(t.id);
  const sent = [];
  getDb().prepare("UPDATE customers SET last_inbound_at = datetime('now') WHERE tenant_id = ?").run(t.id);
  await say(t, '447700909999', 'hi'); // staff number inside the window too
  await alertUnanswered(tenants.getTenant(t.id), row, async (to, m) => sent.push({ to, m }));
  assert.equal(sent[0].to, '447700909999');
  assert.match(sent[0].m.text, new RegExp(`Q${row.id}.*gluten free.*A${row.id} your answer`, 's'));
  const toCustomer = [];
  await tenants; // (keeps the import used)
  const { engine } = await import('./helpers.js');
  const out = [];
  await engine.handleInbound(tenants.getTenant(t.id), { waId: '447700909999', kind: 'text', text: `A${row.id} Yes – every pizza can have a gluten-free base (+£2).` }, async (to, m) => (to === customer ? toCustomer : out).push(m));
  assert.match(out[0].text, /Saved.*sent it to the customer/);
  assert.match(toCustomer[0].text, /the team says:\nYes – every pizza can have a gluten-free base/);
  assert.equal(getUnanswered(t.id, row.id).status, 'answered');
  assert.ok(listDocs(t.id).some((d) => /gluten free/.test(d.name)));
});

test('commission kept and ad results', () => {
  const t = makeTenant({ ads: { spend: { 'ad-777': 50 } } });
  addOrder(t, '447700901005', { subtotal: 100, pay: 'paid', method: 'payment_link' });
  addOrder(t, '447700901005', { subtotal: 40, status: 'completed' }); // cash, collected
  addOrder(t, '447700901006', { subtotal: 999 }); // not paid yet: not counted
  const k = commissionKept(tenants.getTenant(t.id));
  assert.equal(k.orders, 2);
  assert.equal(k.sales, 140);
  assert.equal(k.kept, 19.6);
  assert.match(keptLine(tenants.getTenant(t.id)), /about \*£19\.60 commission kept\* vs a 14% delivery app/);
  getDb().prepare('INSERT INTO customers (tenant_id, wa_id, name, source) VALUES (?, ?, ?, ?)').run(t.id, '447700901005', 'Ad Person', JSON.stringify({ source_type: 'ad', source_id: 'ad-777', headline: 'Pizza Friday deal' }));
  const a = adResults(tenants.getTenant(t.id)).ads[0];
  assert.deepEqual({ ad: a.adId, chats: a.chats, orders: a.orders, sales: a.sales, per: a.costPerOrder, back: a.returnPerPound }, { ad: 'ad-777', chats: 1, orders: 2, sales: 140, per: 25, back: 2.8 });
});

test('order tracker: progress steps on the receipt, and a tracking link in updates', async () => {
  assert.deepEqual(trackerSteps({ fulfilment: 'delivery', status: 'preparing' }).steps.map((s) => s.state), ['done', 'done', 'now', 'todo', 'todo']);
  assert.equal(trackerSteps({ fulfilment: 'pickup', status: 'ready' }).steps[3].label, '🛍️ Ready to collect');
  assert.equal(trackerSteps({ fulfilment: 'pickup', status: 'completed' }).done, true);
  const t = makeTenant();
  const id = addOrder(t, '447700901007', { status: 'preparing', ful: 'delivery' });
  getDb().prepare('UPDATE orders SET tip = 2, service_fee = 1.5 WHERE id = ?').run(id);
  const html = renderReceipt(tenants.getTenant(t.id), getOrder(t.id, id));
  assert.match(html, /<b>👩‍🍳 Being prepared<\/b>/);
  assert.match(html, /location\.reload/);
  assert.match(html, /Tip – thank you!/);
  const { orderUpdateMessage } = await import('../src/bot/orders.js');
  assert.match(orderUpdateMessage(tenants.getTenant(t.id), getOrder(t.id, id)).text, /📍 Track it: http.*\/r\//);
});

test('stamp card: a stamp per paid order, a one-off reward code when the card is full', async () => {
  const t = makeTenant({ loyalty: { enabled: true, stamps: 2, rewardValue: 5 } });
  const wa = '447700901008';
  const a = addOrder(t, wa);
  assert.equal(stampsFor(tenants.getTenant(t.id), wa).have, 0);
  updateOrder(t.id, a, { payment_status: 'paid' });
  assert.match(loyaltyCard(tenants.getTenant(t.id), wa), /●○ 1\/2 – 1 more for £5\.00 off/);
  const b = addOrder(t, wa);
  updateOrder(t.id, b, { status: 'completed' }); // cash, collected
  const reward = getDb().prepare('SELECT code FROM loyalty_rewards WHERE tenant_id = ? AND wa_id = ?').get(t.id, wa);
  assert.match(reward.code, /^THANKS-[0-9A-F]{6}$/);
  assert.equal(stampsFor(tenants.getTenant(t.id), wa).have, 0, 'a fresh card');
  const tt = tenants.getTenant(t.id);
  const ok = validatePromo(tt, reward.code.toLowerCase(), { sub: 20, waId: wa });
  assert.equal(ok.ok, true);
  assert.equal(ok.discount, 5);
  assert.equal(validatePromo(tt, reward.code, { sub: 20, waId: '447700000000' }).ok, false, "someone else's code");
  getDb().prepare('UPDATE orders SET promo_code = ? WHERE id = ?').run(reward.code, b);
  assert.match(validatePromo(tt, reward.code, { sub: 20, waId: wa }).reason, /already been used/);
  assert.ok(listOrders(t.id, { waId: wa }).length === 2);
});
