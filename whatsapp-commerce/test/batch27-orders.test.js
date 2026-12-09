// Batch 27: ordering like a website – paid extras on products, return requests, and the shop's own
// Shopify / WooCommerce discount codes.
import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
const { makeTenant, say, ids, tenants } = await import('./helpers.js');
const { getDb } = await import('../src/db.js');
const { getConversation } = await import('../src/bot/state.js');
const { groupsFor, cleanGroup, typedExtras } = await import('../src/bot/addons.js');
const { listReturns, decideReturn, RETURN_INTENT } = await import('../src/returns.js');
const { wooStore } = await import('../src/stores/woocommerce.js');
const { shopifyStore } = await import('../src/stores/shopify.js');
const { shopifyPublicStore } = await import('../src/stores/shopifyPublic.js');

const TOPPINGS = { name: 'Toppings', max: 2, options: [{ name: 'Extra cheese', price: 1 }, { name: 'Jalapeños', price: 0.5 }, { name: 'Olives', price: 0.5 }], categories: ['tees'] };
const textOf = (msgs) => msgs.map((m) => m.text || '').join('\n');
const ok = (data) => new Response(JSON.stringify(data), { status: 200, headers: { 'Content-Type': 'application/json' } });

test('extras: groups are tidied and matched to products by id or category', () => {
  assert.equal(cleanGroup({ name: 'x', options: [] }), null);
  assert.deepEqual(cleanGroup({ name: 'Sides', min: 5, max: 2, options: ['Chips', { name: 'Rice', price: '1.5' }] }), { name: 'Sides', min: 2, max: 2, options: [{ name: 'Chips', price: 0 }, { name: 'Rice', price: 1.5 }] });
  const t = makeTenant({ ordering: { extras: [TOPPINGS] } });
  const S = tenants.getTenant(t.id).settings;
  assert.equal(groupsFor(S, { id: 'tee' }).length, 1, 'category match (built-in catalogue)');
  assert.equal(groupsFor(S, { id: 'mug' }).length, 0);
  assert.equal(groupsFor({ ...S, store: { type: 'shopify_public' } }, { id: 'tee', category: 'tees' }).length, 0, 'never on a website checkout link');
  assert.equal(typedExtras(cleanGroup(TOPPINGS), 'no thanks'), 'done');
  assert.deepEqual(typedExtras(cleanGroup(TOPPINGS), 'cheese and olives please'), [0, 2]);
});

test('extras: chosen in the chat, priced into the line, different extras = a different line', async () => {
  const t = makeTenant({ ordering: { extras: [TOPPINGS] } });
  const wa = '447700927001';
  let r = await say(t, wa, { action: 'v:tee|tee-l' });
  assert.ok(ids(r).includes('x:0:0'), 'the toppings list');
  assert.match(r[0].sections[0].rows[0].description, /\+£1\.00/);
  assert.ok(ids(r).includes('x:done'), 'optional: can carry on without');
  r = await say(t, wa, { action: 'x:0:0' });
  assert.match(textOf(r), /Added: Extra cheese ✓/);
  r = await say(t, wa, { action: 'x:done' });
  assert.ok(ids(r).some((x) => x.startsWith('q:2|')), 'then the quantity');
  await say(t, wa, { action: 'q:2' });
  let cart = getConversation(t.id, wa).cart;
  assert.equal(cart[0].title, 'Classic Tee (Large) + Extra cheese');
  assert.equal(cart[0].price, 17);
  assert.deepEqual(cart[0].extras, [{ group: 'Toppings', name: 'Extra cheese', price: 1 }]);
  // typed this time, two at once (max 2 → straight to the quantity)
  await say(t, wa, { action: 'v:tee|tee-l' });
  r = await say(t, wa, 'jalapenos and olives');
  assert.ok(ids(r).some((x) => x.startsWith('q:1|')));
  await say(t, wa, { action: 'q:1' });
  cart = getConversation(t.id, wa).cart;
  assert.equal(cart.length, 2, 'a separate line');
  assert.equal(cart[1].price, 17);
  // the same again merges
  await say(t, wa, { action: 'v:tee|tee-l' });
  await say(t, wa, { action: 'x:0:0' });
  await say(t, wa, { action: 'x:done' });
  await say(t, wa, { action: 'q:1' });
  assert.equal(getConversation(t.id, wa).cart[0].quantity, 3);
});

