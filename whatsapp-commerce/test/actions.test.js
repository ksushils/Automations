import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { makeTenant, say, ids, tenants } from './helpers.js';
import { config } from '../src/config.js';
import { runTool, TOOL_DEFS } from '../src/ai/storeTools.js';
import { isYes, isNo, PENDING_MS } from '../src/ai/actions.js';
import { getConversation, saveConversation } from '../src/bot/state.js';
import { listOrders } from '../src/bot/orders.js';
import { getDb } from '../src/db.js';

// Phase 1: the agent's action tools only PREPARE an action; the customer's yes (button or typed) makes the server do it.

const tool = (t, waId, name, args = {}) => runTool({ tenant: tenants.getTenant(t.id), waId }, name, args);
const bookingShop = (extra = {}) => makeTenant({ store: { type: 'none' }, bookings: { enabled: true, services: [{ name: 'Haircut', minutes: 30, price: 20 }], times: ['10:00', '14:00'], days: 7, leadHours: 0, perSlot: 1 }, ...extra });
const bookingsOf = (t, waId) => getDb().prepare('SELECT * FROM bookings WHERE tenant_id = ? AND wa_id = ? ORDER BY id').all(t.id, waId);

test('action tools are offered to the agent', () => {
  const names = TOOL_DEFS.map((d) => d.function.name);
  for (const n of ['check_delivery', 'find_slots', 'my_bookings', 'book', 'move_booking', 'cancel_booking', 'create_enquiry', 'send_payment_link', 'checkout']) assert.ok(names.includes(n), n);
  assert.ok(!JSON.stringify(TOOL_DEFS).includes('session_token'));
});

test('yes / no detection: plain answers only', () => {
  for (const y of ['yes', 'Yes please', 'yep!', 'ok', 'go ahead', 'book it', 'Confirm', 'sounds good 👍']) assert.ok(isYes(y), y);
  for (const n of ['yes but make it large', 'yes?', 'actually no', 'can I change the time', 'what time is it', 'no']) assert.ok(!isYes(n), n);
  for (const n of ['no', 'No thanks', 'cancel', "don't", 'not now', 'wait']) assert.ok(isNo(n), n);
  assert.ok(!isNo('nothing else, thanks for asking about the delivery times today'));
});

test('check_delivery: zones, listed areas and collection-only shops', async () => {
  const z = makeTenant({ ordering: { deliveryZones: [{ name: 'Local', postcodes: ['SW19', 'SW18'], fee: 2.5, minOrder: 15 }] } });
  let r = await tool(z, '4401', 'check_delivery', { postcode: 'SW19 2AB' });
  assert.equal(r.delivers, true);
  assert.equal(r.delivery_fee, '£2.50');
  assert.equal(r.minimum_order, '£15.00');
  r = await tool(z, '4401', 'check_delivery', { postcode: 'M1 1AA' });
  assert.equal(r.delivers, false);
  assert.ok((await tool(z, '4401', 'check_delivery', { postcode: 'hello' })).error);

  const a = makeTenant({ business: { serviceAreas: 'SE1, CR0-CR4' } });
  assert.equal((await tool(a, '4402', 'check_delivery', { postcode: 'CR2 6XH' })).delivers, true);
  assert.equal((await tool(a, '4402', 'check_delivery', { postcode: 'N1 9GU' })).delivers, false);
  assert.equal((await tool(makeTenant(), '4403', 'check_delivery', { postcode: 'N1 9GU' })).delivers, 'unknown'); // no areas listed: never guess

  const c = makeTenant({ ordering: { fulfilment: ['pickup'] } });
  assert.equal((await tool(c, '4404', 'check_delivery', { postcode: 'N1 9GU' })).delivers, false);
});

test('book: summary first, booked only after the yes; taken times and missing details are refused', async () => {
  const t = bookingShop();
  const wa = '447700903001';
  const f = await tool(t, wa, 'find_slots', {});
  assert.ok(f.slots.length >= 2);
  const s = f.slots[0];
  assert.ok((await tool(t, wa, 'book', { day: s.day, time: '03:00', name: 'Ana' })).error, 'not a free time');
  assert.ok((await tool(t, 'web:abc123', 'book', { day: s.day, time: s.time, name: 'Ana' })).error, 'website chat needs a phone number');

  const r = await tool(t, wa, 'book', { day: s.day, time: s.time, name: 'Ana' });
  assert.ok(r.needs_confirmation);
  assert.match(r.summary, /Haircut[\s\S]*Ana/);
  assert.equal(bookingsOf(t, wa).length, 0, 'nothing booked by the tool');

  const out = await say(t, wa, 'yes');
  const [b] = bookingsOf(t, wa);
  assert.equal(b.day, s.day);
  assert.equal(b.time, s.time);
  assert.equal(b.name, 'Ana');
  assert.ok(out.some((m) => /booking/i.test(m.text || '')));
  assert.equal(getConversation(t.id, wa).data.pendingAction, undefined);
});

