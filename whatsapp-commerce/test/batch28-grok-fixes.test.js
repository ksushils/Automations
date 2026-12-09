// Fixes from the Grok test run (1 Dec 2026): the AI given the whole menu and the owner's offer and returns policy,
// website orders linked back to the chat (status, cancel, returns by "WA-8"), quick orders with extras,
// and an AI "shall I get someone?" no longer handing over before the customer answers.
import { test } from 'node:test';
import assert from 'node:assert/strict';
const { makeTenant, say, ids, tenants } = await import('./helpers.js');
const { getDb } = await import('../src/db.js');
const { getConversation, saveConversation } = await import('../src/bot/state.js');
const { catalogueText } = await import('../src/ai/direct.js');
const { buildPrompt } = await import('../src/dify/provision.js');
const { sameOrderRef } = await import('../src/bot/orders.js');
const { chatLinkToken, readChatLink } = await import('../src/identity.js');
const { offersPerson } = await import('../src/bot/engine.js');

const textOf = (msgs) => msgs.map((m) => m.text || '').join('\n');
const TOPPINGS = { name: 'Toppings', max: 2, options: [{ name: 'Extra cheese', price: 1 }, { name: 'Jalapeños', price: 0.5 }], products: ['tee'] };

test('the AI sees the whole menu: prices, sizes, dietary tags, allergens and extras', () => {
  const t = makeTenant({ ordering: { extras: [TOPPINGS] } });
  tenants.updateTenantSettings(t.id, { store: { manual: { products: [
    { id: 'tee', title: 'Classic Tee', price: 15, category: 'tees', variants: [{ id: 'tee-s', title: 'Small', price: 15 }, { id: 'tee-l', title: 'Large', price: 16 }], dietary: ['vegetarian'], allergens: ['milk', 'gluten'] },
    { id: 'mug', title: 'White Mug', price: 8.5, category: 'mugs' },
  ] } } });
  const txt = catalogueText(tenants.getTenant(t.id).settings);
  assert.match(txt, /- Classic Tee \| T-shirts \| from £15\.00 \(Small £15\.00, Large £16\.00\) \| vegetarian \| allergens \(as the shop lists them\): milk, gluten \| extras: Toppings: Extra cheese \+£1\.00, Jalapeños \+£0\.50/);
  assert.match(txt, /- White Mug \| Mugs \| £8\.50/);
  assert.equal(catalogueText({ store: { type: 'shopify_public' } }), '', 'only the built-in catalogue');
});

test("the owner's offer and returns policy are shop facts", () => {
  const t = makeTenant({ promote: { offer: 'Free garlic bread on orders over £25' }, returns: { policy: 'Returns within 30 days.' } });
  const p = buildPrompt(tenants.getTenant(t.id));
  assert.match(p, /Current offer \(quote it word for word\): Free garlic bread on orders over £25/);
  assert.match(p, /Returns and refunds: Returns within 30 days\. Customers can start a return/);
});

test('order numbers: WA-8, wa8, #8, 008 and "order WA-8" all match WA-8; other letters do not', () => {
  for (const r of ['WA-8', 'wa8', '#8', '8', '008', 'order WA-8']) assert.equal(sameOrderRef('WA-8', r), true, r);
  for (const r of ['WA-80', 'XY-8', '']) assert.equal(sameOrderRef('WA-8', r), false, r);
});

test('chat link: a random code on the server, never the session id', () => {
  const t = makeTenant();
  const tok = chatLinkToken(t.id, 'web:abcdefgh1234');
  assert.match(tok, /^[\w-]{16}$/);
  assert.ok(!tok.includes('abcdefgh'));
  assert.equal(chatLinkToken(t.id, 'web:abcdefgh1234'), tok, 'the same chat keeps its code');
  assert.equal(readChatLink(t.id, tok), 'web:abcdefgh1234');
  assert.equal(readChatLink(makeTenant().id, tok), null, "another shop can't use it");
  assert.equal(readChatLink(t.id, 'x'.repeat(16)), null);
});

