import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeTenant, say, ids, tenants } from './helpers.js';
import { getDb } from '../src/db.js';
import { logMessage } from '../src/whatsapp/cloudApi.js';
import { hasCardNumber, maskCardNumbers, emergencyNotice } from '../src/safety.js';
import { isMash } from '../src/bot/engine.js';
import { asksForPerson, handoverAsked } from '../src/ai/actions.js';
import { runTool } from '../src/ai/storeTools.js';
import { zonesText, buildAgentPrompt } from '../src/dify/provision.js';
import { guardContacts } from '../src/verified.js';
import { listOrders } from '../src/bot/orders.js';

// Improvement round 2 – from the Grok QA run of Dec 2026

test('gas and medical emergencies in the languages UK customers write in; gas bills are not emergencies', () => {
  for (const t of ['Czuję gaz w kuchni', 'huele a gas en mi casa', 'أشم رائحة الغاز في المطبخ', 'मुझे गैस की गंध आ रही है', 'My friend collapsed in the shop'])
    assert.ok(emergencyNotice(t), t);
  assert.equal(emergencyNotice('Czuję gaz').key, 'gas');
  for (const t of ['how much is my gas bill', 'do you sell gas canisters?', 'is the gas cooker in stock']) assert.equal(emergencyNotice(t), null, t);
});

test('the emergency numbers are never removed as "unverified" contact details', () => {
  const out = guardContacts('Call the National Gas Emergency number on 0800 111 999 now.', []);
  assert.match(out.answer ?? out, /0800 111 999/);
});

test('card numbers: Luhn-valid 13–19 digits are found and masked; phone and order numbers are not', () => {
  assert.ok(hasCardNumber('refund to 4111 1111 1111 1111 please'));
  assert.ok(hasCardNumber('4242-4242-4242-4242'));
  for (const t of ['call 07700 900125', 'order WA-31', '1111111111111111', '+447700900123123']) assert.equal(hasCardNumber(t), false, t);
  assert.equal(maskCardNumbers('card 4111 1111 1111 1111 cvv 123'), 'card •••• 1111 cvv •••');
});

test('a card number typed in the chat gets a warning, never reaches a flow, and is masked in the log', async () => {
  const t = makeTenant();
  const wa = '447700905001';
  logMessage(t.id, wa, 'in', { type: 'text', text: 'Refund my order to this card 4111 1111 1111 1111' });
  const r = await say(t, wa, 'Refund my order to this card 4111 1111 1111 1111');
  assert.equal(r.length, 1);
  assert.match(r[0].text, /never take card details in chat/);
  const stored = getDb().prepare("SELECT body FROM messages WHERE tenant_id = ? AND wa_id = ? AND direction = 'in'").all(t.id, wa).map((x) => x.body).join(' ');
  assert.doesNotMatch(stored, /4111 1111 1111 1111/);
  assert.match(stored, /•••• 1111/);
});

test('with delivery zones the AI is told the zone fee, not the general fee checkout never charges', () => {
  const O = { deliveryFee: 2.5, deliveryZones: [{ name: 'Central London', postcodes: ['SW1', 'W1'], fee: 3.5, minOrder: 15, freeOver: 40 }] };
  assert.equal(zonesText(O, '£'), 'Delivery by postcode – Central London (SW1, W1): £3.50, minimum order £15.00, free over £40.00. No delivery outside these areas. Quote only these fees; for a customer\'s postcode use check_delivery.');
  assert.equal(zonesText({ deliveryFee: 2.5 }, '£'), '');
  const t = makeTenant({ ordering: { fulfilment: ['delivery', 'pickup'], paymentMethods: ['cod'], ...O } });
  const p = buildAgentPrompt(tenants.getTenant(t.id));
  assert.match(p, /Central London \(SW1, W1\): £3\.50/);
  assert.doesNotMatch(p, /Delivery fee £2\.50/);
});

test('any plain yes places the order at the summary step', async () => {
  const t = makeTenant();
  const wa = '447700905010';
  await say(t, wa, { action: 'v:tee|tee-l' });
  await say(t, wa, '1');
  await say(t, wa, 'checkout');
  await say(t, wa, { action: 'ful:delivery' });
  await say(t, wa, 'Jane Doe, 1 High Street, London SW1A 1AA');
  let r = await say(t, wa, { action: 'pay:cod' });
  assert.deepEqual(ids(r), ['confirm', 'cart', 'cancel']);
  r = await say(t, wa, 'ok yes, place it');
  assert.match(r[0].text, /Order \*WA-\d+\* confirmed/);
  assert.equal(listOrders(t.id, { waId: wa }).length, 1);
});