test('move and cancel a booking: the customer confirms, a no keeps it', async () => {
  const t = bookingShop();
  const wa = '447700903002';
  const [s1, s2] = (await tool(t, wa, 'find_slots', {})).slots;
  await tool(t, wa, 'book', { day: s1.day, time: s1.time, name: 'Ben' });
  await say(t, wa, { action: 'act_yes' });
  const [first] = bookingsOf(t, wa);

  assert.equal((await tool(t, wa, 'my_bookings')).bookings[0].booking_id, first.id);
  const mv = await tool(t, wa, 'move_booking', { day: s2.day, time: s2.time });
  assert.match(mv.summary, /From:[\s\S]*To:/);
  await say(t, wa, 'yes');
  const rows = bookingsOf(t, wa);
  assert.equal(rows.find((b) => b.id === first.id).status, 'cancelled');
  const moved = rows.find((b) => b.id !== first.id);
  assert.equal(moved.time, s2.time);
  assert.equal(moved.name, 'Ben');

  await tool(t, wa, 'cancel_booking', {});
  let out = await say(t, wa, { action: 'act_no' });
  assert.match(out[0].text, /kept/);
  assert.notEqual(bookingsOf(t, wa).find((b) => b.id === moved.id).status, 'cancelled');
  await tool(t, wa, 'cancel_booking', { booking_id: String(moved.id) });
  out = await say(t, wa, 'yes');
  assert.equal(bookingsOf(t, wa).find((b) => b.id === moved.id).status, 'cancelled');

  // another customer's booking can't be touched
  assert.ok((await tool(t, '447700903099', 'cancel_booking', { booking_id: String(first.id) })).error);
});

test('find_slots without online booking points to an enquiry', async () => {
  const r = await tool(makeTenant(), '4405', 'find_slots', {});
  assert.match(r.error, /create_enquiry/);
});

test('create_enquiry: the team gets it only after the yes', async () => {
  const t = makeTenant();
  const wa = '447700903003';
  assert.ok((await tool(t, wa, 'create_enquiry', { kind: 'quote', details: '' })).error);
  assert.ok((await tool(t, 'web:q1w2e3', 'create_enquiry', { kind: 'quote', details: '50 printed mugs' })).error, 'web chat needs a way to reply');
  const r = await tool(t, wa, 'create_enquiry', { kind: 'quote', topic: 'Printed mugs', details: '50 mugs with our logo by March', name: 'Cara' });
  assert.match(r.summary, /Quote request[\s\S]*50 mugs/);
  const count = () => getDb().prepare('SELECT COUNT(*) AS n FROM chat_leads WHERE tenant_id = ?').get(t.id).n;
  assert.equal(count(), 0);
  await say(t, wa, 'yes please');
  assert.equal(count(), 1);
  const lead = getDb().prepare('SELECT * FROM chat_leads WHERE tenant_id = ?').get(t.id);
  assert.match(JSON.stringify(lead), /50 mugs with our logo/);
});

test('send_payment_link: only for the customer’s own unpaid order, after the yes', async () => {
  const t = makeTenant({ ordering: { paymentMethods: ['payment_link'], fulfilment: ['pickup'], paymentLinkUrl: 'https://pay.example/{order}?amt={total}' } });
  const wa = '447700903004';
  assert.match((await tool(t, wa, 'send_payment_link', {})).error, /no unpaid order/);
  await tool(t, wa, 'add_to_cart', { product_id: 'mug', quantity: 1 });
  await tool(t, wa, 'checkout', { fulfilment: 'pickup', customer_name: 'Dev' });
  await say(t, wa, 'yes');
  const [o] = listOrders(t.id, { waId: wa });
  assert.ok(o, 'order placed after the yes');
  assert.ok((await tool(t, '447700903098', 'send_payment_link', { order_number: o.store_order_name })).error, 'not another customer’s order');
  const r = await tool(t, wa, 'send_payment_link', { order_number: o.store_order_name });
  assert.ok(r.needs_confirmation);
  const out = await say(t, wa, { action: 'act_yes' });
  assert.equal(out.at(-1).type, 'cta');
  assert.match(out.at(-1).url, /pay\.example/);

  const cod = makeTenant({ ordering: { paymentMethods: ['cod'], fulfilment: ['pickup'] } });
  await tool(cod, wa, 'add_to_cart', { product_id: 'mug' });
  await tool(cod, wa, 'checkout', { fulfilment: 'pickup', customer_name: 'Dev' });
  await say(cod, wa, 'yes');
  assert.match((await tool(cod, wa, 'send_payment_link', {})).error, /another way/);
});