test('website chat → order page → the order is back in the chat: status, cancel, return by WA number', async () => {
  const { createApp } = await import('../src/server.js');
  const server = createApp().listen(0);
  await new Promise((r) => server.once('listening', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = (path, body) => fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).then((r) => r.json());
  try {
    const t = makeTenant({ ordering: { extras: [TOPPINGS], paymentMethods: ['cod'], fulfilment: ['pickup'] } });
    const sid = 'webSessionLINK000001';
    await post(`/chat/${t.id}/message`, { sessionId: sid, actionId: 'v:tee|tee-l' });
    await post(`/chat/${t.id}/message`, { sessionId: sid, actionId: 'x:0:1' });
    await post(`/chat/${t.id}/message`, { sessionId: sid, actionId: 'x:done' });
    await post(`/chat/${t.id}/message`, { sessionId: sid, actionId: 'q:1' });
    let r = await post(`/chat/${t.id}/message`, { sessionId: sid, actionId: 'checkout' });
    const url = new URL(r.replies[0].url);
    const from = url.searchParams.get('from');
    assert.match(from, /^[\w-]{16}$/);
    const items = JSON.parse(Buffer.from(url.searchParams.get('cart'), 'base64url').toString());
    assert.equal(items[0].extras[0].name, 'Jalapeños', 'the accent survives the trip (UTF-8)');
    const o = await post(`/s/${t.id}/order`, { items, fulfilment: 'pickup', name: 'Jane Test', phone: '07700900123', paymentMethod: 'cod', from });
    assert.equal(o.total, 16.5, 'Large £16 + Jalapeños £0.50');
    const order = getDb().prepare('SELECT id, store_order_name, items FROM orders WHERE tenant_id = ? ORDER BY id DESC').get(t.id);
    assert.match(JSON.parse(order.items)[0].title, /Jalapeños/);
    // the confirmation is posted into the chat
    const poll = await fetch(`${base}/chat/${t.id}/poll?sessionId=${sid}&after=0`).then((x) => x.json());
    assert.ok(poll.messages.some((m) => /Order \*WA-\d+\* placed – total £16\.50/.test(m.text || '')), JSON.stringify(poll.messages.map((m) => m.text)));
    r = await post(`/chat/${t.id}/message`, { sessionId: sid, text: 'order status' });
    assert.match(textOf(r.replies), new RegExp(order.store_order_name));
    r = await post(`/chat/${t.id}/message`, { sessionId: sid, text: `where is order ${order.store_order_name}` });
    assert.match(textOf(r.replies), new RegExp(order.store_order_name));
    r = await post(`/chat/${t.id}/message`, { sessionId: sid, text: 'cancel my order' });
    assert.ok(r.replies.some((m) => (m.buttons || []).some((b) => b.id === `ocxlyes:${order.id}`)), 'asks to confirm the cancel');
    r = await post(`/chat/${t.id}/message`, { sessionId: sid, text: 'I want to return my order' });
    assert.ok(r.replies.some((m) => (m.sections || []).some((s) => s.rows.some((x) => x.id === `rto:${order.id}`))), 'the linked order is listed');
  } finally { server.close(); }
});

test("someone else's order: shown only after the mobile number on it is typed", async () => {
  const t = makeTenant();
  getDb().prepare("INSERT INTO orders (tenant_id, wa_id, store_order_name, status, payment_status, payment_method, fulfilment, items, subtotal, currency) VALUES (?, '447700900777', 'WA-77', 'new', 'unpaid', 'cod', 'pickup', '[]', 9, 'GBP')").run(t.id);
  const wa = 'web:visitorVERIFY01';
  let r = await say(t, wa, 'order WA-77');
  assert.match(textOf(r), /look up order \*WA-77\*.*mobile number/s);
  r = await say(t, wa, '07700 900111');
  assert.match(textOf(r), /doesn't match/);
  r = await say(t, wa, '07700 900777');
  assert.match(textOf(r), /WA-77/);
  assert.equal(getConversation(t.id, wa).data.viewOrders.length, 1, 'now visible in this chat');
  assert.ok(!ids(r).some((x) => /^(ocxl|oaddr):/.test(x)), 'view only: no cancel or address change (QA round 4)');
});

test('returns: "WA-8" is accepted as an order number and goes to the item step', async () => {
  const t = makeTenant();
  const wa = 'web:visitorRETURN1';
  const id = Number(getDb().prepare("INSERT INTO orders (tenant_id, wa_id, store_order_name, status, payment_status, payment_method, fulfilment, items, subtotal, currency) VALUES (?, '447700900888', 'WA-8', 'delivered', 'paid', 'cod', 'pickup', ?, 20, 'GBP')")
    .run(t.id, JSON.stringify([{ title: 'White Mug', quantity: 1 }, { title: 'Classic Tee', quantity: 1 }])).lastInsertRowid);
  const conv = getConversation(t.id, wa); conv.data.webOrders = [id]; saveConversation(conv);
  await say(t, wa, { action: 'ret' });
  await say(t, wa, { action: 'rto:other' });
  let r = await say(t, wa, 'WA-8');
  assert.deepEqual(ids(r), ['rti:0', 'rti:1', 'rti:all']);
  // someone else's order: refused, without saying whose it is (QA round 3)
  const wa2 = 'web:visitorRETURN2';
  await say(t, wa2, 'return');
  r = await say(t, wa2, '#8');
  assert.match(textOf(r), /can't find order/); assert.ok(!ids(r).includes('rtr:damaged'));
});

test('quick order: items with extras go through the extras step, keeping the quantity', async () => {
  const t = makeTenant({ ordering: { extras: [{ name: 'Toppings', max: 2, options: [{ name: 'Extra cheese', price: 1 }], products: ['mug'] }] } });
  const wa = '447700928001';
  let r = await say(t, wa, 'Can I get 2 white mugs please');
  assert.match(textOf(r), /set up your \*White Mug\* \(× 2\)/);
  assert.ok(ids(r).includes('x:0:0'));
  await say(t, wa, { action: 'x:0:0' });
  await say(t, wa, { action: 'x:done' });
  const cart = getConversation(t.id, wa).cart;
  assert.equal(cart[0].title, 'White Mug + Extra cheese');
  assert.equal(cart[0].quantity, 2, 'the quantity from the message is kept');
  assert.equal(cart[0].price, 9.5);
});

test('"I can get someone from the team. Would you like me to do that?" is an offer, not a handover', () => {
  assert.equal(offersPerson("I can't process that directly, but I can get someone from the team to help you. Would you like me to do that?"), true);
  assert.equal(offersPerson('Would you like me to get someone from our team?'), true);
  assert.equal(offersPerson('Our team bakes fresh daily. Would you like to see the menu?'), false);
});

test('new shops: no made-up support hours', () => {
  const { tenant } = tenants.createTenant({ name: 'Fresh Shop', plan: 'starter' });
  assert.equal(tenants.getTenant(tenant.id).settings.business.supportHours, '');
});