test('extras: a required choice must be made', async () => {
  const t = makeTenant({ ordering: { extras: [{ name: 'Choose a side', min: 1, max: 1, options: ['Chips', 'Salad'], products: ['mug'] }] } });
  const wa = '447700927002';
  let r = await say(t, wa, { action: 'v:mug|mug' });
  assert.ok(!ids(r).includes('x:done'));
  assert.match(textOf(r), /Please choose one/);
  r = await say(t, wa, 'no thanks');
  assert.ok(!ids(r).some((x) => x.startsWith('q:')), 'not without a side');
  r = await say(t, wa, { action: 'x:0:1' });
  assert.ok(ids(r).some((x) => x.startsWith('q:1|')));
  await say(t, wa, { action: 'q:1' });
  assert.equal(getConversation(t.id, wa).cart[0].title, 'White Mug + Salad');
  assert.equal(getConversation(t.id, wa).cart[0].price, 8.5, 'a free choice costs nothing');
});

test('extras reach Shopify (custom lines + line note) and WooCommerce (fee lines + line meta)', async () => {
  const items = [{ productId: '5', variantId: 'gid://shopify/ProductVariant/1', title: 'Pizza (Large) + Extra cheese', price: 13, quantity: 2, extras: [{ group: 'Toppings', name: 'Extra cheese', price: 1 }] }];
  let posted;
  let f = mock.method(globalThis, 'fetch', async (url, opts) => { posted = JSON.parse(opts.body); return ok({ id: 9, number: '9', total: '26.00', currency: 'GBP' }); });
  await wooStore({ url: 'https://shop.example.com', consumerKey: 'ck', consumerSecret: 'cs' }).createOrder({ items: [{ ...items[0], variantId: '5' }], customer: { name: 'Jane', phone: '447700900000' }, paymentMethod: 'cod', fulfilment: 'pickup', storeCode: 'SAVE10' });
  assert.deepEqual(posted.line_items[0].meta_data, [{ key: 'Extras', value: 'Extra cheese' }]);
  assert.deepEqual(posted.fee_lines, [{ name: 'Extra cheese (Pizza (Large))', total: '2.00', tax_status: 'none' }]);
  assert.deepEqual(posted.coupon_lines, [{ code: 'save10' }], "the shop's own coupon");
  f.mock.restore();
  let input;
  f = mock.method(globalThis, 'fetch', async (url, opts) => {
    const { query, variables } = JSON.parse(opts.body);
    if (query.includes('shop { currencyCode }')) return ok({ data: { shop: { currencyCode: 'GBP' } } });
    input = variables.input;
    return ok({ data: { draftOrderCreate: { draftOrder: { id: 'gid://shopify/DraftOrder/5', name: '#D5', invoiceUrl: 'https://shop/i', totalPriceSet: { shopMoney: { amount: '23.40', currencyCode: 'GBP' } } }, userErrors: [] } } });
  });
  await shopifyStore({ domain: 'demo.myshopify.com', adminToken: 'shpat_x' }).createOrder({ items, customer: { name: 'Jane', phone: '447700900000' }, paymentMethod: 'payment_link', fulfilment: 'pickup', storeCode: 'SAVE10', discount: 0 });
  assert.deepEqual(input.lineItems[0].customAttributes, [{ key: 'Extras', value: 'Extra cheese' }]);
  assert.deepEqual(input.lineItems[1], { title: 'Extra cheese (Pizza (Large))', quantity: 2, originalUnitPriceWithCurrency: { amount: 1, currencyCode: 'GBP' }, requiresShipping: false });
  assert.deepEqual(input.discountCodes, ['SAVE10']);
  assert.equal(input.appliedDiscount, undefined);
  f.mock.restore();
});