test('checkout refuses an address outside the delivery zones and a basket under the minimum', async () => {
  const t = makeTenant({ ordering: { fulfilment: ['delivery'], deliveryZones: [{ name: 'Local', postcodes: ['SW19'], fee: 2, minOrder: 20 }] } });
  const wa = '447700903005';
  await tool(t, wa, 'add_to_cart', { product_id: 'mug' });
  assert.match((await tool(t, wa, 'checkout', { fulfilment: 'delivery', customer_name: 'Eve', address: '1 High St, Leeds LS1 4AP' })).error, /outside/);
  assert.match((await tool(t, wa, 'checkout', { fulfilment: 'delivery', customer_name: 'Eve', address: '2 Hill Rd, London SW19 2AB' })).error, /minimum/);
  await tool(t, wa, 'add_to_cart', { product_id: 'mug', quantity: 2 });
  const r = await tool(t, wa, 'checkout', { fulfilment: 'delivery', customer_name: 'Eve', address: '2 Hill Rd, London SW19 2AB' });
  assert.match(r.summary, /Delivery: £2\.00[\s\S]*Total: £27\.50[\s\S]*SW19 2AB/);
});

test('anything other than yes drops the pending action; an old one expires', async () => {
  const t = makeTenant({ ordering: { paymentMethods: ['cod'], fulfilment: ['pickup'] } });
  const wa = '447700903006';
  await tool(t, wa, 'add_to_cart', { product_id: 'mug' });
  await tool(t, wa, 'checkout', { fulfilment: 'pickup', customer_name: 'Fay' });
  let out = await say(t, wa, 'no');
  assert.match(out[0].text, /No order has been placed/);
  assert.equal(listOrders(t.id, { waId: wa }).length, 0);

  await tool(t, wa, 'checkout', { fulfilment: 'pickup', customer_name: 'Fay' });
  await say(t, wa, 'what are your opening hours');
  assert.equal(getConversation(t.id, wa).data.pendingAction, undefined, 'a new question drops it');
  await say(t, wa, 'yes');
  assert.equal(listOrders(t.id, { waId: wa }).length, 0, 'a later yes does nothing');

  await tool(t, wa, 'checkout', { fulfilment: 'pickup', customer_name: 'Fay' });
  const conv = getConversation(t.id, wa);
  conv.data.pendingAction.at = Date.now() - PENDING_MS - 1000;
  saveConversation(conv);
  out = await say(t, wa, { action: 'act_yes' });
  assert.match(out[0].text, /expired/);
  assert.equal(listOrders(t.id, { waId: wa }).length, 0);
});

function fakeLlm(handler) {
  const calls = [];
  const srv = http.createServer((req, res) => {
    let b = '';
    req.on('data', (c) => (b += c));
    req.on('end', () => {
      const body = JSON.parse(b || '{}');
      calls.push({ body });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(handler(body, calls.length)));
    });
  });
  return new Promise((r) => srv.listen(0, () => r({ srv, calls, url: `http://127.0.0.1:${srv.address().port}/v1` })));
}

test('direct agent: a model that claims "you are booked" still shows our summary, and nothing is booked yet', async () => {
  let slot;
  const llm = await fakeLlm((body, n) => {
    if (n === 1) return { choices: [{ message: { role: 'assistant', content: null, tool_calls: [{ id: 'f1', type: 'function', function: { name: 'find_slots', arguments: '{"when":""}' } }] } }] };
    if (n === 2) {
      slot = JSON.parse(body.messages.at(-1).content).slots[0];
      // the model books and claims success in the same breath
      return { choices: [{ message: { role: 'assistant', content: "Great, you're booked!", tool_calls: [{ id: 'b1', type: 'function', function: { name: 'book', arguments: JSON.stringify({ day: slot.day, time: slot.time, name: 'Gus' }) } }] } }] };
    }
    return { choices: [{ message: { role: 'assistant', content: "All done, you're booked in!" } }] };
  });
  const prev = { ...config };
  Object.assign(config, { aiBaseUrl: llm.url, aiApiKey: 'sk-test', embeddingsModel: '' });
  try {
    const t = bookingShop({ ai: { provider: 'direct', mode: 'agent' } });
    const wa = '447700903007';
    const out = await say(t, wa, 'can I come in for a haircut at the first free time? I am Gus');
    assert.equal(llm.calls.length, 2, 'the turn stops once the booking waits for the yes');
    assert.ok(!out.some((m) => /booked/i.test(m.text || '')), 'no "you are booked" before the yes');
    assert.match(out.at(-1).text, /Your booking[\s\S]*Gus[\s\S]*Shall I book it\?/);
    assert.deepEqual(ids([out.at(-1)]), ['act_yes', 'act_no']);
    assert.equal(bookingsOf(t, wa).length, 0);
    await say(t, wa, { action: 'act_yes' });
    assert.equal(bookingsOf(t, wa).length, 1);
    assert.equal(llm.calls.length, 2, 'the yes never goes to the model');
  } finally { Object.assign(config, prev); llm.srv.close(); }
});