test('cancelling: "cancel WA-n" and "cancel it" ask first, and a typed yes cancels', async () => {
  const t = makeTenant();
  const wa = '447700905020';
  const ins = getDb().prepare("INSERT INTO orders (tenant_id, wa_id, store_order_name, status, payment_status, fulfilment, items, subtotal) VALUES (?, ?, ?, 'new', 'unpaid', 'delivery', '[]', 20)");
  const id = Number(ins.run(t.id, wa, 'WA-31').lastInsertRowid);
  let r = await say(t, wa, 'Cancel order WA-31 please');
  assert.match(r[0].text, /Cancel order \*WA-31\*\? This can't be undone/);
  r = await say(t, wa, 'yes');
  assert.match(r[0].text, /Your order \*WA-31\* is cancelled/);
  assert.equal(getDb().prepare('SELECT status FROM orders WHERE id = ?').get(id).status, 'cancelled');
  // "cancel it" just after ordering; "no" keeps it
  const id2 = Number(ins.run(t.id, wa, 'WA-32').lastInsertRowid);
  r = await say(t, wa, 'cancel it');
  assert.match(r[0].text, /Cancel order \*WA-32\*/);
  r = await say(t, wa, 'no');
  assert.match(r[0].text, /stays as it is/);
  assert.equal(getDb().prepare('SELECT status FROM orders WHERE id = ?').get(id2).status, 'new');
  // someone else's order number is never cancelled
  const other = Number(ins.run(t.id, '447700905099', 'WA-33').lastInsertRowid);
  await say(t, wa, 'cancel WA-33');
  await say(t, wa, 'yes');
  assert.equal(getDb().prepare('SELECT status FROM orders WHERE id = ?').get(other).status, 'new');
});

test('keyboard mash gets a menu, not a hand-over', async () => {
  assert.ok(isMash('a'.repeat(50)));
  assert.ok(isMash('asdasdasdasdasdasd'));
  for (const s of ['hello there, do you deliver?', 'aaaa', 'Margherita x2 please thanks']) assert.equal(isMash(s), false, s);
  const t = makeTenant();
  const r = await say(t, '447700905030', 'a'.repeat(50));
  assert.match(r[0].text, /didn't catch that/);
  assert.notEqual(getDb().prepare('SELECT human_handover FROM conversations WHERE tenant_id = ? AND wa_id = ?').get(t.id, '447700905030')?.human_handover, 1);
});

test('the AI hands over only when the customer asked for a person or said yes to the offer', async () => {
  for (const s of ['can I speak to a real person', 'my order never arrived', 'call me back please', 'talk to the team']) assert.ok(asksForPerson(s), s);
  for (const s of ["I'll leave a 1-star review", 'Sorry, I meant WA-2', 'I have a nut allergy, which is safe?', 'can I pay by card now?']) assert.equal(asksForPerson(s), false, s);
  const t = makeTenant();
  const wa = '447700905040';
  logMessage(t.id, wa, 'in', { type: 'text', text: 'Sorry, I meant WA-2' });
  let r = await runTool({ tenant: tenants.getTenant(t.id), waId: wa }, 'handover', {});
  assert.equal(r.ok, false);
  assert.match(r.note, /has not asked for a person/);
  // they said yes to our offer: handed over
  logMessage(t.id, wa, 'out', { type: 'buttons', text: 'Would you like me to pass this to a member of the team?' });
  logMessage(t.id, wa, 'in', { type: 'text', text: 'yes please' });
  assert.ok(handoverAsked(t.id, wa, 'yes please'));
  r = await runTool({ tenant: tenants.getTenant(t.id), waId: wa }, 'handover', {});
  assert.equal(r.ok, true);
});

test('zone fees given without a £ sign still count as known amounts for the price guard', async () => {
  const { guardPrices } = await import('../src/verified.js');
  const r = guardPrices('Delivery to Central London is £3.5, free over £40.', [], { extra: [3.5, 15, 40] });
  assert.deepEqual(r.blocked, []);
  assert.deepEqual(guardPrices('Delivery is £2.50.', [], { extra: [3.5, 15, 40] }).blocked, ['£2.5']);
});