test("shop's own codes: WooCommerce and Shopify check them; a Shopify website link carries the code to checkout", async () => {
  let f = mock.method(globalThis, 'fetch', async (url) => ok(String(url).includes('code=SAVE10') ? [{ code: 'save10', status: 'publish', date_expires_gmt: null, usage_limit: null, usage_count: 0 }] : String(url).includes('code=OLD') ? [{ code: 'old', status: 'publish', date_expires_gmt: '2020-01-01T00:00:00' }] : []));
  const woo = wooStore({ url: 'https://shop.example.com', consumerKey: 'ck', consumerSecret: 'cs' });
  assert.equal((await woo.checkDiscountCode('SAVE10')).valid, true);
  assert.equal((await woo.checkDiscountCode('OLD')).valid, false, 'expired');
  assert.equal((await woo.checkDiscountCode('NOPE')).valid, false);
  f.mock.restore();
  f = mock.method(globalThis, 'fetch', async (url, opts) => {
    const { variables } = JSON.parse(opts.body);
    return ok({ data: { codeDiscountNodeByCode: variables.c === 'XMAS5' ? { codeDiscount: { __typename: 'DiscountCodeBasic', title: '£5 off', status: 'ACTIVE' } } : null } });
  });
  const shop = shopifyStore({ domain: 'demo.myshopify.com', adminToken: 'shpat_x' });
  assert.deepEqual(await shop.checkDiscountCode('XMAS5'), { valid: true, title: '£5 off', status: 'ACTIVE' });
  assert.equal((await shop.checkDiscountCode('FAKE')).valid, false);
  f.mock.restore();
  f = mock.method(globalThis, 'fetch', async () => { throw new Error('no network'); });
  const pub = shopifyPublicStore({ domain: 'shop.example.com' });
  assert.deepEqual(await pub.checkDiscountCode('ANY'), { unknown: true, atCheckout: true });
  const o = await pub.createOrder({ items: [{ variantId: '11', quantity: 2, price: 5 }], customer: {}, storeCode: 'XMAS5' });
  assert.match(o.checkoutUrl, /discount=XMAS5/);
  f.mock.restore();
});