test('a lead from typed-in details keeps what the customer asked for', async () => {
  const t = makeTenant({ ai: { enabled: false } });
  const wa = 'web:leadask1';
  const { logMessage } = await import('../src/whatsapp/cloudApi.js');
  const chat = async (text) => { logMessage(t.id, wa, 'in', { type: 'text', text }); await say(t, wa, text); }; // the chat route logs each message first
  await chat('I need a quote for party food for 40 people next Saturday');
  await chat('Tom, tom@example.com');
  const lead = getDb().prepare('SELECT * FROM chat_leads WHERE tenant_id = ?').get(t.id);
  assert.ok(lead, 'lead saved');
  assert.match(JSON.stringify(lead), /40 people/);
});

test('the agent prompt says what can be booked online, or to take an enquiry', async () => {
  const { buildAgentPrompt } = await import('../src/dify/provision.js');
  assert.match(buildAgentPrompt(tenants.getTenant(bookingShop().id)), /Online booking is ON for: Haircut[\s\S]*find_slots/);
  assert.match(buildAgentPrompt(tenants.getTenant(makeTenant().id)), /no online booking calendar[\s\S]*create_enquiry/);
});

test('direct agent: "the first one, I am Sam + phone" after the agent offered times books it (not a call-back lead)', async () => {
  let slot;
  const llm = await fakeLlm((body, n) => {
    if (n === 1) return { choices: [{ message: { role: 'assistant', content: null, tool_calls: [{ id: 'f1', type: 'function', function: { name: 'find_slots', arguments: '{}' } }] } }] };
    if (n === 2) { slot = JSON.parse(body.messages.at(-1).content).slots[0]; return { choices: [{ message: { role: 'assistant', content: `The first free time is ${slot.label}.` } }] }; }
    if (n === 3) return { choices: [{ message: { role: 'assistant', content: null, tool_calls: [{ id: 'b1', type: 'function', function: { name: 'book', arguments: JSON.stringify({ day: slot.day, time: slot.time, name: 'Sam Jones', phone: '07700 900789' }) } }] } }] };
    return { choices: [{ message: { role: 'assistant', content: 'ok' } }] };
  });
  const prev = { ...config };
  Object.assign(config, { aiBaseUrl: llm.url, aiApiKey: 'sk-test', embeddingsModel: '' });
  try {
    const t = bookingShop({ ai: { provider: 'direct', mode: 'agent' } });
    const wa = 'web:agentbook1';
    await say(t, wa, 'when is your first free haircut?');
    const out = await say(t, wa, 'the first one please. I am Sam Jones, 07700 900789');
    assert.equal(llm.calls.length, 3, 'went to the agent');
    assert.match(out.at(-1).text, /Sam Jones[\s\S]*07700900789[\s\S]*Shall I book it\?/);
    assert.equal(getDb().prepare('SELECT COUNT(*) AS n FROM chat_leads WHERE tenant_id = ?').get(t.id).n, 0, 'no call-back lead');
    await say(t, wa, 'yes');
    assert.equal(bookingsOf(t, wa).length, 1);
  } finally { Object.assign(config, prev); llm.srv.close(); }
});

test('create_enquiry does not send the same request twice right after a lead was taken', async () => {
  const t = makeTenant({ ai: { enabled: false } });
  const wa = '447700903010';
  await say(t, wa, 'Mark, 07700 900321'); // typed-in details → a lead straight away
  assert.equal(getDb().prepare('SELECT COUNT(*) AS n FROM chat_leads WHERE tenant_id = ?').get(t.id).n, 1);
  const r = await tool(t, wa, 'create_enquiry', { kind: 'quote', details: 'F4 test day in March' });
  assert.match(r.error, /already sent/);
});