test('returns: "I want to return my order" → order → item → reason → note → request for the team', async () => {
  const t = makeTenant({ returns: { days: 30, policy: 'Returns within 30 days, unused.' } });
  const wa = '447700927010';
  const id = Number(getDb().prepare("INSERT INTO orders (tenant_id, wa_id, store_order_name, status, payment_status, payment_method, fulfilment, items, subtotal, currency) VALUES (?, ?, '#1042', 'delivered', 'paid', 'payment_link', 'delivery', ?, 23.5, 'GBP')")
    .run(t.id, wa, JSON.stringify([{ productId: 'tee', title: 'Classic Tee (Large)', quantity: 1, price: 16 }, { productId: 'mug', title: 'White Mug', quantity: 1, price: 8.5 }])).lastInsertRowid);
  assert.ok(RETURN_INTENT.test('Hi, I want to return my order please'));
  assert.ok(!RETURN_INTENT.test('what is your returns policy?'), 'a policy question is answered, not a return');
  let r = await say(t, wa, 'Hi, I want to return my order please');
  assert.match(textOf(r), /Returns within 30 days/);
  assert.ok(ids(r).includes(`rto:${id}`));
  r = await say(t, wa, { action: `rto:${id}` });
  assert.deepEqual(ids(r), ['rti:0', 'rti:1', 'rti:all']);
  r = await say(t, wa, { action: 'rti:1' });
  assert.ok(ids(r).includes('rtr:damaged'));
  r = await say(t, wa, { action: 'rtr:damaged' });
  assert.match(textOf(r), /what's wrong/);
  r = await say(t, wa, 'The handle came off');
  assert.match(textOf(r), /Return request \*R-\d+\* sent to the team/);
  const [ret] = listReturns(t.id);
  assert.equal(ret.order_ref, '#1042');
  assert.deepEqual(ret.items, [{ title: 'White Mug', quantity: 1 }]);
  assert.equal(ret.reason, 'damaged');
  assert.equal(ret.note, 'The handle came off');
  assert.equal(ret.outside_window, 0);
  // the team decides on the dashboard: the customer is told in the chat
  const sent = [];
  const d = await decideReturn(tenants.getTenant(t.id), ret.id, { status: 'approved', message: 'Pop it in the post to us, we will refund on arrival.' }, async (to, m) => sent.push({ to, m }));
  assert.equal(d.status, 'approved');
  assert.match(sent[0].m.text, /return \*R-\d+\* is approved.*Pop it in the post/s);
  await assert.rejects(decideReturn(tenants.getTenant(t.id), ret.id, { status: 'whatever' }), /status must be/);
});

test('returns: no chat orders → asks for the order number; damaged item → offers a return; bookings-only shops are left alone', async () => {
  const t = makeTenant();
  const wa = '447700927011';
  let r = await say(t, wa, 'return');
  assert.match(textOf(r), /What's your order number/);
  r = await say(t, wa, '#2051');
  assert.ok(ids(r).includes('rtr:wrong'));
  await say(t, wa, { action: 'rtr:wrong' });
  r = await say(t, wa, { action: 'rtn:skip' });
  assert.match(textOf(r), /sent to the team/);
  assert.equal(listReturns(t.id)[0].order_ref, '#2051');
  // an old order outside the window is flagged for the team
  const t2 = makeTenant({ returns: { days: 14 } });
  const wa2 = '447700927012';
  getDb().prepare("INSERT INTO orders (tenant_id, wa_id, store_order_name, status, payment_status, payment_method, fulfilment, items, subtotal, currency, created_at) VALUES (?, ?, '#9', 'delivered', 'paid', 'cod', 'pickup', '[]', 5, 'GBP', datetime('now', '-40 days'))").run(t2.id, wa2);
  r = await say(t2, wa2, 'my parcel arrived damaged');
  assert.deepEqual(ids(r), ['ret', 'human']);
  const oid = getDb().prepare('SELECT id FROM orders WHERE tenant_id = ?').get(t2.id).id;
  await say(t2, wa2, { action: 'ret' });
  await say(t2, wa2, { action: `rto:${oid}` });
  await say(t2, wa2, { action: 'rtr:damaged' });
  r = await say(t2, wa2, 'smashed');
  assert.match(textOf(r), /older than our 14-day returns window/);
  assert.equal(listReturns(t2.id)[0].outside_window, 1);
  const t3 = makeTenant({ store: { type: 'none' } });
  r = await say(t3, '447700927013', { action: 'ret' });
  assert.match(textOf(r), /our team will help/);
});

test('website chat checkout keeps the extras, at the owner price (a tampered price is ignored)', async () => {
  const { createApp } = await import('../src/server.js');
  const server = createApp().listen(0);
  await new Promise((r) => server.once('listening', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const t = makeTenant({ ordering: { extras: [TOPPINGS], paymentMethods: ['cod'], fulfilment: ['pickup'] } });
    const post = (path, body) => fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).then((r) => r.json());
    const sid = 'webSessionEXTRAS0001';
    await post(`/chat/${t.id}/message`, { sessionId: sid, actionId: 'v:tee|tee-l' });
    await post(`/chat/${t.id}/message`, { sessionId: sid, actionId: 'x:0:0' });
    await post(`/chat/${t.id}/message`, { sessionId: sid, actionId: 'x:done' });
    await post(`/chat/${t.id}/message`, { sessionId: sid, actionId: 'q:2' });
    const r = await post(`/chat/${t.id}/message`, { sessionId: sid, actionId: 'checkout' });
    const items = JSON.parse(Buffer.from(new URL(r.replies[0].url).searchParams.get('cart'), 'base64url').toString());
    assert.deepEqual(items[0].extras, [{ group: 'Toppings', name: 'Extra cheese', price: 1 }]);
    // the order page posts the basket back – with a made-up extra and a made-up price
    const sent = items.map((i) => ({ ...i, extras: [...i.extras, { group: 'Toppings', name: 'Gold leaf', price: 0 }, { group: 'Toppings', name: 'Olives', price: 0 }] }));
    const q = await post(`/s/${t.id}/quote`, { items: sent, fulfilment: 'pickup' });
    assert.equal(q.subtotal, 35, '(16 + 1 cheese + 0.50 olives) × 2 – the owner prices; "Gold leaf" does not exist');
    const o = await post(`/s/${t.id}/order`, { items: sent, fulfilment: 'pickup', name: 'Jane Test', phone: '07700900123', paymentMethod: 'cod' });
    assert.ok(o.ok || o.orderName || o.order, JSON.stringify(o));
    const row = getDb().prepare('SELECT items, subtotal FROM orders WHERE tenant_id = ? ORDER BY id DESC').get(t.id);
    assert.equal(row.subtotal, 35);
    assert.match(JSON.parse(row.items)[0].title, /Classic Tee \(Large\) \+ Extra cheese, Olives/);
  } finally { server.close(); }
});
